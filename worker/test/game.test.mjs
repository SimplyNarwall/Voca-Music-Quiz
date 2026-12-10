// Run: node --test worker/test   (no dependencies)
import { test } from "node:test";
import assert from "node:assert/strict";
import { RoomGame, mediaOrder } from "../src/game.js";

const SONGS = [1, 2, 3, 4, 5, 6, 7, 8].map((id) => ({
  id, title: `Song ${id}`, lengthSeconds: 200, published: "2010-02-14",
  vocalists: ["Hatsune Miku"], producers: ["wowaka"], media: { nico: [`sm${id}`], yt: [`yt${id}`] },
}));

// A fake clock and timers, so tests run instantly.
function fakeRoom(songs = SONGS) {
  let now = 1_000_000;
  const timers = new Map();
  let nextId = 1;
  const sent = new Map();
  const io = {
    send: (c, m) => { if (!sent.has(c)) sent.set(c, []); sent.get(c).push(m); },
    now: () => now,
    setTimer: (fn, ms) => { const id = nextId++; timers.set(id, { at: now + ms, fn }); return id; },
    clearTimer: (id) => timers.delete(id),
    loadSong: async (pool, exclude) => songs.find((s) => !exclude.includes(s.id)) || null,
  };
  const game = new RoomGame("ABCD", io, () => 0.5);
  const advance = async (ms) => {
    const end = now + ms;
    for (;;) {
      const due = [...timers.entries()].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      timers.delete(due[0]);
      now = due[1].at;
      due[1].fn();
      await new Promise((r) => setImmediate(r));
    }
    now = end;
  };
  const last = (c) => sent.get(c).filter((m) => m.t === "state").at(-1);
  return { game, advance, last, flush: () => new Promise((r) => setImmediate(r)) };
}

async function twoPlayers(settings = {}) {
  const f = fakeRoom();
  f.game.connect(1); f.game.connect(2);
  f.game.message(1, { t: "join", playerId: "a", name: "Ann" });
  f.game.message(2, { t: "join", playerId: "b", name: "Bo" });
  f.game.message(1, { t: "settings", settings });
  f.game.message(1, { t: "start" });
  await f.flush();
  return f;
}

test("a round waits for everyone to load, then hints appear on the timer", async () => {
  const f = await twoPlayers();
  assert.equal(f.game.phase, "loading");
  assert.equal(f.last(1).round.answer, null);
  assert.deepEqual(f.last(1).round.media[0], { svc: "nico", id: "sm1" });
  f.game.message(1, { t: "loaded", ok: true });
  assert.equal(f.game.phase, "loading");
  f.game.message(2, { t: "loaded", ok: true });
  assert.equal(f.game.phase, "round");
  await f.advance(1200 + 30_000 * 0.41);
  const st = f.last(1);
  assert.deepEqual(st.round.revealed, ["released"]);
  assert.equal(st.round.hints.released, "2010-02-14");
});

test("points fall over time and step down per hint; correct answer ends the round when all get it", async () => {
  const f = await twoPlayers();
  f.game.message(1, { t: "loaded" }); f.game.message(2, { t: "loaded" });
  await f.advance(1200);
  f.game.message(1, { t: "guess", id: 1, name: "Song 1" });
  const ann = f.game.players.get("a");
  assert.equal(ann.r.points, 1000);
  await f.advance(30_000 * 0.6);   // the release date hint shown, 60% of the time gone
  f.game.message(2, { t: "guess", id: 1, name: "Song 1" });
  const bo = f.game.players.get("b");
  // 300 + 700 * 0.4 - 1 hint * 100 - video shown * 100 - 1 earlier correct * 50 = 330
  assert.equal(bo.r.points, 330);
  assert.equal(f.game.phase, "break");
  assert.equal(f.last(1).round.answer.title, "Song 1");
});

test("a wrong guess locks out briefly and shows as the player's last answer", async () => {
  const f = await twoPlayers();
  f.game.message(1, { t: "loaded" }); f.game.message(2, { t: "loaded" });
  await f.advance(1200);
  f.game.message(1, { t: "guess", id: 7, name: "Song 7" });
  f.game.message(1, { t: "guess", id: 1, name: "Song 1" });   // still locked out
  assert.equal(f.game.players.get("a").r.correct, false);
  await f.advance(31_000);
  const ann = f.last(1).players.find((p) => p.id === "a");
  assert.equal(ann.last, "Song 7");
});

