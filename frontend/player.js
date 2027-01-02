import { trText, onLanguage } from "./i18n.js";
import { bindFavorite } from "./favorites.js";
import { applyCoverAmbient, fmtTime, toast } from "./utils.js";

const PREFS_KEY = "encore_prefs_v3";
let PLAY_MODES;
onLanguage(() => { PLAY_MODES = { order: trText("index.029"), shuffle: trText("player.001"), repeat_one: trText("player.002") }; });
const MODE_ORDER = Object.keys(PLAY_MODES);

function loadPrefs() {
  try {
    const raw = JSON.parse(localStorage.getItem(PREFS_KEY) || "{}");
    return {
      previewChorus: raw.previewChorus === true, // Default OFF
      hoverPreview: raw.hoverPreview === true, // Opt-in (no sudden autoplay on mouse hover)
      autoNext: raw.autoNext !== false,
      playMode: MODE_ORDER.includes(raw.playMode) ? raw.playMode : "order",
    };
  } catch {
    return { previewChorus: false, hoverPreview: false, autoNext: true, playMode: "order" };
  }
}

class PlayerController {
  constructor() {
    this.volume = 0.78;
    this.audio = new Audio();
    this.audio.preload = "auto";
    this.audio.volume = this.volume;

    // Dedicated temporary preview / ambient chorus channel (never alters bottom player bar!)
    this.previewAudio = new Audio();
    this.previewAudio.preload = "auto";
    this.previewVolumeRatio = 0.7;
    this.previewAudio.volume = this.volume * this.previewVolumeRatio;
    this.previewTrack = null;
    this._pendingPreviewTrack = null;
    this.previewContext = ""; // "hover" | "ambient" | ""
    this.previewEl = null;
    this.previewFadeToken = 0;
    this.previewFadingOut = false;
    this.previewHintShown = false;
    this.previewSeekTimer = null;
    this.previewPending = null;
    this.ambientListeners = new Set();
    this.audioUnlocked = false;
    this.onEmptyPlay = null;

    this._installAutoplayUnlock();

    const prefs = loadPrefs();
    this.previewChorus = prefs.previewChorus;
    this.hoverPreview = prefs.hoverPreview;
    this.autoNext = prefs.autoNext;
    this.playMode = prefs.playMode;

    this.current = null;
    this.queue = [];
    this.queueIdx = -1;
    this.queueOrigin = null;
    this.priorityCount = 0;
    this.compatible = new Set();
    this.pendingSeekSec = null;
    this.listeners = new Set();

    this.bar = document.getElementById("player-bar");
    this.cover = document.getElementById("player-cover");
    this.title = document.getElementById("player-title");
    this.artist = document.getElementById("player-artist");
    this.curEl = document.getElementById("player-current");
    this.durEl = document.getElementById("player-duration");
    this.fill = document.getElementById("player-progress-fill");
    this.chorusMarker = document.getElementById("player-chorus-marker");
    this.iconPlay = document.getElementById("icon-play");
    this.iconPause = document.getElementById("icon-pause");
    this.favBtn = document.getElementById("player-fav-btn");
    this.roamBtn = document.getElementById("player-roam-btn");
    this.detailBtn = document.getElementById("player-detail-btn");
    this.autoBtn = document.getElementById("toggle-auto-next");
    this.modeBtn = document.getElementById("player-mode-btn");
    this.iconModeOrder = document.getElementById("icon-mode-order");
    this.iconModeShuffle = document.getElementById("icon-mode-shuffle");
    this.iconModeOne = document.getElementById("icon-mode-one");

    this.onRoamClick = null;
    this.onDetailClick = null;
    this.onArtistClick = null;

    document.body.classList.toggle("player-idle", !this.current);
    this._bindEvents();
    this._syncUI();
  }

  setPreference(key, val) {
    this[key] = key === "playMode" ? String(val) : Boolean(val);
    try {
      localStorage.setItem(
        PREFS_KEY,
        JSON.stringify({
          previewChorus: this.previewChorus,
          hoverPreview: this.hoverPreview,
          autoNext: this.autoNext,
          playMode: this.playMode,
        })
      );
    } catch {
      // ignore
    }
    this._syncUI();
    if (key === "autoNext" || key === "playMode") this._emit();
  }

