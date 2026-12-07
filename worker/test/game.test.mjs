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
  // 100 + 900 * 0.4 - 1 hint * 100 - 1 earlier correct * 50 = 310
  assert.equal(bo.r.points, 310);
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

test("battle royale: a missed song costs a life, and nobody loses one if everyone missed", async () => {
  const f = await twoPlayers({ mode: "royale", lives: 2 });
  const round = async (guessers) => {
    f.game.message(1, { t: "loaded" }); f.game.message(2, { t: "loaded" });
    await f.advance(1200);
    for (const c of guessers) f.game.message(c, { t: "guess", id: f.game.round.song.id, name: "x" });
    await f.advance(31_000);
    await f.flush();
  };
  assert.equal(f.game.players.get("a").lives, 2);
  await round([]);                       // both miss: no change
  assert.equal(f.game.players.get("a").lives, 2);
  assert.equal(f.game.players.get("b").lives, 2);
  await f.advance(12_000); await f.flush();
  await round([2]);                      // Ann misses
  assert.equal(f.game.players.get("a").lives, 1);
  assert.equal(f.game.players.get("b").lives, 2);
  await f.advance(12_000); await f.flush();
  await round([2]);                      // Ann misses again: out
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

test("if players load different uploads, everyone switches to the one most have (ties: NicoNico)", async () => {
  const f = await twoPlayers();
  f.game.message(1, { t: "loaded", ok: true, idx: 0 });   // Ann: NicoNico
  f.game.message(2, { t: "loaded", ok: true, idx: 1 });   // Bo: YouTube
  assert.equal(f.game.phase, "loading");
  assert.equal(f.last(1).round.useIdx, 0);
  f.game.message(2, { t: "loaded", ok: true, idx: 1 });   // a late, stale report is ignored
  assert.equal(f.game.phase, "loading");
  f.game.message(2, { t: "loaded", ok: true, idx: 1, forced: true });   // Bo can't play NicoNico: stays on YouTube
  assert.equal(f.game.phase, "round");
});

test("the break's preload results decide the upload before the round starts", async () => {
  const f = await twoPlayers({ mode: "ladder", rounds: 5 });
  await playToBreak(f);
  const next = f.last(1).round.next;
  f.game.message(1, { t: "preloaded", key: next.key, ok: true, idx: 0 });
  f.game.message(2, { t: "preloaded", key: next.key, ok: true, idx: 1 });
  await f.advance(12_000);
  assert.equal(f.game.phase, "loading");
  assert.equal(f.last(1).round.useIdx, 0);
});

test("a background tab's NicoNico failure doesn't push the room to YouTube", async () => {
  const f = await twoPlayers();
  f.game.message(1, { t: "loaded", ok: true, idx: 0 });
  f.game.message(2, { t: "loaded", ok: true, idx: 1, hidden: true });
  assert.equal(f.last(1).round.useIdx, 0);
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
