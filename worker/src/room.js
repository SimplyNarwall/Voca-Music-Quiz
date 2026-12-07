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
      onClose: () => {
        const open = [...this.sockets.values()];
        this.sockets.clear();
        this.game = null;
        for (const ws of open) { try { ws.close(1000, "room closed"); } catch { /* already closed */ } }
      },
    });
  }
}

// Pools: easy / medium / hard = the top 100 / 500 / 1500 originals by VocaDB rating;
// random = the random sample that scripts/bank.mjs --random adds to.
export const POOL_RANK = { easy: 100, medium: 500, hard: 1500 };

// The WHERE clause for a pool plus the lobby filters, shared with the bank status count.
export function bankFilter(pool, filters = {}) {
  const where = [];
  const args = [];
  if (pool === "random") where.push("sample = 1");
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

// One random banked song, skipping the most recent 70 this room played (D1 allows 100 parameters).
async function loadSong(env, pool, exclude, filters) {
  const { where, args } = bankFilter(pool, filters);
  const ids = exclude.slice(-70);
  if (ids.length) { where.push(`song_id NOT IN (${ids.map(() => "?").join(",")})`); args.push(...ids); }
  const row = await env.DB.prepare(`SELECT data FROM bank WHERE ${where.join(" AND ")} ORDER BY RANDOM() LIMIT 1`)
    .bind(...args).first();
  return row ? JSON.parse(row.data) : null;
}
