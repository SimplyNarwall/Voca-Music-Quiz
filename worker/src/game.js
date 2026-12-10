// Voca Music Quiz: the rules of one room, with no Cloudflare-specific code.
// Ported from Mangadle's battle royale (worker/src/game.js there) and extended for songs.
//
// The Durable Object in room.js (and test/fake-io.mjs) gives a RoomGame:
//   send(connId, message)                 deliver one message to one connection
//   loadSong(pool, excludeIds, filters)   a promise of one banked song from that pool that passes
//                                         the filters (see bankFilter in room.js), or null
//   now(), setTimer(fn, ms), clearTimer(handle), onClose()
// and calls connect / disconnect / message as players come and go.
// Browsers only see public state. The title, producer and so on are sent when the round ends;
// the clip's video id is sent at round start (it has to be, to play it), so a determined
// player could look it up. That's fine for a game among friends.
//
// A round goes: loading (everyone's player buffers the clip, paused) -> round (clip plays,
// hints appear on a shared timer, points fall) -> break (answer shown) -> next round.

export const MODES = ["royale", "ladder", "speed"];
export const POOLS = ["easy", "medium", "hard", "random"];
export const SOURCES = ["nico", "yt"];

export const DEFAULT_SETTINGS = {
  mode: "royale",           // royale = miss a song, lose a life (AMQ style); ladder = highest total after `rounds` rounds;
                            // speed = every few songs the lowest scorer loses a life (Mangadle's royale)
  rounds: 15,               // ladder only
  odds: { easy: 30, medium: 50, hard: 20, random: 0 },
  // Song filters, like AMQ's lobby sliders. Applied on top of the pools. 0 = no limit.
  poolMode: "pools",        // "pools" = the easy/medium/hard/random mix below; "range" = VocaDB rank rankFrom..rankTo
  filters: { yearFrom: 0, yearTo: 0, minScore: 0, maxScore: 0, vocalists: [], rankFrom: 1, rankTo: 1500, favProducers: [],
             banSongs: [], banProducers: [] },   // the ban list: these songs, and every song by these producers, never play
  // Favorite producers (filters.favProducers) each get their own share of songs, in %: { "PinocchioP": 10 }.
  // Those songs come from the artist at any rank; the rest come from the pools/range, minus those artists' songs.
  favShares: {},
  source: "nico",           // which upload to try first; the other is the backup
  startMin: 10,             // the clip starts somewhere between these points of the song, in %
  startMax: 60,
  blur: true,               // the video stays hidden, then appears blurred at blurFrom % of the snippet and sharpens
  blurFrom: 50,
  popHint: true,            // show the song's popularity numbers (rank, views, favorites, likes, score) from the start of each song
  comments: "on",           // NicoNico viewer comments: "on" (whenever the video shows) or "off"
  roundSeconds: 30,         // the snippet length: how long the clip plays and you can guess
  maxPoints: 1000,
  minPoints: 100,
  hintStep: 100,            // each hint shown takes this much off a correct answer
  orderStep: 50,            // each earlier correct guess this round takes this much off
  videoStep: 100,           // taken off once the blurred video appears (if the video hint is on)
  wrongStep: 150,           // each of your wrong guesses this song makes your right answer worth this much less (to 0)
  guessLimit: 0,            // 0 = unlimited
  lockoutSeconds: 1,
  roundsPerElimination: 3,  // speed only
  lives: 3,                 // royale only
  speedLives: 1,            // speed only
  breakSeconds: 12,
  maxPlayers: 12,
};

const LIMITS = {
  rounds: [3, 50], blurFrom: [0, 95], startMin: [0, 95], startMax: [0, 95], roundSeconds: [10, 120], maxPoints: [100, 5000], minPoints: [0, 5000],
  hintStep: [0, 1000], orderStep: [0, 1000], wrongStep: [0, 1000], videoStep: [0, 1000], guessLimit: [0, 20], lockoutSeconds: [0, 10],
  roundsPerElimination: [1, 10], lives: [1, 10], speedLives: [1, 5], breakSeconds: [5, 60], maxPlayers: [2, 12],
};

// Hints that appear at these fractions of the round, each taking hintStep off a correct answer.
// Only the release date: producer and singer hints were dropped because the dropdown searches producers,
// which made them give the answer away. The blurred video sharpening is the other "hint" (client side).
export const HINTS = [
  { key: "released", at: 0.4 },
];
const START_DELAY_MS = 1200;        // after everyone has loaded, play starts this much later on every screen
const LOAD_TIMEOUT_MS = 10_000;     // don't wait longer than this for slow players
const MAX_FAVS = 20, MAX_BAN_PRODUCERS = 50, MAX_BAN_SONGS = 500;
const DEFAULT_FAV_SHARE = 10;       // % of songs a newly picked favorite producer gets
const MAX_SWAPS = 3;                // if nobody can play a clip, try this many other songs
const HOST_GRACE_MS = 15_000;
const LOBBY_GHOST_MS = 30_000;
const DISCONNECT_NOTICE_MS = 3_000;
// true = make everyone switch to the upload most players loaded (fairer, but slower to start). Off: each player
// plays the first upload that works for them, NicoNico first.
const SHARE_UPLOAD = false;   // wait this long before saying someone disconnected
const EMPTY_CLOSE_MS = 60_000;
const DOUBLE_ELIMINATION_AT = 6;
const CHAT_KEEP = 80;
const OVER_TO_LOBBY_MS = 20_000;

const clean = (s, n) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, n);