  cyclePlayMode() {
    const next = MODE_ORDER[(MODE_ORDER.indexOf(this.playMode) + 1) % MODE_ORDER.length];
    this.setPreference("playMode", next);
    toast(PLAY_MODES[next]);
  }

  _previewStartSec(track) {
    if (!track) return 0;
    // Tracks under 60s are never chorus-detected and always start from 0:00
    if (typeof track.duration_sec === "number" && track.duration_sec > 0 && track.duration_sec < 60) {
      return 0;
    }
    if (typeof track.preview_start_sec === "number" && track.preview_start_sec > 0) {
      return track.preview_start_sec;
    }
    if (typeof track.chorus_start_sec === "number" && track.chorus_start_sec > 0) {
      return Math.max(0, track.chorus_start_sec - 2.0);
    }
    return 0;
  }

  refreshLanguage() {
    this._syncUI();
    this._updateChorusMarker();
    if (!this.current && this.title) this.title.textContent = trText("index.053");
  }

  _syncUI() {
    this.autoBtn?.classList.toggle("active", this.autoNext);
    if (this.modeBtn) {
      this.modeBtn.title = PLAY_MODES[this.playMode] || PLAY_MODES.order;
      this.modeBtn.classList.toggle("active-mode", this.playMode !== "order");
    }
    if (this.iconModeOrder) this.iconModeOrder.style.display = this.playMode === "order" ? "block" : "none";
    if (this.iconModeShuffle) this.iconModeShuffle.style.display = this.playMode === "shuffle" ? "block" : "none";
    if (this.iconModeOne) this.iconModeOne.style.display = this.playMode === "repeat_one" ? "block" : "none";
  }

  onChange(fn) {
    this.listeners.add(fn);
  }

  onAmbientChange(fn) {
    this.ambientListeners.add(fn);
  }

  _emit() {
    for (const fn of this.listeners) fn(this.current, !this.audio.paused);
  }

  _emitAmbient() {
    const active = this.isAmbientPlaying();
    const track = active ? (this._pendingPreviewTrack || this.previewTrack) : null;
    for (const fn of this.ambientListeners) fn(track, active);
  }