test("ladder mode ends after the set number of rounds with places by total", async () => {
  const f = await twoPlayers({ mode: "ladder", rounds: 3 });
  for (let n = 0; n < 3; n++) {
    f.game.message(1, { t: "loaded" }); f.game.message(2, { t: "loaded" });
    await f.advance(1200);
    f.game.message(1, { t: "guess", id: f.game.round.song.id, name: "x" });
    await f.advance(31_000);
    if (n < 2) { assert.equal(f.game.phase, "break"); await f.advance(12_000); await f.flush(); }
  }
  assert.equal(f.game.phase, "over");
  assert.equal(f.game.players.get("a").place, 1);
  assert.equal(f.game.players.get("b").place, 2);
});

test("speed royale eliminates the lowest scorer after roundsPerElimination rounds", async () => {
  const f = await twoPlayers({ mode: "speed", roundsPerElimination: 1 });
  f.game.message(1, { t: "loaded" }); f.game.message(2, { t: "loaded" });
  await f.advance(1200);
  f.game.message(2, { t: "guess", id: f.game.round.song.id, name: "x" });
  await f.advance(31_000);
  assert.equal(f.game.phase, "over");
  assert.equal(f.game.players.get("b").place, 1);
  assert.equal(f.game.players.get("a").alive, false);
});

test("if nobody can play the clip, the song is swapped", async () => {
  const f = await twoPlayers();
  f.game.message(1, { t: "loaded", ok: false }); f.game.message(2, { t: "loaded", ok: false });
  await f.flush();
  assert.equal(f.game.phase, "loading");
  assert.equal(f.game.round.song.id, 2);
});

test("slow loaders are not waited on forever", async () => {
  const f = await twoPlayers();
  f.game.message(1, { t: "loaded" });
  await f.advance(15_001);
  assert.equal(f.game.phase, "round");
});

test("helpers", () => {
  assert.deepEqual(mediaOrder(SONGS[0], "yt").map((m) => m.svc), ["yt", "nico"]);
});

test("clip start stays within the % range and leaves room for the snippet", async () => {
  const f = await twoPlayers({ startMin: 90, startMax: 95, roundSeconds: 30 });
  assert.ok(f.game.round.offset <= 200 - 32);
  const g = await twoPlayers({ startMin: 0, startMax: 0 });
  assert.equal(g.game.round.offset, 0);
});

async function playToBreak(f) {
  f.game.message(1, { t: "loaded", ok: true });
  f.game.message(2, { t: "loaded", ok: true });
  await f.advance(60_000 * 0 + 1200 + 30_000);
  await f.flush();
}

test("the next song is buffered during the break and starts without a loading wait", async () => {
  const f = await twoPlayers({ mode: "ladder", rounds: 5 });
  await playToBreak(f);
  assert.equal(f.game.phase, "break");
  const next = f.last(1).round.next;
  assert.ok(next && next.media.length && next.key);
  f.game.message(1, { t: "preloaded", key: next.key, ok: true });
  f.game.message(2, { t: "preloaded", key: next.key, ok: false });
  await f.advance(12_000);
  assert.equal(f.game.phase, "loading");
  const r = f.last(1).round;
  assert.deepEqual([r.media, r.offset], [next.media, next.offset]);
  assert.equal(r.next, null);
});

test("if the buffered next song won't play for anyone, another one is picked during the break", async () => {
  const f = await twoPlayers({ mode: "ladder", rounds: 5 });
  await playToBreak(f);
  const first = f.last(1).round.next;
  f.game.message(1, { t: "preloaded", key: first.key, ok: false });
  f.game.message(2, { t: "preloaded", key: first.key, ok: false });
  await f.flush();
  const second = f.last(1).round.next;
  assert.notEqual(second.key, first.key);
  assert.notDeepEqual(second.media, first.media);
});

