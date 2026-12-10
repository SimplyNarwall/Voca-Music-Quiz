// Voca Music Quiz: the page. All game rules run on the room server (worker/src/game.js);
// this file shows the state it sends, plays the clip, and passes on what the player does.
// Structure ported from Mangadle's royale.js.

import CONFIG from "./config.js";
import { buildIndex, search, shownTitles, highlightParts } from "./picker.js";
import { ClipPlayer, IOS } from "./player.js";

const params = new URLSearchParams(location.search);
const API = (params.get("api") || CONFIG.apiBase || "").replace(/\/$/, "") + "/api";
const WS_BASE = API.startsWith("http") ? API.replace(/^http/, "ws") : `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}${API}`;
const POOLS = [["easy", "Easy (top 100)"], ["medium", "Medium (top 500)"], ["hard", "Hard (top 1500)"], ["random", "Random"]];
const HINT_LABEL = { released: "Released" };
const BLUR_START = 28, BLUR_END = 3;   // px of blur at the start and end of a song
const HIDDEN_FILTER = "blur(60px) brightness(0.04)";   // "hidden" video: still playing, but nothing to see
// Hide the video at once. The filter normally eases over 0.25 s, which let a new song's video or thumbnail show
// for a moment when the next song started; hiding skips the easing.
function hideMediaNow(media = $("#media")) {
  if (!media || media.style.filter === HIDDEN_FILTER) return;
  media.style.transition = "none";
  media.style.filter = HIDDEN_FILTER;
  void media.offsetWidth;   // apply it before the easing comes back
  media.style.transition = "";
}

const $ = (sel) => document.querySelector(sel);
const fmt = (n) => Number(n || 0).toLocaleString("en-US");
function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k === "class") el.className = v;
    else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? "" : v);
  }
  for (const c of children.flat()) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

// Each tab is its own player (two tabs = two players for testing); a reload keeps your seat.
function myId() {
  let id = sessionStorage.getItem("vmq:player");
  if (!id) {
    id = crypto.randomUUID ? crypto.randomUUID() : String(Math.random()).slice(2) + Date.now();
    sessionStorage.setItem("vmq:player", id);
  }
  return id;
}
const savedName = () => localStorage.getItem("vmq:name") || "";

// ------------------------------------------------------------------ state --
let ws = null;
let code = (params.get("room") || "").toUpperCase();
let state = null;
let clockOffset = 0;
let index = [];
let songList = [];
let lobbyBuilt = false;
let leaving = false;
let retries = 0;
let wasPlaying = false;       // in a game when the connection dropped (to explain a reset after a server restart)
let pingTimer = null;
let guessKey = null;          // rebuild the guess box when this changes
let mediaKey = null;          // the clip we've loaded (round, uploads, start)
let mediaOk = false;
let soundCheckAt = 0;         // when to check that the clip is really playing
let soundRetried = false;     // one quiet retry per song before asking for a click on the video
let clickWait = false;        // the sound was blocked: waiting for the player to click the video itself

// Play from where the room is now (for a late start, a blocked tab, or coming back to this tab).
function catchUp() {
  const r = state?.round;
  if (!r || state.phase !== "round" || !mediaOk) return;
  const now = serverNow();
  if (now >= r.endsAt) return;
  playing = true;
  soundCheckAt = now + 2500;
  player.play(volume(), r.offset + Math.max(0, now - r.startedAt) / 1000);
}
// Background tabs may not start videos (YouTube waits until you look at the tab), so catch up when it's shown.
// NicoNico often can't start in a background tab either, so a tab that fell back to YouTube there switches to the
// room's upload (usually NicoNico) once you look at it.
document.addEventListener("visibilitychange", async () => {
  if (document.visibilityState !== "visible" || !player || !state?.round) return;
  const r = state.round;
  const want = r.useIdx ?? 0;
  const at = r.media.findIndex((m) => m.svc === player.current?.svc && m.id === player.current?.id);
  if (!IOS && ["loading", "round"].includes(state.phase) && mediaOk && at > want) {
    const key = mediaKey;
    const ok = await player.load([r.media[want], ...r.media.filter((_, i) => i !== want)], r.offset);
    if (key !== mediaKey) return;
    mediaOk = ok;
    if (state.phase === "loading") send({ t: "loaded", ok, idx: ok ? r.media.findIndex((m) => m.svc === player.current?.svc && m.id === player.current?.id) : -1, forced: true });
    else if (ok) catchUp();
    return;
  }
  if (playing && !player.isPlaying()) catchUp();
});
let playing = false;
let player = null;            // the clip on screen
let pre = null;               // a hidden second player that buffers the next song during the break
let preKey = null, preLoad = null;
const clipKey = (media, offset) => `${media.map((m) => `${m.svc}:${m.id}`).join(",")}@${offset}`;

const serverNow = () => Date.now() + clockOffset;
const me = () => state?.players.find((p) => p.id === myId());
const isHost = () => state && state.hostId === myId();
const volume = () => Number($("#volume").value) / 100;

try { const v = localStorage.getItem("vmq:volume"); if (v !== null) $("#volume").value = v; } catch { /* storage off */ }
$("#volume").addEventListener("input", () => {
  try { localStorage.setItem("vmq:volume", $("#volume").value); } catch { /* storage off */ }
  player?.setVolume(volume());
});

let songsLoading = null;
let pickerShow = null;        // re-runs the open dropdown's search once the song list arrives
function refreshSongs() {
  songsLoading ??= loadSongs().finally(() => { songsLoading = null; pickerShow?.(); });
  return songsLoading;
}

// Light by default; the top-right button switches to dark and remembers it.
function showTheme() {
  const dark = document.documentElement.dataset.theme === "dark";
  const btn = $("#theme-btn");
  btn.textContent = dark ? "☀" : "☾";
  btn.title = btn.ariaLabel = dark ? "Switch to light mode" : "Switch to dark mode";
}
$("#theme-btn").addEventListener("click", () => {
  const dark = document.documentElement.dataset.theme !== "dark";
  if (dark) document.documentElement.dataset.theme = "dark"; else delete document.documentElement.dataset.theme;
  try { localStorage.setItem("vmq:theme", dark ? "dark" : "light"); } catch { /* storage off */ }
  showTheme();
});
showTheme();

async function loadSongs() {
  try {
    const res = await fetch(`${API}/songs`);
    songList = res.ok ? await res.json() : [];
  } catch { songList = []; }
  index = buildIndex(songList);
}