export class RoomGame {
  constructor(code, io, random = Math.random) {
    this.code = code;
    this.io = io;
    this.random = random;
    this.settings = structuredClone(DEFAULT_SETTINGS);
    this.players = new Map();
    this.conns = new Map();
    this.hostId = null;
    this.phase = "lobby";           // lobby | loading | round | break | paused | over
    this.round = null;
    this.roundNumber = 0;
    this.roundsSinceElimination = 0;
    this.used = new Set();
    this.resetSlots();
    this.next = null;            // the song everyone buffers during the break
    this.gameNumber = 0;         // bumped when a game ends, so a song lookup still in flight is dropped
    this.nextToken = 0;
    this.chat = [];
    this.lastEliminated = [];
    this.timers = {};
    this.joinOrder = 0;
    this.closed = false;
    this.pausedFrom = null;
    this.loadingSong = false;
  }

  // ------------------------------------------------------------ connections --
  connect(connId) { this.conns.set(connId, null); }

  disconnect(connId) {
    const pid = this.conns.get(connId);
    this.conns.delete(connId);
    const p = pid && this.players.get(pid);
    if (!p) return;
    if ([...this.conns.values()].includes(pid)) return;
    p.connected = false;
    p.leftAt = this.io.now();
    // Announce it after a moment, so a quick page reload doesn't flood the chat.
    this.timer(`dc:${pid}`, DISCONNECT_NOTICE_MS, () => {
      if (!p.connected && this.players.has(pid)) { p.dcAnnounced = true; this.system(`${p.name} disconnected`, "away"); }
    });
    if (this.phase === "lobby") {
      this.timer(`ghost:${pid}`, LOBBY_GHOST_MS, () => {
        if (!p.connected && this.phase === "lobby") {
          this.system(`${p.name} left`, "away");
          this.players.delete(pid);
          if (this.hostId === pid) this.pickHost();
          this.broadcast();
        }
      });
    }
    if (pid === this.hostId) {
      this.timer("host", HOST_GRACE_MS, () => {
        const host = this.players.get(this.hostId);
        if (!host || !host.connected) { this.pickHost(); this.broadcast(); }
      });
    }
    this.checkPause();
    this.checkLoaded();
    this.checkRoundOver();
    this.broadcast();
  }

  message(connId, raw) {
    let msg;
    try { msg = typeof raw === "string" ? JSON.parse(raw) : raw; } catch { return; }
    if (!msg || typeof msg !== "object") return;
    if (msg.t === "join") return this.join(connId, msg);
    const pid = this.conns.get(connId);
    const p = pid && this.players.get(pid);
    if (!p) return this.io.send(connId, { t: "error", error: "join first" });
    switch (msg.t) {
      case "chat": return this.onChat(p, msg);
      case "guess": return this.onGuess(p, msg);
      case "loaded": return this.onLoaded(p, msg);
      case "preloaded": return this.onPreloaded(p, msg);
      case "skip": return this.onSkip(p);
      case "settings": return this.onSettings(p, msg);
      case "start": return this.onStart(p);
      case "lobby": return this.onBackToLobby(p);
      case "ban": return this.onBan(p, msg);
      case "ping": return this.io.send(connId, { t: "pong", now: this.io.now() });
    }
  }

  join(connId, msg) {
    const pid = clean(msg.playerId, 64);
    const name = clean(msg.name, 20) || "Player";
    if (!pid) return this.io.send(connId, { t: "error", error: "missing player id" });
    let p = this.players.get(pid);
    if (!p) {
      const seats = [...this.players.values()].filter((x) => x.role === "player").length;
      const midGame = this.phase !== "lobby";
      if (!midGame && seats >= this.settings.maxPlayers) {
        return this.io.send(connId, { t: "error", error: "room is full" });
      }
      p = {
        id: pid, name, order: this.joinOrder++, connected: true, leftAt: null,
        role: midGame ? "spectator" : "player",
        alive: !midGame, lives: this.startLives(), stage: 0, total: 0, place: null, r: null,
        correctCount: 0, outRound: null, ready: false,
      };
      this.players.set(pid, p);
      this.system(midGame ? `${name} joined as a spectator` : `${name} joined`, "back");
    } else {
      p.name = name;
      if (p.dcAnnounced) this.system(`${name} reconnected`, "back");
    }
    p.dcAnnounced = false;
    this.clearTimer(`dc:${pid}`);
    const wasPaused = this.phase === "paused";
    p.connected = true;
    p.leftAt = null;
    this.clearTimer(`ghost:${pid}`);
    this.conns.set(connId, pid);
    if (!this.hostId || !this.players.has(this.hostId)) this.hostId = pid;
    if (this.phase === "paused" && p.role === "player" && p.alive) {
      const host = this.players.get(this.hostId);
      if (!host || !host.connected) this.hostId = pid;
      this.resume();
    }
    if (pid === this.hostId) this.clearTimer("host");
    this.io.send(connId, { t: "welcome", playerId: pid, code: this.code, chat: this.chat });
    if (!wasPaused) this.broadcast();
  }

  pickHost() {
    const rank = (p) => (p.role === "player" && p.alive ? 0 : p.role === "player" ? 1 : 2);
    const best = [...this.players.values()].filter((p) => p.connected)
      .sort((a, b) => rank(a) - rank(b) || a.order - b.order)[0];
    if (best && best.id !== this.hostId) {
      this.hostId = best.id;
      this.system(`${best.name} is now the host`);
    } else if (!best) {
      this.hostId = null;
    }
  }

  living() { return [...this.players.values()].filter((p) => p.role === "player" && p.alive); }
  livingConnected() { return this.living().filter((p) => p.connected); }

