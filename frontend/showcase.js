import { trText, htmlMsg } from "./i18n.js";
/** Interactive, reversible performance of a library or playlist. */
import { api, downloadExport, esc } from "./utils.js";
import { player } from "./player.js";
import { onThemeChange } from "./theme.js";
import { openShowcasePosterModal } from "./showcase-poster.js";
import { addTopicExamples, buildChapters, buildTopics, excerptSeconds, pad } from "./showcase-score.js";
import { AlmanacArt, ExcerptMeter, SleeveLayer, ink, scenePaint } from "./showcase-art.js";
import { captionHtml, copyHtml, createWheelStepper, icon, partHtml, stageHtml, switchHtml, universeHtml } from "./showcase-ui.js";
import { ChapterDetails } from "./showcase-details.js";

export class ShowcaseView {
  constructor(root, actions) {
    this.root = root;
    this.actions = actions;
    this.data = null;
    this.playlistId = null;
    this.seed = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    this.meter = new ExcerptMeter(player.previewAudio);
    this.motionPref = matchMedia("(prefers-reduced-motion: reduce)");
    this.reduced = this.motionPref.matches;
    this.motionPref.addEventListener("change", e => this._setMotion(e.matches));
    this.resize = new ResizeObserver(() => {
      if (!this.visible) return;
      // Resizing clears the backing store, so do it in the drawing frame.
      this.needsResize = true;
      if (this.dialog?.open) this.details.drawCharts();
      this._requestFrame();
    });
    this.root.addEventListener("click", e => this._click(e));
    this.root.addEventListener("change", e => {
      if (e.target.matches(".al-pick")) return this._explore(e.target.value);
      if (e.target.id !== "sc-scope-select") return;
      this._changeScope(Number(e.target.value) || null);
    });
    this._bindNavigation();
    this._bindAudio();
    onThemeChange(() => {
      if (this.dialog?.open) this.details.drawCharts();
    });
  }

  get visible() {
    return this.root.classList.contains("active") && !document.hidden;
  }

  get blocked() {
    return !!document.querySelector("dialog[open]");
  }

  _changeScope(id) {
    this.actions.onScope?.(id);
    if (id !== this.playlistId) this.setPlaylistScope(id ? { id } : null);
  }

  setPlaylistScope(pl) {
    const id = pl?.id ? Number(pl.id) : null;
    if (id === this.playlistId) return;
    this.playlistId = id;
    this.invalidate();
    if (this.root.classList.contains("active")) this.ensureLoaded();
  }

  invalidate() {
    this.request?.abort();
    this.data = null;
    this._disposeStage();
  }

  onLeave() {
    this._pause(false);
    this.sleeves?.finish();
    this._expand(false);
    this.dialog?.close();
    this.poster?.close();
    this._menu(false);
    cancelAnimationFrame(this.frame);
    this.frame = 0;
  }

  _disposeStage() {
    this.onLeave();
    this.paperFade?.cancel();
    this.paperFade = this.beatDots = this.progress = null;
    this.resize.disconnect();
    clearTimeout(this.noticeTimer);
    this.stage = this.dialog = this.art = this.sleeves = this.details = this.scene = null;
  }