// ---------------------------------------------------------------- landing --
function showLanding(message = "") {
  leaving = true;
  if (ws) { try { ws.close(); } catch { /* closed */ } ws = null; }
  player?.stop();
  pre?.stop();
  state = null; lobbyBuilt = false; guessKey = null; mediaKey = null;
  document.body.dataset.view = "landing";
  const name = h("input", { type: "text", id: "name-input", maxlength: 20, placeholder: "Your name", value: savedName(), autocomplete: "off" });
  const codeInput = h("input", { type: "text", maxlength: 4, placeholder: "Room code", value: code, autocomplete: "off", class: "code-input" });
  const status = h("p", { class: "muted small", role: "status" }, message);
  const say = (text, error = false) => { status.textContent = text; status.className = error ? "form-error" : "muted small"; };
  const needName = () => {
    const n = name.value.trim();
    if (!n) { say("Pick a name first!", true); name.focus(); return null; }
    localStorage.setItem("vmq:name", n);
    return n;
  };
  const create = async () => {
    if (!needName()) return;
    say("Making a room…");
    try {
      const out = await (await fetch(`${API}/room`, { method: "POST" })).json();
      if (!out.code) throw new Error(out.error || "no code");
      enterRoom(out.code);
    } catch (e) { say(`Couldn't make a room (${e.message}). Try again in a moment.`, true); }
  };
  const join = async () => {
    if (!needName()) return;
    const c = codeInput.value.trim().toUpperCase();
    if (!/^[A-Z]{4}$/.test(c)) { say("Room codes are 4 letters.", true); return; }
    say("Looking for the room…");
    try {
      const info = await (await fetch(`${API}/room/${c}/info`)).json();
      if (!info.active) { say(`There's no room called ${c} right now.`, true); return; }
      enterRoom(c);
    } catch { say("Couldn't reach the server. Try again in a moment.", true); }
  };
  $("#app").replaceChildren(h("section", { class: "panel landing" },
    h("h1", {}, "Name that ", h("span", {}, "Vocaloid"), " song"),
    h("p", { class: "muted" }, "Everyone hears the same clip. Pick the song from the list before your friends do. Play a points ladder, a battle royale or a speed royale."),
    h("label", { class: "field-label", for: "name-input" }, "Your name"), name,
    h("div", { class: "landing-actions" },
      h("button", { class: "btn primary", onclick: create }, "Create a room"),
      h("span", { class: "muted" }, "or"),
      h("form", { class: "row", onsubmit: (e) => { e.preventDefault(); join(); } }, codeInput, h("button", { class: "btn" }, "Join"))),
    status));
  (code && savedName() ? codeInput : name).focus();
}

function enterRoom(c) {
  code = c.toUpperCase();
  const extra = `${params.has("api") ? `&api=${encodeURIComponent(params.get("api"))}` : ""}${params.has("debug") ? "&debug" : ""}`;
  history.replaceState(null, "", `?room=${code}${extra}`);
  leaving = false;
  retries = 0;
  if (!songList.length) refreshSongs();
  buildRoomShell();
  connect();
}

// ------------------------------------------------------------- connection --
function connect() {
  setConn("Connecting…");
  ws = new WebSocket(`${WS_BASE}/room/${code}`);
  ws.addEventListener("open", () => {
    retries = 0;
    setConn("");
    ws.send(JSON.stringify({ t: "join", playerId: myId(), name: savedName() || "Player" }));
    // Cloudflare closes a connection that's quiet for about 100 s (a lobby nobody touches), so say something.
    clearInterval(pingTimer);
    pingTimer = setInterval(() => send({ t: "ping" }), 30_000);
  });
  ws.addEventListener("message", (e) => {
    let msg;
    try { msg = JSON.parse(e.data); } catch { return; }
    if (msg.t === "state") {
      clockOffset = msg.now - Date.now();
      if (wasPlaying && msg.phase === "lobby") toast("The server restarted (new code was uploaded), so the game went back to the lobby.");
      wasPlaying = false;
      state = msg;
      render();
    }
    else if (msg.t === "chat") addChat(msg.entry);
    else if (msg.t === "welcome") { $("#chat-log").replaceChildren(); msg.chat.forEach(addChat); reloadIfUpdated(); }
    else if (msg.t === "error") { window.vqDebug?.("server error:", msg.error); toast(msg.error === "room is full" ? "That room is full." : msg.error); }
    else if (msg.t === "closed") showLanding("The room closed because everyone left.");
  });
  ws.addEventListener("close", (e) => {
    clearInterval(pingTimer);
    window.vqDebug?.("connection closed", e.code, e.reason || "");
    if (leaving) return;
    if (state && state.phase !== "lobby") wasPlaying = true;
    // Keep trying (a server restart or a sleeping laptop shouldn't throw you out); faster when you come back.
    const wait = Math.min(8000, 500 * 2 ** Math.min(retries++, 4));
    setConn("Reconnecting…");
    setTimeout(() => { if (!leaving && ws?.readyState === 3) connect(); }, wait);
  });
}

const reconnectNow = () => { if (code && !leaving && ws?.readyState === 3) connect(); };
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") reconnectNow(); });
window.addEventListener("online", reconnectNow);
const send = (msg) => { if (ws && ws.readyState === 1) ws.send(JSON.stringify(msg)); };
function setConn(text) { const el = $("#conn"); if (el) { el.textContent = text; el.hidden = !text; } }
function toast(text) {
  const el = h("div", { class: "toast" }, text);
  document.body.append(el);
  setTimeout(() => el.remove(), 3500);
}

// ------------------------------------------------------------------ shell --
function buildRoomShell() {
  document.body.dataset.view = "room";
  const chatInput = h("input", { type: "text", maxlength: 200, placeholder: "Chat", autocomplete: "off" });
  $("#app").replaceChildren(
    h("div", { class: "conn", id: "conn", hidden: true }),
    h("div", { class: "room" },
      h("section", { class: "main" },
        h("div", { id: "roombar", class: "roombar" }),
        h("div", { id: "lobby" }),
        h("div", { id: "game", hidden: true },
          h("div", { class: "stage" },
            h("div", { class: "media", id: "media" }),
            h("div", { class: "veil", id: "veil" }),
            h("div", { class: "countdown", id: "countdown" }),
            h("div", { class: "stage-note", id: "stage-note" }),
            h("div", { class: "timebar" }, h("i", { id: "timebar" }))),
          h("div", { id: "hints", class: "hints" }),
          h("div", { id: "guess-area" }),
          h("div", { id: "answer" })),
        h("div", { id: "players", class: "players" })),
      h("aside", { class: "panel chat" },
        h("ul", { id: "chat-log", class: "chat-log" }),
        h("form", { class: "row", onsubmit: (e) => {
          e.preventDefault();
          const text = chatInput.value.trim();
          if (text) send({ t: "chat", text });
          chatInput.value = "";
        } }, chatInput, h("button", { class: "btn" }, "Send")))));
  const slots = [h("div", { class: "slot" }), h("div", { class: "slot off" })];
  $("#media").replaceChildren(...slots);
  player = new ClipPlayer(slots[0]);
  pre = new ClipPlayer(slots[1]);
  preKey = null; preLoad = null;
}

function addChat(entry) {
  const log = $("#chat-log");
  if (!log) return;
  const atBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 40;
  log.append(entry.kind === "chat"
    ? h("li", {}, h("b", {}, entry.from), ": ", entry.text)
    : h("li", { class: `sys ${entry.kind}` }, entry.text));
  while (log.children.length > 120) log.firstChild.remove();
  if (atBottom) log.scrollTop = log.scrollHeight;
}

// After a redeploy, a tab that was already open reconnects to the new server but still runs the old page, and the
// two disagree about settings (Ethan's favorite % kept snapping back to 0). So each (re)connect checks whether the
// page's code changed since this tab loaded it, and reloads if so (a reload keeps your seat).
const pageTag = async () => {
  try { const res = await fetch(new URL("./app.js", import.meta.url), { method: "HEAD", cache: "no-store" }); return res.headers.get("etag") || res.headers.get("last-modified"); }
  catch { return null; }
};
const firstTag = pageTag();
async function reloadIfUpdated() {
  const [was, now] = await Promise.all([firstTag, pageTag()]);
  if (was && now && was !== now) location.reload();
}