  // ---------------------------------------------------------------- lobby --
  onSettings(p, msg) {
    if (p.id !== this.hostId || this.phase !== "lobby") return;
    const s = msg.settings || {};
    const next = structuredClone(this.settings);
    for (const [k, [lo, hi]] of Object.entries(LIMITS)) {
      if (s[k] !== undefined && s[k] !== null && s[k] !== "" && Number.isFinite(Number(s[k]))) {
        next[k] = Math.round(Math.min(hi, Math.max(lo, Number(s[k]))));
      }
    }
    if (next.minPoints > next.maxPoints) next.minPoints = next.maxPoints;
    if (next.startMin > next.startMax) [next.startMin, next.startMax] = [next.startMax, next.startMin];
    if (MODES.includes(s.mode)) next.mode = s.mode;
    if (["pools", "range"].includes(s.poolMode)) next.poolMode = s.poolMode;
    if (SOURCES.includes(s.source)) next.source = s.source;
    if (typeof s.blur === "boolean") next.blur = s.blur;
    if (typeof s.popHint === "boolean") next.popHint = s.popHint;
    if (["on", "off"].includes(s.comments)) next.comments = s.comments;
    if (s.filters && typeof s.filters === "object") {
      const f = s.filters, nf = { ...next.filters };
      const num = (v, lo, hi) => Math.round(Math.min(hi, Math.max(lo, Number(v) || 0)));
      if (f.yearFrom !== undefined) nf.yearFrom = num(f.yearFrom, 0, 2100);
      if (f.yearTo !== undefined) nf.yearTo = num(f.yearTo, 0, 2100);
      if (f.minScore !== undefined) nf.minScore = num(f.minScore, 0, 1e6);
      if (f.maxScore !== undefined) nf.maxScore = num(f.maxScore, 0, 1e6);
      if (f.rankFrom !== undefined) nf.rankFrom = num(f.rankFrom, 1, 1500) || 1;
      if (f.rankTo !== undefined) nf.rankTo = num(f.rankTo, 1, 1500) || 1500;
      if (nf.rankFrom > nf.rankTo) [nf.rankFrom, nf.rankTo] = [nf.rankTo, nf.rankFrom];
      if (Array.isArray(f.vocalists)) nf.vocalists = [...new Set(f.vocalists.map((v) => clean(v, 40)).filter(Boolean))].slice(0, 20);
      if (Array.isArray(f.favProducers)) nf.favProducers = [...new Set(f.favProducers.map((v) => clean(v, 60)).filter(Boolean))].slice(0, MAX_FAVS);
      if (Array.isArray(f.banProducers)) nf.banProducers = [...new Set(f.banProducers.map((v) => clean(v, 60)).filter(Boolean))].slice(0, MAX_BAN_PRODUCERS);
      if (Array.isArray(f.banSongs)) nf.banSongs = [...new Set(f.banSongs.map(Number).filter((v) => Number.isInteger(v) && v > 0))].slice(0, MAX_BAN_SONGS);
      next.filters = nf;
    }
    // Every favorite has a share (new ones start at DEFAULT_FAV_SHARE %); producers no longer picked lose theirs.
    const shares = {};
    const asked = s.favShares && typeof s.favShares === "object" ? s.favShares : {};
    for (const name of next.filters.favProducers) {
      const v = asked[name] ?? next.favShares?.[name] ?? DEFAULT_FAV_SHARE;
      shares[name] = Math.round(Math.min(100, Math.max(0, Number(v) || 0)));
    }
    next.favShares = shares;
    if (s.odds) {
      const o = {};
      for (const k of POOLS) o[k] = Math.max(0, Math.min(100, Math.round(Number(s.odds[k]) || 0)));
      if (POOLS.some((k) => o[k] > 0)) next.odds = o;
    }
    this.settings = next;
    this.resetSlots();
    for (const q of this.players.values()) q.lives = this.startLives();
    this.broadcast();
  }

  // One player is enough for the ladder (practice); the royales need two.
  minPlayers() { return this.settings.mode === "ladder" ? 1 : 2; }
  startLives() { return this.settings.mode === "speed" ? this.settings.speedLives : this.settings.lives; }

  onStart(p) {
    if (p.id !== this.hostId || this.phase !== "lobby") return;
    const seated = [...this.players.values()].filter((x) => x.role === "player" && x.connected);
    if (seated.length < this.minPlayers()) {
      return this.io.send(this.connOf(p.id), { t: "error", error: `need at least ${this.minPlayers()} players` });
    }
    this.resetPlayers();
    this.resetSlots();
    this.roundNumber = 0;
    this.roundsSinceElimination = 0;
    this.lastEliminated = [];
    this.system("The game has started. Good luck!");
    this.startRound();
  }

  resetPlayers() {
    for (const [id, q] of this.players) {
      if (!q.connected) { this.players.delete(id); continue; }
      Object.assign(q, { role: "player", alive: true, lives: this.startLives(), stage: 0, total: 0, place: null, r: null, correctCount: 0, outRound: null, ready: false });
    }
  }

  // The host can ban the song just revealed (or any song id) at any time, not only in the lobby.
  onBan(p, msg) {
    if (p.id !== this.hostId) return;
    const id = Number(msg.songId);
    const list = this.settings.filters.banSongs || [];
    if (!Number.isInteger(id) || id <= 0 || list.includes(id) || list.length >= MAX_BAN_SONGS) return;
    this.settings.filters.banSongs = [...list, id];
    const song = this.round?.song?.id === id ? this.round.song : null;
    this.system(`${p.name} (host) put ${song ? `"${song.title}"` : "a song"} on the ban list`);
    this.broadcast();
  }