  async ensureLoaded(force = false, explore = false) {
    if (!force && this.data) {
      this.needsResize = true;
      this._requestFrame();
      return;
    }
    this.invalidate();
    const request = this.request = new AbortController();
    this.root.innerHTML = `<div class="al-loading" role="status">${htmlMsg("showcase.001", icon("wave", 32))}</div>`;
    const params = new URLSearchParams();
    if (this.playlistId) params.set("playlist_id", this.playlistId);
    if (this.seed) params.set("seed", this.seed);
    try {
      const data = await api("/api/showcase" + (params.size ? `?${params}` : ""), { signal: request.signal });
      if (request.signal.aborted) return;
      this.data = data;
      if (data.empty) {
        this._empty();
        return;
      }
      this.chapters = buildChapters(data);
      this.topics = buildTopics(data);
      this.mainCount = this.chapters.length;
      this.deepPage = 0;
      this.morePending = false;
      this.noMore = data.overview.track_count < 2;
      this.muted = false;
      this.running = false;
      // Keep the loading state until all destinations can appear together.
      // The regular cover can appear immediately and prefetch them below.
      if (explore && !this.noMore) await this._loadExamples();
      if (request.signal.aborted) return;
      this.root.innerHTML = stageHtml(data, this.chapters);
      this.stage = this.root.querySelector(".al-stage");
      this.wheelStep = createWheelStepper();
      this.dialog = this.stage.querySelector(".al-dialog");
      this.details = new ChapterDetails(this.dialog.querySelector(".al-dialog-content"), data);
      this.dialog.addEventListener("close", e => {
        if (this.dialog !== e.target || this.running || this.dialog.open) return;
        if (this.visible) player.stopAmbientPreview({ fade: true });
        this._requestFrame();
      });
      this.art = new AlmanacArt(this.stage.querySelector(".al-art"));
      this.sleeves = new SleeveLayer(this.stage.querySelector(".al-stack"));
      this.resize.observe(this.art.canvas);
      this.needsResize = true;
      this._setMotion(this.reduced);
      if (explore) this._universe();
      else {
        this._show(0, -1);
        if (!this.noMore) this._loadExamples();
      }
    } catch (error) {
      if (request.signal.aborted) return;
      console.error(error);
      this.data = null;
      this._disposeStage();
      this._empty(true);
    }
  }

  _empty(failed = false) {
    const playlist = this.playlistId !== null;
    const title = failed ? trText("showcase.002") : playlist ? trText("showcase.003") : trText("showcase.004");
    this.root.innerHTML = `
      <div class="sc-page sc-empty">
        <div class="crate-empty-inner">
          <div class="crate-empty-eyebrow">${htmlMsg("showcase.007")}</div>
          <h2 class="crate-empty-title">${title}</h2>
          <p class="crate-empty-desc">${failed ? trText("showcase.005") : trText("showcase.006")}</p>
          <div class="crate-empty-actions">
            ${failed ? `<button class="btn primary sm" data-act="retry">${htmlMsg("manage.037")}</button>` : ""}
            ${playlist ? `<button class="btn ghost sm" data-act="library">${htmlMsg("discovery.006")}</button>` : ""}
            <button class="btn ghost sm" data-act="settings">${htmlMsg("crate.010")}</button>
            <button class="btn primary sm" data-act="manage">${htmlMsg("crate.011")}</button>
          </div>
        </div>
      </div>`;
  }

