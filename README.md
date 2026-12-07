# Voca Music Quiz

A multiplayer Vocaloid music quiz for playing with friends. Everyone hears the same clip, then picks the song from a dropdown before the others do. The flow is like Anime Music Quiz, with its own look.

- **Points ladder:** the highest total after N songs wins.
- **Battle royale:** miss a song and you lose a life (AMQ style). Last one standing wins.
- **Speed royale:** every few songs the lowest scorer loses a life, so speed matters (the rules come from Mangadle).
- **Clips** play from NicoNico first, with YouTube as the backup. If neither loads for anyone, the server swaps in another song.
- **Hints:** the release date appears partway through, and the hidden video fades in blurred and sharpens. Points drop over time and step down when a hint appears.
- **Lobby settings:**
  - pool mix (easy top 100, medium top 500, hard top 1500, random sample)
  - release years and VocaDB rating range
  - singers
  - snippet length and the clip start range (% into the song)
  - NicoNico comments on or off
  - lives, guesses and points

Song data comes from [VocaDB](https://vocadb.net) (CC BY 4.0). Keep the attribution in the footer.

## Layout

| Path | What it is |
|---|---|
| `site/` | Static front end (plain ES modules, no build step) |
| `worker/` | Cloudflare Worker: API, song bank in D1, one Durable Object per room |
| `worker/src/game.js` | Platform-free game rules (tested in `worker/test/`) |
| `scripts/setup.mjs` | Puts the game online (or updates it) in one command |
| `scripts/bank.mjs` | Builds the song bank from VocaDB and uploads it |

## Put it online (free Cloudflare account)

You need a free Cloudflare account and Node.js. This works on a Mac; the steps are the same elsewhere.

1. **Install Node.js:** download the "LTS" installer from https://nodejs.org, open it and click through.
2. **Get the code:** in GitHub Desktop, choose File → Clone repository → `SimplyNarwall/Voca-Music-Quiz`. If you already have it, click **Fetch origin**, then **Pull origin**.
3. **Open Terminal** (press Cmd + Space, type `Terminal`, press Enter).
4. **Go to the code folder:** type `cd `, with a space after it. Drag the `Voca-Music-Quiz` folder from Finder into the Terminal window, then press Enter.
5. **Run the setup:**
   ```sh
   node scripts/setup.mjs
   ```
   - The first time, a browser window opens: log in to Cloudflare and click **Allow**.
   - If Terminal asks "Ok to proceed?", type `y` and press Enter.
   - If Cloudflare asks you to choose a `workers.dev` name, pick anything. It becomes part of your site's address, so you can avoid your real name.
   - Building the song bank takes about 5 minutes, because it waits between VocaDB requests to be polite.
6. When it prints **Done!** and an address like `https://voca-quiz.yourname.workers.dev`, send that link to your friends.

**To update the site after new code lands:** pull in GitHub Desktop, then run `node scripts/setup.mjs` again. It only uploads the new code and keeps your songs.

**Monthly upkeep:** run `node scripts/setup.mjs --upkeep`. It takes about 10 minutes and does four things:
- uploads the newest code
- refreshes the 1,500 most-viewed songs with current view counts and video links (songs that dropped out of the top 1,500 leave the easy, medium and hard pools)
- gives songs whose videos kept failing another chance
- adds 500 more random songs

Solve rates are kept.

**Favorite producers:** every song by the producers listed in `scripts/favorite-producers.json` (iyowa, sasakure.UK, PinocchioP and frog96 for now) is added to the random pool on every build and upkeep. To add someone, put their name in that file as VocaDB writes it, then run `node scripts/setup.mjs --favorites`.

**Older songs without view counts:** `--upkeep` also counts views for songs banked before view counting existed. To do only that: `node scripts/setup.mjs --refresh-views`.

**Just add random songs:** run `node scripts/setup.mjs --more-random 1000`.

**YouTube views:** songs are ranked by total views (every YouTube and NicoNico upload VocaDB lists, added up), and the most-viewed upload is the one that plays. NicoNico views work with no setup. YouTube views need a free YouTube API key, made once:
1. Go to https://console.cloud.google.com and sign in with any Google account. Make a project if it asks (any name).
2. In the search bar at the top, search **YouTube Data API v3**, open it and click **Enable**.
3. Go to **APIs & Services → Credentials**, click **Create credentials → API key**, and copy the key.
4. Run `node scripts/setup.mjs --upkeep`. The first time it asks for the key; paste it and press Enter. It's saved in `worker/.deploy.json` on your computer only (never uploaded to GitHub).

If the key doesn't work, setup says what to check and lets you paste a new key or retry right there. It's free: an upkeep uses about 5% of the daily allowance, and there's no card needed. To change the key later, run `node scripts/setup.mjs --upkeep --youtube-key YOUR_KEY` (or `--youtube-key none` to go back to NicoNico views only).

**Solve rates:** every time a song is played, the game records how many players heard it and how many got it, and the answer screen shows the all-time rate. If a song's clip won't play for anyone 3 times in a row, it's skipped until the next upkeep.

The setup remembers your database, site address and admin password in `worker/.deploy.json`. That file stays on your computer and is not part of git. If you lose it, run the setup again; it creates a new admin password.

### What the free plan covers

Cloudflare's free Workers plan allows 100,000 requests a day, which is plenty for games with friends. Game messages are counted at 20 to 1, so a long game uses a few hundred requests.

## Run it locally (for development)

```sh
cd worker
npm install
echo "ADMIN_TOKEN=localdev" > .dev.vars
npx wrangler d1 execute voca-quiz --local --file=schema.sql
npx wrangler dev --port 8787
```

In a second terminal, load the four-song sample bank:

```sh
VOCA_WORKER=http://localhost:8787 VOCA_ADMIN_TOKEN=localdev node scripts/bank.mjs --in scripts/sample-bank.json --upload
```

Open http://localhost:8787 in two browser windows, for example one normal and one private, and join the same room. Add `?debug` to the address to log the NicoNico and YouTube player events in the browser console. Run the tests with `cd worker && npm test`.

`scripts/bank.mjs` can also build a bank by hand. Run `node scripts/bank.mjs --ranked 1500 --random 500 --out bank.json`, then upload the file with `--in bank.json --upload`.

## Known limits

- NicoNico comments are drawn inside the video. They can only show while the video is visible, so the setting is on (whenever the video shows) or off.
- NicoNico and YouTube embeds are used in a way their terms don't allow (the video is hidden while guessing). This is fine for a private game with friends, but not for a public site.