  // The host can end a game any time and take everyone back to the lobby.
  onBackToLobby(p) {
    if (p.id !== this.hostId || this.phase === "lobby") return;
    if (this.phase !== "over") this.system(`${p.name} (host) ended the game`);
    this.backToLobby(true);
  }

  backToLobby(force = false) {
    if (this.phase !== "over" && !force) return;
    this.clearTimer("toLobby");
    this.clearRoundTimers();
    this.pausedFrom = null;
    this.gameNumber++;
    this.phase = "lobby";
    this.round = null;
    this.next = null;
    this.nextToken++;
    this.resetPlayers();
    if (!this.players.size) this.closeSoon();
    this.broadcast();
  }

  // --------------------------------------------------------------- rounds --
  // Favorite producers with a share above 0, as [name, share %]. Shares adding up to more than 100 are scaled down.
  favSlots() {
    const s = this.settings;
    const list = (s.filters.favProducers || []).map((n) => [n, Number(s.favShares?.[n]) || 0]).filter(([, v]) => v > 0);
    const total = list.reduce((a, [, v]) => a + v, 0);
    return total > 100 ? list.map(([n, v]) => [n, (v * 100) / total]) : list;
  }

  resetSlots() { this.slotBag = []; this.slotCredit = new Map(); this.retrySlot = undefined; }

  // Whose song comes next: a favorite producer's name, or null for the pools/range. Drawn from a shuffled bag
  // (one game's worth of songs in a ladder, else 20) holding each favorite's exact share, so a 20-song game at
  // 10 % PinocchioP has exactly 2 of their songs. Fractions carry over to the next bag.
  nextSlot() {
    if (this.retrySlot !== undefined) { const x = this.retrySlot; this.retrySlot = undefined; return x; }
    if (!this.slotBag?.length) {
      const size = this.settings.mode === "ladder" ? Math.max(10, this.settings.rounds) : 20;
      this.slotCredit ??= new Map();
      const bag = [];
      for (const [name, share] of this.favSlots()) {
        const credit = (this.slotCredit.get(name) || 0) + (size * share) / 100;
        const n = Math.min(size - bag.length, Math.floor(credit + 1e-9));
        this.slotCredit.set(name, credit - n);
        for (let k = 0; k < n; k++) bag.push(name);
      }
      while (bag.length < size) bag.push(null);
      for (let k = bag.length - 1; k > 0; k--) { const j = Math.floor(this.random() * (k + 1)); [bag[k], bag[j]] = [bag[j], bag[k]]; }
      this.slotBag = bag;
    }
    return this.slotBag.pop();
  }

  // One unplayed song: from a favorite producer when it's their turn, else from the pool mix (falling back to other
  // pools). Pool songs never include the favorites' songs, so each favorite shows up exactly as often as its share.
  async pickSong() {
    const s = this.settings;
    const slot = this.nextSlot();
    const favs = this.favSlots().map(([n]) => n);
    const pool = this.pickPool();
    // A rank range is exact: no falling back to other pools.
    const pools = pool === "range" ? ["range"] : [pool, ...["medium", "easy", "hard", "random"].filter((x) => x !== pool)];
    const poolFilters = { ...s.filters, avoidProducers: favs };
    const tries = slot ? [["fav", { ...s.filters, favProducers: [slot] }]] : pools.map((x) => [x, poolFilters]);
    // Last resort when nothing at all matches: any favorite's or pool song, so the game still runs.
    const fallback = slot ? pools.map((x) => [x, poolFilters]) : favs.length ? [["fav", { ...s.filters, favProducers: favs }]] : [];
    // Everything that matches has been played: start over, but keep the most recent half off-limits so
    // repeats come back least-recently-played first and never twice in a row.
    const recent = () => { const n = Math.floor(this.used.size / 2); return n ? [...this.used].slice(-n) : []; };
    for (const list of [tries, fallback]) {
      for (const attempt of [[...this.used], null]) {
        const exclude = attempt ?? recent();
        for (const [x, filters] of list) {
          const song = await this.io.loadSong(x, exclude, filters);
          if (song) {
            if (attempt === null) this.used = new Set(exclude);
            this.used.delete(song.id); this.used.add(song.id);   // newest last
            return { song, pool: x, slot: list === tries ? slot : null };
          }
        }
      }
    }
    return null;
  }

  async startRound(swaps = 0) {
    if (this.loadingSong) return;
    this.clearRoundTimers();
    // Normally the next song was picked during the break and everyone has already buffered it.
    const next = swaps === 0 ? this.next : null;
    this.next = null;
    if (next) return this.prepareRound(next.song, next.pool, next.swaps, next, next.slot);
    this.loadingSong = true;
    const game = this.gameNumber;
    try {
      const picked = await this.pickSong();
      if (this.closed || game !== this.gameNumber) return;   // closed, or the host ended the game meanwhile
      if (this.phase === "paused") { this.pausedFrom = "break"; return; }
      if (!picked) {
        this.phase = "lobby";
        this.system("No songs in the bank match these settings (check the filters), so the game can't start.");
        return this.broadcast();
      }
      this.prepareRound(picked.song, picked.pool, swaps, undefined, picked.slot);
    } finally {
      this.loadingSong = false;
    }
  }

  // Where the clip starts (between startMin% and startMax%, leaving room for the whole snippet) and which uploads to try.
  clipFor(song) {
    const len = Math.max(30, Number(song.lengthSeconds) || 180);
    const { startMin, startMax, roundSeconds } = this.settings;
    const pct = (startMin + this.random() * (startMax - startMin)) / 100;
    const offset = Math.max(0, Math.min(Math.floor(len * pct), Math.floor(len - roundSeconds - 2)));
    return { media: mediaOrder(song, this.settings.source), offset };
  }