  _show(ch, index = 0, automatic = false, topic = null, origin = null) {
    const chapter = topic
      ? { ...topic.groups[topic.selected], name: topic.name, topic }
      : this.chapters[ch];
    const part = chapter.parts[Math.max(0, index)];
    const art = index < 0 ? "cover" : part.art || chapter.art;
    const paint = scenePaint(art, part, index);
    const direction = ch < this.ch || (ch === this.ch && index < this.index) ? -1 : 1;
    const previous = this.scene;
    const now = performance.now();
    const quick = !!previous && now - this.art.changed < 530;
    const scene = { chapter, part, art, paint, index, number: ch + 1, quick };
    this.ch = ch;
    this.index = index;
    this.scene = scene;
    this.elapsed = 0;
    this.duration = excerptSeconds(part.track, part.short);
    this.lastTick = this.lastPaint = now;
    const stage = this.stage;
    const universe = stage.querySelector(".al-universe");
    const switcher = stage.querySelector(".al-switch");
    const words = stage.querySelector(".al-words");
    const parts = stage.querySelector(".al-parts");
    const restorePart = parts.contains(document.activeElement);
    // Move focus before replacing the play button. Focusing the stage after
    // writing the new scene would synchronously lay out the whole stage.
    if (words.contains(document.activeElement) || universe.contains(document.activeElement) ||
        (switcher.contains(document.activeElement) && topic !== previous?.chapter.topic)) {
      stage.focus({ preventScroll: true });
    }
    if (part.recap || index < 0) this._pause();
    const reverse = ["tide", "split", "strings"].includes(art);
    stage.classList.toggle("al-quick", quick);
    stage.classList.toggle("al-crossing", stage.classList.contains("al-reverse") !== reverse);
    stage.classList.toggle("al-reverse", reverse);
    stage.dataset.scene = art;
    universe.hidden = !part.recap;
    switcher.hidden = !topic;
    stage.querySelector(".al-progress").hidden = !!topic;
    if (part.recap) this._renderUniverse();
    else if (previous?.part.recap) universe.replaceChildren();
    if (topic && topic !== previous?.chapter.topic) this._renderSwitch();
    if (!topic && previous?.chapter.topic) switcher.replaceChildren();
    // Fade one flat sheet on the compositor. Animating inherited text colour
    // would invalidate every descendant throughout the transition.
    if (previous && previous.paint[0] !== paint[0] && !this.reduced) {
      const paper = stage.querySelector(".al-paper");
      const progress = this.paperFade?.effect.getComputedTiming().progress;
      this.paperFrom = progress == null ? previous.paint[0] : ink(this.paperFrom, previous.paint[0], progress);
      this.paperFade?.cancel();
      paper.style.backgroundColor = this.paperFrom;
      this.paperFade = paper.animate([{ opacity: 1 }, { opacity: 0 }], {
        duration: quick ? 175 : 470, easing: "cubic-bezier(.32,0,.16,1)",
      });
    }
    stage.style.setProperty("--paper", paint[0]);
    stage.style.setProperty("--type", paint[1]);
    stage.style.setProperty("--print", paint[2]);
    stage.style.setProperty("--accent-ink", paint[4]);
    stage.style.setProperty("--dir", direction);
    words.innerHTML = copyHtml(scene, this.data);
    this.beatDots = words.querySelectorAll(".al-beats i");
    this.beatNumber = -1;
    parts.innerHTML = partHtml(scene);
    stage.querySelector(".al-caption").innerHTML = captionHtml(scene, this.mainCount);
    if (restorePart) (parts.querySelector('[aria-pressed="true"]') || stage).focus({ preventScroll: true });
    for (const btn of stage.querySelectorAll("[data-index]")) {
      const i = Number(btn.dataset.index);
      btn.querySelector("i").style.removeProperty("transform");
      if (i === ch) btn.setAttribute("aria-current", "step");
      else btn.removeAttribute("aria-current");
      btn.classList.toggle("is-past", i < ch);
    }
    this.progress = topic ? stage.querySelector(".al-topic-progress i") : stage.querySelector('[aria-current="step"] i');
    this._progress();
    this.art.setScene(scene, direction, this.reduced);
    this.sleeves.show(this.art.scene.sleeves, direction, this.reduced || part.recap ? 0 : this.art.duration, origin);
    this.needsPaint = true;
    if (this.running) this._playExcerpt(automatic);
    this._controls();
    this._requestFrame();
    if (this.dialog.open) this._renderDetail();
  }

  _progress() {
    if (!this.progress) return;
    this.lastProgress = this.elapsed;
    const { chapter, part } = this.scene;
    const length = chapter.parts.length;
    const ratio = this.index < 0 ? 0 : part.recap ? 1 : (this.index + Math.min(1, this.elapsed / this.duration)) / length;
    this.progress.style.transform = `scaleX(${ratio})`;
  }

  _step(dir, automatic = false) {
    const next = this.index + dir;
    const { topic, parts } = this.scene.chapter;
    if (topic) {
      if (next < 0 || next >= parts.length) return this._universe();
      return this._show(this.ch, next, automatic, topic);
    }
    if (next < 0) {
      if (this.ch > 0) this._show(this.ch - 1, this.chapters[this.ch - 1].parts.length - 1);
      else if (this.index >= 0) this._show(0, -1);
    } else if (next < this.scene.chapter.parts.length) this._show(this.ch, next, automatic);
    else if (this.ch + 1 < this.chapters.length) this._show(this.ch + 1, 0, automatic);
  }

