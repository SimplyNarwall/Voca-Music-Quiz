#!/usr/bin/env node
// Build the song bank from VocaDB and upload it to the game's worker. Needs Node 20 or newer, nothing else.
//
//   node scripts/bank.mjs --ranked 1500                  the 1500 most-viewed originals (easy/medium/hard pools)
//                                                        set VOCA_YT_KEY to a YouTube API key to count YouTube views
//   node scripts/bank.mjs --random 500                   add 500 random songs to the random pool
//   node scripts/bank.mjs --random 500 --min-score 20    ...only ones with some VocaDB ratings
//   add --upload to send them to the worker (needs VOCA_WORKER and VOCA_ADMIN_TOKEN), or --out bank.json to look first,
//   or --in bank.json to upload a file made earlier with --out.
//
// Run --random again whenever you want a bigger random pool: uploads add to the bank, they never remove.
// VocaDB asks for a custom user agent and gentle request rates, so this waits a second between requests.
// Song data is from VocaDB (CC BY 4.0).
import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const API = "https://vocadb.net/api/songs";
const UA = "voca-music-quiz-bank/1.0 (private game; github.com/SimplyNarwall/Voca-Music-Quiz)";
const BASE = {
  songTypes: "Original", onlyWithPvs: "true", pvServices: "NicoNicoDouga,Youtube",
  fields: "PVs,Names,Artists", lang: "English",
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.error(...a);

async function get(params, api = API) {
  const url = `${api}?${new URLSearchParams(params)}`;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const res = await fetch(url, { headers: { "User-Agent": UA, Accept: "application/json" }, signal: AbortSignal.timeout(30_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      await sleep(1000);
      return data;
    } catch (err) {   // network hiccup or rate limit: back off and retry
      log(`  retrying after error: ${err.message}`);
      await sleep(5000 * (attempt + 1));
    }
  }
  throw new Error("VocaDB kept failing, try again later");
}

// Every working upload VocaDB lists for a song on one site (official ones first), for views and playback.
function ids(item, service) {
  const pvs = (item.pvs || []).filter((p) => p.service === service && !p.disabled && p.pvType !== "Other")
    .sort((a, b) => (a.pvType === "Original" ? 0 : 1) - (b.pvType === "Original" ? 0 : 1));
  return [...new Set(pvs.map((p) => p.pvId))].slice(0, 8);
}

// An artist's name as shown: their English/romaji name. VocaDB's name can be in Japanese script when that's the
// artist's main name (電ǂ鯨), so then the first of their other names written in Latin letters is used.
const JAPANESE = /[\u3040-\u30ff\u3400-\u9fff\uff66-\uff9f]/;
function latinName(a) {
  const name = a.artist?.name || a.name;
  if (!name || !JAPANESE.test(name)) return name;
  return String(a.artist?.additionalNames || "").split(/,\s*/).find((x) => x && !JAPANESE.test(x)) || name;
}

export function song(item, rank = null, sample = false) {
  const names = item.names || [];
  const media = { nico: ids(item, "NicoNicoDouga"), yt: ids(item, "Youtube") };
  if (!media.nico.length && !media.yt.length) return null;
  // Upload titles, to tell which of the song's titles people actually use (see pickMainTitle). Dropped after.
  const pvNames = {};
  for (const p of item.pvs || []) if (p.name && (media.nico.includes(p.pvId) || media.yt.includes(p.pvId))) pvNames[p.pvId] = p.name;
  const who = (category) => {
    const out = [];
    for (const a of item.artists || []) {
      if (!(a.categories || "").includes(category) || a.isSupport) continue;
      const name = latinName(a);
      if (name && !out.includes(name)) out.push(name);
    }
    return out;
  };
  // Other names of the song's producers and singers (ハチ for Hachi, 初音ミク for Hatsune Miku), for the search.
  const aliases = (category) => {
    const out = new Set();
    for (const a of item.artists || []) {
      if (!(a.categories || "").includes(category) || a.isSupport) continue;
      const shown = latinName(a);
      for (const x of [a.artist?.name || a.name, ...String(a.artist?.additionalNames || "").split(/,\s*/)]) if (x && x !== shown) out.add(x.trim());
    }
    return [...out].slice(0, 12);
  };
  return {
    id: item.id, rank, sample,
    title: item.name || item.defaultName, original: item.defaultName,
    romaji: names.find((n) => n.language === "Romaji" && n.value)?.value || null,
    names: [...new Set(names.map((n) => n.value).filter(Boolean))].sort(),
    artist: item.artistString, producers: who("Producer"), vocalists: who("Vocalist"),
    producerAliases: aliases("Producer"), vocalistAliases: aliases("Vocalist"),
    published: (item.publishDate || "").slice(0, 10) || null,
    lengthSeconds: item.lengthSeconds || 0, score: item.ratingScore || 0,
    // VocaDB's rating score = 3 per favorite + 2 per like, so likes can be worked out from the two.
    favorites: item.favoritedTimes || 0,
    media,   // trimmed to the 3 most-viewed per site by addViews (or the first 3 without views)
    pvNames,
  };
}

// ---------------------------------------------------------------- views --
// Total views = every upload VocaDB lists on YouTube and NicoNico, added up. YouTube needs a free API key
// (see the README); without one only NicoNico views count. NicoNico's numbers come from its snapshot search API.
const YT_API = "https://www.googleapis.com/youtube/v3/videos";
const NICO_API = "https://snapshot.search.nicovideo.jp/api/v2/snapshot/video/contents/search";

async function fetchJson(url, what) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(url, { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(30_000) });
      if (res.status === 400 || res.status === 403) {
        const body = await res.text();
        throw Object.assign(new Error(what === "YouTube" ? explainYoutubeError(res.status, body) : `${what}: HTTP ${res.status} ${body.slice(0, 200)}`), { fatal: true });
      }
      if (!res.ok) throw new Error(`${what}: HTTP ${res.status}`);
      return await res.json();
    } catch (err) {
      if (err.fatal || attempt === 2) throw err;
      await sleep(3000 * (attempt + 1));
    }
  }
}