  _bindEvents() {
    document.getElementById("player-play-btn")?.addEventListener("click", () => this.toggle());
    document.getElementById("player-prev-btn")?.addEventListener("click", () => this.prev());
    document.getElementById("player-next-btn")?.addEventListener("click", () => this.next());
    this.modeBtn?.addEventListener("click", () => this.cyclePlayMode());

    this.volumeControls = document.querySelectorAll("#player-volume, #focus-volume");
    for (const control of this.volumeControls) {
      control.addEventListener("input", () => this.setVolume(Number(control.value)));
    }
    this.setVolume(this.volume);

    this.previewAudio.addEventListener("ended", () => this.stopHoverPreview({ fade: false, includeAmbient: true }));
    this.previewAudio.addEventListener("error", () => {
      if ((!this.previewTrack?.id && !this._pendingPreviewTrack?.id) || !this.previewAudio.getAttribute("src")) return;
      console.warn("[hover-preview] audio error:", this.previewAudio.error);
      this.stopHoverPreview({ fade: false, includeAmbient: true });
    });

    const track = document.getElementById("player-progress-track");
    track?.addEventListener("click", (e) => {
      if (e.target.closest("#player-chorus-marker")) return;
      const duration = this.audio.duration || this.current?.duration_sec;
      if (!duration) return;
      const rect = track.getBoundingClientRect();
      const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
      this.seekTo(ratio * duration);
    });

    this.chorusMarker?.addEventListener("click", () => this.jumpToChorus());

    this.autoBtn?.addEventListener("click", () => {
      this.setPreference("autoNext", !this.autoNext);
      toast(this.autoNext ? trText("player.004") : trText("player.005"));
    });

    this.roamBtn?.addEventListener("click", () => {
      if (this.current && this.onRoamClick) this.onRoamClick(this.current.id);
    });
    this.detailBtn?.addEventListener("click", () => {
      if (this.onDetailClick) this.onDetailClick();
    });
    this.title?.addEventListener("click", () => {
      if (this.current && this.onDetailClick) this.onDetailClick(true);
    });
    this.artist?.addEventListener("click", () => {
      if (this.current && this.onArtistClick) this.onArtistClick(this.current.artist);
    });

    this.audio.addEventListener("loadedmetadata", () => {
      this.durEl.textContent = fmtTime(this.audio.duration);
      this._updateChorusMarker();
      if (this.pendingSeekSec !== null) {
        const target = Math.max(0, Math.min(Math.max(0, this.audio.duration - 1), this.pendingSeekSec));
        this.audio.currentTime = target;
        this.pendingSeekSec = null;
      }
    });

    this.audio.addEventListener("timeupdate", () => {
      const dur = this.audio.duration || this.current?.duration_sec || 0;
      this.curEl.textContent = fmtTime(this.audio.currentTime);
      if (dur > 0) {
        this.fill.style.width = `${Math.min(100, (this.audio.currentTime / dur) * 100)}%`;
      }
    });

    this.audio.addEventListener("play", () => {
      this.bar.classList.add("playing");
      this.iconPlay.style.display = "none";
      this.iconPause.style.display = "block";
      this._emit();
    });

    this.audio.addEventListener("pause", () => {
      this.bar.classList.remove("playing");
      this.iconPlay.style.display = "block";
      this.iconPause.style.display = "none";
      this._emit();
    });

    this.audio.addEventListener("ended", () => {
      if (!this.autoNext) return;
      if (this.playMode === "repeat_one" && this.current && !this.priorityCount) {
        this.audio.currentTime = 0;
        this._startAudio();
        return;
      }
      if (this.queue.length > 1) {
        this.next();
      } else if (this.playMode === "shuffle" && this.current) {
        this.audio.currentTime = 0;
        this._startAudio();
      }
    });

    this.audio.addEventListener("error", () => {
      const track = this.current;
      if (!track || !this.audio.getAttribute("src")) return;
      if (!this.compatible.has(track.id) && [3, 4].includes(this.audio.error?.code)) {
        this.compatible.add(track.id);
        this.pendingSeekSec ??= this.audio.currentTime || 0;
        this.audio.src = this._source(track);
        this._startAudio();
        return;
      }
      toast(trText("player.006"));
      this._emit();
    });
  }

  _source(track) {
    return this.compatible.has(track.id) ? `/api/audio/${track.id}?compat=1` :
      track.audio_url || `/api/audio/${track.id}`;
  }

  _startAudio() {
    this.audio.play().catch(err => {
      if (err.name === "NotAllowedError") toast(trText("player.007"));
    });
  }

  setVolume(value) {
    this.volume = Math.min(1, Math.max(0, value));
    for (const el of this.volumeControls) {
      el.value = this.volume;
      el.style.setProperty("--volume", `${this.volume * 100}%`);
    }
    this.audio.volume = this.volume;
    if (!this.previewAudio.paused && !this.previewFadingOut) {
      this.previewAudio.volume = Math.min(1, this.volume * (this.previewVolumeRatio || 0.7));
    }
  }

  jumpToChorus() {
    if (!this.current) return;
    const target = this._previewStartSec(this.current);
    if (target <= 0) return;
    this.seekTo(target);
    if (this.audio.paused) this.toggle();
    toast(trText("player.003", fmtTime(this.current.chorus_start_sec || target)));
  }

  _updateChorusMarker() {
    if (!this.chorusMarker) return;
    const t = this.current;
    const dur = (this.audio.duration && Number.isFinite(this.audio.duration)) ? this.audio.duration : Number(t?.duration_sec || 0);
    const ch = Number(t?.chorus_start_sec || 0);
    if (!t || dur < 60 || ch <= 2 || ch >= dur - 2) {
      this.chorusMarker.classList.add("hidden");
      return;
    }
    const pct = Math.max(3, Math.min(96, (ch / dur) * 100));
    this.chorusMarker.style.left = `${pct.toFixed(2)}%`;
    this.chorusMarker.title = trText("player.008", fmtTime(ch));
    this.chorusMarker.classList.remove("hidden");
  }