// ----------------------------------------------------------------- render --
function render() {
  if (!state || !$("#roombar")) return;
  document.body.dataset.phase = state.phase;
  renderRoombar();
  renderPlayers();
  syncMedia();
  if (state.phase === "lobby") { $("#game").hidden = true; $("#lobby").hidden = false; renderLobby(); return; }
  lobbyBuilt = false;
  $("#lobby").hidden = true;
  $("#game").hidden = false;
  renderHints();
  renderGuessBox();
  renderAnswer();
  tick();
}

let endArmedUntil = 0;
function renderRoombar() {
  const s = state.settings, r = state.round;
  const link = `${location.origin}${location.pathname}?room=${state.code}`;
  const lives = s.mode === "speed" ? s.speedLives : s.lives;
  const mode = s.mode === "ladder" ? `Points ladder · ${s.rounds} songs` : `${MODE_NAME[s.mode]} · ${lives} ${lives === 1 ? "life" : "lives"}`;
  const inSong = state.phase === "round" || state.phase === "loading";
  const elimIn = state.roundsUntilElimination - (inSong ? 1 : 0);
  const where = !r || state.phase === "lobby" ? "Lobby"
    : state.phase === "over" ? "Game over"
      : s.mode === "ladder" ? `Song ${r.number} of ${s.rounds}`
        : s.mode === "speed" ? `Song ${r.number} · ${elimIn <= 0 ? "elimination after this song" : `elimination in ${elimIn}`}`
          : `Song ${r.number}`;
  // The host can stop a game early. Two clicks, so a stray click doesn't end it.
  const endBtn = isHost() && !["lobby", "over"].includes(state.phase)
    ? h("button", { class: "btn small", onclick: () => {
      if (Date.now() < endArmedUntil) { endArmedUntil = 0; send({ t: "lobby" }); return; }
      endArmedUntil = Date.now() + 4000;
      renderRoombar();
      setTimeout(() => state && renderRoombar(), 4100);
    } }, Date.now() < endArmedUntil ? "Click again to end the game" : "End game") : null;
  $("#roombar").replaceChildren(
    h("div", {}, h("span", { class: "muted small" }, "Room "), h("b", { class: "room-code" }, state.code)),
    h("div", { class: "muted small" }, mode, " · ", where),
    state.phase === "round" ? h("div", { class: "worth" }, h("b", { id: "points-now" }, ""), h("span", { class: "muted small" }, " pts now")) : h("span"),
    h("div", { class: "row" }, endBtn,
      h("button", { class: "btn small", onclick: async () => {
        try { await navigator.clipboard.writeText(link); toast("Invite link copied"); } catch { toast(link); }
      } }, "Copy invite link")));
}

// The players row, AMQ-style: a card per player with an answer bubble above it.
function renderPlayers() {
  const showAnswer = ["break", "over"].includes(state.phase);
  const lobby = state.phase === "lobby";
  const list = state.players.filter((p) => p.role === "player")
    .sort((a, b) => lobby ? 0 : (b.alive - a.alive) || (b.total - a.total) || (a.place || 99) - (b.place || 99));
  const spectators = state.players.filter((p) => p.role === "spectator");
  const bubbleOf = (p) => {
    if (showAnswer) return h("div", { class: `bubble ${p.correct || p.fun ? "ok" : p.last ? "bad" : "none"}` }, p.correct ? `✓ +${fmt(p.points)}` : p.last || "no answer");
    if (state.phase === "round" && p.correct) return h("div", { class: "bubble ok" }, "✓");
    if (state.phase === "round" && p.wrong.length) return h("div", { class: "bubble bad" }, `✗ ${p.wrong.at(-1)}`);
    if (state.phase === "loading") return h("div", { class: `bubble ${p.loaded ? "ok" : "none"}` }, p.loaded ? "ready" : "loading…");
    return null;
  };
  $("#players").replaceChildren(...list.map((p) => h("div", { class: `pcard ${p.alive ? "" : "out"} ${p.id === myId() ? "me" : ""} ${p.connected ? "" : "away"}` },
    bubbleOf(p),
    h("div", { class: "avatar", "aria-hidden": "true" }, (p.name[0] || "?").toUpperCase()),
    h("div", { class: "pname" }, p.name, p.id === state.hostId ? " 👑" : ""),
    !p.connected ? h("div", { class: "pstatus off" }, "○ disconnected")
      : lobby ? h("div", { class: "pstatus on" }, "● in lobby") : null,
    lobby ? null : h("div", { class: "pscore" },
      state.settings.mode !== "ladder" && p.alive ? h("span", { class: "lives" }, "♥".repeat(Math.max(0, p.lives)), " ") : null,
      p.alive ? fmt(p.total) : `#${p.place ?? "?"}`),
    p.skip && state.phase === "round" ? h("div", { class: "muted small" }, "skip") : null)),
  spectators.length ? h("p", { class: "muted small" }, `Watching: ${spectators.map((p) => p.connected ? p.name : `${p.name} (disconnected)`).join(", ")}`) : "");
}

// ------------------------------------------------------------------ media --
// loading: buffer the clip (muted, paused) and tell the server; round: play at startedAt (in tick);
// break/over: keep playing, unblurred; lobby: stop.
function syncMedia() {
  const r = state.round;
  const dropPre = () => { pre.stop(); preKey = null; preLoad = null; };
  if (!r || state.phase === "lobby") { if (mediaKey) { player.stop(); mediaKey = null; playing = false; } dropPre(); return; }
  const comments = state.settings.comments !== "off";
  // Break: buffer the next song (muted, paused) while this one's answer shows. NicoNico first, then YouTube;
  // the server picks another song if it won't play for anyone.
  if (state.phase === "break" && r.next) {
    const key = clipKey(r.next.media, r.next.offset);
    if (key !== preKey && IOS) {
      // One player only (see IOS in player.js): tell the server not to wait for this device's vote.
      preKey = key;
      send({ t: "preloaded", key: r.next.key, skip: true });
    } else if (key !== preKey) {
      preKey = key;
      pre.comments = comments;
      const serverKey = r.next.key;
      preLoad = pre.load(r.next.media, r.next.offset, { timeout: 11_000 });
      const media = r.next.media, loader = pre;
      preLoad.then((ok) => {
        if (preKey !== key) return;
        const idx = ok ? media.findIndex((m) => m.svc === loader.current?.svc && m.id === loader.current?.id) : -1;
        send({ t: "preloaded", key: serverKey, ok, idx, hidden: document.hidden });
      });
    }
  }
  // The server may tell everyone to use one particular upload (useIdx) so the whole room hears the same version.
  const forced = r.useIdx != null ? r.media[r.useIdx] : null;
  const key = `${r.number}:${clipKey(r.media, r.offset)}:${r.useIdx ?? "any"}`;
  const idxOf = (m) => (m ? r.media.findIndex((x) => x.svc === m.svc && x.id === m.id) : -1);
  const onForced = (p) => !forced || idxOf(p.current) === r.useIdx;
  if (state.phase === "loading" && key !== mediaKey) {
    const sameClip = mediaKey?.startsWith(`${r.number}:${clipKey(r.media, r.offset)}:`);
    mediaKey = key;
    hideMediaNow();
    playing = false;
    soundRetried = false;
    clickWait = false;
    // Try the agreed upload first; if it won't play here, fall back to the others rather than stay silent.
    const list = forced ? [forced, ...r.media.filter((m) => m !== forced)] : r.media;
    let ready;
    if (preLoad && preKey === clipKey(r.media, r.offset)) {
      // Already buffered: swap the hidden player in.
      const p = pre, waiting = preLoad;
      player.stop();
      [player, pre] = [pre, player];
      player.box.classList.remove("off");
      pre.box.classList.add("off");
      preKey = null; preLoad = null;
      ready = waiting.then((ok) => (ok && onForced(p)) || p.load(list, r.offset));
    } else if (sameClip && mediaOk && onForced(player)) {
      ready = Promise.resolve(true);   // the room switched to the upload this player already has
    } else {
      dropPre();
      player.comments = comments;
      ready = player.load(list, r.offset);
    }
    mediaOk = false;
    ready.then((ok) => {
      if (key !== mediaKey) return;
      mediaOk = ok;
      send({ t: "loaded", ok, idx: ok ? idxOf(player.current) : -1, forced: !!forced, hidden: document.hidden });
      if (player.lastError) console.info("[player] fell back:", player.lastError);
    });
  }
  if (state.phase === "paused" && mediaKey) { player.stop(); dropPre(); playing = false; mediaKey = null; }
}

