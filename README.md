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
| `scripts/bank.py` | Builds the song bank from VocaDB and uploads it |

## Run it locally

You need Node 20 or newer and Python 3.

```sh
cd worker
npm install
echo "ADMIN_TOKEN=localdev" > .dev.vars
npx wrangler d1 execute voca-quiz --local --file=schema.sql
npx wrangler dev --port 8787
```

In a second terminal, load the four-song sample bank:

```sh
VOCA_WORKER=http://localhost:8787 VOCA_ADMIN_TOKEN=localdev \
  python3 scripts/bank.py --in scripts/sample-bank.json --upload
```

Open http://localhost:8787 in two browser windows, for example one normal and one private. Create a room in one and join it from the other.

Add `?debug` to the URL to log the NicoNico and YouTube player events in the browser console.

Run the tests with `cd worker && npm test`.

## Build the real song bank

This calls the VocaDB API about once a second, so the full run takes a few minutes.

```sh
python3 scripts/bank.py --ranked 1500 --random 500 --out bank.json
```

- `--ranked N` takes the top N original songs by rating that have a NicoNico or YouTube upload. Their rank decides the easy, medium and hard pools.
- `--random N` adds N songs picked at random from all of VocaDB to the random pool.

Run it again with a bigger `--random` whenever you want more random songs. Uploads add to the bank and never remove songs.

## Deploy to Cloudflare (free plan)

```sh
cd worker
npx wrangler login
npx wrangler d1 create voca-quiz          # copy the database_id into wrangler.toml
npx wrangler d1 execute voca-quiz --remote --file=schema.sql
npx wrangler secret put ADMIN_TOKEN       # choose a long random string
npx wrangler deploy
```

The site is served by the same Worker at `https://voca-quiz.<your-subdomain>.workers.dev`. You can rename the worker in `wrangler.toml` so the URL doesn't include your name. Set `ALLOWED_ORIGIN` in `wrangler.toml` to that URL, or to a custom domain if you add one.

Then upload the bank:

```sh
VOCA_WORKER=https://voca-quiz.<your-subdomain>.workers.dev VOCA_ADMIN_TOKEN=<token> \
  python3 scripts/bank.py --in bank.json --upload
```

## Known limits

- NicoNico comments are drawn inside the video. They can only show while the video is visible, so the setting is on (whenever the video shows) or off.
- NicoNico and YouTube embeds are used in a way their terms don't allow (the video is hidden while guessing). This is fine for a private game with friends, but not for a public site.
