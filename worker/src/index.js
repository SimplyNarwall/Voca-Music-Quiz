// Voca Music Quiz worker: serves the site (../site, as static assets) and the game API.
//
//   POST /api/room              make a new room, returns { code }
//   GET  /api/room/CODE/info    { active, players, phase }
//   GET  /api/room/CODE         WebSocket into the room (the Room Durable Object)
//   GET  /api/songs             the guess dropdown: one entry per banked song
//   POST /api/bank/upload       (Authorization: Bearer ADMIN_TOKEN) { songs: [...] }  add or replace songs
//   POST /api/bank/count        {odds, filters} -> {n}: how many songs the lobby settings can pick from
//   GET  /api/bank/status       (Authorization: Bearer ADMIN_TOKEN) songs per pool
//   POST /api/bank/prune-ranks  (Authorization: Bearer ADMIN_TOKEN) {before}: unrank songs not in the latest top list

export { Room } from "./room.js";
import { POOL_RANK, MAX_FAIL_STREAK, bankFilter } from "./room.js";

const ROOM_LETTERS = "ABCDEFGHJKLMNPQRSTUVWXYZ";   // no I or O

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const roomMatch = url.pathname.match(/^\/api\/room\/([A-Za-z]{4})(\/info)?$/);
    if (roomMatch && !roomMatch[2]) {
      // Only pages from this site (or ALLOWED_ORIGIN, for local testing) may open a room socket.
      const origin = request.headers.get("Origin") || "";
      const allowed = [url.origin, ...(env.ALLOWED_ORIGIN || "").split(",").map((x) => x.trim()).filter(Boolean)];
      if (origin && !allowed.includes(origin) && !allowed.includes("*")) return new Response("forbidden", { status: 403 });
      return roomStub(env, roomMatch[1]).fetch(request);
    }
    try {
      if (url.pathname === "/api/room" && request.method === "POST") return await createRoom(env);
      if (roomMatch && request.method === "GET") return await roomStub(env, roomMatch[1]).fetch(request);
      if (url.pathname === "/api/songs" && request.method === "GET") return await songList(env);
      if (url.pathname === "/api/bank/upload" && request.method === "POST") return await uploadBank(request, env);
      if (url.pathname === "/api/bank/status" && request.method === "GET") return await bankStatus(request, env);
      if (url.pathname === "/api/bank/count" && request.method === "POST") return await countMatching(request, env);
      if (url.pathname === "/api/bank/prune-ranks" && request.method === "POST") return await pruneRanks(request, env);
      return json({ error: "not found" }, 404);
    } catch (err) {
      return json({ error: err.message || "server error" }, err.status || 500);
    }
  },
};

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json", ...headers } });
}

function fail(message, status = 400) {
  const e = new Error(message);
  e.status = status;
  return e;
}

function requireAdmin(request, env) {
  const auth = request.headers.get("Authorization") || "";
  if (!env.ADMIN_TOKEN || auth !== `Bearer ${env.ADMIN_TOKEN}`) throw fail("unauthorized", 401);
}

function roomStub(env, code) {
  const upper = code.toUpperCase();
  return { fetch: (request) => {
    const url = new URL(request.url);
    url.searchParams.set("code", upper);
    return env.ROOMS.get(env.ROOMS.idFromName(upper)).fetch(new Request(url, request));
  } };
}

async function createRoom(env) {
  for (let attempt = 0; attempt < 8; attempt++) {
    let code = "";
    for (let i = 0; i < 4; i++) code += ROOM_LETTERS[Math.floor(Math.random() * ROOM_LETTERS.length)];
    const info = await (await roomStub(env, code).fetch(new Request(`https://room/api/room/${code}/info`))).json();
    if (!info.active) return json({ code });
  }
  throw new Error("couldn't find a free room code, try again");
}