// ------------------------------------------------------------------ lobby --
const CLIP_FIELDS = [
  ["roundSeconds", "Snippet length (seconds)"],
  ["blurFrom", "Blurred video appears at (% of the snippet)"],
  ["startMin", "Clip starts from (% into the song)"],
  ["startMax", "Clip starts by (% into the song)"],
];
// Shown under the mode tabs: the mode's own settings first, then the scoring and rules both modes use.
const MODE_TABS = [["ladder", "Points ladder"], ["royale", "Battle royale"], ["speed", "Speed royale"]];
const MODE_NAME = Object.fromEntries(MODE_TABS);
const NUM_FIELDS = [
  ["rounds", "Number of songs", "ladder"],
  ["lives", "Lives", "royale"],
  ["speedLives", "Lives", "speed"],
  ["roundsPerElimination", "Songs per elimination", "speed"],
  ["maxPoints", "Points at the start"],
  ["minPoints", "Points at the end"],
  ["hintStep", "Points lost once the release date shows"],
  ["videoStep", "Points lost once the blurred video shows"],
  ["orderStep", "Points lost per earlier correct guess"],
  ["wrongStep", "Points lost per wrong guess (from that song)"],
  ["breakSeconds", "Break between songs (seconds)"],
  ["guessLimit", "Guesses per song (0 = unlimited)"],
  ["lockoutSeconds", "Wait after a wrong guess (seconds)"],
  ["maxPlayers", "Max players"],
];
const FILTER_FIELDS = [
  ["yearFrom", "Released from (year, 0 = any)"],
  ["yearTo", "Released until (year, 0 = any)"],
  ["minScore", "VocaDB rating at least (0 = any)"],
  ["maxScore", "VocaDB rating at most (0 = any)"],
];

// Every singer in the bank, most songs first, with voicebank variants merged into one name.
let singerCache = null;
function allVocalists() {
  if (singerCache?.list === songList) return singerCache.names;
  const count = new Map();
  for (const e of songList) {
    for (const v of new Set((e.v || []).map((x) => x.replace(/\s+(V\d.*|NT|AI|SV|English|Append.*|\(.*\))$/i, "").trim()))) {
      count.set(v, (count.get(v) || 0) + 1);
    }
  }
  const names = [...count.entries()].sort((a, b) => b[1] - a[1]).map(([name]) => name);
  singerCache = { list: songList, names };
  return names;
}
const topVocalists = () => allVocalists().slice(0, 24);

// Every producer in the bank, most songs first.
let producerCache = null;
function allProducers() {
  if (producerCache?.list === songList) return producerCache.names;
  const count = new Map();
  for (const e of songList) for (const p of new Set(String(e.ar || "").split(/,\s*/).filter(Boolean))) count.set(p, (count.get(p) || 0) + 1);
  const names = [...count.entries()].sort((a, b) => b[1] - a[1]).map(([name]) => name);
  producerCache = { list: songList, names };
  return names;
}
const setFavs = (list) => send({ t: "settings", settings: { filters: { favProducers: [...list] } } });
const producerNamed = (text) => { const want = text.trim().toLowerCase(); return allProducers().find((v) => v.toLowerCase() === want); };

// The ban list (songs and producers that never play) is also kept in this browser, so a new room you host starts
// with it. It's sent once per room, and only if that room's list is still empty.
const BANS_KEY = "vmq:bans";
function setBans(change) {
  const f = state.settings.filters;
  const bans = { banSongs: f.banSongs || [], banProducers: f.banProducers || [], ...change };
  try { localStorage.setItem(BANS_KEY, JSON.stringify(bans)); } catch { /* storage off */ }
  send({ t: "settings", settings: { filters: bans } });
}
let bansRestoredFor = null;
function restoreBans() {
  if (!isHost() || state.phase !== "lobby" || bansRestoredFor === state.code) return;
  bansRestoredFor = state.code;
  const f = state.settings.filters;
  if ((f.banSongs || []).length || (f.banProducers || []).length) return;
  let saved = null;
  try { saved = JSON.parse(localStorage.getItem(BANS_KEY) || "null"); } catch { /* storage off */ }
  if (saved && ((saved.banSongs || []).length || (saved.banProducers || []).length)) {
    send({ t: "settings", settings: { filters: { banSongs: saved.banSongs || [], banProducers: saved.banProducers || [] } } });
  }
}
let banIndex = null;
const songById = () => { if (banIndex?.list !== songList) banIndex = { list: songList, byId: new Map(songList.map((e) => [e.i, e])), index: buildIndex(songList) }; return banIndex; };
const songLabel = (e) => { const t = shownTitles(e); return `${t.first}${e.ar ? ` (${e.ar})` : ""}`; };

