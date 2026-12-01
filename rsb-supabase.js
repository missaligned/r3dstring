/* Red String Board: the Supabase connection layer.
   The board app was built against a small database/room API. This file provides that same API
   (window.claude.use('db' | 'room' | 'user' | 'downloads')) on top of Supabase, and runs the
   welcome screen: GM sign-in (Google or email link), players joining with a room code, or offline use. */
(function () {
  'use strict';

  var CFG = window.RSB_CONFIG || {};
  var TAB = Math.random().toString(36).slice(2, 8);
  var RSB = window.RSB = { sb: null, user: null, owner: {}, codes: {}, pendingJoin: null, app: null, online: false, rooms: {} };
  var resolveReady, ready = new Promise(function (r) { resolveReady = r; }), started = false;
  var CAPS = {};

  function $(s) { return document.querySelector(s); }
  function ls(k, v) { try { if (v === undefined) return localStorage.getItem(k); if (v === null) localStorage.removeItem(k); else localStorage.setItem(k, v); } catch (e) {} return null; }
  function ss(k, v) { try { if (v === undefined) return sessionStorage.getItem(k); if (v === null) sessionStorage.removeItem(k); else sessionStorage.setItem(k, v); } catch (e) {} return null; }

  RSB.name = function () { return ls('rsb-name') || ''; };
  RSB.setName = function (n) { ls('rsb-name', String(n || '').slice(0, 24)); };
  RSB.isReal = function () { return !!(RSB.user && !RSB.user.is_anonymous); };
  RSB.displayName = function () {
    var n = RSB.name(); if (n) return n;
    var u = RSB.user, md = (u && u.user_metadata) || {};
    if (md.full_name || md.name) return String(md.full_name || md.name).slice(0, 24);
    if (u && u.email) return u.email.split('@')[0].slice(0, 24);
    return 'Player';
  };

  /* Supabase errors become the short codes the app already understands. */
  function E(err) {
    if (!err) return { code: 'unknown', message: 'Unknown error' };
    if (err.code && err.message && /^(permission_denied|unavailable|invalid_argument|not_found)$/.test(err.code)) return err;
    var c = err.code || '', m = String(err.message || err.error_description || err || '');
    if (c === '42501' || /row-level security|permission denied/i.test(m)) return { code: 'permission_denied', message: m };
    if (c === '23514' || c === '22001') return { code: 'invalid_argument', message: m };
    if (/fetch|network|timeout|Load failed/i.test(m)) return { code: 'unavailable', message: m };
    return { code: c || 'unknown', message: m };
  }
  function run(q) { return Promise.resolve(q).then(function (r) { if (r && r.error) throw E(r.error); return r; }, function (e) { throw E(e); }); }

  /* ---------- paths the app uses, mapped to tables ---------- */
  var MAP = {
    boards: { items: 'items', threads: 'threads', folders: 'folders', stash: 'folder_items', members: 'board_members' },
    gm: { folders: 'locker_folders', stash: 'locker_items' }
  };
  function parse(path) {
    var p = String(path).split('/'), s = { bid: p[1] };
    if (p.length === 2 && p[0] === 'boards') { s.meta = true; s.table = 'boards'; s.key = 'id'; return s; }
    s.table = MAP[p[0]] && MAP[p[0]][p[2]];
    if (!s.table || !s.bid) throw { code: 'invalid_argument', message: 'Unknown path ' + path };
    s.key = s.table === 'board_members' ? 'user_id' : 'id';
    s.id = p[3];
    return s;
  }
  function rowData(s, r) {
    if (!r) return undefined;
    if (s.meta) return r.meta;
    if (s.table === 'board_members') return { name: r.display_name, role: r.role, joined: r.joined_at };
    return r.doc;
  }
  function hasBody(s, r) { return s.meta ? 'meta' in r : s.table === 'board_members' ? 'role' in r : 'doc' in r; }
  function noteBoard(r) {
    if (!r || !r.id) return;
    if (r.room_code) RSB.codes[r.id] = r.room_code;
    if (r.owner_id && RSB.user) RSB.owner[r.id] = r.owner_id === RSB.user.id;
  }

  /* Folder and locker writes go one at a time, so a new folder always exists before things are put in it. */
  var chain = Promise.resolve();
  function queued(fn) { var p = chain.then(fn, fn); chain = p.catch(function () {}); return p; }
  function isFolderTable(t) { return /^(folders|folder_items|locker_folders|locker_items)$/.test(t); }

  function setDoc(path, data) {
    var s = parse(path);
    if (s.meta) {
      if (!RSB.owner[s.bid]) return Promise.resolve(); // only the GM's look-and-title changes are saved
      return run(RSB.sb.from('boards').update({ meta: data }).eq('id', s.bid));
    }
    if (s.table === 'board_members') return Promise.reject({ code: 'permission_denied', message: 'Use kick()' });
    var row = { board_id: s.bid, id: s.id, doc: data };
    if (s.table === 'folder_items' || s.table === 'locker_items') row.folder_id = String((data && data.fid) || '');
    var go = function () { return run(RSB.sb.from(s.table).upsert(row, { onConflict: 'board_id,id' })); };
    return isFolderTable(s.table) ? queued(go) : go();
  }
  function delDoc(path) {
    var s = parse(path);
    if (s.meta) return run(RSB.sb.from('boards').delete().eq('id', s.bid));
    var go = function () { return run(RSB.sb.from(s.table).delete().eq('board_id', s.bid).eq(s.key, s.id)); };
    return isFolderTable(s.table) ? queued(go) : go();
  }

  /* ---------- live subscriptions: first load, then every change, then a fresh reload after reconnects ---------- */
  var subN = 0;
  function listen(s, emit, onErr) {
    var known = {}, buffered = [], synced = false, closed = false, syncing = false, again = false;
    var cols = s.meta ? 'id,meta,room_code,owner_id' : '*';
    var filter = (s.meta ? 'id' : 'board_id') + '=eq.' + s.bid;
    var ch = RSB.sb.channel('db-' + s.table + '-' + s.bid.slice(0, 8) + '-' + (++subN) + '-' + TAB);

    function keyOf(r) { return r && r[s.key]; }
    function mine(r) { return r && (s.meta ? r.id === s.bid : r.board_id === s.bid); }
    function fetchAll() {
      var q = RSB.sb.from(s.table).select(cols);
      q = s.meta ? q.eq('id', s.bid) : q.eq('board_id', s.bid).limit(2000);
      return run(q).then(function (r) { return r.data || []; });
    }
    function fetchOne(id) {
      var q = RSB.sb.from(s.table).select(cols);
      q = s.meta ? q.eq('id', s.bid) : q.eq('board_id', s.bid).eq(s.key, id);
      return run(q.limit(1)).then(function (r) { return (r.data || [])[0] || null; });
    }
    function resync() {
      if (closed) return;
      if (syncing) { again = true; return; }
      syncing = true;
      fetchAll().then(function (rows) {
        syncing = false; if (closed) return;
        var seen = {}, changes = [];
        rows.forEach(function (r) {
          var id = keyOf(r); seen[id] = 1; if (s.meta) noteBoard(r);
          var old = known[id];
          if (!old) changes.push({ type: 'added', id: id, row: r });
          else if (JSON.stringify(old) !== JSON.stringify(r)) changes.push({ type: 'modified', id: id, row: r });
          known[id] = r;
        });
        Object.keys(known).forEach(function (id) { if (!seen[id]) { changes.push({ type: 'removed', id: id, row: known[id] }); delete known[id]; } });
        var first = !synced; synced = true;
        if (first || changes.length) out(changes);
        var b = buffered; buffered = []; b.forEach(apply);
        if (again) { again = false; resync(); }
      }, function (e) {
        syncing = false; if (closed) return;
        if (onErr) onErr(e);
        setTimeout(resync, 4000);
      });
    }
    function out(changes) {
      if (s.meta) {
        var r = known[s.bid] || null;
        emit({ id: s.bid, exists: !!r, data: function () { return rowData(s, r); }, metadata: { fromCache: false } });
        return;
      }
      var docs = Object.keys(known).map(function (id) { var r = known[id]; return { id: id, data: function () { return rowData(s, r); } }; });
      var dc = changes.map(function (c) { var r = c.row; return { type: c.type, doc: { id: c.id, data: function () { return rowData(s, r); } } }; });
      emit({ docChanges: function () { return dc; }, docs: docs, size: docs.length, metadata: { fromCache: false } });
    }
    function apply(ev) {
      if (closed) return;
      if (ev.eventType === 'DELETE') {
        var o = ev.old || {}, id = keyOf(o);
        if (s.meta ? o.id !== s.bid : (o.board_id && o.board_id !== s.bid)) return;
        if (id == null || !known[id]) return;
        var gone = known[id]; delete known[id];
        out([{ type: 'removed', id: id, row: gone }]);
        return;
      }
      var r = ev.new || {};
      if (!mine(r)) return;
      var rid = keyOf(r);
      var done = function (row) {
        if (closed || !row) return;
        if (s.meta) noteBoard(row);
        var had = !!known[rid];
        if (had && JSON.stringify(known[rid]) === JSON.stringify(row)) return;
        known[rid] = row;
        out([{ type: had ? 'modified' : 'added', id: rid, row: row }]);
      };
      if (!hasBody(s, r)) fetchOne(rid).then(done, function () {}); // big unchanged values can be left out of live messages
      else done(r);
    }
    function handle(payload) { if (closed) return; if (!synced) { buffered.push(payload); return; } apply(payload); }

    ch.on('postgres_changes', { event: 'INSERT', schema: 'public', table: s.table, filter: filter }, handle)
      .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: s.table, filter: filter }, handle)
      .on('postgres_changes', { event: 'DELETE', schema: 'public', table: s.table }, handle)
      .subscribe(function (status) { if (status === 'SUBSCRIBED') resync(); });
    var t = setTimeout(function () { if (!synced) resync(); }, 5000); // load the board even if live updates are slow to connect
    return function () { closed = true; clearTimeout(t); try { RSB.sb.removeChannel(ch); } catch (e) {} };
  }

  function makeDb() {
    function snapper(path) {
      return function (cb, err) {
        var s = parse(path);
        return listen(s, function (snap) { try { cb(snap); } catch (e) { console.error(e); } }, function (e) { if (err) err(e); });
      };
    }
    return {
      doc: function (path) {
        return {
          set: function (data) { return setDoc(path, data); },
          delete: function () { return delDoc(path); },
          onSnapshot: snapper(path)
        };
      },
      collection: function (path) {
        var q = { onSnapshot: snapper(path) };
        q.limit = function () { return q; };
        return q;
      }
    };
  }

  /* ---------- rooms: who is here (presence) and live cursors (broadcast, never saved) ---------- */
  function joinRoom(name) {
    var bid = String(name).replace(/^rsb-/, '');
    return new Promise(function (res) {
      var myKey = RSB.user.id + ':' + TAB, cur = {}, cbs = [], done = false;
      var ch = RSB.sb.channel('room-' + bid, { config: { presence: { key: myKey }, broadcast: { self: false } } });
      function notify() { cbs.forEach(function (f) { try { f(); } catch (e) {} }); }
      var room = {
        bid: bid,
        peers: function () {
          var st = {}; try { st = ch.presenceState() || {}; } catch (e) {}
          return Object.keys(st).map(function (k) {
            var m = (st[k] || [])[0] || {};
            return { peer: k, isMe: k === myKey, by: m.uid, gm: !!m.gm, guest: !m.gm, name: m.name || '', presence: cur[k] || {} };
          });
        },
        onPeers: function (f) { cbs.push(f); },
        presence: function (p) { return ch.send({ type: 'broadcast', event: 'cur', payload: { k: myKey, x: p.x, y: p.y } }); },
        retrack: function () { return ch.track({ uid: RSB.user.id, name: RSB.displayName(), gm: !!RSB.owner[bid] }); },
        kick: function (uid) { return ch.send({ type: 'broadcast', event: 'kick', payload: { uid: uid } }); },
        leave: function () { if (RSB.rooms[bid] === room) delete RSB.rooms[bid]; try { RSB.sb.removeChannel(ch); } catch (e) {} }
      };
      ch.on('presence', { event: 'sync' }, notify)
        .on('broadcast', { event: 'cur' }, function (m) { var p = (m && m.payload) || {}; if (!p.k) return; cur[p.k] = { x: p.x, y: p.y }; notify(); })
        .on('broadcast', { event: 'kick' }, function (m) { var p = (m && m.payload) || {}; if (p.uid === RSB.user.id && RSB.app && RSB.app.kicked) RSB.app.kicked(bid); })
        .subscribe(function (status) {
          if (status === 'SUBSCRIBED') { room.retrack(); if (!done) { done = true; res(room); } }
        });
      RSB.rooms[bid] = room;
      setTimeout(function () { if (!done) { done = true; res(room); } }, 8000);
    });
  }

  /* ---------- actions the app and the welcome screen call ---------- */
  function uuid() {
    if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
    var b = new Uint8Array(16); crypto.getRandomValues(b); b[6] = (b[6] & 15) | 64; b[8] = (b[8] & 63) | 128;
    var h = Array.prototype.map.call(b, function (x) { return (x + 256).toString(16).slice(1); }).join('');
    return h.slice(0, 8) + '-' + h.slice(8, 12) + '-' + h.slice(12, 16) + '-' + h.slice(16, 20) + '-' + h.slice(20);
  }
  RSB.createBoard = function (meta) {
    if (!RSB.isReal()) return Promise.reject({ message: 'Sign in as the GM first' });
    var id = uuid();
    // Insert without asking for the row back, then read it: the new row is only readable once it is saved.
    return run(RSB.sb.from('boards').insert({ id: id, meta: meta })).then(function () {
      return run(RSB.sb.from('boards').select('id,room_code,owner_id').eq('id', id).single());
    }).then(function (r) { noteBoard(r.data); RSB.owner[id] = true; return { id: id, code: r.data.room_code }; });
  };
  function ensureSession() {
    if (RSB.user) return Promise.resolve(RSB.user);
    return run(RSB.sb.auth.signInAnonymously()).then(function (r) { RSB.user = r.data.user; return RSB.user; });
  }
  RSB.join = function (code, name) {
    code = String(code || '').toUpperCase().replace(/[^A-Z]/g, '').slice(0, 4);
    name = String(name || '').trim().slice(0, 24);
    if (code.length !== 4) return Promise.reject({ message: 'Room codes are 4 letters.' });
    if (!name) return Promise.reject({ message: 'Type a name so the table knows who you are.' });
    RSB.setName(name);
    return ensureSession().then(function () {
      return run(RSB.sb.rpc('join_board', { code: code, name: name }));
    }).then(function (r) {
      var bid = r.data; RSB.codes[bid] = code;
      Object.keys(RSB.rooms).forEach(function (k) { try { RSB.rooms[k].retrack(); } catch (e) {} });
      return { bid: bid, code: code };
    }, function (e) {
      if (/anonymous/i.test(e.message || '')) e.message = 'Player sign-in is turned off for this site. The GM needs to turn on anonymous sign-ins in Supabase.';
      throw e;
    });
  };
  RSB.isGM = function (bid) {
    if (!RSB.user) return Promise.resolve(false);
    if (RSB.owner[bid] != null) return Promise.resolve(RSB.owner[bid]);
    return run(RSB.sb.from('boards').select('id,owner_id,room_code').eq('id', bid).limit(1)).then(function (r) {
      var row = (r.data || [])[0]; noteBoard(row); return RSB.owner[bid] = !!(row && row.owner_id === RSB.user.id);
    }, function () { return false; });
  };
  RSB.checkMember = function (bid) {
    if (RSB.owner[bid]) return Promise.resolve(true);
    return run(RSB.sb.from('board_members').select('user_id,role').eq('board_id', bid).eq('user_id', RSB.user.id).limit(1))
      .then(function (r) { var m = (r.data || [])[0]; return !!(m && m.role === 'player'); }, function () { return true; });
  };
  RSB.kick = function (bid, uid) {
    return run(RSB.sb.from('board_members').update({ role: 'kicked' }).eq('board_id', bid).eq('user_id', uid)).then(function () {
      var rm = RSB.rooms[bid]; if (rm) rm.kick(uid);
    });
  };
  RSB.unkick = function (bid, uid) { return run(RSB.sb.from('board_members').delete().eq('board_id', bid).eq('user_id', uid)); };
  RSB.resetCode = function (bid) { return run(RSB.sb.rpc('reset_room_code', { b: bid })).then(function (r) { RSB.codes[bid] = r.data; return r.data; }); };
  RSB.deleteBoard = function (bid) { return run(RSB.sb.from('boards').delete().eq('id', bid)); };
  RSB.myBoards = function () {
    if (!RSB.isReal()) return Promise.resolve([]);
    return run(RSB.sb.from('boards').select('id,meta,room_code,owner_id,updated_at').eq('owner_id', RSB.user.id).order('updated_at', { ascending: false }).limit(50))
      .then(function (r) { (r.data || []).forEach(noteBoard); return r.data || []; });
  };
  RSB.linkFor = function (code) { return location.origin + location.pathname + '?join=' + encodeURIComponent(code); };
  RSB.signOut = function () {
    var p = RSB.sb ? RSB.sb.auth.signOut() : Promise.resolve();
    Promise.resolve(p).catch(function () {}).then(function () { ls('rsb-offline', null); location.replace(location.origin + location.pathname); });
  };
  RSB.openGate = function (opts) { showGate(opts || {}); };

  /* ---------- capabilities the board app asks for ---------- */
  function downloads() {
    return {
      save: function (o) {
        return new Promise(function (res, rej) {
          try {
            var blob = new Blob([o.data], { type: /\.json$/i.test(o.filename) ? 'application/json' : /\.pdf$/i.test(o.filename) ? 'application/pdf' : 'application/octet-stream' });
            var a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = o.filename || 'download';
            document.body.appendChild(a); a.click(); setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 1000); res();
          } catch (e) { rej({ code: 'failed' }); }
        });
      }
    };
  }
  function userCap() {
    return {
      me: function () { return Promise.resolve(RSB.user ? { id: RSB.user.id, name: RSB.displayName() } : null); },
      can: function () { return Promise.resolve(true); },
      canEdit: function () { return Promise.resolve(false); },
      profiles: function (ids) {
        var out = {};
        Object.keys(RSB.rooms).forEach(function (k) { RSB.rooms[k].peers().forEach(function (p) { if (p.by && ids.indexOf(p.by) > -1 && p.name) out[p.by] = { name: p.name + (p.gm ? ' (GM)' : '') }; }); });
        return Promise.resolve(out);
      }
    };
  }
  window.claude = window.claude || {};
  window.claude.use = function (n) { return ready.then(function () { return CAPS[n] || null; }); };

  function go(online) {
    if (started) return; started = true;
    RSB.online = !!online;
    CAPS = { downloads: downloads() };
    if (online) { CAPS.db = makeDb(); CAPS.room = { join: joinRoom }; CAPS.user = userCap(); }
    hideGate(); renderAcct(); resolveReady();
  }

  /* ---------- welcome screen ---------- */
  function msg(t, bad) { var m = $('#gMsg'); if (m) { m.textContent = t || ''; m.classList.toggle('bad', !!bad); } }
  function busy(on) { ['#gJoinGo', '#gGoogle', '#gEmailGo'].forEach(function (s) { var b = $(s); if (b) b.disabled = !!on; }); }
  function showGate(o) {
    var g = $('#gate'); if (!g) return;
    o = o || {};
    if (o.code) $('#gCode').value = o.code;
    if (!$('#gName').value) $('#gName').value = RSB.name();
    $('#gGm').hidden = RSB.isReal();
    $('#gBack').hidden = !started;
    $('#gLocal').hidden = started;
    msg(o.msg || '', o.bad);
    g.hidden = false;
    setTimeout(function () { var f = o.code ? $('#gName') : $('#gCode'); if (f && !f.value) f.focus(); else if (o.code) $('#gJoinGo').focus(); }, 30);
  }
  function hideGate() { var g = $('#gate'); if (g) g.hidden = true; }
  function renderAcct() {
    var b = $('#acctBtn'); if (!b) return;
    if (RSB.isReal()) { b.textContent = 'GM: ' + RSB.displayName() + ' · Sign out'; b.title = RSB.user.email || ''; }
    else if (RSB.user) { b.textContent = 'Playing as ' + RSB.displayName() + ' · Leave'; b.title = 'Sign out of this player identity'; }
    else { b.textContent = RSB.sb ? 'Sign in / Join' : 'Offline'; b.title = ''; }
  }
  function wire() {
    var acct = $('#acctBtn');
    if (acct) acct.addEventListener('click', function () {
      if (!RSB.sb) return;
      if (!RSB.user) { showGate({}); return; }
      if (acct.dataset.armed) { RSB.signOut(); return; }
      acct.dataset.armed = '1'; var t = acct.textContent;
      acct.textContent = RSB.isReal() ? 'Sign out? Click again' : 'Leave? Your board stays on this device';
      setTimeout(function () { delete acct.dataset.armed; renderAcct(); if (acct.textContent === t) return; }, 3500);
    });
    $('#gCode').addEventListener('input', function (e) { var v = e.target.value.toUpperCase().replace(/[^A-Z]/g, '').slice(0, 4); if (v !== e.target.value) e.target.value = v; });
    function doJoin() {
      busy(true); msg('Joining…');
      RSB.join($('#gCode').value, $('#gName').value).then(function (r) {
        busy(false); msg('');
        try { history.replaceState(null, '', location.pathname); } catch (e) {}
        if (started && RSB.app) { hideGate(); renderAcct(); RSB.app.openJoined(r.bid, r.code); return; }
        RSB.pendingJoin = r; go(true);
      }, function (e) { busy(false); msg((e && e.message) || 'Could not join.', true); });
    }
    $('#gJoinGo').addEventListener('click', doJoin);
    [$('#gCode'), $('#gName')].forEach(function (el) { el.addEventListener('keydown', function (e) { if (e.key === 'Enter') doJoin(); }); });
    var back = location.origin + location.pathname;
    $('#gGoogle').addEventListener('click', function () {
      busy(true); msg('Opening Google…');
      run(RSB.sb.auth.signInWithOAuth({ provider: 'google', options: { redirectTo: back } })).catch(function (e) {
        busy(false); msg(/provider is not enabled|Unsupported provider/i.test(e.message || '') ? 'Google sign-in is not switched on yet. Use the email link for now.' : (e.message || 'Could not start Google sign-in.'), true);
      });
    });
    function doEmail() {
      var em = String($('#gEmail').value || '').trim();
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(em)) { msg('That email address does not look right.', true); return; }
      busy(true); msg('Sending…');
      run(RSB.sb.auth.signInWithOtp({ email: em, options: { emailRedirectTo: back } })).then(function () {
        busy(false); msg('Check your email for a sign-in link from Supabase. Open it on this device.');
      }, function (e) { busy(false); msg(/rate limit|security purposes/i.test(e.message || '') ? 'Too many emails sent. Wait a minute and try again.' : (e.message || 'Could not send the email.'), true); });
    }
    $('#gEmailGo').addEventListener('click', doEmail);
    $('#gEmail').addEventListener('keydown', function (e) { if (e.key === 'Enter') doEmail(); });
    $('#gLocal').addEventListener('click', function () { ls('rsb-offline', '1'); go(!!RSB.user); });
    $('#gBack').addEventListener('click', hideGate);
  }

  function start() {
    wire();
    if (!window.supabase || !window.supabase.createClient || !CFG.url || !CFG.key) {
      RSB.sb = null; renderAcct();
      showGate({ msg: 'Could not reach the online service, so live boards are unavailable right now. You can still use the board on this device.', bad: true });
      $('#gJoin').hidden = true; $('#gGm').hidden = true;
      return;
    }
    RSB.sb = window.supabase.createClient(CFG.url, CFG.key, { auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true } });
    var hashErr = '';
    try { var hp = new URLSearchParams(String(location.hash || '').replace(/^#/, '')); hashErr = hp.get('error_description') || ''; } catch (e) {}
    RSB.sb.auth.onAuthStateChange(function (ev, s) { RSB.user = s ? s.user : null; renderAcct(); if (!s) RSB.owner = {}; });
    RSB.sb.auth.getSession().then(function (r) {
      var s = r && r.data && r.data.session; RSB.user = s ? s.user : null; renderAcct();
      var code = '';
      try { code = (new URLSearchParams(location.search).get('join') || '').toUpperCase().replace(/[^A-Z]/g, '').slice(0, 4); } catch (e) {}
      var pend = null; try { pend = JSON.parse(ss('rsb-pending') || 'null'); } catch (e) {} ss('rsb-pending', null);
      if (pend && pend.bid && RSB.user) { RSB.pendingJoin = pend; go(true); return; }
      if (hashErr) { showGate({ msg: 'Sign-in did not work: ' + hashErr.replace(/\+/g, ' ') + '. Try again.', bad: true }); return; }
      if (code) { showGate({ code: code }); return; }
      if (RSB.user) { try { if (/access_token|refresh_token/.test(location.hash)) history.replaceState(null, '', location.pathname); } catch (e) {} go(true); return; }
      if (ls('rsb-offline')) { go(false); return; }
      showGate({});
    }, function () { showGate({ msg: 'Could not check your sign-in. You can still use the board on this device.', bad: true }); });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();
})();