  // During the break: pick the next song and have everyone buffer it in a hidden player, so the next round
  // starts at once. If it won't play for anyone (NicoNico and YouTube both fail), pick another one.
  async prepareNext(swaps = 0) {
    const token = ++this.nextToken;
    this.next = null;
    const picked = await this.pickSong();
    if (token !== this.nextToken || this.phase !== "break" || !picked) return;
    this.next = { ...picked, ...this.clipFor(picked.song), key: token, swaps, results: new Map() };
    this.broadcast();
  }

  onPreloaded(p, msg) {
    const n = this.next;
    if (this.phase !== "break" || !n || msg.key !== n.key) return;
    // A tab in the background often can't start NicoNico, so its results don't count as votes or failures.
    n.results.set(p.id, { idx: msg.ok === false ? -1 : mediaIndex(msg.idx), hidden: !!msg.hidden });
    const waiting = [...this.players.values()].filter((q) => q.connected && (q.role === "player" || q.role === "spectator") && !n.results.has(q.id));
    if (!waiting.length && !trusted([...n.results.values()]).some((x) => x.idx >= 0) && n.swaps < MAX_SWAPS) {
      this.system("The next clip wouldn't play for anyone, so I picked another song.");
      this.io.recordFailure?.(n.song.id);
      this.retrySlot = n.slot;   // the replacement takes the same turn (a favorite's, or the pools')
      this.prepareNext(n.swaps + 1);
    }
  }

  // Loading phase: everyone buffers the clip (paused, muted) and says when they're ready.
  prepareRound(song, pool, swaps = 0, clip = this.clipFor(song), slot = null) {
    const { media, offset } = clip;
    // Everyone plays the same upload (NicoNico and YouTube copies can differ in length and intro).
    const useIdx = null;   // each player plays the first upload that works for them (see SHARE_UPLOAD)
    this.round = {
      number: this.roundNumber + 1, pool, slot, song, media, offset, swaps, useIdx,
      hints: HINTS.filter((h) => hintValue(song, h.key) !== null).map((h) => h.key),
      revealed: [],
      startedAt: null, endsAt: null,
    };
    for (const q of this.players.values()) {
      q.r = { loaded: false, mediaOk: false, correct: false, points: 0, guesses: 0, wrong: [], lockedUntil: 0, skip: false, fun: false, last: null };
      q.ready = false;
    }
    this.phase = "loading";
    this.round.loadUntil = this.io.now() + LOAD_TIMEOUT_MS;
    this.timer("loadTimeout", LOAD_TIMEOUT_MS, () => this.beginRound(true));
    this.broadcast();
  }

  onLoaded(p, msg) {
    if (this.phase !== "loading" || !p.r) return;
    const r = this.round;
    const idx = msg.ok === false ? -1 : mediaIndex(msg.idx);
    // An older load from before the room agreed on an upload. (After switching, a player who can't play the agreed
    // upload falls back to another one and says so with `forced`.)
    if (idx >= 0 && r.useIdx != null && idx !== r.useIdx && !msg.forced) return;
    p.r.loaded = true;
    p.r.mediaOk = idx >= 0;
    p.r.idx = idx;
    p.r.hidden = !!msg.hidden;
    this.checkLoaded();
    if (this.phase === "loading") this.broadcast();
  }

  checkLoaded() {
    if (this.phase !== "loading") return;
    const active = [...this.players.values()].filter((p) => p.connected && p.r && (p.role === "player" || p.role === "spectator"));
    if (active.some((p) => !p.r.loaded)) return;
    // Players ended up on different uploads (say NicoNico for one, YouTube for another): everyone switches to the
    // one most players have (ties go to the earlier one, so NicoNico). Done once per round.
    const r = this.round;
    const used = trusted(active.map((p) => p.r)).filter((x) => x.mediaOk).map((x) => x.idx);
    const all = active.filter((p) => p.r.mediaOk).map((p) => p.r.idx);
    if (SHARE_UPLOAD && r.useIdx == null && used.length && new Set(all).size > 1) {
      r.useIdx = commonest(used);
      for (const p of active) if (p.r.mediaOk && p.r.idx !== r.useIdx) p.r.loaded = false;
      return this.broadcast();
    }
    this.beginRound(false);
  }

  beginRound(timedOut) {
    if (this.phase !== "loading") return;
    this.clearTimer("loadTimeout");
    const r = this.round;
    const reported = trusted([...this.players.values()].filter((p) => p.connected && p.r?.loaded), (p) => p.r.hidden);
    // Nobody could play this clip (deleted, region-locked or embedding off everywhere): swap the song.
    if (reported.length && !reported.some((p) => p.r.mediaOk) && r.swaps < MAX_SWAPS) {
      this.system("That clip wouldn't play for anyone, so here's another song.");
      this.io.recordFailure?.(r.song.id);
      this.retrySlot = r.slot;
      this.startRound(r.swaps + 1);
      return;
    }
    if (timedOut) {
      const slow = [...this.players.values()].filter((p) => p.connected && p.r && !p.r.loaded).map((p) => p.name);
      if (slow.length) this.system(`Starting without waiting for ${slow.join(", ")}`);
    }
    this.roundNumber = r.number;
    const now = this.io.now();
    r.startedAt = now + START_DELAY_MS;
    r.endsAt = r.startedAt + this.settings.roundSeconds * 1000;
    const ms = this.settings.roundSeconds * 1000;
    this.phase = "round";
    HINTS.filter((h) => r.hints.includes(h.key)).forEach((h) => {
      this.timer(`hint:${h.key}`, START_DELAY_MS + h.at * ms, () => { r.revealed.push(h.key); this.broadcast(); });
    });
    this.timer("roundEnd", START_DELAY_MS + ms, () => this.endRound("time"));
    this.broadcast();
  }

