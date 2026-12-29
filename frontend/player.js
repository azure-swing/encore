import { api, applyCoverAmbient, fmtTime, toast } from "./utils.js";

const PREFS_KEY = "sonora_prefs_v3";

function loadPrefs() {
  try {
    const raw = JSON.parse(localStorage.getItem(PREFS_KEY) || "{}");
    const validModes = ["order", "shuffle", "repeat_one"];
    return {
      previewChorus: raw.previewChorus === true, // Default OFF
      hoverPreview: raw.hoverPreview === true, // Opt-in (no sudden autoplay on mouse hover)
      autoNext: raw.autoNext !== false,
      playMode: validModes.includes(raw.playMode) ? raw.playMode : "order",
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
    this.previewTrackId = null;
    this.previewTrack = null;
    this.previewContext = ""; // "hover" | "ambient" | ""
    this.previewSeekPending = false;
    this.previewEl = null;
    this.previewFadeToken = 0;
    this.previewFadingOut = false;
    this.previewHintShown = false;
    this.previewSeekTimer = null;
    this.previewOnMeta = null;
    this.previewOnSeek = null;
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
  }

  cyclePlayMode() {
    const order = ["order", "shuffle", "repeat_one"];
    const nextMode = order[(order.indexOf(this.playMode) + 1) % order.length];
    this.setPreference("playMode", nextMode);
    const names = { order: "顺序循环", shuffle: "随机播放", repeat_one: "单曲循环" };
    toast(names[nextMode]);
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

  _syncUI() {
    this.autoBtn?.classList.toggle("active", this.autoNext);
    if (this.modeBtn) {
      const labels = { order: "顺序循环", shuffle: "随机播放", repeat_one: "单曲循环" };
      this.modeBtn.title = labels[this.playMode] || "顺序循环";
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
    const active = Boolean(this.previewContext === "ambient" && this.previewTrackId);
    for (const fn of this.ambientListeners) fn(active ? this.previewTrack : null, active);
  }

  _bindEvents() {
    document.getElementById("player-play-btn")?.addEventListener("click", () => this.toggle());
    document.getElementById("player-prev-btn")?.addEventListener("click", () => this.prev());
    document.getElementById("player-next-btn")?.addEventListener("click", () => this.next());
    this.modeBtn?.addEventListener("click", () => this.cyclePlayMode());

    const vol = document.getElementById("player-volume");
    vol?.addEventListener("input", () => {
      this.volume = Number(vol.value);
      vol.style.setProperty("--volume", `${this.volume * 100}%`);
      this.audio.volume = this.volume;
      if (!this.previewAudio.paused && !this.previewFadingOut) {
        this.previewAudio.volume = Math.max(0, Math.min(1, this.volume * (this.previewVolumeRatio || 0.7)));
      }
    });

    this.previewAudio.addEventListener("ended", () => this.stopHoverPreview({ fade: false, includeAmbient: true }));
    this.previewAudio.addEventListener("error", () => {
      if (!this.previewTrackId || !this.previewAudio.getAttribute("src")) return;
      console.warn("[hover-preview] audio error:", this.previewAudio.error);
      this.stopHoverPreview({ fade: false, includeAmbient: true });
    });

    const track = document.getElementById("player-progress-track");
    track?.addEventListener("click", (e) => {
      if (e.target.closest("#player-chorus-marker")) return;
      if (!this.audio.duration) return;
      const rect = track.getBoundingClientRect();
      const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
      this.audio.currentTime = ratio * this.audio.duration;
    });

    this.chorusMarker?.addEventListener("click", (e) => {
      e.stopPropagation();
      if (!this.current) return;
      const target = this._previewStartSec(this.current);
      if (target <= 0) return;
      if (this.audio.duration && Number.isFinite(this.audio.duration)) {
        this.audio.currentTime = Math.max(0, Math.min(this.audio.duration - 1, target));
        if (this.audio.paused) this._startAudio();
      } else {
        this.pendingSeekSec = target;
      }
      toast(`已跳至副歌 · ${fmtTime(this.current.chorus_start_sec || target)}`);
    });

    this.autoBtn?.addEventListener("click", () => {
      this.setPreference("autoNext", !this.autoNext);
      toast(this.autoNext ? "开启连续播放轨迹" : "单曲播放后停止");
    });

    this.favBtn?.addEventListener("click", async () => {
      if (!this.current) return;
      const nextFav = !(this.current.user?.favorite);
      try {
        const res = await api(`/api/user/track/${this.current.id}`, {
          method: "POST",
          body: JSON.stringify({ favorite: nextFav }),
        });
        this.current.user = res.user;
        this._updateFavBtn();
        toast(nextFav ? "已加入收藏" : "已取消收藏");
        this._emit();
      } catch (err) {
        toast(err.message || "收藏操作失败");
      }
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
    document.getElementById("player-cover-wrap")?.addEventListener("click", () => {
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
      if (this.playMode === "repeat_one" && this.current) {
        this.audio.currentTime = 0;
        this._startAudio();
        return;
      }
      if (!this.autoNext) return;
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
      toast("无法播放这首歌，请检查原文件或 FFmpeg。可以切换到下一首。");
      this._emit();
    });
  }

  _source(track) {
    return this.compatible.has(track.id) ? `/api/audio/${track.id}?compat=1` :
      track.audio_url || `/api/audio/${track.id}`;
  }

  _startAudio() {
    this.audio.play().catch(err => {
      if (err.name === "NotAllowedError") toast("请点击播放按钮继续收听");
    });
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
    this.chorusMarker.title = `副歌落点 ${fmtTime(ch)} · 点击直达`;
    this.chorusMarker.classList.remove("hidden");
  }

  _updateFavBtn() {
    const isFav = Boolean(this.current?.user?.favorite);
    this.favBtn?.classList.toggle("active-heart", isFav);
    const svg = this.favBtn?.querySelector("svg");
    if (svg) svg.setAttribute("fill", isFav ? "currentColor" : "none");
  }

  isMainPlaying() {
    return !this.audio.paused && Boolean(this.current);
  }

  hasLoadedTrack() {
    return Boolean(this.current);
  }

  _clearPreviewPending() {
    if (this.previewSeekTimer) {
      clearTimeout(this.previewSeekTimer);
      this.previewSeekTimer = null;
    }
    if (this.previewOnMeta) {
      this.previewAudio.removeEventListener("loadedmetadata", this.previewOnMeta);
      this.previewOnMeta = null;
    }
    if (this.previewOnSeek) {
      this.previewAudio.removeEventListener("seeked", this.previewOnSeek);
      this.previewOnSeek = null;
    }
  }

  _installAutoplayUnlock() {
    // Unlock the actual preview HTMLAudioElement on the first user gesture
    // so async hover previews (setTimeout + loadedmetadata) are allowed to play.
    const SILENT_WAV =
      "data:audio/wav;base64,UklGRigAAABXQVZFZm10IBIAAAABAAEARKwAAIhYAQACABAAAABkYXRhAgAAAAEA";
    const unlock = () => {
      if (this.audioUnlocked) return;
      if (this.previewTrackId) {
        this.audioUnlocked = true;
        window.removeEventListener("pointerdown", unlock, true);
        window.removeEventListener("keydown", unlock, true);
        return;
      }
      const prevSrc = this.previewAudio.getAttribute("src");
      const prevMuted = this.previewAudio.muted;
      this.previewAudio.muted = true;
      this.previewAudio.src = SILENT_WAV;
      const p = this.previewAudio.play();
      if (p && typeof p.then === "function") {
        p.then(() => {
          this.audioUnlocked = true;
          if (!this.previewTrackId) {
            this.previewAudio.pause();
            if (!prevSrc) {
              this.previewAudio.removeAttribute("src");
              this.previewAudio.load();
            }
            this.previewAudio.muted = prevMuted;
          }
          window.removeEventListener("pointerdown", unlock, true);
          window.removeEventListener("keydown", unlock, true);
        }).catch(() => {
          if (!this.previewTrackId) {
            if (!prevSrc) {
              this.previewAudio.removeAttribute("src");
              this.previewAudio.load();
            }
            this.previewAudio.muted = prevMuted;
          }
        });
      }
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
    if (!this.hoverPreview || !track || this.isMainPlaying() || this.previewContext === "ambient") return;
    // Reset prior preview without an extra removeAttribute("src")+load() cycle
    this.stopHoverPreview({ fade: false, resetSrc: false });
    this.previewFadeToken += 1;
    const token = this.previewFadeToken;
    this.previewFadingOut = false;

    this.previewContext = "hover";
    this.previewVolumeRatio = 0.7;
    this.previewTrackId = track.id;
    this.previewTrack = track;
    this.previewEl = targetEl;
    const targetSec = this._previewStartSec(track);
    this.previewSeekPending = targetSec > 0;
    this.previewAudio.muted = false;
    this.previewAudio.volume = 0;
    this.previewAudio.src = this._source(track);
    if (this.previewEl) this.previewEl.classList.add("is-hover-previewing");

    const targetVol = Math.max(0, Math.min(1, this.volume * this.previewVolumeRatio));
    let startedFade = false;
    let startedPlay = false;
    const beginFadeIn = () => {
      if (startedFade || token !== this.previewFadeToken) return;
      startedFade = true;
      this._fadePreviewVolume(0, targetVol, 380, token);
    };

    const startAfterSeek = () => {
      if (startedPlay || token !== this.previewFadeToken) return;
      startedPlay = true;
      if (this.previewSeekTimer) {
        clearTimeout(this.previewSeekTimer);
        this.previewSeekTimer = null;
      }
      this.previewAudio
        .play()
        .then(() => {
          this.audioUnlocked = true;
          beginFadeIn();
        })
        .catch((err) => {
          if (token !== this.previewFadeToken) return;
          if (err && err.name === "NotAllowedError") {
            if (!this.previewHintShown) {
              this.previewHintShown = true;
              toast("浏览器限制自动发声，先点击页面任意处即可开启悬浮试听");
            }
            console.warn("[hover-preview] blocked by autoplay policy:", err);
          } else if (!err || err.name !== "AbortError") {
            console.warn("[hover-preview] play failed:", err);
          }
          this.stopHoverPreview({ fade: false });
        });
    };

    // Wait for metadata so we seek to chorus - 2s (or 0:00 if short) BEFORE fading in
    const onSeekReady = () => {
      this.previewOnSeek = null;
      startAfterSeek();
    };
    const onMeta = () => {
      this.previewOnMeta = null;
      if (token !== this.previewFadeToken) return;
      if (targetSec > 0 && this.previewAudio.duration > 60) {
        this.previewSeekPending = false;
        const clamped = Math.max(0, Math.min(this.previewAudio.duration - 1, targetSec));
        this.previewOnSeek = onSeekReady;
        this.previewAudio.addEventListener("seeked", onSeekReady, { once: true });
        this.previewAudio.currentTime = clamped;
        this.previewSeekTimer = setTimeout(startAfterSeek, 350);
      } else {
        this.previewSeekPending = false;
        startAfterSeek();
      }
    };
    this.previewOnMeta = onMeta;
    this.previewAudio.addEventListener("loadedmetadata", onMeta, { once: true });
    this.previewAudio.load();
  }

  stopHoverPreview({ fade = true, resetSrc = true, includeAmbient = false } = {}) {
    if (!includeAmbient && this.previewContext === "ambient") return;
    this._clearPreviewPending();
    if (this.previewEl) {
      this.previewEl.classList.remove("is-hover-previewing");
      this.previewEl = null;
    }
    const wasPlaying = !this.previewAudio.paused && this.previewAudio.currentSrc;
    const prevContext = this.previewContext;
    this.previewContext = "";
    this.previewTrackId = null;
    this.previewTrack = null;
    this.previewSeekPending = false;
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
      this._fadePreviewVolume(this.previewAudio.volume, 0, prevContext === "ambient" ? 380 : 280, token, hardStop);
    } else {
      hardStop();
    }
    if (prevContext === "ambient") this._emitAmbient();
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
    const beginNew = () => {
      this._clearPreviewPending();
      this.previewFadeToken += 1;
      const token = this.previewFadeToken;
      this.previewFadingOut = false;
      this.previewContext = "ambient";
      this.previewVolumeRatio = Math.max(0.15, Math.min(0.8, volumeRatio));
      this.previewTrackId = track.id;
      this.previewTrack = track;

      // A paused almanac resumes relative to the excerpt, even for short tracks.
      const targetSec = this._previewStartSec(track) + Math.max(0, offsetSec);
      this.previewSeekPending = targetSec > 0;
      this.previewAudio.muted = false;
      this.previewAudio.volume = 0;
      this.previewAudio.src = this._source(track);
      this._emitAmbient();

      const targetVol = Math.max(0, Math.min(1, this.volume * this.previewVolumeRatio));
      let startedFade = false;
      let startedPlay = false;
      const beginFadeIn = () => {
        if (startedFade || token !== this.previewFadeToken) return;
        startedFade = true;
        this._fadePreviewVolume(0, targetVol, fadeInMs, token);
      };
      const startAfterSeek = () => {
        if (startedPlay || token !== this.previewFadeToken) return;
        startedPlay = true;
        if (this.previewSeekTimer) {
          clearTimeout(this.previewSeekTimer);
          this.previewSeekTimer = null;
        }
        this.previewAudio
          .play()
          .then(() => {
            this.audioUnlocked = true;
            beginFadeIn();
          })
          .catch((err) => {
            if (token !== this.previewFadeToken) return;
            if (err && err.name === "NotAllowedError") {
              toast("浏览器拦截自动发声，请点击页面或封面开始试听");
            }
            this.stopHoverPreview({ fade: false, includeAmbient: true });
          });
      };
      const onSeekReady = () => {
        this.previewOnSeek = null;
        startAfterSeek();
      };
      const onMeta = () => {
        this.previewOnMeta = null;
        if (token !== this.previewFadeToken) return;
        if (targetSec > 0 && (offsetSec > 0 || this.previewAudio.duration > 60)) {
          this.previewSeekPending = false;
          const clamped = Math.max(0, Math.min(this.previewAudio.duration - 1, targetSec));
          this.previewOnSeek = onSeekReady;
          this.previewAudio.addEventListener("seeked", onSeekReady, { once: true });
          this.previewAudio.currentTime = clamped;
          this.previewSeekTimer = setTimeout(startAfterSeek, 360);
        } else {
          this.previewSeekPending = false;
          startAfterSeek();
        }
      };
      this.previewOnMeta = onMeta;
      this.previewAudio.addEventListener("loadedmetadata", onMeta, { once: true });
      this.previewAudio.load();
    };

    if (prevPlaying && this.previewAudio.volume > 0.02) {
      this._clearPreviewPending();
      this.previewFadeToken += 1;
      const fadeTok = this.previewFadeToken;
      this.previewFadingOut = true;
      this._fadePreviewVolume(this.previewAudio.volume, 0, fadeOutMs, fadeTok, () => {
        try {
          this.previewAudio.pause();
        } catch {
          // ignore
        }
        beginNew();
      });
    } else {
      beginNew();
    }
  }

  stopAmbientPreview({ fade = true } = {}) {
    if (!fade && !this.previewContext && this.previewFadingOut) {
      this.stopHoverPreview({ fade: false });
      return;
    }
    if (this.previewContext !== "ambient") return;
    this.stopHoverPreview({ fade, includeAmbient: true });
  }

  isAmbientPlaying(trackId = null) {
    if (this.previewContext !== "ambient" || !this.previewTrackId) return false;
    if (trackId !== null && Number(this.previewTrackId) !== Number(trackId)) return false;
    return true;
  }

  play(track, { queue = null, forcePreview = null, startAtStart = false, silent = false } = {}) {
    if (!track) return;
    // Always stop temporary hover / ambient preview immediately when real playback begins
    this.stopHoverPreview({ fade: false, includeAmbient: true });
    if (queue) {
      this.queue = queue;
      this.queueIdx = queue.findIndex((t) => t.id === track.id);
    } else if (this.queue.length === 0) {
      this.queue = [track];
      this.queueIdx = 0;
    } else {
      const found = this.queue.findIndex((t) => t.id === track.id);
      if (found >= 0) this.queueIdx = found;
    }

    const same = this.current?.id === track.id;
    if (same && forcePreview === null) {
      this.toggle();
      return;
    }

    this.current = track;
    this.bar.classList.remove("empty");
    document.body.classList.remove("player-idle");
    this.cover.src = track.cover_url || `/api/cover/${track.id}`;
    this.bar.style.setProperty("--playing-art", `url(${JSON.stringify(this.cover.src)})`);
    applyCoverAmbient(this.cover.src);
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
    this._updateFavBtn();
    this._updateChorusMarker();

    const usePreview = forcePreview !== null ? forcePreview : (!startAtStart && this.previewChorus);
    this.pendingSeekSec = usePreview ? this._previewStartSec(track) : 0.0;
    this.audio.volume = this.volume;
    this.audio.src = this._source(track);
    this._startAudio();
    if (!silent && forcePreview === true) {
      toast(`试听：${track.title}`);
    }
    this._emit();
  }

  toggle() {
    if (!this.current) {
      if (this.onEmptyPlay) this.onEmptyPlay();
      return;
    }
    if (this.audio.paused) {
      this.stopHoverPreview({ fade: false, includeAmbient: true });
      if (this.audio.error) {
        this.compatible.delete(this.current.id);
        this.audio.src = this._source(this.current);
        this.pendingSeekSec = 0;
      }
      this._startAudio();
    } else {
      this.audio.pause();
    }
  }

  seekRelative(deltaSec) {
    if (!this.audio.duration) return;
    this.audio.currentTime = Math.max(0, Math.min(this.audio.duration, this.audio.currentTime + deltaSec));
  }

  prev() {
    if (this.queue.length === 0) {
      if (this.onEmptyPlay) this.onEmptyPlay();
      return;
    }
    const idx = (this.queueIdx - 1 + this.queue.length) % this.queue.length;
    this.queueIdx = idx;
    this.play(this.queue[idx], { forcePreview: null, startAtStart: !this.previewChorus });
  }

  next() {
    if (this.queue.length === 0) {
      if (this.onEmptyPlay) this.onEmptyPlay();
      return;
    }
    let idx;
    if (this.playMode === "shuffle" && this.queue.length > 1) {
      do {
        idx = Math.floor(Math.random() * this.queue.length);
      } while (idx === this.queueIdx);
    } else {
      idx = (this.queueIdx + 1) % this.queue.length;
    }
    this.queueIdx = idx;
    this.play(this.queue[idx], { forcePreview: null, startAtStart: !this.previewChorus });
  }
}

export const player = window.__sonoraPlayer || (window.__sonoraPlayer = new PlayerController());