function renderLobby() {
  const s = state.settings;
  const host = isHost();
  if (!lobbyBuilt) {
    const num = (key, label, extra = {}) => h("label", { class: "setting" }, h("span", {}, label),
      h("input", { type: "number", "data-key": key, ...extra, onchange: () => isHost() && sendSettings() }));
    const select = (key, label, options) => h("label", { class: "setting" }, h("span", {}, label),
      h("select", { "data-key": key, onchange: () => isHost() && sendSettings() },
        options.map(([v, t]) => h("option", { value: v }, t))));
    const check = (key, label) => h("label", { class: "check" },
      h("input", { type: "checkbox", "data-key": key, onchange: () => isHost() && sendSettings() }), ` ${label}`);
    $("#lobby").replaceChildren(h("section", { class: "panel lobby" },
      h("h2", { id: "lobby-title" }),
      h("div", { class: "settings-grid" },
        select("source", "Play clips from", [["nico", "NicoNico first, YouTube backup"], ["yt", "YouTube first, NicoNico backup"]]),
        check("blur", "Show the video blurred partway through, sharpening to the end"),
        check("popHint", "Show popularity (rank, views, favorites, likes, score) while guessing"),
        select("comments", "NicoNico comments", [["on", "On whenever the video shows"], ["off", "Off"]])),
      h("h3", { class: "section-label" }, "Which songs"),
      h("div", { class: "settings-grid" },
        select("poolMode", "Choose songs by", [["pools", "Pool mix (easy / medium / hard / random)"], ["range", "Custom VocaDB rank range"]])),
      h("div", { class: "settings-grid", "data-pm": "pools" }, POOLS.map(([k, label]) => num(`odds.${k}`, `${label}, chance %`, { min: 0, max: 100 }))),
      h("div", { class: "rank-range", "data-pm": "range" },
        h("div", { class: "setting" }, h("span", {}, "Only songs ranked between (1 = most viewed)"),
          h("b", { id: "rank-label" })),
        ...[["rankFrom", "From"], ["rankTo", "To"]].map(([k, label]) => h("label", { class: "range-row" }, h("span", {}, label),
          h("input", { type: "range", min: 1, max: 1500, step: 1, "data-key": `filters.${k}`,
            oninput: showRankLabel, onchange: () => isHost() && sendSettings() })))),
      h("h3", { class: "section-label" }, "Song filters"),
      h("div", { class: "settings-grid" }, FILTER_FIELDS.map(([k, label]) => num(`filters.${k}`, label, { min: 0 }))),
      h("div", { class: "vocalists", id: "vocalists" }),
      h("label", { class: "setting singer-add", id: "singer-add" }, h("span", {}, "Add any singer from the bank (type to search)"),
        h("input", { type: "text", list: "singer-list", id: "singer-input", placeholder: "e.g. GUMI, flower, Kafu…", autocomplete: "off",
          onchange: (e) => {
            const want = e.target.value.trim().toLowerCase();
            const name = allVocalists().find((v) => v.toLowerCase() === want);
            if (!name || !isHost()) return;
            const next = new Set(state.settings.filters.vocalists || []);
            next.add(name);
            e.target.value = "";
            send({ t: "settings", settings: { filters: { vocalists: [...next] } } });
          } }),
        h("datalist", { id: "singer-list" })),
      h("h3", { class: "section-label" }, "Favorite producers"),
      h("p", { class: "muted small" }, "Give producers their own share of the songs, from any rank. Each song has that chance of being theirs; the other songs come from the pools above and never include them."),
      h("div", { class: "fav-list", id: "fav-shares" }),
      h("div", { class: "vocalists", id: "fav-producers" }),
      h("label", { class: "setting singer-add", id: "producer-add" }, h("span", {}, "Add any producer from the bank (type to search)"),
        h("input", { type: "text", list: "producer-list", id: "producer-input", placeholder: "e.g. iyowa, PinocchioP…", autocomplete: "off",
          onchange: (e) => {
            const name = producerNamed(e.target.value);
            if (!name || !isHost()) return;
            e.target.value = "";
            setFavs(new Set([...(state.settings.filters.favProducers || []), name]));
          } }),
        h("datalist", { id: "producer-list" })),
      h("h3", { class: "section-label" }, "Ban list"),
      h("p", { class: "muted small" }, "These songs, and every song by these producers, never play. Your browser remembers the list for rooms you host."),
      h("div", { class: "vocalists", id: "ban-producers" }),
      h("div", { class: "vocalists", id: "ban-songs" }),
      h("div", { class: "settings-grid ban-add", id: "ban-add" },
        h("label", { class: "setting" }, h("span", {}, "Ban a producer (type to search)"),
          h("input", { type: "text", list: "producer-list", placeholder: "producer name", autocomplete: "off",
            onchange: (e) => {
              const name = producerNamed(e.target.value);
              if (!name || !isHost()) return;
              e.target.value = "";
              setBans({ banProducers: [...new Set([...(state.settings.filters.banProducers || []), name])] });
            } })),
        h("div", { class: "setting ban-song" }, h("span", {}, "Ban a song (type to search)"),
          h("input", { type: "text", id: "ban-song-input", placeholder: "song title", autocomplete: "off", oninput: showBanResults }),
          h("div", { class: "ban-results", id: "ban-results" }))),
      h("h3", { class: "section-label" }, "Clip"),
      h("div", { class: "settings-grid" }, CLIP_FIELDS.map(([k, label]) => num(k, label))),
      h("div", { class: "mode-box" },
        h("div", { class: "tabs", role: "tablist", "aria-label": "Game mode" }, MODE_TABS.map(([mode, label]) =>
          h("button", { class: "tab", role: "tab", "data-mode": mode, onclick: () => isHost() && send({ t: "settings", settings: { mode } }) }, label))),
        h("div", { class: "tab-panel", role: "tabpanel" },
          h("p", { class: "muted small mode-blurb", id: "mode-blurb" }),
          h("div", { class: "settings-grid" }, NUM_FIELDS.map(([k, label, only]) => {
            const el = num(k, label);
            if (only) el.dataset.only = only;
            return el;
          })))),
      h("p", { class: "muted small", id: "bank-note" }),
      h("div", { class: "row", id: "lobby-actions" })));
    lobbyBuilt = true;
  }
  $("#lobby-title").textContent = host ? "Room settings" : "Room settings (the host picks these)";
  for (const input of document.querySelectorAll("#lobby [data-key]")) {
    if (document.activeElement === input) continue;
    const [a, b] = input.dataset.key.split(".");
    const v = b ? s[a][b] : s[a];
    if (input.type === "checkbox") input.checked = !!v; else input.value = v ?? 0;
    input.disabled = !host;
  }
  for (const el of document.querySelectorAll("#lobby [data-only]")) el.hidden = el.dataset.only !== s.mode;
  for (const el of document.querySelectorAll("#lobby [data-pm]")) el.hidden = el.dataset.pm !== (s.poolMode || "pools");
  showRankLabel();
  for (const tab of document.querySelectorAll("#lobby .tab")) {
    const on = tab.dataset.mode === s.mode;
    tab.classList.toggle("on", on);
    tab.setAttribute("aria-selected", on);
    tab.disabled = !host && !on;
  }
  $("#mode-blurb").textContent = {
    ladder: "Everyone plays every song. Highest total after the last song wins.",
    royale: "Miss a song and you lose a life, even if nobody got it. Last player standing wins; players knocked out together draw.",
    speed: "Every few songs, the lowest scorer loses a life, so answering fast matters. Last player standing wins.",
  }[s.mode];
  const picked = new Set(s.filters.vocalists || []);
  $("#vocalists").replaceChildren(
    h("span", { class: "muted small" }, picked.size ? "Only songs sung by: " : "Singers (none picked = any): "),
    ...[...new Set([...picked, ...topVocalists()])].map((v) => h("button", {
      class: `chip ${picked.has(v) ? "on" : ""}`, disabled: !host,
      onclick: () => {
        const next = new Set(picked);
        if (next.has(v)) next.delete(v); else next.add(v);
        send({ t: "settings", settings: { filters: { vocalists: [...next] } } });
      } }, v)));
  const favs = new Set(s.filters.favProducers || []);
  const shares = s.favShares || {};
  const favTotal = [...favs].reduce((a, n) => a + (Number(shares[n]) || 0), 0);
  $("#fav-shares").replaceChildren(...[...favs].map((name) => h("div", { class: "fav-row" },
      h("span", { class: "fav-name" }, name),
      h("input", { type: "number", min: 0, max: 100, value: shares[name] ?? 0, disabled: !host, "aria-label": `Share of songs by ${name}, %`,
        onchange: (e) => isHost() && send({ t: "settings", settings: { favShares: { ...shares, [name]: Number(e.target.value) } } }) }),
      h("span", { class: "muted small" }, "% of songs"),
      host ? h("button", { class: "chip", title: `Remove ${name}`, onclick: () => { const next = new Set(favs); next.delete(name); setFavs(next); } }, "Remove") : null)),
    favs.size ? h("p", { class: `muted small${favTotal > 100 ? " form-error" : ""}` }, favTotal > 100
      ? `These add up to ${favTotal} %, so they're scaled down to fit 100 %: only these producers will play.`
      : `${favTotal} % from these producers, ${100 - favTotal} % from the pools.`) : "");
  const suggest = allProducers().filter((v) => !favs.has(v) && !(s.filters.banProducers || []).includes(v)).slice(0, 16);
  $("#fav-producers").replaceChildren(
    h("span", { class: "muted small" }, host ? "Add: " : ""),
    ...(host ? suggest.map((v) => h("button", { class: "chip", onclick: () => setFavs(new Set([...favs, v])) }, `+ ${v}`)) : []));
  $("#fav-producers").hidden = !host;
  restoreBans();
  const banP = s.filters.banProducers || [], banS = s.filters.banSongs || [];
  const unban = (label, fn) => h("button", { class: "chip on", disabled: !host, title: host ? "Take off the ban list" : "", onclick: fn }, host ? `${label} ✕` : label);
  $("#ban-producers").replaceChildren(h("span", { class: "muted small" }, banP.length ? "Banned producers: " : "No banned producers."),
    ...banP.map((n) => unban(n, () => setBans({ banProducers: banP.filter((x) => x !== n) }))));
  const byId = songById().byId;
  $("#ban-songs").replaceChildren(h("span", { class: "muted small" }, banS.length ? "Banned songs: " : "No banned songs."),
    ...banS.map((id) => unban(byId.has(id) ? songLabel(byId.get(id)) : `song #${id}`, () => setBans({ banSongs: banS.filter((x) => x !== id) }))));
  $("#ban-add").hidden = !host;
  const prods = allProducers();
  const pl = $("#producer-list");
  if (pl.dataset.n !== String(prods.length)) { pl.dataset.n = prods.length; pl.replaceChildren(...prods.map((v) => h("option", { value: v }))); }
  $("#producer-add").hidden = !host;
  const all = allVocalists();
  const dl = $("#singer-list");
  if (dl.dataset.n !== String(all.length)) { dl.dataset.n = all.length; dl.replaceChildren(...all.map((v) => h("option", { value: v }))); }
  $("#singer-add").hidden = !host || all.length <= 24;
  refreshMatchCount(s);
  const m = matchCount.key === matchKey(s) ? matchCount.n : null;
  $("#bank-note").textContent = !songList.length ? "The song bank looks empty. Run node scripts/setup.mjs (see the README)."
    : m == null ? `${fmt(songList.length)} songs in the bank.`
      : m === 0 ? "No songs match these settings. Loosen a filter, widen the rank range or turn on another pool."
        : `${fmt(m)} of ${fmt(songList.length)} songs match these settings.`
          + (s.mode === "ladder" && m < s.rounds ? ` That's fewer than ${s.rounds} songs, so some will repeat.` : "");
  $("#bank-note").classList.toggle("form-error", m === 0);
  const seated = state.players.filter((p) => p.role === "player" && p.connected).length;
  const need = s.mode === "ladder" ? 1 : 2;
  $("#lobby-actions").replaceChildren(host
    ? h("button", { class: "btn primary", disabled: seated < need || m === 0, onclick: () => send({ t: "start" }) },
      seated < need ? `Waiting for at least ${need} players` : m === 0 ? "No songs to play" : `Start (${seated} ${seated === 1 ? "player" : "players"})`)
    : h("p", { class: "muted" }, "Waiting for the host to start."));
}

