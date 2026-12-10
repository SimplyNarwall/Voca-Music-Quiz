// The clip player: NicoNico's embed (postMessage API) and YouTube's IFrame API behind one interface.
//
//   load(media, offset) -> Promise<boolean>   buffer the first upload that works, muted and paused at offset
//   play(volume)                               unmute and play (called at the round's start time)
//   stop()                                     stop and remove the video
//   setVolume(0..1)
//
// NicoNico's embed API is unofficial; what works (tested Dec 2026): embed.nicovideo.jp/watch/<id>?jsapi=1&playerId=N,
// messages { eventName, playerId, sourceConnectorType: 1, data }. Commands: play, pause, seek {time: ms, only once
// playing}, mute {mute}, volumeChange {volume 0..1}. Events: loadComplete, playerStatusChange {playerStatus: 2 = playing},
// playerMetadataChange {currentTime: ms}, error. Add ?debug to the page address to log every event.

const NICO = "https://embed.nicovideo.jp";
const LOAD_TIMEOUT_MS = 7_000;    // per upload; the server starts the round after 10 s regardless
const SEEK_GRACE_MS = 2_000;
const NICO_START_MS = 6_000;     // after NicoNico's player has loaded, how long its video may take to start     // after seeking, call it ready even if the position report is slow
const debug = new URLSearchParams(location.search).has("debug");
// With ?debug, player events are logged to the console and kept for a "Copy debug log" button (bottom right).
const debugLines = [];
const log = (...a) => {
  if (!debug) return;
  console.log("[player]", ...a);
  debugLines.push(`${new Date().toISOString().slice(11, 19)} ${a.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(" ")}`);
  if (debugLines.length > 400) debugLines.shift();
};
window.vqDebug = log;
if (debug) {
  const btn = document.createElement("button");
  btn.textContent = "Copy debug log";
  btn.className = "btn small";
  btn.style.cssText = "position:fixed;right:10px;bottom:10px;z-index:50";
  btn.onclick = async () => {
    try { await navigator.clipboard.writeText(debugLines.join("\n")); btn.textContent = `Copied ${debugLines.length} lines`; }
    catch { btn.textContent = "Copy failed"; }
    setTimeout(() => { btn.textContent = "Copy debug log"; }, 2500);
  };
  document.body.append(btn);
}
// iPhone and iPad (iPadOS says it's a Mac, but Macs have no touch screen). Safari there only lets a video play with
// sound after a tap inside that video's own player, and NicoNico needs a fresh player (a new iframe) for every song,
// so every song would ask for a tap. YouTube's player is made once and reused for every song, so after one tap it
// keeps its sound. So these devices try YouTube first and keep a single player (no buffering the next song ahead).
export const IOS = /iPhone|iPad|iPod/.test(navigator.userAgent)
  || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
let nicoPlayerSeq = 0;          // shared, so two players on the page never answer each other's messages
let ytApi = null;               // YouTube's script loads once for the whole page
function loadYTApi() {
  ytApi ??= new Promise((resolve, reject) => {
    window.onYouTubeIframeAPIReady = () => resolve(window.YT);
    const s = document.createElement("script");
    s.src = "https://www.youtube.com/iframe_api";
    s.onerror = () => { ytApi = null; s.remove(); reject(new Error("YouTube script blocked")); };
    document.head.append(s);
  });
  return ytApi;
}

export class ClipPlayer {
  constructor(box) {
    this.box = box;              // element the video goes in
    this.current = null;         // { svc, id } now loaded
    this.nico = null;            // { frame, id }
    this.yt = null;
    this.ytReady = null;
    this.volume = 0.6;
    this.loadToken = 0;
    window.addEventListener("message", (e) => this.onNico(e));
  }

  // timeout: how long each upload gets. NicoNico's player is slow to start, so the break's preload gives it longer.
  async load(media, offset, { timeout = LOAD_TIMEOUT_MS } = {}) {
    this.timeoutMs = timeout;
    this.lastError = null;
    const token = ++this.loadToken;
    this.stop();
    const list = IOS ? [...(media || []).filter((m) => m.svc === "yt"), ...(media || []).filter((m) => m.svc !== "yt")] : media || [];
    for (const m of list) {
      if (token !== this.loadToken) return false;
      try {
        log("trying", m.svc, m.id, "at", offset);
        const ok = m.svc === "nico" ? await this.loadNico(m.id, offset, token) : await this.loadYT(m.id, offset, token);
        if (ok && token === this.loadToken) { this.current = m; log("ready", m.svc, m.id); return true; }
      } catch (err) {
        this.lastError = `${m.svc}: ${err?.message || err}`;
        log("failed", m.svc, m.id, err?.message || err);
      }
      this.stop();
    }
    return false;
  }