  isMainPlaying() {
    return !this.audio.paused && Boolean(this.current);
  }

  _clearPreviewPending() {
    this.previewPending?.abort();
    this.previewPending = null;
    clearTimeout(this.previewSeekTimer);
    this.previewSeekTimer = null;
  }

  _installAutoplayUnlock() {
    // Unlock the actual preview HTMLAudioElement on the first user gesture
    // so async hover previews (setTimeout + loadedmetadata) are allowed to play.
    const SILENT_WAV =
      "data:audio/wav;base64,UklGRigAAABXQVZFZm10IBIAAAABAAEARKwAAIhYAQACABAAAABkYXRhAgAAAAEA";
    const audio = this.previewAudio;
    const unlock = async () => {
      if (!this.audioUnlocked && !this.previewTrack && !this._pendingPreviewTrack) {
        const prevMuted = audio.muted;
        audio.muted = true;
        audio.src = SILENT_WAV;
        try {
          await audio.play();
        } catch {
          return; // Retry on the next gesture.
        } finally {
          if (audio.getAttribute("src") === SILENT_WAV) {
            audio.pause();
            audio.removeAttribute("src");
            audio.load();
            audio.muted = prevMuted;
          }
        }
      }
      this.audioUnlocked = true;
      window.removeEventListener("pointerdown", unlock, true);
      window.removeEventListener("keydown", unlock, true);
    };
    window.addEventListener("pointerdown", unlock, true);
    window.addEventListener("keydown", unlock, true);
  }

  _fadePreviewVolume(from, to, durationMs, token, onDone = null) {
    const start = performance.now();
    const tick = (now) => {
      if (token !== this.previewFadeToken) return;
      const t = Math.max(0, Math.min(1, (now - start) / durationMs));
      // Smooth ease-in-out cubic curve
      const eased = t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
      const val = from + (to - from) * eased;
      this.previewAudio.volume = Math.max(0, Math.min(1, val));
      if (t < 1) {
        requestAnimationFrame(tick);
      } else if (onDone) {
        onDone();
      }
    };
    requestAnimationFrame(tick);
  }

  startHoverPreview(track, targetEl = null) {
    if (!this.hoverPreview || !track || this.isMainPlaying() || this.isAmbientPlaying()) return;
    // Reset prior preview without an extra removeAttribute("src")+load() cycle
    this.stopHoverPreview({ fade: false, resetSrc: false });
    this._startPreview(track, { context: "hover", targetEl, volumeRatio: 0.7, fadeInMs: 380 });
  }

  _startPreview(track, { context, targetEl = null, volumeRatio, fadeInMs, offsetSec = 0 }) {
    this._clearPreviewPending();
    this._pendingPreviewTrack = null;
    const token = ++this.previewFadeToken;
    const ambient = context === "ambient";
    const audio = this.previewAudio;
    this.previewFadingOut = false;
    this.previewContext = context;
    this.previewVolumeRatio = volumeRatio;
    this.previewTrack = track;
    this.previewEl = targetEl;
    audio.muted = false;
    audio.volume = 0;
    audio.src = this._source(track);
    targetEl?.classList.add("is-hover-previewing");

    // Either the seek or its timeout starts playback. Cancel both on a new preview.
    this.previewPending = new AbortController();
    const options = { once: true, signal: this.previewPending.signal };
    const play = async () => {
      if (options.signal.aborted || token !== this.previewFadeToken) return;
      this._clearPreviewPending();
      try {
        await audio.play();
        if (token !== this.previewFadeToken) return;
        this.audioUnlocked = true;
        this._fadePreviewVolume(0, this.volume * volumeRatio, fadeInMs, token);
      } catch (err) {
        if (token !== this.previewFadeToken) return;
        if (err?.name === "NotAllowedError") {
          if (ambient) toast(trText("player.009"));
          else if (!this.previewHintShown) {
            this.previewHintShown = true;
            toast(trText("player.010"));
          }
        } else if (!ambient && err?.name !== "AbortError") {
          console.warn("[hover-preview] play failed:", err);
        }
        this.stopHoverPreview({ fade: false, includeAmbient: ambient });
      }
    };
    audio.addEventListener("loadedmetadata", () => {
      // A paused almanac resumes relative to the excerpt, even for short tracks.
      const target = this._previewStartSec(track) + Math.max(0, offsetSec);
      if (!(target > 0 && (offsetSec > 0 || audio.duration > 60))) return play();
      audio.addEventListener("seeked", play, options);
      this.previewSeekTimer = setTimeout(play, ambient ? 360 : 350);
      audio.currentTime = Math.max(0, Math.min(audio.duration - 1, target));
    }, options);
    audio.load();
    if (ambient) this._emitAmbient();
  }