// How many banked songs the lobby's pools and filters can pick from, asked from the server when they change.
let matchCount = { key: null, n: null };
let matchAsking = null;
const matchKey = (s) => JSON.stringify([s.poolMode, s.odds, s.filters, s.favShares]);
function refreshMatchCount(s) {
  const key = matchKey(s);
  if (matchCount.key === key || matchAsking === key) return;
  matchAsking = key;
  fetch(`${API}/bank/count`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ poolMode: s.poolMode, odds: s.odds, filters: s.filters, favShares: s.favShares }) })
    .then((res) => (res.ok ? res.json() : null))
    .then((data) => { if (data && matchAsking === key) { matchCount = { key, n: data.n }; if (state?.phase === "lobby") renderLobby(); } })
    .catch(() => {})
    .finally(() => { if (matchAsking === key) matchAsking = null; });
}

// Songs matching what's typed in the ban box; click one to ban it.
function showBanResults() {
  const q = $("#ban-song-input").value;
  const banned = new Set(state.settings.filters.banSongs || []);
  const hits = q.trim() ? search(songById().index, q, 8).filter((x) => !banned.has(x.entry.i)) : [];
  $("#ban-results").replaceChildren(...hits.map(({ entry }) => h("button", { class: "ban-hit", onclick: () => {
    $("#ban-song-input").value = "";
    $("#ban-results").replaceChildren();
    setBans({ banSongs: [...banned, entry.i] });
  } }, songLabel(entry))));
}

function showRankLabel() {
  const [a, b] = ["rankFrom", "rankTo"].map((k) => Number($(`[data-key="filters.${k}"]`).value));
  $("#rank-label").textContent = `#${fmt(Math.min(a, b))} to #${fmt(Math.max(a, b))}`;
}

function sendSettings() {
  const out = { odds: {}, filters: {} };
  for (const input of document.querySelectorAll("#lobby [data-key]")) {
    const [a, b] = input.dataset.key.split(".");
    const v = input.type === "checkbox" ? input.checked : ["number", "range"].includes(input.type) ? Number(input.value) : input.value;
    if (b) out[a][b] = v; else out[a] = v;
  }
  send({ t: "settings", settings: out });
}

// ------------------------------------------------------------------- game --
function renderHints() {
  const r = state.round;
  if (!r) { $("#hints").replaceChildren(); return; }
  const secs = state.settings.roundSeconds;
  const pop = r.popularity && !r.answer
    ? h("div", { class: "hint open" }, h("span", { class: "hint-label" }, "Popularity"), h("span", {}, songFactsText(r.popularity)))
    : null;
  $("#hints").replaceChildren(...r.hintKeys.map((k) => {
    const v = r.hints[k];
    const text = v == null ? `shows at ${Math.round(r.hintAt[k] * secs)}s` : Array.isArray(v) ? v.join(", ") : v;
    return h("div", { class: `hint ${v == null ? "locked" : "open"}` }, h("span", { class: "hint-label" }, HINT_LABEL[k] || k), h("span", {}, text));
  }), ...(pop ? [pop] : []));
}