  _bindAudio() {
    const audio = player.previewAudio;
    audio.addEventListener("playing", () => {
      if (!this.running || !this.awaiting || !player.isAmbientPlaying(this.scene.part.track?.id)) return;
      this.audioOrigin = audio.currentTime - this.elapsed;
      this.awaiting = false;
      this.audioClock = true;
      if (!this.reduced) this.meter.listen();
    });
    audio.addEventListener("ended", () => {
      if (this.running && this.audioClock) this._step(1, true);
    });
    audio.addEventListener("error", () => {
      if (this.running && (this.awaiting || this.audioClock)) this._skipAudio();
    });
    player.onChange((_, playing) => {
      if (playing && this.running && !this.muted) this._pause(false);
    });
    player.onAmbientChange(() => {
      if (this.dialog?.open) this._syncDetailPlayer();
    });
    document.addEventListener("visibilitychange", () => {
      if (!this.root.classList.contains("active")) return;
      if (document.hidden) this._pause(false);
      else this._requestFrame();
    });
  }

  _playExcerpt(automatic = false) {
    const track = this.scene.part.track;
    if (this.muted || !track) return this._stopClock();
    this.meter.detach();
    this.audioClock = false;
    this.awaiting = true;
    this.lastAudioTick = performance.now();
    player.startAmbientPreview(track, {
      volumeRatio: 0.63, offsetSec: this.elapsed,
      fadeOutMs: automatic ? 260 : 95, fadeInMs: automatic ? 410 : 230,
    });
  }

  _stopClock() {
    this.meter.close();
    this.awaiting = this.audioClock = false;
  }

  _skipAudio() {
    this._stopClock();
    player.stopAmbientPreview({ fade: false });
    this._notice(trText("showcase.008"));
  }

  _pause(fade = true) {
    if (!this.scene) return;
    if (this.running || this.dialog.open || this.root.classList.contains("active")) {
      player.stopAmbientPreview({ fade });
    }
    this.running = false;
    this._stopClock();
    this._controls();
  }

  togglePlayback() {
    if (!this.scene || this.blocked || !this.visible) return;
    if (this.running) {
      this._pause();
      return;
    }
    this.running = true;
    if (this.index < 0 || this.scene.part.recap) {
      this._show(0);
      return;
    }
    this.lastTick = this.lastPaint = performance.now();
    this._playExcerpt();
    this._controls();
    this._requestFrame();
  }

  _requestFrame() {
    if (this.frame || !this.visible || !this.scene || this.scene.part.recap || this.dialog.open || this.poster?.open) return;
    this.frame = requestAnimationFrame(now => this._tick(now));
  }