// Plain-words explanation of a YouTube API error, for the person running setup.
export function explainYoutubeError(status, body = "") {
  let reason = "", message = "";
  try { const e = JSON.parse(body).error; message = e?.message || ""; reason = e?.errors?.[0]?.reason || e?.details?.[0]?.reason || ""; } catch { /* not JSON */ }
  const text = `${reason} ${message}`;
  if (/API_KEY_INVALID|keyInvalid|API key not valid/i.test(text)) return "Google says the key isn't valid. Copy it again from APIs & Services > Credentials (the whole thing, no spaces).";
  if (/quota/i.test(text)) return "Today's free YouTube allowance is used up. It resets at midnight Pacific time; try again tomorrow.";
  if (/SERVICE_DISABLED|accessNotConfigured|has not been used|is disabled|Permission denied on the service|API_KEY_SERVICE_BLOCKED|blocked/i.test(text) || status === 403)
    return "Google refused the key for YouTube. Check these in console.cloud.google.com:\n" +
      "  1. The project picker at the top shows the SAME project the key was made in, and under APIs & Services > Enabled APIs,\n" +
      "     \"YouTube Data API v3\" is listed. If not, search for it and click Enable (it can take a few minutes to start working).\n" +
      "  2. Under APIs & Services > Credentials, click the key: \"API restrictions\" should be \"Don't restrict key\",\n" +
      "     or include YouTube Data API v3. \"Application restrictions\" should be None.\n" +
      "  3. If the key was made with \"Authenticate API calls through a service account\" ticked, YouTube won't accept it.\n" +
      "     Make a new plain key: Create credentials > API key, leave that box unticked, and paste the new key here.";
  return `YouTube answered HTTP ${status}: ${message || body.slice(0, 200)}`;
}

// Checks a key with one tiny request. Returns null if it works, otherwise a plain-words reason.
export async function checkYoutubeKey(key) {
  if (!key) return "No key was given.";
  try {
    const res = await fetch(`${YT_API}?${new URLSearchParams({ part: "statistics", id: "jhl5afLEKdo", key })}`, { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(30_000) });
    return res.ok ? null : explainYoutubeError(res.status, await res.text());
  } catch (err) { return `Couldn't reach YouTube (${err.message}). Check your internet connection.`; }
}

async function youtubeViews(ids, key) {
  const views = new Map();
  for (let i = 0; i < ids.length; i += 50) {
    const batch = ids.slice(i, i + 50);
    const data = await fetchJson(`${YT_API}?${new URLSearchParams({ part: "statistics", id: batch.join(","), key })}`, "YouTube");
    for (const v of data.items || []) views.set(v.id, Number(v.statistics?.viewCount) || 0);
    if (i % 1000 === 0) log(`YouTube views ${Math.min(ids.length, i + 50)}/${ids.length}`);
  }
  return views;
}