function renderGuessBox() {
  const box = $("#guess-area");
  const r = state.round;
  const mine = me();
  const say = (cls, text) => { box.replaceChildren(h("p", { class: `panel ${cls}` }, text)); guessKey = null; };
  if (state.phase !== "round" || !mine || !r) { box.replaceChildren(); guessKey = null; return; }
  if (mine.role === "spectator") return say("muted", "You joined mid-game, so you're watching this one.");
  if (mine.correct) return say("got", `You got it! +${fmt(mine.points)}`);
  if (mine.fun) return say("got", "You got it! (No points, you're out.)");
  if (state.settings.guessLimit && mine.guesses >= state.settings.guessLimit) return say("muted", "No guesses left this song.");
  const key = `${r.number}:${r.startedAt}`;
  if (guessKey !== key) { guessKey = key; box.replaceChildren(makePicker()); }
  $("#skip-btn").textContent = mine.skip ? "Skip voted (undo)" : "Vote to skip";
  $("#guess-note").textContent = mine.alive ? "" : "You're out, so guesses are just for fun.";
}

// "Hatsune Miku, GUMI, IA +2 more": the first few singers, then a count.
function singersText(list = [], shown = 3) {
  if (!list.length) return "";
  const extra = list.length - shown;
  return list.slice(0, shown).join(", ") + (extra > 0 ? ` +${extra} more` : "");
}

function makePicker() {
  const input = h("input", { type: "text", id: "guess", placeholder: "Song title, producer or singer…", autocomplete: "off", "aria-autocomplete": "list", "aria-controls": "sug" });
  const list = h("ul", { class: "sug", id: "sug", role: "listbox", hidden: true });
  let hits = [], sel = -1;
  const pick = (hit) => {
    if (!hit) return;
    send({ t: "guess", id: hit.entry.i, name: shownTitles(hit.entry).first });
    input.value = "";
    list.hidden = true;
  };
  const show = () => {
    const q = input.value.trim();
    if (!q) { hits = []; list.hidden = true; return; }
    if (!songList.length) refreshSongs();   // the page may have opened before the bank was uploaded
    hits = search(index, q, 12);
    sel = hits.length ? 0 : -1;
    const empty = songList.length ? "No songs match. Try another title, the producer or a singer." : "Loading the song list…";
    // Each row: English title, Japanese title, then producer and singers, with the searched words highlighted.
    // A match on some other title (romaji, another language) is named in small text so the row makes sense.
    const marked = (text) => highlightParts(text, q).map((part) => (part.hit ? h("mark", {}, part.text) : part.text));
    list.replaceChildren(...(hits.length ? hits.map((hit, k) => {
      const e = hit.entry, t = shownTitles(e);
      const other = hit.matched && ![t.first, t.second, ...String(e.ar || "").split(/,\s*/), ...(e.v || [])].includes(hit.matched) ? hit.matched : null;
      const viaArtist = e.pa?.includes(other) || e.va?.includes(other);   // matched an artist's other name: no extra line
      return h("li", { role: "option", class: k === sel ? "on" : "", onmousedown: (ev) => { ev.preventDefault(); pick(hit); } },
        h("span", { class: "s-title" }, ...marked(t.first)),
        t.second ? h("span", { class: "s-alt" }, ...marked(t.second)) : null,
        other && !viaArtist ? h("span", { class: "s-meta" }, "also called ", ...marked(other)) : null,
        h("span", { class: "s-meta" }, ...marked(e.ar || ""), e.v?.length ? " · feat. " : "", ...marked(singersText(e.v))));
    }) : [h("li", { class: "empty" }, empty)]));
    list.hidden = false;
  };
  pickerShow = show;
  input.addEventListener("input", show);
  input.addEventListener("focus", show);
  input.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown" && hits.length) { e.preventDefault(); sel = (sel + 1) % hits.length; }
    else if (e.key === "ArrowUp" && hits.length) { e.preventDefault(); sel = (sel - 1 + hits.length) % hits.length; }
    else if (e.key === "Enter") { e.preventDefault(); pick(hits[sel]); return; }
    else if (e.key === "Escape") { list.hidden = true; return; }
    else return;
    [...list.children].forEach((li, k) => li.classList.toggle("on", k === sel));
  });
  input.addEventListener("blur", () => setTimeout(() => { list.hidden = true; }, 100));
  setTimeout(() => input.focus(), 0);
  return h("div", { class: "guess" },
    h("div", { class: "picker" }, input, list),
    h("div", { class: "row guess-row" },
      h("span", { class: "muted small", id: "guess-note" }),
      h("span", { class: "lockout", id: "lockout", hidden: true }, "Wrong! Wait a moment…"),
      h("button", { class: "btn small", id: "skip-btn", onclick: () => send({ t: "skip" }) }, "Vote to skip")));
}

// VocaDB's numbers for the song (also shown as the popularity hint while guessing): popularity rank, favorites, likes (score = 3 per favorite + 2 per like), score.
function songFacts(a) {
  return h("div", { class: "song-facts" }, songFactsText(a));
}

function songFactsText(a) {
  const facts = [a.rank ? `#${fmt(a.rank)} most viewed` : "Outside the top 1,500"];
  facts.push(a.views?.total ? `▶ ${fmt(a.views.total)} views (YouTube ${fmt(a.views.yt)} + NicoNico ${fmt(a.views.nico)})` : "▶ views not counted yet");
  if (a.favorites != null) {
    facts.push(`❤ ${fmt(a.favorites)} favorites`);
    const likes = Math.max(0, Math.round((a.score - 3 * a.favorites) / 2));
    facts.push(`👍 ${fmt(likes)} likes`);
  }
  if (a.score) facts.push(`rating score ${fmt(a.score)}`);
  return facts.join(" · ");
}

