// One room = one Durable Object, named by its 4-letter code. Ported from Mangadle.
// The game rules live in game.js; this file only connects them to WebSockets, timers and D1.

import { RoomGame } from "./game.js";

export class Room {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.game = null;
    this.sockets = new Map();   // connection id -> WebSocket
    this.nextConn = 1;
  }

  async fetch(request) {
    const url = new URL(request.url);
    const code = url.searchParams.get("code") || "";

    if (url.pathname.endsWith("/info")) {
      const players = this.game && !this.game.closed ? [...this.game.players.values()].filter((p) => p.connected).length : 0;
      return Response.json({ active: players > 0, players, phase: this.game?.phase || null });
    }

    if (request.headers.get("Upgrade") !== "websocket") {
      return new Response("expected a WebSocket", { status: 426 });
    }
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    server.accept();

    if (!this.game || this.game.closed) this.game = this.makeGame(code);
    const id = this.nextConn++;
    this.sockets.set(id, server);
    this.game.connect(id);

    server.addEventListener("message", (e) => {
      try { this.game?.message(id, e.data); } catch (err) { console.error("message failed", err); }
    });
    const gone = () => {
      if (this.sockets.delete(id)) {
        try { this.game?.disconnect(id); } catch (err) { console.error("disconnect failed", err); }
      }
    };
    server.addEventListener("close", gone);
    server.addEventListener("error", gone);
    return new Response(null, { status: 101, webSocket: client });
  }

  makeGame(code) {
    return new RoomGame(code, {
      send: (id, msg) => {
        const ws = this.sockets.get(id);
        if (!ws) return;
        try { ws.send(JSON.stringify(msg)); } catch { /* socket already closing */ }
      },
      now: () => Date.now(),
      setTimer: (fn, ms) => setTimeout(() => {
        try { fn(); } catch (err) { console.error("timer failed", err); }
      }, ms),
      clearTimer: (handle) => clearTimeout(handle),
      loadSong: (pool, exclude, filters) => loadSong(this.env, pool, exclude, filters),
      recordResult: (songId, { tries, solves }) => saveStat(this.env,
        `INSERT INTO song_stats (song_id, plays, tries, solves, fail_streak) VALUES (?, 1, ?, ?, 0)
         ON CONFLICT (song_id) DO UPDATE SET plays = plays + 1, tries = tries + excluded.tries, solves = solves + excluded.solves, fail_streak = 0`,
        songId, tries, solves),
      recordFailure: (songId) => saveStat(this.env,
        `INSERT INTO song_stats (song_id, fail_streak) VALUES (?, 1)
         ON CONFLICT (song_id) DO UPDATE SET fail_streak = fail_streak + 1`, songId),
      onClose: () => {
        const open = [...this.sockets.values()];
        this.sockets.clear();
        this.game = null;
        for (const ws of open) { try { ws.close(1000, "room closed"); } catch { /* already closed */ } }
      },
    });
  }
}

// Pools: easy / medium / hard = the top 100 / 500 / 1500 originals by total views (YouTube + NicoNico);
// random = the random sample that scripts/bank.mjs --random adds to.
export const POOL_RANK = { easy: 100, medium: 500, hard: 1500 };

// The WHERE clause for a pool plus the lobby filters, shared with the bank status count.
export function bankFilter(pool, filters = {}) {
  const where = [];
  const args = [];
  if (pool === "random") where.push("sample = 1");
  else if (pool === "fav") {
    // Songs by any of the lobby's favorite producers (the song's producers are a JSON list in data).
    const names = (filters?.favProducers || []).slice(0, 20);
    if (!names.length) where.push("0");
    else {
      where.push(`EXISTS (SELECT 1 FROM json_each(bank.data, '$.producers') WHERE json_each.value IN (${names.map(() => "?").join(",")}))`);
      args.push(...names);
    }
  }
  else if (pool === "range") {
    // A custom slice of the ranked songs, e.g. VocaDB's #200 to #800.
    where.push("rank IS NOT NULL AND rank BETWEEN ? AND ?");
    args.push(Number(filters?.rankFrom) || 1, Number(filters?.rankTo) || POOL_RANK.hard);
  }
  else { where.push("rank IS NOT NULL AND rank <= ?"); args.push(POOL_RANK[pool] || POOL_RANK.medium); }
  const f = filters || {};
  if (f.yearFrom) { where.push("year >= ?"); args.push(f.yearFrom); }
  if (f.yearTo) { where.push("year <= ?"); args.push(f.yearTo); }
  if (f.minScore) { where.push("score >= ?"); args.push(f.minScore); }
  if (f.maxScore) { where.push("score <= ?"); args.push(f.maxScore); }
  const voc = (f.vocalists || []).slice(0, 20);
  if (voc.length) {
    // vocalists is stored as "|Hatsune Miku V4X|Kasane Teto|", so "Hatsune Miku" matches any Miku voicebank.
    where.push(`(${voc.map(() => "vocalists LIKE ?").join(" OR ")})`);
    args.push(...voc.map((v) => `%|${v.replace(/[%_|]/g, "")}%`));
  }
  return { where, args };
}

// Songs whose clip failed for everyone this many times in a row are skipped until a bank update fixes them.
export const MAX_FAIL_STREAK = 3;

// One random banked song, skipping the most recent 70 this room played (D1 allows 100 parameters)
// and songs whose videos keep failing. Comes with its all-time solve stats.
async function loadSong(env, pool, exclude, filters) {
  const { where, args } = bankFilter(pool, filters);
  const ids = exclude.slice(-70);
  if (ids.length) { where.push(`bank.song_id NOT IN (${ids.map(() => "?").join(",")})`); args.push(...ids); }
  where.push(`COALESCE(st.fail_streak, 0) < ${MAX_FAIL_STREAK}`);
  const row = await env.DB.prepare(`SELECT bank.data, bank.rank, st.plays, st.tries, st.solves FROM bank
      LEFT JOIN song_stats st ON st.song_id = bank.song_id WHERE ${where.join(" AND ")} ORDER BY RANDOM() LIMIT 1`)
    .bind(...args).first();
  if (!row) return null;
  return { ...JSON.parse(row.data), rank: row.rank ?? null, stats: { plays: row.plays || 0, tries: row.tries || 0, solves: row.solves || 0 } };
}

// Stats are best-effort: a failed write never stops the game.
function saveStat(env, sql, ...args) {
  env.DB.prepare(sql).bind(...args).run().catch((err) => console.error("stats write failed", err.message));
}