test("an iPhone that skips buffering ahead doesn't block or force a swap", async () => {
  const f = await twoPlayers({ mode: "ladder", rounds: 5 });
  await playToBreak(f);
  const first = f.last(1).round.next;
  f.game.message(1, { t: "preloaded", key: first.key, skip: true });
  f.game.message(2, { t: "preloaded", key: first.key, ok: false });
  await f.flush();
  assert.notEqual(f.last(1).round.next.key, first.key);   // the one real vote said it won't play
  const second = f.last(1).round.next;
  f.game.message(1, { t: "preloaded", key: second.key, skip: true });
  f.game.message(2, { t: "preloaded", key: second.key, skip: true });
  await f.flush();
  assert.equal(f.last(1).round.next.key, second.key);    // no votes: keep it
});

test("battle royale: a missed song costs a life, even if everyone missed", async () => {
  const f = await twoPlayers({ mode: "royale", lives: 2 });
  const round = async (guessers) => {
    f.game.message(1, { t: "loaded" }); f.game.message(2, { t: "loaded" });
    await f.advance(1200);
    for (const c of guessers) f.game.message(c, { t: "guess", id: f.game.round.song.id, name: "x" });
    await f.advance(31_000);
    await f.flush();
  };
  assert.equal(f.game.players.get("a").lives, 2);
  await round([]);                       // both miss: both lose one
  assert.equal(f.game.players.get("a").lives, 1);
  assert.equal(f.game.players.get("b").lives, 1);
  await f.advance(12_000); await f.flush();
  await round([2]);                      // Ann misses: out
  assert.equal(f.game.phase, "over");
  assert.equal(f.game.players.get("a").alive, false);
  assert.equal(f.game.players.get("b").place, 1);
});

test("each played song records tries and solves, and the answer shows the all-time rate", async () => {
  const saved = [];
  const f = await twoPlayers({ mode: "ladder", rounds: 5 });
  f.game.io.recordResult = (id, s) => saved.push([id, s]);
  f.game.round.song.stats = { plays: 3, tries: 6, solves: 2 };
  f.game.message(1, { t: "loaded" }); f.game.message(2, { t: "loaded" });
  await f.advance(1200);
  f.game.message(2, { t: "guess", id: f.game.round.song.id, name: "x" });
  await f.advance(31_000);
  assert.deepEqual(saved, [[f.game.round.song.id, { tries: 2, solves: 1 }]]);
  assert.deepEqual(f.last(1).round.answer.stats, { plays: 4, tries: 8, solves: 3 });
});

test("a clip nobody can play is recorded as a failure, not a try", async () => {
  const failed = [], saved = [];
  const f = await twoPlayers();
  f.game.io.recordFailure = (id) => failed.push(id);
  f.game.io.recordResult = (id, s) => saved.push(id);
  f.game.message(1, { t: "loaded", ok: false }); f.game.message(2, { t: "loaded", ok: false });
  await f.flush();
  assert.deepEqual(failed, [1]);
  assert.deepEqual(saved, []);
});




test("only background tabs failing doesn't swap the song", async () => {
  const f = await twoPlayers();
  f.game.message(1, { t: "loaded", ok: true, idx: 0 });
  f.game.message(2, { t: "loaded", ok: false, hidden: true });
  assert.equal(f.game.phase, "round");
});

test("each wrong guess makes the right answer worth less, never below 0", async () => {
  const f = await twoPlayers({ mode: "ladder", lockoutSeconds: 0, wrongStep: 400 });
  f.game.message(1, { t: "loaded" }); f.game.message(2, { t: "loaded" });
  await f.advance(1200);
  const id = f.game.round.song.id;
  f.game.message(1, { t: "guess", id: 999, name: "nope" });
  f.game.message(1, { t: "guess", id, name: "x" });
  assert.equal(f.game.players.get("a").r.points, 1000 - 400);
  f.game.message(2, { t: "guess", id: 998, name: "a" });
  f.game.message(2, { t: "guess", id: 997, name: "b" });
  f.game.message(2, { t: "guess", id: 996, name: "c" });
  f.game.message(2, { t: "guess", id, name: "x" });
  assert.equal(f.game.players.get("b").r.points, 0);
});