  _tick(now) {
    this.frame = 0;
    if (!this.visible || !this.scene || this.scene.part.recap || this.dialog.open || this.poster?.open) return;
    const delta = Math.max(0, (now - this.lastTick) / 1000);
    this.lastTick = now;
    if (this.running) {
      // Count decoded audio seconds, not buffering time or the previous fade.
      if (this.audioClock) {
        const t = player.previewAudio.currentTime - this.audioOrigin;
        if (t > this.elapsed) {
          this.elapsed = t;
          this.lastAudioTick = now;
        }
      } else if (!this.awaiting) this.elapsed += delta;
      if ((this.awaiting || this.audioClock) && now - this.lastAudioTick > 4800) this._skipAudio();
      if (this.elapsed - this.lastProgress >= 1 / 60) this._progress();
      if (this.elapsed >= this.duration) {
        this._step(1, true);
        return;
      }
    }
    const bpm = this.scene.part.track?.bpm || this.data.overview.median_bpm || 100;
    const beat = (this.index < 0 ? this.art.clock : this.elapsed) * bpm / 60;
    if (this.beatDots.length && !this.reduced && Math.floor(beat) !== this.beatNumber) {
      this.beatNumber = Math.floor(beat);
      this.beatDots.forEach((dot, i) => {
        dot.classList.toggle("lit", i <= this.beatNumber % 4);
        dot.classList.toggle("hit", i === this.beatNumber % 4);
      });
    }
    const transitioning = now < this.art.changed + this.art.duration;
    const ambient = !this.running && this.index < 0;
    if (this.needsResize || (!this.reduced && this.art.adapt(delta * 1000))) {
      this.art.resize(this.reduced);
      this.needsResize = false;
      this.needsPaint = true;
    }
    // Keep playback and transitions at display rate. The slowly turning
    // record on the idle cover needs only every 2nd/3rd high-refresh frame.
    const paintMs = Math.max(0, now - this.lastPaint);
    if (this.needsPaint || (!this.reduced && (!ambient || transitioning || paintMs >= 13))) {
      this.art.draw(now, Math.min(paintMs / 1000, 0.06), beat, this.audioClock ? this.meter.read() : null, this.reduced);
      this.lastPaint = now;
      this.needsPaint = false;
    }
    if (this.running || (!this.reduced && (ambient || transitioning))) this._requestFrame();
  }

  _controls() {
    const { part } = this.scene;
    const cover = this.index < 0;
    this.stage.classList.toggle("is-running", this.running);
    this._glyph("toggle", this.running ? "pause" : part.recap ? "replay" : "play",
      this.running ? trText("showcase.009") : part.recap ? trText("showcase.010") : trText("showcase.011"));
    this._glyph("sound", this.muted ? "mute" : "sound", this.muted ? trText("showcase.012") : trText("showcase.013"));
    const { topic, parts } = this.scene.chapter;
    this._glyph("prev", "prev", topic && !this.index ? trText("showcase.014") : trText("showcase.015"));
    this._glyph("next", "next", topic && this.index === parts.length - 1 ? trText("showcase.014") : trText("showcase.016"));
    this.stage.querySelector('[data-act="prev"]').disabled = cover;
    this.stage.querySelector('[data-act="next"]').hidden = !!part.recap;
    const more = this.stage.querySelector('[data-act="more"]');
    if (more) more.disabled = this.morePending;
  }

  _glyph(action, name, label) {
    const btn = this.stage.querySelector(`[data-act="${action}"]`);
    if (btn.title === label) return;
    btn.innerHTML = icon(name);
    btn.title = label;
    btn.setAttribute("aria-label", label);
  }

  _setMotion(reduced) {
    this.reduced = reduced;
    if (!this.stage) return;
    this.needsResize = true;
    this.stage.classList.toggle("al-still", reduced);
    const btn = this.stage.querySelector('[data-act="motion"]');
    btn.textContent = reduced ? trText("showcase.017") : trText("showcase.018");
    if (reduced) {
      this.paperFade?.cancel();
      this.sleeves.finish();
      this.meter.close();
    } else if (this.audioClock) this.meter.listen();
    this.needsPaint = true;
    this._requestFrame();
  }

  _notice(message) {
    const el = this.stage.querySelector(".al-notice");
    el.textContent = message;
    clearTimeout(this.noticeTimer);
    this.noticeTimer = setTimeout(() => { el.textContent = ""; }, 2800);
  }

  _expand(expanded) {
    if (!this.stage) return;
    document.body.classList.toggle("al-expanded", expanded);
    this._glyph("expand", expanded ? "exit" : "enter", expanded ? trText("showcase.019") : trText("showcase.020"));
  }

  _menu(open) {
    if (!this.stage) return;
    this.stage.querySelector("#al-options").hidden = !open;
    this.stage.querySelector('[data-act="menu"]').setAttribute("aria-expanded", String(open));
  }