async function nicoViews(ids) {
  const views = new Map();
  for (let i = 0; i < ids.length; i += 50) {
    const batch = ids.slice(i, i + 50);
    const params = new URLSearchParams({ q: "", targets: "title", fields: "contentId,viewCounter", _sort: "-viewCounter", _limit: "100", _context: "voca-music-quiz" });
    batch.forEach((id, k) => params.append(`filters[contentId][${k}]`, id));
    const data = await fetchJson(`${NICO_API}?${params}`, "NicoNico");
    for (const v of data.data || []) views.set(v.contentId, Number(v.viewCounter) || 0);
    if (i % 1000 === 0) log(`NicoNico views ${Math.min(ids.length, i + 50)}/${ids.length}`);
    await sleep(500);
  }
  return views;
}

// Adds views = {total, yt, nico} to each song and puts each site's most-viewed upload first for playback.
// Which title to show first: "en" (title) or "orig" (original, usually Japanese), whichever the most-viewed
// uploads are named with. Uploads are checked from most to least viewed; the first that names only one of the
// two decides. If none does, the original title wins (VocaDB's own default).
const squash = (t) => String(t || "").normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
export function pickMainTitle(s, viewsOf = () => 0) {
  if (!s.original || !s.title || s.original === s.title) return "en";
  const en = squash(s.title), orig = squash(s.original), romaji = squash(s.romaji);
  const uploads = Object.keys(s.pvNames || {}).sort((a, b) => viewsOf(b) - viewsOf(a));
  for (const id of uploads) {
    const name = squash(s.pvNames[id]);
    const hasEn = en && name.includes(en), hasOrig = (orig && name.includes(orig)) || (romaji && name.includes(romaji));
    if (hasEn !== hasOrig) return hasEn ? "en" : "orig";
  }
  return "orig";
}

export async function addViews(songs, { youtubeKey } = {}) {
  const all = (svc) => [...new Set(songs.flatMap((s) => s.media[svc]))];
  let yt = new Map(), nico = new Map();
  if (youtubeKey) {
    try { yt = await youtubeViews(all("yt"), youtubeKey); } catch (err) { log(`Couldn't read YouTube views, so only NicoNico views count this time.\n${err.message}`); }
  } else log("No YouTube key, so only NicoNico views count (see the README to add one).");
  try { nico = await nicoViews(all("nico")); } catch (err) { log(`Couldn't read NicoNico views (${err.message}).`); }
  for (const s of songs) {
    const sum = (svc, map) => s.media[svc].reduce((a, id) => a + (map.get(id) || 0), 0);
    const byViews = (svc, map) => [...s.media[svc]].sort((a, b) => (map.get(b) || 0) - (map.get(a) || 0)).slice(0, 3);
    s.views = { yt: sum("yt", yt), nico: sum("nico", nico) };
    s.views.total = s.views.yt + s.views.nico;
    s.mainTitle = pickMainTitle(s, (id) => yt.get(id) || nico.get(id) || 0);
    delete s.pvNames;
    s.media = { nico: byViews("nico", nico), yt: byViews("yt", yt) };
  }
  return songs;
}

// The n most-viewed songs. Candidates are VocaDB's top `candidates` originals by rating (a much wider net than n,
// so songs VocaDB's community rates low but lots of people watch still make it in); they're then ranked by views.
export async function ranked(n, { youtubeKey, candidates = Math.max(n * 3, 1000) } = {}) {
  const pool = [];
  for (let start = 0; start < candidates; start += 100) {
    log(`candidates ${start + 1}-${Math.min(candidates, start + 100)} of ${candidates}`);
    const page = await get({ ...BASE, sort: "RatingScore", start, maxResults: Math.min(100, candidates - start) });
    for (const item of page.items) { const s = song(item); if (s) pool.push(s); }
    if (page.items.length < 100) break;
  }
  await addViews(pool, { youtubeKey });
  pool.sort((a, b) => b.views.total - a.views.total || b.score - a.score);
  return pool.slice(0, n).map((s, i) => ({ ...s, rank: i + 1 }));
}

// Every original (with an upload) by each named producer, for scripts/favorite-producers.json. They go in the
// random pool; songs that are also in the top 1500 keep their rank (the server keeps the rank column).
export async function producerSongs(names, { youtubeKey } = {}) {
  const out = [], seen = new Set();
  for (const name of names) {
    const found = await get({ query: name, maxResults: 1, sort: "FollowerCount", nameMatchMode: "Auto", lang: "English" }, "https://vocadb.net/api/artists");
    const artist = found.items?.[0];
    if (!artist) { log(`No VocaDB artist found for "${name}", skipping.`); continue; }
    let start = 0, total = Infinity, mine = 0;
    while (start < total) {
      const page = await get({ ...BASE, "artistId[]": artist.id, sort: "PublishDate", start, maxResults: 50, getTotalCount: "true" });
      total = page.totalCount ?? 0;
      for (const item of page.items || []) {
        const s = song(item, null, true);
        if (s && !seen.has(s.id)) { seen.add(s.id); out.push(s); mine++; }
      }
      start += 50;
      if (!page.items?.length) break;
    }
    log(`${artist.name}: ${mine} songs`);
  }
  return addViews(out, { youtubeKey });
}

