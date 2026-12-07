#!/usr/bin/env node
// Build the song bank from VocaDB and upload it to the game's worker. Needs Node 20 or newer, nothing else.
//
//   node scripts/bank.mjs --ranked 1500                  the top 1500 originals by rating (easy/medium/hard pools)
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

async function get(params) {
  const url = `${API}?${new URLSearchParams(params)}`;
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

function ids(item, service) {
  const pvs = (item.pvs || []).filter((p) => p.service === service && !p.disabled)
    .sort((a, b) => (a.pvType === "Original" ? 0 : 1) - (b.pvType === "Original" ? 0 : 1));
  return [...new Set(pvs.map((p) => p.pvId))].slice(0, 3);
}

export function song(item, rank = null, sample = false) {
  const names = item.names || [];
  const media = { nico: ids(item, "NicoNicoDouga"), yt: ids(item, "Youtube") };
  if (!media.nico.length && !media.yt.length) return null;
  const who = (category) => {
    const out = [];
    for (const a of item.artists || []) {
      if (!(a.categories || "").includes(category) || a.isSupport) continue;
      const name = a.artist?.name || a.name;
      if (name && !out.includes(name)) out.push(name);
    }
    return out;
  };
  return {
    id: item.id, rank, sample,
    title: item.name || item.defaultName, original: item.defaultName,
    romaji: names.find((n) => n.language === "Romaji" && n.value)?.value || null,
    names: [...new Set(names.map((n) => n.value).filter(Boolean))].sort(),
    artist: item.artistString, producers: who("Producer"), vocalists: who("Vocalist"),
    published: (item.publishDate || "").slice(0, 10) || null,
    lengthSeconds: item.lengthSeconds || 0, score: item.ratingScore || 0,
    // VocaDB's rating score = 3 per favorite + 2 per like, so likes can be worked out from the two.
    favorites: item.favoritedTimes || 0,
    media,
  };
}

export async function ranked(n) {
  const out = [];
  for (let start = 0; start < n; start += 100) {
    log(`ranked ${start + 1}-${Math.min(n, start + 100)} of ${n}`);
    const page = await get({ ...BASE, sort: "RatingScore", start, maxResults: Math.min(100, n - start) });
    page.items.forEach((item, k) => { const s = song(item, start + k + 1); if (s) out.push(s); });
  }
  return out;
}

export async function randomSample(n, minScore = 0) {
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
  return out;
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
  if (opt("--ranked")) songs = songs.concat(await ranked(Number(opt("--ranked"))));
  if (opt("--random")) songs = songs.concat(await randomSample(Number(opt("--random")), Number(opt("--min-score") || 0)));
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