  pickPool() {
    if (this.settings.poolMode === "range") return "range";
    const o = this.settings.odds;
    const total = POOLS.reduce((a, k) => a + (o[k] || 0), 0);
    let x = this.random() * total;
    for (const k of POOLS) { if ((x -= o[k] || 0) < 0) return k; }
    return "medium";
  }

  // Worth more the sooner you get it; each hint shown and each player who got it first takes some off.
  // For a player, each of their wrong guesses this song takes wrongStep more off, down to 0 (guessing every song
  // by a producer you recognize shouldn't pay).
  pointsFor(p) {
    return Math.max(0, this.pointsNow() - (this.settings.wrongStep || 0) * (p.r?.wrong.length || 0));
  }

  pointsNow() {
    const { maxPoints, minPoints, roundSeconds, orderStep, hintStep } = this.settings;
    const r = this.round;
    const now = this.io.now();
    const left = Math.min(1, Math.max(0, r.endsAt - now) / (roundSeconds * 1000));
    const before = this.living().filter((p) => p.r && p.r.correct).length;
    const videoShown = this.settings.blur && 1 - left >= this.settings.blurFrom / 100;
    const base = minPoints + (maxPoints - minPoints) * left - (hintStep || 0) * r.revealed.length - (orderStep || 0) * before
      - (videoShown ? this.settings.videoStep || 0 : 0);
    return Math.max(minPoints, Math.round(base));
  }

  onGuess(p, msg) {
    if (this.phase !== "round" || p.role !== "player" || !p.r) return;
    const r = p.r;
    const now = this.io.now();
    if (now < this.round.startedAt) return;
    if (r.correct || r.fun || now < r.lockedUntil) return;
    if (this.settings.guessLimit && r.guesses >= this.settings.guessLimit) return;
    const id = Number(msg.id);
    if (!Number.isInteger(id)) return;
    r.guesses += 1;
    const name = clean(msg.name, 120) || "a wrong song";
    r.last = name;
    if (id === this.round.song.id) {
      if (p.alive) {
        r.points = this.pointsFor(p);
        r.correct = true;
        p.correctCount += 1;
        p.stage += r.points;
        p.total += r.points;
        this.system(`${p.name} got it! (+${r.points})`, "correct");
      } else {
        r.fun = true;
        this.system(`${p.name} (out) got it too`, "correct");
      }
    } else {
      r.wrong.push(name);
      r.lockedUntil = now + this.settings.lockoutSeconds * 1000;
      this.system(`${p.name} guessed ${name}`, "wrong");
    }
    if (!this.checkRoundOver()) this.broadcast();
  }

  onSkip(p) {
    if (this.phase === "break") return this.onReady(p);
    if (this.phase !== "round" || !this.stillGuessing(p)) return;
    p.r.skip = !p.r.skip;
    if (p.r.skip) this.system(`${p.name} voted to skip`);
    if (!this.checkRoundOver()) this.broadcast();
  }

  onReady(p) {
    if (!(p.role === "player" && p.alive && p.connected)) return;
    p.ready = !p.ready;
    const living = this.livingConnected();
    if (living.length && living.every((q) => q.ready)) {
      this.clearTimer("break");
      this.startRound();
      return;
    }
    this.broadcast();
  }

  stillGuessing(p) {
    return p.role === "player" && p.alive && p.connected && p.r && !p.r.correct
      && !(this.settings.guessLimit && p.r.guesses >= this.settings.guessLimit);
  }

  checkRoundOver() {
    if (this.phase !== "round") return false;
    const living = this.livingConnected();
    if (!living.length) return false;
    const guessing = living.filter((p) => this.stillGuessing(p));
    if (!guessing.length) { this.endRound("done"); return true; }
    if (guessing.every((p) => p.r.skip)) { this.endRound("skip"); return true; }
    return false;
  }

  endRound(why) {
    if (this.phase !== "round") return;
    this.clearRoundTimers();
    const r = this.round;
    if (why === "skip") this.system("Round skipped");
    // A line per reveal, so players can scroll back through the answers.
    const s = r.song || {};
    const by = s.producers?.length ? s.producers.join(", ") : s.artist;
    this.system(`Song ${r.number}: ${mainTitle(s) || "?"}${by ? ` by ${by}` : ""}`, "reveal");
    r.revealed = [...r.hints];
    r.endedBy = why;
    for (const q of this.players.values()) q.ready = false;
    this.lastEliminated = [];
    this.recordStats(r);
    let over = false;
    if (this.settings.mode === "royale" || this.settings.mode === "speed") {
      if (this.settings.mode === "royale") this.missLosesLife();
      else {
        this.roundsSinceElimination += 1;
        if (this.roundsSinceElimination >= this.settings.roundsPerElimination) {
          this.roundsSinceElimination = 0;
          this.eliminate();
        }
      }
      const alive = this.living();
      if (alive.length <= 1) {
        if (alive[0]) { alive[0].place = 1; this.system(`${alive[0].name} wins!`); }
        else {
          // The last players were knocked out together: they share first place.
          const tied = [...this.players.values()].filter((p) => p.place === 1).map((p) => p.name);
          if (tied.length) this.system(`Draw! ${tied.join(" and ")} went out together`);
        }
        over = true;
      }
    } else if (r.number >= this.settings.rounds) {
      this.placeByTotal();
      over = true;
    }
    if (over) {
      this.phase = "over";
      r.lobbyAt = this.io.now() + OVER_TO_LOBBY_MS;
      this.timer("toLobby", OVER_TO_LOBBY_MS, () => this.backToLobby());
      return this.broadcast();
    }
    this.phase = "break";
    r.nextAt = this.io.now() + this.settings.breakSeconds * 1000;
    this.timer("break", this.settings.breakSeconds * 1000, () => this.startRound());
    this.broadcast();
    this.prepareNext();
  }