  _bindNavigation() {
    let gesture;
    this.root.addEventListener("wheel", e => {
      if (!this.scene || this.blocked || e.ctrlKey || e.target.closest("select, #al-options")) return;
      e.preventDefault();
      const direction = this.wheelStep(e, performance.now());
      if (direction) this._step(direction);
    }, { passive: false });
    this.root.addEventListener("pointerdown", e => {
      if (!e.isPrimary || e.button !== 0 || this.blocked || !e.target.closest(".al-stage-body") || e.target.closest("button")) return;
      gesture = { x: e.clientX, y: e.clientY, id: e.pointerId, scene: this.scene,
        trackId: Number(e.target.closest("[data-sleeve]")?.dataset.sleeve) };
      this.root.setPointerCapture(e.pointerId);
    });
    this.root.addEventListener("pointercancel", () => { gesture = null; });
    this.root.addEventListener("pointerup", e => {
      if (!gesture || gesture.id !== e.pointerId) return;
      const dx = gesture.x - e.clientX;
      const dy = gesture.y - e.clientY;
      const { trackId, scene } = gesture;
      gesture = null;
      if (this.scene !== scene) return;
      const distance = Math.max(Math.abs(dx), Math.abs(dy));
      if (distance > 44) this._step(Math.sign(Math.abs(dx) > Math.abs(dy) ? dx : dy));
      else if (distance < 9 && Number.isFinite(trackId)) {
        this._playPart(this.ch, scene.chapter.parts.findIndex(p => p.track?.id === trackId));
      }
    });
    document.addEventListener("pointerdown", e => {
      if (this.visible && !e.target.closest(".al-tools")) this._menu(false);
    });
    window.addEventListener("keydown", e => {
      if (!this.scene || !this.visible || this.blocked || e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey ||
          e.target.closest("select, input, textarea, [contenteditable], .player-bar, .right-inspector")) return;
      if (e.key === "Escape") {
        if (!this.stage.querySelector("#al-options").hidden) this._menu(false);
        else if (this.scene.chapter.topic) this._universe();
        else this._expand(false);
        return;
      }
      if (e.repeat) return;
      if (["ArrowRight", "ArrowDown", "PageDown"].includes(e.key)) this._step(1);
      else if (["ArrowLeft", "ArrowUp", "PageUp"].includes(e.key)) this._step(-1);
      else if (e.key === "Home") this._show(0, -1);
      else if (e.key === "End") this._show(this.mainCount - 1, this.chapters[this.mainCount - 1].parts.length - 1);
      else return;
      e.preventDefault();
    });
  }

  _playPart(ch, index) {
    if (index < 0) return;
    if (this.ch === ch && this.index === index) return this.togglePlayback();
    this.running = true;
    this._show(ch, index, false, this.scene.chapter.topic);
  }