// Every banked song's dropdown entry. Cached for 5 minutes at the edge and in browsers.
async function songList(env) {
  const { results } = await env.DB.prepare("SELECT entry FROM bank").all();
  const body = `[${results.map((r) => r.entry).join(",")}]`;
  return new Response(body, { headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=300" } });
}

async function readJson(request) {
  try { return await request.json(); } catch { throw fail("invalid JSON"); }
}

// Songs come from scripts/bank.mjs. Each: { id, rank|null, sample: bool, year, score, vocalists, entry, ...data }.
async function uploadBank(request, env) {
  requireAdmin(request, env);
  const body = await readJson(request);
  const songs = Array.isArray(body.songs) ? body.songs : [];
  if (songs.length > 100) throw fail("upload at most 100 songs at a time");
  const now = new Date().toISOString();
  const stmts = [];
  for (const s of songs) {
    const id = Number(s && s.id);
    if (!Number.isInteger(id) || !s.title || !s.media) throw fail("each song needs id, title and media");
    const rank = Number.isInteger(s.rank) ? s.rank : null;
    const year = /^\d{4}/.test(s.published || "") ? Number(s.published.slice(0, 4)) : null;
    const vocalists = `|${(s.vocalists || []).join("|")}|`;
    const entry = { i: id, n: s.title, r: s.romaji && s.romaji !== s.title ? s.romaji : undefined,
      o: s.original && s.original !== s.title ? s.original : undefined,   // the original (usually Japanese) title
      m: s.mainTitle === "orig" && s.original && s.original !== s.title ? 1 : undefined,   // 1 = show the original title first
      a: (s.names || []).filter((x) => x !== s.title && x !== s.romaji && x !== s.original).slice(0, 30), ar: s.producers?.join(", ") || s.artist || "",
      v: s.vocalists || [], p: s.score || 0, y: year, vw: Number.isFinite(s.views?.total) ? s.views.total : undefined,
      pa: s.producerAliases?.length ? s.producerAliases : undefined, va: s.vocalistAliases?.length ? s.vocalistAliases : undefined };
    // Keep a song in the random sample once it's there, even if a later ranked upload doesn't say so.
    stmts.push(env.DB.prepare(
      `INSERT INTO bank (song_id, rank, sample, year, score, vocalists, entry, data, banked_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (song_id) DO UPDATE SET rank = COALESCE(excluded.rank, bank.rank), sample = MAX(bank.sample, excluded.sample),
         year = excluded.year, score = excluded.score, vocalists = excluded.vocalists, entry = excluded.entry, data = excluded.data, banked_at = excluded.banked_at`
    ).bind(id, rank, s.sample ? 1 : 0, year, Number(s.score) || 0, vocalists, JSON.stringify(entry), JSON.stringify(s), now));
    // Fresh video ids: give a song that kept failing another chance.
    stmts.push(env.DB.prepare("UPDATE song_stats SET fail_streak = 0 WHERE song_id = ?").bind(id));
  }
  if (stmts.length) await env.DB.batch(stmts);
  return json({ ok: true, uploaded: stmts.length / 2, at: now });
}

// After re-uploading the top songs, songs that fell out of the top 1500 lose their old rank (they stay in the
// bank, and in the random pool if they were in it). `before` is the `at` of the first upload of that refresh.
async function pruneRanks(request, env) {
  requireAdmin(request, env);
  const { before } = await readJson(request);
  if (typeof before !== "string" || !before) throw fail("before is required");
  const res = await env.DB.prepare("UPDATE bank SET rank = NULL WHERE rank IS NOT NULL AND banked_at < ?").bind(before).run();
  return json({ ok: true, unranked: res.meta?.changes ?? 0 });
}

// Songs the lobby's pools and filters can pick from (each song once, even if it's in several pools).
async function countMatching(request, env) {
  const { odds = {}, filters = {}, poolMode, favPercent = 0 } = await readJson(request);
  let pools = poolMode === "range" ? ["range"] : Object.keys(POOL_RANK).concat("random").filter((k) => Number(odds[k]) > 0);
  const favs = (filters.favProducers || []).length && Number(favPercent) > 0;
  if (favs) pools = Number(favPercent) >= 100 ? ["fav"] : [...pools, "fav"];
  if (!pools.length) return json({ n: 0 });
  const parts = pools.map((k) => bankFilter(k, { rankFrom: filters.rankFrom, rankTo: filters.rankTo, favProducers: filters.favProducers }));
  const extra = bankFilter("random", filters);   // just for the filter clauses (its first clause is the pool)
  const where = [`(${parts.map((x) => x.where.join(" AND ")).join(" OR ")})`, ...extra.where.slice(1)];
  const args = [...parts.flatMap((x) => x.args), ...extra.args];
  const row = await env.DB.prepare(`SELECT COUNT(*) AS n FROM bank WHERE ${where.join(" AND ")}`).bind(...args).first();
  return json({ n: row.n }, 200, { "Cache-Control": "no-store" });
}

async function bankStatus(request, env) {
  requireAdmin(request, env);
  const counts = {};
  for (const [pool, n] of Object.entries(POOL_RANK)) {
    counts[pool] = (await env.DB.prepare("SELECT COUNT(*) AS n FROM bank WHERE rank IS NOT NULL AND rank <= ?").bind(n).first()).n;
  }
  counts.random = (await env.DB.prepare("SELECT COUNT(*) AS n FROM bank WHERE sample = 1").first()).n;
  counts.total = (await env.DB.prepare("SELECT COUNT(*) AS n FROM bank").first()).n;
  counts.skippedBrokenVideos = (await env.DB.prepare("SELECT COUNT(*) AS n FROM song_stats WHERE fail_streak >= ?").bind(MAX_FAIL_STREAK).first()).n;
  counts.played = (await env.DB.prepare("SELECT COUNT(*) AS n FROM song_stats WHERE plays > 0").first()).n;
  return json({ counts });
}