  // at = where in the song to be (seconds), for catching up when playback started late; omit to play from where it's parked.
  play(volume = this.volume, at = null) {
    this.volume = volume;
    if (!this.current) return;
    log("play", this.current.svc, this.current.id, "at", at, "activation", navigator.userActivation?.hasBeenActive);
    if (this.current.svc === "nico") {
      // NicoNico's player pauses itself when it seeks (Ethan's debug log: play, then seek -> status 3 = paused,
      // and it stays paused). So seek first, and keep asking it to play until it really is (see onNico).
      this.nico.wantPlay = true;
      this.nico.kicks = 0;
      this.nicoSend("mute", { mute: false });
      this.nicoSend("volumeChange", { volume });
      const seekTo = at ?? this.nico?.needSeek;
      if (seekTo) { this.nicoSend("seek", { time: Math.round(seekTo * 1000) }); this.nico.needSeek = 0; }
      this.nicoSend("play");
    } else if (this.yt) {
      this.yt.unMute();
      this.yt.setVolume(Math.round(volume * 100));
      if (at != null) this.yt.seekTo(at, true);
      this.yt.playVideo();
    }
  }

  // Is sound actually coming out? Browsers can block unmuted playback in a tab nobody has clicked in yet.
  // For the ?debug log: what the player last reported.
  describe() {
    if (this.current?.svc === "nico") { const n = this.nico || {}; return `nico status ${n.status} muted ${n.muted} lastTime ${n.lastTime} ${Date.now() - (n.lastTimeAt || 0)}ms ago`; }
    try { return `yt state ${this.yt.getPlayerState()} muted ${this.yt.isMuted()}`; } catch { return "no player"; }
  }

  isPlaying() {
    if (!this.current) return true;   // nothing to play
    if (this.current.svc === "nico") {
      const n = this.nico;
      return !!n && n.status === 2 && n.muted !== true && Date.now() - (n.lastTimeAt || 0) < 2000;
    }
    try { return this.yt.getPlayerState() === 1 && !this.yt.isMuted(); } catch { return false; }
  }

  // Pause without unloading. Used when the browser blocked the sound: a paused player starts with sound when the
  // player itself is clicked, while a muted one that's still running would just pause on that click.
  pause() {
    if (this.current?.svc === "nico") { if (this.nico) this.nico.wantPlay = false; this.nicoSend("pause"); }
    else if (this.current?.svc === "yt" && this.yt) { try { this.yt.pauseVideo(); } catch { /* not ready */ } }
  }

  stop() {
    this.current = null;
    if (this.nico) { this.nico.frame.remove(); this.nico = null; }
    if (this.yt) { try { this.yt.stopVideo(); } catch { /* not ready */ } }
    this.box.dataset.svc = "";
  }

  // Unverified: the embed reports showComment in playerMetadataChange, and commentVisibilityChange is the
  // command name other embed users use. With ?debug the metadata log shows whether it took effect.
  setComments(on) {
    this.comments = on;
    if (this.current?.svc === "nico" || this.nico) this.nicoSend("commentVisibilityChange", { commentVisibility: !!on });
  }

  setVolume(v) {
    this.volume = v;
    if (this.current?.svc === "nico") this.nicoSend("volumeChange", { volume: v });
    else if (this.current?.svc === "yt" && this.yt) this.yt.setVolume(Math.round(v * 100));
  }

  // ------------------------------------------------------------- NicoNico --
  loadNico(id, offset, token) {
    return new Promise((resolve, reject) => {
      const playerId = String(++nicoPlayerSeq);
      const frame = document.createElement("iframe");
      frame.allow = "autoplay; fullscreen";
      frame.className = "clip-frame";
      frame.src = `${NICO}/watch/${encodeURIComponent(id)}?jsapi=1&playerId=${playerId}`;
      const done = (ok, why) => {
        clearTimeout(this.nico?.timer ?? timer);
        if (this.nico) this.nico.pending = null;
        ok ? resolve(true) : reject(new Error(why));
      };
      const timer = setTimeout(() => done(false, `timed out (${this.nico?.status ? `status ${this.nico.status}` : this.nico?.loaded ? "loaded, never played" : "never loaded"})`), this.timeoutMs || LOAD_TIMEOUT_MS);
      this.nico = { frame, playerId, seeked: false, timer, pending: { offset, done, token } };
      this.box.dataset.svc = "nico";
      this.box.append(frame);
    });
  }

  nicoSend(eventName, data) {
    const n = this.nico;
    if (!n) return;
    n.frame.contentWindow?.postMessage({ eventName, playerId: n.playerId, sourceConnectorType: 1, ...(data ? { data } : {}) }, NICO);
  }

