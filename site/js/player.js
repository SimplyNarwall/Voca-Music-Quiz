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
const LOAD_TIMEOUT_MS = 6_000;    // per upload; the server starts the round after 8 s regardless
const SEEK_GRACE_MS = 2_000;     // after seeking, call it ready even if the position report is slow
const debug = new URLSearchParams(location.search).has("debug");
const log = (...a) => { if (debug) console.log("[player]", ...a); };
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

  async load(media, offset) {
    const token = ++this.loadToken;
    this.stop();
    for (const m of media || []) {
      if (token !== this.loadToken) return false;
      try {
        log("trying", m.svc, m.id, "at", offset);
        const ok = m.svc === "nico" ? await this.loadNico(m.id, offset, token) : await this.loadYT(m.id, offset, token);
        if (ok && token === this.loadToken) { this.current = m; log("ready", m.svc, m.id); return true; }
      } catch (err) {
        log("failed", m.svc, m.id, err?.message || err);
      }
      this.stop();
    }
    return false;
  }

  play(volume = this.volume) {
    this.volume = volume;
    if (!this.current) return;
    if (this.current.svc === "nico") {
      this.nicoSend("mute", { mute: false });
      this.nicoSend("volumeChange", { volume });
      this.nicoSend("play");
      if (this.nico?.needSeek) { this.nicoSend("seek", { time: this.nico.needSeek * 1000 }); this.nico.needSeek = 0; }
    } else if (this.yt) {
      this.yt.unMute();
      this.yt.setVolume(Math.round(volume * 100));
      this.yt.playVideo();
    }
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
        clearTimeout(timer);
        if (this.nico) this.nico.pending = null;
        ok ? resolve(true) : reject(new Error(why));
      };
      const timer = setTimeout(() => done(false, "timed out"), LOAD_TIMEOUT_MS);
      this.nico = { frame, playerId, seeked: false, pending: { offset, done, token } };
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
    const p = this.nico.pending;
    if (!p) return;   // already loaded; nothing to do with later events
    if (m.eventName === "loadComplete") {
      this.nicoSend("mute", { mute: true });
      this.nicoSend("commentVisibilityChange", { commentVisibility: this.comments !== false });
      this.nicoSend("play");
    } else if (m.eventName === "playerStatusChange" && m.data?.playerStatus === 2 && !this.nico.seeked) {
      this.nico.seeked = true;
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
      new Promise((_, reject) => setTimeout(() => reject(new Error("YouTube player didn't start")), LOAD_TIMEOUT_MS))]);
    if (token !== this.loadToken) return false;
    this.box.dataset.svc = "yt";
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.ytWaiter = null; reject(new Error("timed out")); }, LOAD_TIMEOUT_MS);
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