test("joins, disconnects and reconnects show up in the chat", async () => {
  const f = fakeRoom();
  f.game.connect(1); f.game.connect(2);
  f.game.message(1, { t: "join", playerId: "a", name: "Ann" });
  f.game.message(2, { t: "join", playerId: "b", name: "Bo" });
  f.game.disconnect(2);
  assert.equal(f.last(1).players.find((p) => p.id === "b").connected, false);
  await f.advance(3_000);
  f.game.connect(3);
  f.game.message(3, { t: "join", playerId: "b", name: "Bo" });
  const texts = f.game.chat.map((c) => c.text);
  assert.deepEqual(texts, ["Ann joined", "Bo joined", "Bo disconnected", "Bo reconnected"]);
  f.game.disconnect(3);
  f.game.connect(4);
  f.game.message(4, { t: "join", playerId: "b", name: "Bo" });   // a quick reload says nothing
  await f.advance(5_000);
  assert.equal(f.game.chat.length, 4);
});

test("battle royale: everyone knocked out together is a draw", async () => {
  const f = await twoPlayers({ mode: "royale", lives: 1 });
  f.game.message(1, { t: "loaded" }); f.game.message(2, { t: "loaded" });
  await f.advance(1200 + 31_000);
  assert.equal(f.game.phase, "over");
  assert.equal(f.game.players.get("a").place, 1);
  assert.equal(f.game.players.get("b").place, 1);
  assert.ok(f.game.chat.some((c) => c.text.startsWith("Draw!")));
});

test("the host can end a game early and go back to the lobby", async () => {
  const f = await twoPlayers();
  f.game.message(2, { t: "lobby" });            // not the host: ignored
  assert.equal(f.game.phase, "loading");
  f.game.message(1, { t: "lobby" });
  assert.equal(f.game.phase, "lobby");
  await f.advance(60_000);
  assert.equal(f.game.phase, "lobby");          // no leftover timers restart it
});

test("players on different uploads aren't made to switch", async () => {
  const f = await twoPlayers();
  f.game.message(1, { t: "loaded", ok: true, idx: 0 });
  f.game.message(2, { t: "loaded", ok: true, idx: 1 });
  assert.equal(f.game.phase, "round");
});

test("points step down when the blurred video appears", async () => {
  const f = await twoPlayers({ mode: "ladder", blurFrom: 50, videoStep: 100, hintStep: 0, minPoints: 0, maxPoints: 1000 });
  f.game.message(1, { t: "loaded" }); f.game.message(2, { t: "loaded" });
  await f.advance(1200 + 14_000);                 // 14 of 30 s: no video yet
  const before = f.game.pointsNow();
  await f.advance(1_000);                         // 15 s: video appears
  assert.equal(before - f.game.pointsNow(), Math.round(1000 / 30) + 100);
});

test("when the songs run out, they repeat without the same song twice in a row", async () => {
  const songs = SONGS.slice(0, 3);
  const f = fakeRoom(songs);
  f.game.io.loadSong = async (pool, exclude) => {
    const left = songs.filter((s) => !exclude.includes(s.id));
    return left.length ? left[Math.floor(Math.random() * left.length)] : null;
  };
  const played = [];
  for (let i = 0; i < 12; i++) played.push((await f.game.pickSong()).song.id);
  assert.deepEqual(new Set(played.slice(0, 3)).size, 3);       // all three before any repeat
  for (let i = 1; i < played.length; i++) assert.notEqual(played[i], played[i - 1]);
  const one = fakeRoom(SONGS.slice(0, 1));
  for (let i = 0; i < 3; i++) assert.ok(await one.game.pickSong());   // a one-song pool still works
});

test("a custom rank range replaces the pool mix", async () => {
  const f = await twoPlayers({ poolMode: "range", filters: { rankFrom: 900, rankTo: 200 } });
  assert.equal(f.game.settings.poolMode, "range");
  assert.deepEqual([f.game.settings.filters.rankFrom, f.game.settings.filters.rankTo], [200, 900]);
  assert.equal(f.game.pickPool(), "range");
});