  // Ladder: places by total, ties share a place.
  placeByTotal() {
    const ranked = this.living().sort((a, b) => b.total - a.total);
    ranked.forEach((p, k) => { p.place = k > 0 && ranked[k - 1].total === p.total ? ranked[k - 1].place : k + 1; });
    if (ranked[0]) this.system(`${ranked.filter((p) => p.place === 1).map((p) => p.name).join(" and ")} win${ranked.filter((p) => p.place === 1).length > 1 ? "" : "s"}!`);
  }

  // Royale: the lowest stage score loses a life (bottom 2 while 6+ are alive). Ties at the cutoff
  // all lose one, unless that's everyone, in which case nobody does.
  // The song's all-time solve rate: every player who heard it counts as a try, every right answer as a solve.
  // Saved by the room (io.recordResult); the answer screen shows the totals including this round.
  recordStats(r) {
    const heard = [...this.players.values()].filter((p) => p.role === "player" && p.connected && p.r?.loaded);
    const playable = heard.some((p) => p.r.mediaOk);
    const tries = playable ? heard.length : 0;
    const solves = playable ? heard.filter((p) => p.r.correct || p.r.fun).length : 0;
    const old = r.song.stats || { plays: 0, tries: 0, solves: 0 };
    r.stats = { plays: old.plays + (tries ? 1 : 0), tries: old.tries + tries, solves: old.solves + solves };
    if (tries) this.io.recordResult?.(r.song.id, { tries, solves });
  }

  // Battle royale (AMQ style): everyone still in who didn't get this song loses a life, even if nobody got it.
  // If that knocks out everyone left, it's a draw.
  missLosesLife() {
    const alive = this.living();
    const missed = alive.filter((p) => !p.r?.correct);
    if (!missed.length) return;
    if (missed.length === alive.length) this.system("Nobody got that one, so everyone loses a life");
    this.takeLives(alive, missed);
  }

  takeLives(alive, hit) {
    const out = [];
    for (const p of hit) {
      p.lives -= 1;
      if (p.lives <= 0) { p.alive = false; out.push(p); }
      else this.system(`${p.name} loses a life (${p.lives} left)`, "elim");
    }
    const place = alive.length - out.length + 1;
    for (const p of out) { p.place = place; p.outRound = this.roundNumber; this.system(`${p.name} is eliminated (#${place})`, "elim"); }
    this.lastEliminated = out.map((p) => p.id);
  }

  eliminate() {
    const alive = this.living();
    const n = alive.length >= DOUBLE_ELIMINATION_AT ? 2 : 1;
    const sorted = [...alive].sort((a, b) => a.stage - b.stage);
    const cutoff = sorted[Math.min(n, sorted.length) - 1].stage;
    const hit = alive.filter((p) => p.stage <= cutoff);
    if (hit.length === alive.length) {
      this.system("Everyone tied at the bottom, so nobody loses a life");
    } else this.takeLives(alive, hit);
    for (const p of alive) p.stage = 0;
  }

  // ------------------------------------------------------------ pausing --
  checkPause() {
    if (!["loading", "round", "break"].includes(this.phase)) {
      if (["lobby", "over"].includes(this.phase) && ![...this.players.values()].some((p) => p.connected)) this.closeSoon();
      return;
    }
    if (this.livingConnected().length) return;
    this.pausedFrom = this.phase;
    this.clearRoundTimers();
    this.clearTimer("loadTimeout");
    this.phase = "paused";
    this.system("Everyone still in the game has disconnected. Waiting 1 minute for someone to come back.");
    this.timer("close", EMPTY_CLOSE_MS, () => this.close());
  }

  closeSoon() {
    this.timer("close", EMPTY_CLOSE_MS, () => {
      if (![...this.players.values()].some((p) => p.connected)) this.close();
    });
  }

  resume() {
    this.clearTimer("close");
    const from = this.pausedFrom;
    this.pausedFrom = null;
    this.system("Welcome back! The game continues.");
    if ((from === "round" || from === "loading") && this.round) {
      // Replay the paused song from loading, undoing any points it gave out.
      for (const p of this.players.values()) {
        if (p.r && p.r.points) { p.stage -= p.r.points; p.total -= p.r.points; }
        if (p.r && p.r.correct) p.correctCount = Math.max(0, p.correctCount - 1);
      }
      this.prepareRound(this.round.song, this.round.pool, this.round.swaps, undefined, this.round.slot);
    } else {
      this.phase = "break";
      this.startRound();
    }
  }

  close() {
    this.closed = true;
    for (const connId of this.conns.keys()) this.io.send(connId, { t: "closed" });
    for (const k of Object.keys(this.timers)) this.clearTimer(k);
    this.io.onClose?.();
  }

  // ----------------------------------------------------------------- chat --
  onChat(p, msg) {
    const text = clean(msg.text, 200);
    if (!text) return;
    this.push({ kind: "chat", from: p.name, playerId: p.id, text, at: this.io.now() });
  }

  system(text, kind = "system") { this.push({ kind, text, at: this.io.now() }); }

