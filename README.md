# R3dString: a shared red-string evidence board

A live evidence board for tabletop games. The GM signs in and runs boards. Players join with a 4-letter room code and a name, with no account needed.

## Files
- `index.html`: the whole board app.
- `rsb-supabase.js`: connects the board to Supabase (sign-in, saving, live sync, the lobby).
- `config.js`: your Supabase Project URL and publishable key. Both are public by design. Never put a secret key here.

There's no build step: these files are served exactly as they are.

## Deploy on Cloudflare Pages
1. Go to **Workers & Pages → Create → Pages → Connect to Git** and pick this repo.
2. Set **Framework preset** to *None*, leave the **Build command** empty, and set the **Build output directory** to `/`.
3. Click **Save and Deploy**. You'll get an address like `your-project.pages.dev`.

## Supabase settings, after the first deploy
- **Authentication → URL Configuration:** set the **Site URL** to your `pages.dev` address, and add the same address to **Redirect URLs**. Sign-in links won't work until you do.
- **Authentication → Sign In / Providers:** turn on Anonymous sign-ins (for players) and Email (for the GM). Google is optional.
- **Google (optional):** add your `pages.dev` address under **Authorized JavaScript origins** in the Google Cloud client.

## How it works
- **GM:** signs in with Google or an email link, then uses **Share → Put this board online** to get a room code.
- **Players:** open `your-site/?join=CODE`, or type the code on the welcome screen, then pick a name.
- **Evidence Locker:** only the GM's browser can ever load what's in it. The database rules enforce this.
- **Hide from players:** this only hides things on screen. Use the locker for real secrets.
- **Lobby:** under Share. Shows who's at the table. The GM can kick a player, let them back in, or get a new code.
- **Keeping data:** each board is also autosaved in the browser. Free Supabase projects pause after 7 days with no activity. Un-pause from the dashboard.

## Cloudflare Workers setup
Cloudflare may set this repo up as a Worker rather than a Pages project. `wrangler.jsonc` tells it to serve the files in this folder as a static site, and `.assetsignore` keeps the repo's own config files off the site. In the Worker's build settings, leave **Build command** empty and keep **Deploy command** set to `npx wrangler deploy`.