  _click(e) {
    const btn = e.target.closest("button");
    if (!btn) {
      if (e.target === this.dialog) {
        const b = this.dialog.getBoundingClientRect();
        if (e.clientX < b.left || e.clientX > b.right || e.clientY < b.top || e.clientY > b.bottom) this.dialog.close();
      }
      return;
    }
    const { act, index, part } = btn.dataset;
    if (act !== "menu") this._menu(false);
    if (btn.dataset.topic) return this._explore(btn.dataset.topic, btn.querySelector("img"));
    if (index != null) return this._show(Number(index));
    if (part != null) return this._playPart(this.ch, Number(part));
    const list = this.data?.highlight_tracks || [];
    switch (act || btn.id) {
      case "settings": return this.actions.onOpenSettings?.();
      case "manage": return this.actions.onOpenManage?.();
      case "retry": return this.ensureLoaded(true);
      case "library": return this._changeScope(null);
      case "start":
      case "silent":
        this.muted = act === "silent";
        return this.togglePlayback();
      case "replay":
      case "toggle": return this.togglePlayback();
      case "next": return this._step(1);
      case "prev": return this._step(-1);
      case "sound":
        this.muted = !this.muted;
        if (this.muted) {
          this._stopClock();
          player.stopAmbientPreview({ fade: false });
        } else if (this.running) this._playExcerpt();
        this._controls();
        return;
      case "menu": return this._menu(btn.getAttribute("aria-expanded") !== "true");
      case "expand": return this._expand(!document.body.classList.contains("al-expanded"));
      case "motion": return this._setMotion(!this.reduced);
      case "reroll":
        this.seed = String(Date.now());
        return this.ensureLoaded(true);
      case "full": return this._full(this.scene.part.track);
      case "detail":
        this._pause();
        this.dialog.showModal();
        this._renderDetail();
        return;
      case "detail-prev":
      case "detail-next":
        player.stopAmbientPreview();
        return this._show(this.ch + (act === "detail-prev" ? -1 : 1));
      case "close": return this.dialog.close();
      case "poster":
      case "sc-fin-poster":
        this.dialog.close();
        this._pause();
        this.poster = openShowcasePosterModal(this.data);
        this.poster.addEventListener("close", () => {
          this.poster = null;
          this._requestFrame();
        }, { once: true });
        return;
      case "portrait": return this.actions.onOpenPortrait?.();
      case "crate":
      case "sc-fin-crate": return this.actions.onOpenCrate?.();
      case "export":
      case "sc-fin-m3u":
        if (list.length) downloadExport("/api/export/m3u", list.map(t => t.id), "encore_almanac_highlights", "m3u8");
        return;
      case "sc-fin-play-all": return this._full(list[0] || this.data.overview.bgm_track);
      case "universe": return this._universe();
      case "more": return this._anotherExample();
      default: this._detailAction(btn);
    }
  }

  _full(track) {
    if (!track) return;
    this.dialog.close();
    this._pause(false);
    const list = this.data.highlight_tracks || [];
    const queue = list.some(t => t.id === track.id) ? list : [track, ...list];
    player.play(track, { queue, startAtStart: true, forcePreview: false });
  }

  _renderDetail() {
    const chapter = this.scene.chapter;
    this.dialog.querySelector("#al-detail-title").textContent = chapter.topic ? chapter.name : `${pad(this.ch + 1)}　${chapter.name}`;
    for (const btn of this.dialog.querySelectorAll('[data-act^="detail-"]')) btn.hidden = !!chapter.topic;
    this.dialog.querySelector('[data-act="detail-prev"]').disabled = this.ch === 0;
    this.dialog.querySelector('[data-act="detail-next"]').disabled = this.ch === this.chapters.length - 1;
    this.details.render(chapter);
    this._syncDetailPlayer();
  }

  _syncDetailPlayer() {
    this.dialog.querySelectorAll("[data-sc-play-track], [data-sc-play-btn]").forEach(btn => {
      const active = player.isAmbientPlaying(btn.dataset.scPlayTrack || btn.dataset.scPlayBtn);
      btn.classList.toggle("is-playing", active);
      btn.setAttribute("aria-pressed", String(active));
      const label = btn.querySelector(".sc-play-lbl");
      if (label) label.textContent = active ? trText("showcase.021") : trText("audition.002");
    });
    const bar = this.dialog.querySelector("#sc-ambient-pill");
    const track = player.isAmbientPlaying() ? player.previewTrack : null;
    bar.classList.toggle("hidden", !track);
    bar.innerHTML = track ? `
      <span class="sc-amb-eq" aria-hidden="true"><i></i><i></i><i></i></span>
      <img class="sc-amb-cover" src="${esc(track.cover_url)}" alt="" />
      <div class="sc-amb-meta"><div class="sc-amb-title">${esc(track.title)} · ${esc(track.artist)}</div></div>
      <button class="sc-amb-btn" type="button" data-sc-full-play="${track.id}">${htmlMsg("showcase.022")}</button>
      <button class="sc-amb-close" type="button" data-sc-play-track="${track.id}" aria-label="${htmlMsg("showcase.021")}">×</button>` : "";
  }