// Specific songs by VocaDB id, with views: used by upkeep for banked songs that have no view counts yet.
export async function songsById(ids, { youtubeKey } = {}) {
  const out = [];
  for (const [k, id] of ids.entries()) {
    try {
      const item = await get({ fields: BASE.fields, lang: BASE.lang }, `${API}/${id}`);
      const s = song(item, null, false);
      if (s) out.push(s);
    } catch (err) { log(`song ${id}: ${err.message}`); }
    if (k % 50 === 49) log(`songs ${k + 1}/${ids.length}`);
  }
  return addViews(out, { youtubeKey });
}

export async function randomSample(n, minScore = 0, { youtubeKey } = {}) {
  const params = { ...BASE, sort: "AdditionDate", maxResults: 1, getTotalCount: "true", ...(minScore ? { minScore } : {}) };
  const total = (await get(params)).totalCount;
  log(`${total} songs to pick from`);
  const out = [], seen = new Set();
  while (out.length < n) {
    const start = Math.floor(Math.random() * Math.max(1, total - 10));
    const page = await get({ ...params, start, maxResults: 10, getTotalCount: "false" });
    for (const item of page.items) {
      const s = song(item, null, true);
      if (s && !seen.has(s.id) && out.length < n) { seen.add(s.id); out.push(s); }
    }
    log(`random ${out.length}/${n}`);
  }
  return addViews(out, { youtubeKey });
}

export async function upload(songs, worker = process.env.VOCA_WORKER, token = process.env.VOCA_ADMIN_TOKEN) {
  worker = (worker || "").replace(/\/$/, "");
  if (!worker || !token) throw new Error("set VOCA_WORKER (e.g. https://voca-quiz.you.workers.dev) and VOCA_ADMIN_TOKEN first");
  let firstAt = null;   // the server's time for the first batch (used to unrank songs that dropped out of the top list)
  for (let i = 0; i < songs.length; i += 100) {
    const chunk = songs.slice(i, i + 100);
    const res = await fetch(`${worker}/api/bank/upload`, {
      method: "POST", body: JSON.stringify({ songs: chunk }),
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}`, "User-Agent": UA },
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`upload failed (HTTP ${res.status}): ${text}`);
    firstAt ??= JSON.parse(text).at || null;
    log(`uploaded ${i + 1}-${i + chunk.length} of ${songs.length}`);
  }
  return firstAt;
}

// Ask the worker how many songs each pool has.
export async function bankStatus(worker, token) {
  const res = await fetch(`${worker.replace(/\/$/, "")}/api/bank/status`, { headers: { Authorization: `Bearer ${token}`, "User-Agent": UA } });
  if (!res.ok) throw new Error(`status failed (HTTP ${res.status})`);
  return (await res.json()).counts;
}

// Songs that are no longer in the latest top list lose their rank (they stay in the bank).
export async function pruneRanks(worker, token, before) {
  const res = await fetch(`${worker.replace(/\/$/, "")}/api/bank/prune-ranks`, {
    method: "POST", body: JSON.stringify({ before }),
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}`, "User-Agent": UA },
  });
  if (!res.ok) throw new Error(`prune failed (HTTP ${res.status}): ${await res.text()}`);
  return (await res.json()).unranked;
}

async function main() {
  const args = process.argv.slice(2);
  const opt = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
  let songs = opt("--in") ? JSON.parse(readFileSync(opt("--in"), "utf8")) : [];
  const youtubeKey = process.env.VOCA_YT_KEY;
  if (opt("--ranked")) songs = songs.concat(await ranked(Number(opt("--ranked")), { youtubeKey }));
  if (opt("--random")) songs = songs.concat(await randomSample(Number(opt("--random")), Number(opt("--min-score") || 0), { youtubeKey }));
  if (!songs.length) {
    console.log(readFileSync(new URL(import.meta.url), "utf8").split("\n").filter((l) => l.startsWith("//")).map((l) => l.slice(3)).join("\n"));
    return;
  }
  log(`${songs.length} songs`);
  if (opt("--out")) writeFileSync(opt("--out"), JSON.stringify(songs, null, 1));
  if (args.includes("--upload")) await upload(songs);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => { log(err.message); process.exit(1); });
}