  stopHoverPreview({ fade = true, resetSrc = true, includeAmbient = false } = {}) {
    if (!includeAmbient && (this.previewContext === "ambient" || this._pendingPreviewTrack)) return;
    this._clearPreviewPending();
    if (this.previewEl) {
      this.previewEl.classList.remove("is-hover-previewing");
      this.previewEl = null;
    }
    const wasPlaying = !this.previewAudio.paused && this.previewAudio.currentSrc;
    const prevContext = this.previewContext;
    const hadPendingAmbient = Boolean(this._pendingPreviewTrack);
    this.previewContext = "";
    this.previewTrack = null;
    this._pendingPreviewTrack = null;
    this.previewFadeToken += 1;
    const token = this.previewFadeToken;

    const hardStop = () => {
      this.previewFadingOut = false;
      try {
        this.previewAudio.pause();
        if (resetSrc && this.previewAudio.getAttribute("src")) {
          this.previewAudio.removeAttribute("src");
          this.previewAudio.load();
        }
      } catch {
        // ignore
      }
    };

    if (fade && wasPlaying && this.previewAudio.volume > 0.01) {
      this.previewFadingOut = true;
      this._fadePreviewVolume(this.previewAudio.volume, 0, (prevContext === "ambient" || hadPendingAmbient) ? 380 : 280, token, hardStop);
    } else {
      hardStop();
    }
    if (prevContext === "ambient" || hadPendingAmbient) this._emitAmbient();
  }

  /**
   * Soft, background-volume chorus preview (inspired by hover preview):
   * seeks cleanly to chorus - 2s BEFORE fading in at attenuated volume (~52%),
   * never hijacking the main bottom player bar.
   */
  startAmbientPreview(track, { volumeRatio = 0.52, fadeInMs = 680, fadeOutMs = 260, offsetSec = 0 } = {}) {
    if (!track) return;
    // A hover clip or a cancelled preview may still be fading. Finish it
    // before starting a new session so a pending fade cannot restart audio.
    if (this.previewContext === "hover" || (!this.previewContext && this.previewFadingOut)) {
      this.stopHoverPreview({ fade: false });
    }
    // Pause main playback cleanly so two tracks never overlap
    if (this.isMainPlaying()) {
      this.audio.pause();
    }
    const prevPlaying = !this.previewAudio.paused && this.previewAudio.currentSrc;
    const beginNew = () => this._startPreview(track, {
      context: "ambient", volumeRatio: Math.max(0.15, Math.min(0.8, volumeRatio)), fadeInMs, offsetSec,
    });

    if (prevPlaying && this.previewAudio.volume > 0.02) {
      this._clearPreviewPending();
      this._pendingPreviewTrack = track;
      this.previewFadeToken += 1;
      const fadeTok = this.previewFadeToken;
      this.previewFadingOut = true;
      this._emitAmbient();
      this._fadePreviewVolume(this.previewAudio.volume, 0, fadeOutMs, fadeTok, () => {
        if (fadeTok !== this.previewFadeToken) return;
        try {
          this.previewAudio.pause();
        } catch {
          // ignore
        }
        beginNew();
      });
    } else {
      this._pendingPreviewTrack = null;
      beginNew();
    }
  }

  stopAmbientPreview({ fade = true } = {}) {
    if (this.previewContext === "hover" && !this._pendingPreviewTrack) return;
    if (this.previewContext === "ambient" || this._pendingPreviewTrack || this.previewFadingOut) {
      this.stopHoverPreview({ fade, includeAmbient: true });
      return;
    }
    this._clearPreviewPending();
    this._pendingPreviewTrack = null;
    this.previewFadeToken += 1;
  }