  push(entry) {
    this.chat.push(entry);
    if (this.chat.length > CHAT_KEEP) this.chat.shift();
    for (const [connId, pid] of this.conns) if (pid) this.io.send(connId, { t: "chat", entry });
  }

  // --------------------------------------------------------------- state --
  publicState() {
    const r = this.round;
    const showAnswer = r && (this.phase === "break" || this.phase === "over");
    const inRound = this.phase === "round";
    const players = [...this.players.values()].sort((a, b) => a.order - b.order).map((p) => ({
      id: p.id, name: p.name, connected: p.connected, role: p.role, alive: p.alive, lives: p.lives,
      stage: p.stage, total: p.total, place: p.place, correctCount: p.correctCount, outRound: p.outRound ?? null,
      loaded: !!p.r?.loaded, correct: !!p.r?.correct, fun: !!p.r?.fun, points: p.r?.points || 0,
      wrong: p.r?.wrong || [], guesses: p.r?.guesses || 0, lockedUntil: p.r?.lockedUntil || 0,
      skip: !!p.r?.skip, ready: !!p.ready,
      // Everyone's last guess is shown on the answer screen, like answer bubbles.
      last: showAnswer ? p.r?.last || null : null,
    }));
    let round = null;
    if (r) {
      const s = r.song;
      const hints = {};
      for (const k of r.revealed) hints[k] = hintValue(s, k);
      round = {
        number: r.number, pool: r.pool, media: r.media, offset: r.offset, useIdx: r.useIdx ?? null,
        startedAt: r.startedAt, endsAt: r.endsAt, loadUntil: r.loadUntil || null, nextAt: r.nextAt || null,
        lobbyAt: this.phase === "over" ? r.lobbyAt || null : null,
        hintKeys: r.hints, hintAt: Object.fromEntries(HINTS.map((h) => [h.key, h.at])), revealed: r.revealed, hints,
        answer: showAnswer ? { ...answerOf(s), stats: r.stats || null } : null,
        // Popularity numbers are a free hint, visible from the start (no points lost): they don't name the song.
        popularity: this.settings.popHint ? popularityOf(s) : null,
        next: this.phase === "break" && this.next ? { key: this.next.key, media: this.next.media, offset: this.next.offset } : null,
        endedBy: showAnswer ? r.endedBy : null,
        pointsNow: inRound && this.io.now() >= r.startedAt ? this.pointsNow() : null,
      };
    }
    return {
      t: "state", code: this.code, phase: this.phase, hostId: this.hostId, settings: this.settings,
      now: this.io.now(), players, round,
      roundsUntilElimination: this.settings.roundsPerElimination - this.roundsSinceElimination,
      lastEliminated: this.lastEliminated,
    };
  }

  broadcast() {
    if (this.closed) return;
    const state = this.publicState();
    for (const [connId, pid] of this.conns) if (pid) this.io.send(connId, state);
  }

  connOf(pid) {
    for (const [c, p] of this.conns) if (p === pid) return c;
    return null;
  }

  // -------------------------------------------------------------- timers --
  timer(name, ms, fn) {
    this.clearTimer(name);
    this.timers[name] = this.io.setTimer(() => { delete this.timers[name]; fn(); }, ms);
  }

  clearTimer(name) {
    if (this.timers[name] !== undefined) { this.io.clearTimer(this.timers[name]); delete this.timers[name]; }
  }

  clearRoundTimers() {
    for (const k of Object.keys(this.timers)) {
      if (k.startsWith("hint:") || k === "roundEnd" || k === "break" || k === "loadTimeout") this.clearTimer(k);
    }
  }
}

// ------------------------------------------------------------------ helpers --
// Uploads to try, preferred service first. Each song has media.nico and media.yt id lists.
export function mediaOrder(song, source = "nico") {
  const nico = (song.media?.nico || []).map((id) => ({ svc: "nico", id }));
  const yt = (song.media?.yt || []).map((id) => ({ svc: "yt", id }));
  return source === "yt" ? [...yt, ...nico] : [...nico, ...yt];
}

export function hintValue(song, key) {
  if (key === "released") return song.published || null;
  return null;
}

// Reports from tabs the player was looking at; background tabs only count if every tab was in the background.
function trusted(list, isHidden = (x) => x.hidden) {
  const seen = list.filter((x) => !isHidden(x));
  return seen.length ? seen : list;
}

// The value that appears most often; ties go to the smallest.
function commonest(list) {
  const count = new Map();
  for (const x of list) count.set(x, (count.get(x) || 0) + 1);
  return [...count.entries()].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0][0];
}

const mediaIndex = (i) => (Number.isInteger(i) && i >= 0 && i < 10 ? i : 0);

// The title people know the song by: English or original, whichever its uploads use (scripts/bank.mjs).
// The original title is shown in romaji when there is one (Ethan reads romaji, not Japanese script).
const mainTitle = (s) => (s.mainTitle === "orig" && s.original ? s.romaji || s.original : s.title);

// rank = place by total views among the banked top songs (null outside the top 1500).
export function popularityOf(s) {
  return {
    rank: Number.isInteger(s.rank) ? s.rank : null, score: s.score || 0,
    favorites: Number.isInteger(s.favorites) ? s.favorites : null,
    views: s.views && Number.isFinite(s.views.total) ? { total: s.views.total, yt: s.views.yt || 0, nico: s.views.nico || 0 } : null,
  };
}

export function answerOf(s) {
  return {
    id: s.id, title: s.title, original: s.original || null, romaji: s.romaji || null, mainTitle: s.mainTitle || "en",
    artist: s.artist || null, producers: s.producers || [], vocalists: s.vocalists || [],
    published: s.published || null,
    ...popularityOf(s),
  };
}