  onNico(e) {
    if (e.origin !== NICO || !this.nico) return;
    const m = e.data || {};
    if (String(m.playerId) !== this.nico.playerId) return;
    if (m.eventName !== "playerMetadataChange" || (debug && Math.random() < 0.05)) log("nico", m.eventName, JSON.stringify(m.data || {}));
    if (m.eventName === "playerStatusChange") this.nico.status = m.data?.playerStatus;
    if (m.eventName === "playerMetadataChange") {
      if (typeof m.data?.muted === "boolean") this.nico.muted = m.data.muted;
      if (typeof m.data?.currentTime === "number") { this.nico.lastTime = m.data.currentTime; this.nico.lastTimeAt = Date.now(); }
    }
    const p = this.nico.pending;
    if (!p) {
      // Loaded and meant to be playing: if a seek left it paused (status 3), or a seek finished while it isn't
      // playing, ask again. A few times only, so a real block still ends up asking for a click.
      const n = this.nico;
      const stalled = (m.eventName === "playerStatusChange" && m.data?.playerStatus === 3)
        || (m.eventName === "seekStatusChange" && m.data?.seekStatus === 0 && n.status !== 2);
      if (n.wantPlay && stalled && n.kicks < 4) {
        n.kicks += 1;
        log("nico stalled after play, asking again", n.kicks);
        setTimeout(() => { if (this.nico === n && n.wantPlay && n.status !== 2) this.nicoSend("play"); }, 150);
      }
      return;
    }
    if (m.eventName === "loadComplete") {
      this.nico.loaded = true;
      // The video exists and the player is up; starting the stream can still take a few seconds, so allow more time.
      clearTimeout(this.nico.timer);
      this.nico.timer = setTimeout(() => p.done(false, `timed out after loading (status ${this.nico?.status})`), NICO_START_MS);
      this.nicoSend("mute", { mute: true });
      this.nicoSend("commentVisibilityChange", { commentVisibility: this.comments !== false });
      this.nicoSend("play");
    } else if (m.eventName === "playerStatusChange" && m.data?.playerStatus === 2 && !this.nico.seeked) {
      this.nico.seeked = true;
      clearTimeout(this.nico.timer);   // it plays: from here it's ready within SEEK_GRACE_MS, whatever the seek does
      if (p.offset > 0) {
        this.nicoSend("seek", { time: p.offset * 1000 });
        // Some videos report their position late; don't hold everyone up for it. play() seeks again.
        setTimeout(() => { if (this.nico?.pending === p) { this.nicoSend("pause"); this.nico.needSeek = p.offset; p.done(true); } }, SEEK_GRACE_MS);
      } else { this.nicoSend("pause"); p.done(true); }
    } else if (m.eventName === "playerMetadataChange" && this.nico.seeked && p.offset > 0
      && m.data?.currentTime >= p.offset * 1000 - 1500) {
      this.nicoSend("pause");
      p.done(true);
    } else if (m.eventName === "error") {
      p.done(false, `nico error ${JSON.stringify(m.data || {})}`);
    }
  }

  // -------------------------------------------------------------- YouTube --
  ensureYT() {
    if (!this.ytReady) {
      this.ytReady = this.makeYT();
      this.ytReady.catch(() => { this.ytReady = null; });   // try again next time
    }
    return this.ytReady;
  }

  makeYT() {
    return loadYTApi().then((YT) => new Promise((resolve) => {
      const holder = document.createElement("div");
      holder.className = "yt-holder";
      this.box.append(holder);
      this.yt = new YT.Player(holder, {
        playerVars: { controls: 0, disablekb: 1, rel: 0, playsinline: 1, iv_load_policy: 3 },
        events: {
          onReady: () => resolve(this.yt),
          onStateChange: (e) => this.ytWaiter?.(e.data),
          onError: (e) => this.ytWaiter?.(`error ${e.data}`),
        },
      });
    }));
  }

  async loadYT(id, offset, token) {
    const yt = await Promise.race([this.ensureYT(),
      new Promise((_, reject) => setTimeout(() => reject(new Error("YouTube player didn't start")), this.timeoutMs || LOAD_TIMEOUT_MS))]);
    if (token !== this.loadToken) return false;
    this.box.dataset.svc = "yt";
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.ytWaiter = null; reject(new Error("timed out")); }, this.timeoutMs || LOAD_TIMEOUT_MS);
      this.ytWaiter = (st) => {
        if (typeof st === "string") { clearTimeout(timer); this.ytWaiter = null; reject(new Error(st)); return; }
        if (st === 1) {   // playing: park it at the offset, paused
          clearTimeout(timer);
          this.ytWaiter = null;
          yt.pauseVideo();
          yt.seekTo(offset, true);
          resolve(true);
        }
      };
      yt.mute();
      yt.loadVideoById({ videoId: id, startSeconds: offset });
    });
  }
}