  isAmbientPlaying(trackId = null) {
    const activeTrack = this._pendingPreviewTrack || (this.previewContext === "ambient" ? this.previewTrack : null);
    if (!activeTrack) return false;
    return trackId === null || Number(activeTrack.id) === Number(trackId);
  }

  // Copy on edit. Library results, bridge steps and crate records belong to
  // their views. The queue shares those lists until the first manual change.
  enqueue(track, next = false) {
    if (!track) return;
    if (!this.current) {
      this.restore(track, [track], 0, { origin: this.getQueueOrigin?.() });
    } else {
      const items = this.queue.slice();
      const at = next ? this.queueIdx + 1 : items.length;
      items.splice(at, 0, track);
      this.queue = items;
      if (next) this.priorityCount++;
      this._emit();
    }
    toast(next ? trText("queue.after") : trText("queue.added"));
  }

  move(from, to) {
    if (![from, to].every(i => Number.isInteger(i) && i >= 0 && i < this.queue.length) || from === to) return;
    const items = this.queue.slice();
    items.splice(to, 0, items.splice(from, 1)[0]);
    if (from === this.queueIdx) this.queueIdx = to;
    else if (from < this.queueIdx && to >= this.queueIdx) this.queueIdx--;
    else if (from > this.queueIdx && to <= this.queueIdx) this.queueIdx++;
    this.queue = items;
    this.priorityCount = 0;
    this._emit();
  }

  remove(index) {
    if (index === this.queueIdx || !Number.isInteger(index) || !this.queue[index]) return;
    this.queue = this.queue.filter((_, i) => i !== index);
    if (index < this.queueIdx) this.queueIdx--;
    else if (index <= this.queueIdx + this.priorityCount) this.priorityCount--;
    this._emit();
  }

  clearQueue() {
    this.queue = this.current ? [this.current] : [];
    this.queueIdx = this.current ? 0 : -1;
    this.priorityCount = 0;
    this._emit();
  }

  playAt(index, advance = false) {
    const track = this.queue[index];
    if (!track) return;
    this.priorityCount = advance ? Math.max(0, this.priorityCount - 1) : 0;
    this.queueIdx = index;
    // A song can appear twice. Never look up its first occurrence when advancing.
    this.play(track, { positioned: true, forcePreview: this.previewChorus });
  }

  playFull(track) {
    if (!track) return;
    if (this.current && track.id !== this.current.id) {
      const queue = this.queue.slice();
      const existing = queue.findIndex((t, i) => i > this.queueIdx && t.id === track.id);
      if (existing >= 0) queue.splice(existing, 1);
      queue.splice(++this.queueIdx, 0, track);
      this.queue = queue;
      this.priorityCount = 0;
    }
    this.play(track, { positioned: !!this.current, forcePreview: false, startAtStart: true });
  }

  playCollection(queue) {
    this.play(queue[0], { queue, forcePreview: this.previewChorus, silent: true });
  }

  playSequence(queue, { startAtStart = false, forcePreview = false, origin = null } = {}) {
    if (!Array.isArray(queue) || queue.length === 0) return;
    if (!this.autoNext) this.setPreference("autoNext", true);
    if (this.playMode !== "order") this.setPreference("playMode", "order");
    this.play(queue[0], { queue, forcePreview, startAtStart, origin });
  }

  play(track, { queue = null, forcePreview = null, startAtStart = false, silent = false,
    positioned = false, origin = null } = {}) {
    if (!track) return;
    this.stopHoverPreview({ fade: false, includeAmbient: true });
    // Toggling a cover must not replace a hand-edited queue with the visible list.
    if (this.current?.id === track.id && forcePreview === null && !startAtStart) {
      this.toggle();
      return;
    }
    if (!positioned) {
      const items = queue || this.queue;
      const index = items.findIndex(t => t.id === track.id);
      if (queue || index < 0) {
        this.queue = index < 0 ? [track] : items;
        this.queueOrigin = origin || this.getQueueOrigin?.() || null;
      }
      this.queueIdx = Math.max(0, index);
      this.priorityCount = 0;
    }

    this._presentTrack(track);
    const usePreview = forcePreview !== null ? forcePreview : (!startAtStart && this.previewChorus);
    this.pendingSeekSec = usePreview ? this._previewStartSec(track) : 0.0;
    this.audio.volume = this.volume;
    this.audio.src = this._source(track);
    this._startAudio();
    if (!positioned && !silent && forcePreview === true) {
      toast(trText("player.011", track.title));
    }
    this._emit();
  }