test("favorite producers: each gets its share of songs on average, and pool songs leave them out", async () => {
  const calls = [];
  const f = fakeRoom();
  const load = f.game.io.loadSong;
  f.game.io.loadSong = async (pool, exclude, filters) => { calls.push({ pool, filters }); return load(pool, exclude, filters); };
  f.game.connect(1);
  f.game.message(1, { t: "join", playerId: "a", name: "Ann" });
  f.game.message(1, { t: "settings", settings: { mode: "ladder", rounds: 20, filters: { favProducers: ["iyowa", "PinocchioP"] }, favShares: { iyowa: 25 } } });
  assert.deepEqual(f.game.settings.favShares, { iyowa: 25, PinocchioP: 10 });   // new favorites start at 10 %
  const count = new Map();
  let roll = 0;
  f.game.random = () => ((roll++ * 0.37) % 1);   // spread evenly over 0..1
  for (let i = 0; i < 400; i++) {
    calls.length = 0;
    const picked = await f.game.pickSong();
    const first = calls[0];
    const who = first.pool === "fav" ? first.filters.favProducers.join() : "pools";
    count.set(who, (count.get(who) || 0) + 1);
    assert.equal(picked.slot, first.pool === "fav" ? who : null);
    if (first.pool !== "fav") assert.deepEqual(first.filters.avoidProducers, ["iyowa", "PinocchioP"]);
  }
  assert.ok(Math.abs(count.get("iyowa") - 100) <= 12 && Math.abs(count.get("PinocchioP") - 40) <= 8, JSON.stringify([...count]));   // ~25 % and ~10 % of 400
  // Dropping a favorite drops its share; 0 % means it plays like any other producer.
  f.game.message(1, { t: "settings", settings: { filters: { favProducers: ["iyowa"] }, favShares: { iyowa: 0 } } });
  assert.deepEqual(f.game.settings.favShares, { iyowa: 0 });
  calls.length = 0;
  await f.game.pickSong();
  assert.notEqual(calls[0].pool, "fav");
  assert.deepEqual(calls[0].filters.avoidProducers, []);
});

test("favorite shares over 100 % are scaled so only favorites play", async () => {
  const f = fakeRoom();
  f.game.connect(1);
  f.game.message(1, { t: "join", playerId: "a", name: "Ann" });
  f.game.message(1, { t: "settings", settings: { filters: { favProducers: ["iyowa", "frog96"] }, favShares: { iyowa: 100, frog96: 100 } } });
  const pools = [];
  const load = f.game.io.loadSong;
  f.game.io.loadSong = async (pool, exclude, filters) => { pools.push(pool); return load(pool, exclude, filters); };
  for (let i = 0; i < 20; i++) await f.game.pickSong();
  assert.ok(pools.every((p) => p === "fav"));
});

test("ban list settings are kept clean", async () => {
  const f = fakeRoom();
  f.game.connect(1);
  f.game.message(1, { t: "join", playerId: "a", name: "Ann" });
  f.game.message(1, { t: "settings", settings: { filters: { banSongs: [5, "7", 5, -1, "x"], banProducers: ["wowaka", "wowaka", ""] } } });
  assert.deepEqual(f.game.settings.filters.banSongs, [5, 7]);
  assert.deepEqual(f.game.settings.filters.banProducers, ["wowaka"]);
});

test("popularity numbers show from the start of a song (no points lost) unless turned off", async () => {
  const songs = SONGS.map((s) => ({ ...s, rank: 42, score: 109, favorites: 17, views: { total: 300, yt: 200, nico: 100 } }));
  const run = async (settings) => {
    const f = fakeRoom(songs);
    f.game.connect(1);
    f.game.message(1, { t: "join", playerId: "a", name: "Ann" });
    f.game.message(1, { t: "settings", settings: { mode: "ladder", ...settings } });
    f.game.message(1, { t: "start" });
    await f.flush();
    return f.last(1).round;
  };
  const on = await run({});
  assert.deepEqual(on.popularity, { rank: 42, score: 109, favorites: 17, views: { total: 300, yt: 200, nico: 100 } });
  assert.equal(on.answer, null);
  assert.deepEqual(on.revealed, []);
  assert.equal((await run({ popHint: false })).popularity, null);
});