  _detailAction(btn) {
    const d = btn.dataset;
    const find = id => this.details.tracks.get(Number(id));
    if (d.scFullPlay) return this._full(find(d.scFullPlay));
    const track = find(d.scPlayTrack || d.scPlayBtn);
    if (track) {
      if (player.isAmbientPlaying(track.id)) player.stopAmbientPreview();
      else player.startAmbientPreview(track, { volumeRatio: 0.6, fadeInMs: 450 });
      return;
    }
    if (d.scRoam) this.actions.onRoam?.(Number(d.scRoam));
    if (d.scArtist) this.actions.onArtist?.(d.scArtist);
    if (d.scTag) this.actions.onJumpToQuery?.({ type: "tag", id: d.scTag, label: d.scTagLbl, mode: "loose" });
    if (d.scScene) this.actions.onJumpToQuery?.({ type: "score", id: d.scScene, label: d.scSceneLbl, min: 3.3, max: 5 });
    if (d.scBridgeA) this.actions.onBridge?.(find(d.scBridgeA), find(d.scBridgeB));
  }

  _universe() {
    const previous = this.scene?.chapter.topic;
    this._show(this.mainCount - 1);
    if (previous) {
      this.stage.querySelector(`.al-planet[data-topic="${previous.id}"]`)?.focus({ preventScroll: true });
    }
  }

  _renderUniverse() {
    const hub = this.stage.querySelector(".al-universe");
    const available = this.topics.filter(t => t.groups.length);
    hub.innerHTML = universeHtml(this.scene.part, available, this.morePending);
  }

  _renderSwitch() {
    const { topic } = this.scene.chapter;
    const available = this.topics.filter(t => t.groups.length);
    const refresh = topic.groups.length > 1 || (!this.noMore && this._hasMore(topic));
    const nav = this.stage.querySelector(".al-switch");
    nav.innerHTML = switchHtml(available, topic, refresh);
  }

  _explore(id, cover) {
    const topic = this.topics.find(t => t.id === id);
    if (!topic?.groups.length) return;
    const origin = !this.reduced && cover?.getBoundingClientRect();
    this.running = true;
    this._show(this.mainCount - 1, 0, false, topic, origin);
  }

  _hasMore(topic) {
    return ["contrast_pair", "gem_spotlight", "mini_bridge"].includes(topic.id);
  }

  async _anotherExample() {
    const from = this.scene;
    const { topic } = from.chapter;
    if (!topic || this.morePending) return;
    if (topic.selected + 1 === topic.groups.length && !this.noMore && this._hasMore(topic)) {
      this._notice(trText("showcase.023"));
      await this._loadExamples();
      if (!this.visible || this.scene !== from || this.blocked) return;
    }
    if (topic.groups.length < 2) return this._notice(trText("showcase.024"));
    this._notice("");
    topic.selected = (topic.selected + 1) % topic.groups.length;
    this._explore(topic.id);
  }

  async _loadExamples() {
    const request = this.request;
    this.morePending = true;
    if (this.scene) this._controls();
    const params = new URLSearchParams({ page: this.deepPage + 1 });
    if (this.playlistId) params.set("playlist_id", this.playlistId);
    if (this.seed) params.set("seed", this.seed);
    try {
      const res = await api(`/api/showcase/more?${params}`, { signal: request.signal });
      if (request.signal.aborted) return;
      addTopicExamples(this.topics, res.cards || []);
      this.deepPage++;
      this.noMore = !res.cards?.length || this.deepPage >= 500;
    } catch {
      // The initial response still has playable themes if discovery is offline.
      if (!request.signal.aborted) this.noMore = true;
    } finally {
      if (!request.signal.aborted) {
        this.morePending = false;
        if (this.scene?.part.recap) this._renderUniverse();
        if (this.scene?.chapter.topic) {
          this._renderSwitch();
          this.progress = this.stage.querySelector(".al-topic-progress i");
          this._progress();
          this._controls();
        }
      }
    }
  }
}