  restore(track, queue, seconds, { index, origin, priority } = {}) {
    if (this.current || !track) return;
    this.queue = queue;
    this.queueIdx = Number.isInteger(index) && queue[index] === track ? index : queue.indexOf(track);
    this.queueOrigin = origin || null;
    this.priorityCount = Number.isInteger(priority) ? Math.max(0, Math.min(priority, queue.length - this.queueIdx - 1)) : 0;
    this._presentTrack(track);
    // Defer even the audio request until the listener explicitly resumes.
    this.seekTo(seconds);
    this._emit();
  }

  _presentTrack(track) {
    this.current = track;
    this.bar.classList.remove("empty");
    this.bar.querySelector(".player-track").dataset.songId = track.id;
    document.body.classList.remove("player-idle");
    this.cover.src = track.cover_url || `/api/cover/${track.id}`;
    this.bar.style.setProperty("--playing-art", `url(${JSON.stringify(this.cover.src)})`);
    applyCoverAmbient(this.cover.src, this.bar);
    this.title.textContent = track.title;
    this.artist.textContent = track.artist;
    if (track.bpm) {
      const tempo = document.createElement("span");
      tempo.className = "track-bpm";
      tempo.textContent = ` · ${Math.round(track.bpm)} BPM`;
      this.artist.append(tempo);
    }
    this.durEl.textContent = fmtTime(track.duration_sec);
    this.favBtn.disabled = false;
    this.roamBtn.disabled = false;
    bindFavorite(this.favBtn, track.id);
    this._updateChorusMarker();
  }

  toggle() {
    if (!this.current) {
      if (this.onEmptyPlay) this.onEmptyPlay();
      return;
    }
    if (this.audio.paused) {
      this.stopHoverPreview({ fade: false, includeAmbient: true });
      if (!this.audio.hasAttribute("src")) {
        this.audio.src = this._source(this.current);
      } else if (this.audio.error) {
        this.compatible.delete(this.current.id);
        this.audio.src = this._source(this.current);
        this.pendingSeekSec = 0;
      }
      this._startAudio();
    } else {
      this.audio.pause();
    }
  }

  seekTo(seconds) {
    const duration = this.audio.duration || this.current?.duration_sec;
    const target = Math.max(0, Math.min(duration || Infinity, seconds));
    if (this.audio.duration) this.audio.currentTime = target;
    else {
      this.pendingSeekSec = target;
      this.curEl.textContent = fmtTime(target);
      this.fill.style.width = (duration ? target * 100 / duration : 0) + "%";
    }
  }

  seekRelative(deltaSec) {
    if (this.current) this.seekTo((this.pendingSeekSec ?? this.audio.currentTime) + deltaSec);
  }

  prev() {
    if (this.queue.length === 0) {
      if (this.onEmptyPlay) this.onEmptyPlay();
      return;
    }
    this.playAt((this.queueIdx - 1 + this.queue.length) % this.queue.length);
  }

  next() {
    if (this.queue.length === 0) {
      if (this.onEmptyPlay) this.onEmptyPlay();
      return;
    }
    let idx;
    if (this.playMode === "shuffle" && this.queue.length > 1 && !this.priorityCount) {
      do {
        idx = Math.floor(Math.random() * this.queue.length);
      } while (idx === this.queueIdx);
    } else {
      idx = (this.queueIdx + 1) % this.queue.length;
    }
    this.playAt(idx, true);
  }
}

export const player = window.__encorePlayer || (window.__encorePlayer = new PlayerController());
onLanguage(() => { player?.refreshLanguage?.(); });