function renderAnswer() {
  const box = $("#answer");
  const r = state.round;
  if (!r || !r.answer) { box.replaceChildren(); return; }
  const a = r.answer, mine = me();
  // The more commonly used title first (English or original), then the other one and the romaji.
  // The original title is shown in romaji when there is one; Japanese script comes last.
  const orig = a.romaji || a.original;
  const first = a.mainTitle === "orig" && orig ? orig : a.title;
  const other = [...new Set([a.title, orig, a.original].filter((x) => x && x !== first))].join(" · ");
  const actions = state.phase === "over"
    ? [h("span", { class: "muted small", id: "lobby-in" }), isHost() ? h("button", { class: "btn primary", onclick: () => send({ t: "lobby" }) }, "Back to the lobby") : null]
    : [h("span", { class: "muted small", id: "next-in" }),
      mine?.alive && mine.role === "player" ? h("button", { class: "btn", onclick: () => send({ t: "skip" }) }, mine.ready ? "Ready ✓" : "Ready for the next song") : null];
  const winners = state.phase === "over" ? state.players.filter((p) => p.place === 1).map((p) => p.name) : [];
  const watch = player?.current;
  box.replaceChildren(h("section", { class: "panel answer" },
    winners.length ? h("p", { class: "winner" }, `🏆 ${winners.join(" and ")} win${winners.length > 1 ? "" : "s"}!`) : null,
    h("div", { class: "muted small" }, r.endedBy === "skip" ? "Skipped. It was…" : "It was…"),
    h("h2", { class: "answer-title" }, first),
    other ? h("div", { class: "muted" }, other) : null,
    h("div", {}, [a.producers.length ? `by ${a.producers.join(", ")}` : a.artist, a.vocalists.length ? `feat. ${a.vocalists.join(", ")}` : null, a.published ? a.published.slice(0, 4) : null].filter(Boolean).join(" · ")),
    songFacts(a),
    a.stats?.tries ? h("div", { class: "solve-rate" },
      h("b", {}, `${Math.round((100 * a.stats.solves) / a.stats.tries)}%`),
      ` of players have gotten this one (${fmt(a.stats.solves)} of ${fmt(a.stats.tries)}, over ${fmt(a.stats.plays)} ${a.stats.plays === 1 ? "game" : "games"})`) : null,
    h("div", { class: "row" },
      h("a", { href: `https://vocadb.net/S/${a.id}`, target: "_blank", rel: "noopener" }, "VocaDB"),
      isHost() ? ((state.settings.filters.banSongs || []).includes(a.id)
        ? h("span", { class: "muted small" }, "On the ban list")
        : h("button", { class: "btn small", title: "This song won't play again in this room", onclick: () => {
          const f = state.settings.filters;
          try { localStorage.setItem(BANS_KEY, JSON.stringify({ banSongs: [...(f.banSongs || []), a.id], banProducers: f.banProducers || [] })); } catch { /* storage off */ }
          send({ t: "ban", songId: a.id });
        } }, "Ban this song")) : null,
      watch ? h("a", { href: watch.svc === "nico" ? `https://www.nicovideo.jp/watch/${watch.id}` : `https://youtu.be/${watch.id}`, target: "_blank", rel: "noopener" }, watch.svc === "nico" ? "Watch on NicoNico" : "Watch on YouTube") : null),
    h("div", { class: "row" }, ...actions)));
}

// Every 200 ms: countdowns, the timer bar, the blur, the live points, and starting the clip on time.
function tick() {
  if (!state || !state.round) return;
  const r = state.round, s = state.settings, now = serverNow();
  const veil = $("#veil"), cd = $("#countdown"), bar = $("#timebar"), media = $("#media");
  if (state.phase !== "round") media.classList.remove("clickable");
  if (!veil) return;
  const showVeil = (text) => { veil.hidden = false; veil.textContent = text; };
  if (state.phase === "loading") {
    const ready = state.players.filter((p) => p.loaded).length;
    const left = r.loadUntil ? Math.max(0, Math.ceil((r.loadUntil - now) / 1000)) : null;
    // Not covered by the veil: a player that's drawn over may refuse to start, even muted.
    veil.hidden = true;
    hideMediaNow(media);
    $("#stage-note").textContent = `Loading the clip… ${ready}/${state.players.filter((p) => p.connected).length} ready${left !== null ? ` (starting in ${left}s at most)` : ""}`;
    cd.textContent = "";
    bar.style.width = "100%";
  } else if (state.phase === "round") {
    const total = s.roundSeconds * 1000;
    const left = Math.max(0, Math.min(total, r.endsAt - now));
    const frac = left / total;
    if (now >= r.startedAt && !playing && mediaOk) {
      if (now - r.startedAt > 1500) catchUp();   // loaded late: jump to where everyone else is
      else { playing = true; soundCheckAt = now + 2500; player.play(volume()); }
    }
    // If the browser blocked the sound, retry once quietly. If it's still blocked, only a click inside the video
    // player itself can start it (a button on our page can't reach into NicoNico's or YouTube's player), so pause
    // the clip and ask for a click on the video area. Once it's playing, jump to where everyone else is.
    const blocked = playing && mediaOk && now >= soundCheckAt && now < r.endsAt && !player.isPlaying();
    if (clickWait && player.isPlaying()) { clickWait = false; catchUp(); }
    else if (blocked && !soundRetried) { soundRetried = true; window.vqDebug?.("sound check failed, retrying:", player.describe()); catchUp(); }
    else if (blocked && !clickWait) { clickWait = true; window.vqDebug?.("still blocked, asking for a click:", player.describe()); player.pause(); }
    media.classList.toggle("clickable", clickWait && now < r.endsAt);
    // The video gives too much away (titles, lyrics, art), so it stays hidden until the blur hint starts.
    const blurAt = 1 - (s.blurFrom ?? 50) / 100;          // as a share of time left
    const videoShown = s.blur && frac <= blurAt;
    // While hidden, the video is blurred and darkened to nothing rather than covered: NicoNico and YouTube players
    // won't play sound while something is drawn over them (Ethan's test, Dec 7), but they do while filtered.
    const note = $("#stage-note");
    if (!mediaOk) showVeil("This clip won't play here. Use the hints!");
    else veil.hidden = true;
    note.textContent = clickWait && now < r.endsAt ? (IOS ? "🔇 Tap here (the video area) to turn on sound. On iPhone this should only be needed once per game."
      : "🔇 Your browser blocked the sound. Click here (the video area) to start it.")
      : !mediaOk || videoShown ? "" : now < r.startedAt ? "Get ready…" : "🎵 Listen…";
    if (videoShown) media.style.filter = `blur(${(BLUR_END + (BLUR_START - BLUR_END) * (blurAt > 0 ? frac / blurAt : 0)).toFixed(1)}px)`;
    else hideMediaNow(media);
    cd.textContent = now < r.startedAt ? "" : Math.ceil(left / 1000);
    bar.style.width = `${frac * 100}%`;
    const pts = $("#points-now");
    if (pts) {
      const before = state.players.filter((p) => p.alive && p.correct).length;
      const videoOn = s.blur && 1 - frac >= s.blurFrom / 100;
      const base = Math.max(s.minPoints, Math.round(s.minPoints + (s.maxPoints - s.minPoints) * frac - s.hintStep * r.revealed.length
        - s.orderStep * before - (videoOn ? s.videoStep || 0 : 0)));
      pts.textContent = fmt(Math.max(0, base - (s.wrongStep || 0) * (me()?.wrong?.length || 0)));   // what your answer is worth now
    }
    const lock = $("#lockout");
    if (lock) lock.hidden = !(me() && now < me().lockedUntil);
  } else {
    if (mediaOk) veil.hidden = true; else showVeil("");
    $("#stage-note").textContent = "";
    media.style.filter = "";
    cd.textContent = "";
    bar.style.width = "0";
  }
  const next = $("#next-in");
  if (next && r.nextAt) next.textContent = `Next song in ${Math.max(0, Math.ceil((r.nextAt - now) / 1000))}…`;
  const lobby = $("#lobby-in");
  if (lobby && r.lobbyAt) lobby.textContent = `Back to the lobby in ${Math.max(0, Math.ceil((r.lobbyAt - now) / 1000))}…`;
}
setInterval(tick, 200);

// ------------------------------------------------------------------- start --
await loadSongs();
if (code && savedName()) enterRoom(code); else showLanding();
