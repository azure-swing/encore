import { trText, htmlMsg } from "./i18n.js";
import { loading, reducedMotion, reveal } from "./motion.js";
import { bindFavorite, toggleFavorite } from "./favorites.js";
import { onTrackSaved } from "./track-notes.js";
/**
 * Editorial Record Crate (唱片架) — Tactile dark-gallery vinyl browsing for Encore.
 *
 * Design philosophy:
 * - Zero fake wood textures, zero cartoon turntables, zero bouncy 3D gimmicks.
 * - Telephoto-lens depth stack: active 1:1 LP jacket stays crisp and unwarped,
 *   trailing sleeves recede naturally with soft studio shadows and stepped dimming.
 * - Matte vinyl disc glides gently out from the sleeve at 33⅓ RPM when playing,
 *   paired with a 1.5px hairline progress rail marking the exact chorus drop point.
 * - Editorial liner notes on the right with bipolar mood axes, rare IDF tags,
 *   personal handwritten notes, companion sleeves you can pull right onto the stack,
 *   and a persistent listening bag with Swiss-editorial archive PNG export.
 */

import { api, esc, fmtTime, toast } from "./utils.js";
import { player } from "./player.js";
import { extractSoftGalleryTint } from "./cover-tint.js";
import { renderMoodAxes } from "./charts.js";

const VISIBLE_BEHIND = 5;
const FLIP_COOLDOWN_MS = 190;

export class CrateView {
  constructor(rootEl, { selection, onScope, onRoam, onBridge, onArtist, onAlbum, onJumpToQuery, onOpenManage, onOpenSettings, onOpenShowcase }) {
    this.root = rootEl;
    this.onScope = onScope;
    this.onRoam = onRoam;
    this.onBridge = onBridge;
    this.onArtist = onArtist;
    this.onAlbum = onAlbum;
    this.onJumpToQuery = onJumpToQuery;
    this.onOpenManage = onOpenManage;
    this.onOpenSettings = onOpenSettings;
    this.onOpenShowcase = onOpenShowcase;

    this.shelf = "all";
    this.shelfId = "all";
    this.playlistScope = null;
    this.seed = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    this.payload = null;
    this.fetchId = 0;
    this.records = [];
    this.totalInShelf = 0;
    this.hasMore = false;
    this.nextOffset = 0;
    this.loadingMore = false;
    this.activeIdx = 0;
    this.exitingRecord = null;
    this.exitingDir = 1;
    this.analysisOpen = false;
    this.exitingTimer = null;

    this.autoNeedle = false;
    this.autoNeedleTimer = null;
    this.selection = selection;

    this.relatedCache = new Map();
    this.relatedTimer = null;
    this.relatedItems = [];
    this.relatedLoading = false;

    this.wheelLockUntil = 0;
    this.wheelAccum = 0;
    this.dragState = null;

    this._bindGlobalListeners();
  }

  _bindGlobalListeners() {
    onTrackSaved(({ id, fields, count }) => {
      if (!this.payload) return;
      for (const rec of this.records) {
        if (rec.id === id) rec.user = { ...rec.user, ...fields };
      }
      if (Number.isInteger(count)) {
        const label = this.root.querySelector('[data-shelf-kind="favorites"] .crate-div-cnt');
        if (label) label.textContent = count;
      }
      if (this.shelf === "favorites") {
        // Keep the sleeve under the needle. Re-read membership on the next visit.
        if (!this._isVisible()) this.invalidate();
        else this.refreshSavedShelf = true;
      }
      if (fields.note != null && this.currentRecord()?.id === id) this._renderNotes();
    });
    const syncPlayback = () => {
      if (this._isVisible()) this._syncPlaybackVisuals();
    };
    player.onChange(syncPlayback);
    player.onAmbientChange(syncPlayback);

    const onTick = () => {
      if (this._isVisible()) this._syncProgressRail();
    };
    for (const audio of [player.audio, player.previewAudio]) {
      audio.addEventListener("timeupdate", onTick);
      audio.addEventListener("loadedmetadata", onTick);
    }

    window.addEventListener("keydown", (e) => {
      if (!this._isVisible()) return;
      if (document.querySelector("dialog[open]")) return;
      if (e.key === "Enter" && e.target.closest("button, summary")) return;
      if (["INPUT", "TEXTAREA", "SELECT"].includes(document.activeElement?.tagName)) return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;

      if (e.key === "ArrowDown" || e.key === "ArrowRight" || e.key.toLowerCase() === "j") {
        e.preventDefault();
        this.step(1);
      } else if (e.key === "ArrowUp" || e.key === "ArrowLeft" || e.key.toLowerCase() === "k") {
        e.preventDefault();
        this.step(-1);
      } else if (e.key === "Enter") {
        e.preventDefault();
        this.toggleCurrentPlayback();
      } else if (e.key.toLowerCase() === "c") {
        e.preventDefault();
        this.playCurrent({ chorus: true });
      } else if (e.key.toLowerCase() === "f") {
        e.preventDefault();
        this._toggleFavoriteCurrent();
      } else if (e.key.toLowerCase() === "b") {
        e.preventDefault();
        this._toggleBagCurrent();
      }
    });
  }

  _isVisible() {
    return this.root?.classList.contains("active");
  }

  setPlaylistScope(pl) {
    if (this.playlistScope === pl) return;
    this.playlistScope = pl;
    // The sidebar opens a shuffled crate, even after browsing a different shelf.
    // Fetch on entry: selecting a sidebar playlist navigates to Library first.
    this.shelf = this.shelfId = "all";
    this.seed = "";
    this.invalidate();
  }

  navigationState() {
    const { shelf, shelfId, seed, payload, records, activeIdx, totalInShelf, hasMore, nextOffset, analysisOpen } = this;
    return { shelf, shelfId, seed, payload, records: records.slice(), activeIdx, totalInShelf, hasMore, nextOffset, analysisOpen };
  }

  async restoreNavigation(state) {
    this.invalidate();
    Object.assign(this, state, { records: state.records.slice(), loadingMore: false, exitingRecord: null, relatedItems: [] });
    if (!state.payload || state.shelf === "favorites") return this.ensureLoaded(true);
    this._renderFull();
    this._scheduleRelatedLoad();
    this._updateBackdropTint();
    this._preloadNeighborCovers();
  }

  async ensureLoaded(force = false) {
    if (!force && this.payload) {
      this._syncPlaybackVisuals();
      this._enter();
      return;
    }
    await this._fetchCrate();
  }

  _enter() {
    reveal(this.root, ".crate-deck-wrap", {
      from: { translate: "0 22px", rotate: "-2deg", opacity: .25 }, duration: 460,
    });
    reveal(this.root, ".crate-vinyl-wrap", {
      from: { translate: "-49% 0", rotate: "-38deg" }, duration: 640, delay: 85,
    });
    reveal(this.root, ".crate-notes-inner", {
      from: { translate: "15px 0", opacity: .25 }, duration: 430, delay: 95,
    });
  }

  invalidate() {
    this.fetchId++;
    clearTimeout(this.relatedTimer);
    clearTimeout(this.autoNeedleTimer);
    this.payload = null;
    this.relatedCache.clear();
  }

  async _fetchCrate() {
    const request = ++this.fetchId;
    this.refreshSavedShelf = false;
    clearTimeout(this.autoNeedleTimer);
    clearTimeout(this.relatedTimer);
    this.railObserver?.disconnect();
    if (!this.payload) this.root.innerHTML = loading(trText("discovery.005"), "record");
    const params = new URLSearchParams({ shelf: this.shelf, offset: "0", limit: "32" });
    if (this.shelfId) params.set("shelf_id", this.shelfId);
    if (this.playlistScope && (this.shelf === "all" || this.shelf === "curated")) {
      params.set("playlist_id", String(this.playlistScope.id));
    }
    if (this.seed) params.set("seed", this.seed);

    this.loadingMore = false;
    try {
      const payload = await api(`/api/crate?${params.toString()}`);
      if (request !== this.fetchId) return;
      this.payload = payload;
      this.records = Array.isArray(this.payload.records) ? this.payload.records : [];
      // Only the infinite shelf starts shuffled. Sending the server-generated
      // seed on page two of an ordered playlist would duplicate or skip tracks.
      if (this.shelf === "all") this.seed = payload.seed || this.seed;
      this.totalInShelf = Number(this.payload.total_in_shelf ?? this.records.length);
      this.hasMore = Boolean(this.payload.has_more);
      this.nextOffset = Number(this.payload.next_offset ?? this.records.length);
      this.activeIdx = 0;
      this.exitingRecord = null;
      this.relatedItems = [];
      this._renderFull();
      this._enter();
      this._scheduleRelatedLoad();
      this._updateBackdropTint();
      this._preloadNeighborCovers();
    } catch (err) {
      if (request !== this.fetchId) return;
      this.payload = null;
      this.records = [];
      this.root.innerHTML = `<div class="empty-folio" role="alert"><h2 class="empty-folio-title">${htmlMsg("crate.001")}</h2><button class="btn sm">${htmlMsg("manage.037")}</button></div>`;
      this.root.querySelector("button").onclick = () => this._fetchCrate();
      toast(trText("crate.002") + err.message);
    }
  }

  async _ensureMoreRecords() {
    if (this.loadingMore || this.records.length === 0) return;
    if (this.activeIdx < this.records.length - 8) return;

    // Endless full-library loop: when a full pass finishes in 'all', start a fresh shuffled pass!
    let reqOffset = this.nextOffset;
    let reqSeed = this.seed;
    let isFreshCycle = false;
    if (!this.hasMore) {
      if (this.shelf !== "all" || this.totalInShelf <= 1) return;
      reqOffset = 0;
      reqSeed = `${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
      isFreshCycle = true;
    }

    this.loadingMore = true;
    const request = this.fetchId;
    const params = new URLSearchParams({
      shelf: this.shelf,
      offset: String(reqOffset),
      limit: "32",
    });
    if (reqSeed) params.set("seed", reqSeed);
    if (this.shelfId) params.set("shelf_id", this.shelfId);
    if (this.playlistScope && (this.shelf === "all" || this.shelf === "curated")) {
      params.set("playlist_id", String(this.playlistScope.id));
    }

    try {
      const more = await api(`/api/crate?${params.toString()}`);
      if (request !== this.fetchId) return;
      const incoming = Array.isArray(more.records) ? more.records : [];
      if (incoming.length > 0) {
        if (isFreshCycle) {
          this.seed = more.seed || reqSeed;
        }
        this.records.push(...incoming);
        this.hasMore = Boolean(more.has_more);
        this.nextOffset = Number(more.next_offset ?? reqOffset + incoming.length);
        // Update trailing sleeves and counter without interrupting current playback/animation
        this._renderDeck();
        this._preloadNeighborCovers();
      }
    } catch {
      // silent retry on next flip
    } finally {
      if (request === this.fetchId) this.loadingMore = false;
    }
  }

  currentRecord() {
    return this.records[this.activeIdx] || null;
  }

  onLeave() {
    clearTimeout(this.autoNeedleTimer);
    player.stopAmbientPreview({ fade: true });
    if (this.refreshSavedShelf) this.invalidate();
  }

  isCurrentPlayingTrack() {
    const rec = this.currentRecord();
    if (!rec) return false;
    return (
      player.isAmbientPlaying(rec.id) ||
      Boolean(player.current?.id === rec.id && !player.audio.paused)
    );
  }

  isCurrentLoadedTrack() {
    const rec = this.currentRecord();
    if (!rec) return false;
    return player.isAmbientPlaying(rec.id) || Boolean(player.current?.id === rec.id);
  }

  toggleCurrentPlayback() {
    const rec = this.currentRecord();
    if (!rec) return;
    if (player.isAmbientPlaying(rec.id)) {
      player.stopAmbientPreview({ fade: true });
      this._syncPlaybackVisuals();
      return;
    }
    if (player.current?.id === rec.id) {
      player.toggle();
    } else {
      this.playCurrent({ chorus: Boolean(rec.chorus_start_sec && rec.chorus_start_sec > 2) });
    }
  }

  playCurrent({ chorus = true } = {}) {
    const rec = this.currentRecord();
    if (!rec) return;
    if (chorus && rec.preview_start_sec > 0) {
      // Chorus preview plays at attenuated background volume with smooth cubic fade-in
      player.startAmbientPreview(rec, { volumeRatio: 0.6, fadeInMs: 560 });
      this._syncPlaybackVisuals();
      return;
    }
    player.stopAmbientPreview({ fade: false });
    if (player.current?.id === rec.id) {
      if (player.audio.duration && Number.isFinite(player.audio.duration)) {
        player.audio.currentTime = 0;
      } else {
        player.pendingSeekSec = 0;
      }
      if (player.audio.paused) player.audio.play().catch(() => {});
      this._syncPlaybackVisuals();
      return;
    }
    player.play(rec, {
      queue: this.records,
      forcePreview: false,
      startAtStart: true,
      silent: true,
    });
    this._syncPlaybackVisuals();
  }

  step(delta) {
    if (this.records.length <= 1) return;
    const nextIdx = Math.max(0, Math.min(this.records.length - 1, this.activeIdx + delta));
    if (nextIdx === this.activeIdx) return;
    this.goTo(nextIdx);
  }

  goTo(targetIdx) {
    if (targetIdx < 0 || targetIdx >= this.records.length || targetIdx === this.activeIdx) return;
    const dir = targetIdx > this.activeIdx ? 1 : -1;
    const prevRec = this.records[this.activeIdx];

    clearTimeout(this.exitingTimer);
    this.exitingRecord = prevRec;
    this.exitingDir = dir;
    this.activeIdx = targetIdx;

    this._renderDeck();
    this._renderNotes();
    this._updateBackdropTint();
    this._preloadNeighborCovers();
    this._scheduleRelatedLoad();
    this._ensureMoreRecords();

    this.exitingTimer = setTimeout(() => {
      this.exitingRecord = null;
      this.root.querySelector(".crate-sleeve.is-exiting")?.remove();
    }, 460);

    clearTimeout(this.autoNeedleTimer);
    if (this.autoNeedle) {
      const snapId = this.records[this.activeIdx]?.id;
      this.autoNeedleTimer = setTimeout(() => {
        if (!this._isVisible() || !this.autoNeedle) return;
        const nowRec = this.currentRecord();
        if (nowRec && nowRec.id === snapId && !this.isCurrentPlayingTrack()) {
          this.playCurrent({ chorus: Boolean(nowRec.preview_start_sec > 0) });
        }
      }, 620);
    }
  }

  pullRecordToTop(rec) {
    if (!rec || !rec.id) return;
    const existing = this.records.findIndex((r) => r.id === rec.id);
    if (existing >= 0) {
      this.goTo(existing);
      toast(trText("crate.003", rec.title));
      return;
    }
    const insertAt = Math.min(this.records.length, this.activeIdx + 1);
    this.records.splice(insertAt, 0, rec);
    this.goTo(insertAt);
    toast(trText("crate.004", rec.title));
  }

  _preloadNeighborCovers() {
    for (let d = 1; d <= 4; d++) {
      const r = this.records[this.activeIdx + d];
      if (r?.cover_url) {
        const im = new Image();
        im.src = r.cover_url;
      }
    }
  }

  async _updateBackdropTint() {
    const rec = this.currentRecord();
    const glow = this.root.querySelector("#crate-gallery-light");
    if (!glow || !rec) return;
    const tint = await extractSoftGalleryTint(rec.cover_url, rec.cluster_color || "#525866");
    if (this.currentRecord()?.id === rec.id) glow.style.setProperty("--crate-lamp", tint);
  }

  _scheduleRelatedLoad() {
    clearTimeout(this.relatedTimer);
    const rec = this.currentRecord();
    if (!rec) return;

    const request = this.fetchId;
    const cacheKey = `${rec.id}:${this.playlistScope?.id || ""}`;
    if (this.relatedCache.has(cacheKey)) {
      this.relatedItems = this.relatedCache.get(cacheKey);
      this.relatedLoading = false;
      this._renderRelatedStrip();
      return;
    }

    this.relatedLoading = true;
    this.relatedItems = [];
    this._renderRelatedStrip();

    this.relatedTimer = setTimeout(async () => {
      const plParam = this.playlistScope ? `?playlist_id=${encodeURIComponent(this.playlistScope.id)}` : "";
      try {
        const res = await api(`/api/crate/related/${rec.id}${plParam}`);
        if (request !== this.fetchId) return;
        const items = Array.isArray(res?.items) ? res.items : [];
        this.relatedCache.set(cacheKey, items);
        if (this.currentRecord()?.id === rec.id) {
          this.relatedItems = items;
          this.relatedLoading = false;
          this._renderRelatedStrip();
        }
      } catch {
        if (request === this.fetchId && this.currentRecord()?.id === rec.id) {
          this.relatedLoading = false;
          this._renderRelatedStrip();
        }
      }
    }, 220);
  }

  _toggleFavoriteCurrent() {
    const rec = this.currentRecord();
    if (rec) toggleFavorite(rec.id);
  }

  _toggleBagCurrent() {
    this.selection.toggle(this.currentRecord());
  }

  _renderFull() {
    const d = this.payload;
    if (!d || this.records.length === 0) {
      this.root.innerHTML = `
        <div class="crate-page crate-empty-page">
          <div class="crate-empty-inner">
            <div class="crate-empty-eyebrow">${htmlMsg("crate.012")}</div>
            <h2 class="crate-empty-title">${d?.shelf === "favorites" ? trText("crate.005") : trText("crate.006")}</h2>
            <p class="crate-empty-desc">
              ${d?.shelf === "favorites"
                  ? trText("crate.007")
                  : trText("crate.008")}
            </p>
            <div class="crate-empty-actions">
              ${d?.shelf === "favorites"
                  ? `<button class="btn primary sm" id="crate-back-curated">${htmlMsg("crate.009")}</button>`
                  : `<button class="btn ghost sm" id="crate-empty-settings">${htmlMsg("crate.010")}</button>
                     <button class="btn primary sm" id="crate-empty-manage">${htmlMsg("crate.011")}</button>`}
            </div>
          </div>
        </div>
      `;
      this.root.querySelector("#crate-back-curated")?.addEventListener("click", () => {
        this.shelf = "all";
        this.shelfId = "all";
        this.seed = "";
        this._fetchCrate();
      });
      this.root.querySelector("#crate-empty-settings")?.addEventListener("click", () => this.onOpenSettings?.());
      this.root.querySelector("#crate-empty-manage")?.addEventListener("click", () => this.onOpenManage?.());
      return;
    }

    const s = d.summary || {};
    const scope = this.playlistScope;
    const shelves = (d.shelves || []).filter(sh => sh.kind !== "playlist" || sh.id !== String(scope?.id));
    // The server lists a limited number of playlists. Always include the one
    // selected in the sidebar and use the count of playable records.
    if (scope) shelves.splice(1, 0, {
      kind: "playlist", id: String(scope.id), label: scope.name, count: d.total_in_shelf,
    });

    this.root.innerHTML = `
      <div class="crate-page" id="crate-page">

        <!-- Top Minimal Shelf Dividers Rail -->
        <header class="crate-topbar">
          <div class="crate-shelves">
          <button class="crate-rail-step" type="button" aria-label="${htmlMsg("crate.014")}" hidden>‹</button>
          <div class="crate-rail" id="crate-rail" role="tablist" aria-label="${htmlMsg("crate.015")}">
            ${shelves
              .map((sh) => {
                const active = scope ? sh.kind === "playlist" && sh.id === String(scope.id)
                  : sh.kind === d.shelf && sh.id === d.shelf_id;
                return `
                  <button
                    class="crate-divider ${active ? "active" : ""}"
                    type="button"
                    role="tab"
                    aria-selected="${active}"
                    title="${esc(sh.label)}"
                    data-shelf-kind="${esc(sh.kind)}"
                    data-shelf-id="${esc(sh.id)}"
                  >
                    ${sh.kind === "cluster" ? `<span class="crate-div-dot" style="background:${sh.color}"></span>` : ""}
                    <span class="crate-div-lbl">${esc(sh.label)}</span>
                    <span class="crate-div-cnt tnum">${sh.count}</span>
                  </button>
                `;
              })
              .join("")}
          </div>
          <button class="crate-rail-step" type="button" aria-label="${htmlMsg("crate.016")}" hidden>›</button>
          </div>

          <div class="crate-top-actions">
            <button class="crate-util-btn ${this.autoNeedle ? "active" : ""}" id="crate-autoneedle-btn" type="button" title="${htmlMsg("crate.017")}">
              <span class="crate-dot-ind"></span>
              <span>${htmlMsg("crate.022")}</span>
            </button>
            <button class="crate-util-btn" id="crate-reshuffle-btn" type="button" title="${htmlMsg("crate.018")}">
              <span>${htmlMsg("crate.023")}</span>
            </button>
            <button class="crate-util-btn" id="crate-goto-showcase-btn" type="button" title="${htmlMsg("crate.019")}">
              <span>${htmlMsg("crate.024")}</span>
            </button>
            ${this.selection.trigger("crate-bag-btn")}
          </div>
        </header>

        <div class="crate-stage">
          <div class="crate-left" id="crate-left">
            <div class="crate-gallery-light" id="crate-gallery-light" aria-hidden="true"></div>
            <div class="crate-colophon">
              <div class="crate-wordmark"><i lang="en">Crate</i> ${htmlMsg("index.008")}</div>
              <div class="crate-summary">
                <div class="crate-colophon-title">${esc(s.title || "")}${s.persona_title ? ` · ${esc(s.persona_title)}` : ""}</div>
                <div class="crate-colophon-stats tnum">
                  ${esc(s.subtitle || "")}
                  ${s.avg_bpm ? trText("crate.013", s.avg_bpm) : ""}
                  ${s.dispersion_label ? ` · ${esc(s.dispersion_label)}` : ""}
                </div>
              </div>
            </div>
            <div class="crate-deck-wrap" id="crate-deck-wrap">
              <div class="crate-deck" id="crate-deck" aria-label="${htmlMsg("crate.020")}"></div>
            </div>
            <div class="crate-scrubber-block" id="crate-scrubber-block"></div>
          </div>

          <aside class="crate-notes" id="crate-notes" aria-label="${htmlMsg("crate.021")}"></aside>
        </div>

      </div>
    `;

    this._bindTopBar();
    this._bindDeckGestures();
    this._renderDeck();
    this._renderNotes();
  }

  _bindTopBar() {
    const rail = this.root.querySelector("#crate-rail");
    const [prev, next] = this.root.querySelectorAll(".crate-rail-step");
    const active = rail.querySelector(".active");
    const syncRail = () => {
      if (!rail.clientWidth) return;
      const overflow = rail.scrollWidth > rail.parentElement.clientWidth + 1;
      prev.hidden = next.hidden = !overflow;
      prev.disabled = rail.scrollLeft <= 1;
      next.disabled = rail.scrollWidth - rail.scrollLeft <= rail.clientWidth + 1;
    };
    this.railObserver = new ResizeObserver(syncRail);
    this.railObserver.observe(rail.parentElement);
    rail.addEventListener("scroll", syncRail, { passive: true });
    [prev, next].forEach((btn, i) => {
      btn.onclick = () => rail.scrollBy({
        left: (i ? 1 : -1) * rail.clientWidth * .8,
        behavior: reducedMotion.matches ? "instant" : "smooth",
      });
    });
    syncRail();
    active?.scrollIntoView({ block: "nearest", inline: "nearest" });
    const tabs = Array.from(rail.querySelectorAll(".crate-divider"));
    rail.onkeydown = e => {
      const index = tabs.indexOf(e.target);
      if (index === -1) return;
      const target = { ArrowLeft: index - 1, ArrowRight: index + 1, Home: 0, End: tabs.length - 1 }[e.key];
      if (target == null) return;
      e.preventDefault();
      e.stopPropagation();
      tabs[(target + tabs.length) % tabs.length]?.focus();
    };
    tabs.forEach((btn) => {
      btn.addEventListener("click", () => {
        const kind = btn.dataset.shelfKind;
        const id = btn.dataset.shelfId || "";
        if (btn === active) return;
        this.onScope(kind === "playlist" ? Number(id) : null);
        this.shelf = kind;
        this.shelfId = id;
        // Keep representative/chronological order strict on non-shuffle shelves;
        // only "all" auto-randomizes on entry (manual reshuffle button still works everywhere).
        this.seed = kind === "all" ? `${Date.now()}_${Math.random().toString(36).slice(2, 8)}` : "";
        this._fetchCrate();
      });
    });

    this.root.querySelector("#crate-autoneedle-btn")?.addEventListener("click", (e) => {
      this.autoNeedle = !this.autoNeedle;
      e.currentTarget.classList.toggle("active", this.autoNeedle);
      toast(this.autoNeedle ? trText("crate.025") : trText("crate.026"));
    });

    this.root.querySelector("#crate-reshuffle-btn")?.addEventListener("click", () => {
      this.seed = String(Date.now());
      this._fetchCrate();
      toast(trText("crate.027"));
    });

    this.root.querySelector("#crate-goto-showcase-btn")?.addEventListener("click", () => {
      this.onOpenShowcase?.();
    });

  }

  _bindDeckGestures() {
    const left = this.root.querySelector("#crate-left");
    const deck = this.root.querySelector("#crate-deck");
    if (!left || !deck) return;

    // Silky damped scroll-wheel crate digging
    left.addEventListener(
      "wheel",
      (e) => {
        if (this.records.length <= 1) return;
        e.preventDefault();
        const now = performance.now();
        if (now < this.wheelLockUntil) return;
        const delta = Math.abs(e.deltaY) >= Math.abs(e.deltaX) ? e.deltaY : e.deltaX;
        this.wheelAccum += delta;
        if (Math.abs(this.wheelAccum) >= 28) {
          const dir = this.wheelAccum > 0 ? 1 : -1;
          this.wheelAccum = 0;
          this.wheelLockUntil = now + FLIP_COOLDOWN_MS;
          this.step(dir);
        }
      },
      { passive: false }
    );

    // Subtle physical drag on active sleeve
    deck.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      const activeEl = e.target.closest(".crate-sleeve.is-active");
      if (!activeEl || e.target.closest("button")) return;
      activeEl.classList.remove("enter-forward", "enter-backward");
      this.dragState = {
        pointerId: e.pointerId,
        startX: e.clientX,
        startY: e.clientY,
        dx: 0,
        dy: 0,
        moved: false,
        el: activeEl,
      };
      activeEl.setPointerCapture?.(e.pointerId);
      activeEl.style.transition = "none";
    });

    deck.addEventListener("pointermove", (e) => {
      const ds = this.dragState;
      if (!ds || e.pointerId !== ds.pointerId) return;
      ds.dx = e.clientX - ds.startX;
      ds.dy = e.clientY - ds.startY;
      if (Math.abs(ds.dx) > 6 || Math.abs(ds.dy) > 6) ds.moved = true;
      if (!ds.moved) return;
      // Restrained weighted tilt (never distorted)
      const pullY = Math.max(-70, Math.min(90, ds.dy * 0.45));
      const pullX = Math.max(-50, Math.min(50, ds.dx * 0.25));
      const tiltX = Math.max(-14, Math.min(6, -pullY * 0.14));
      ds.el.style.transform = `translate3d(${pullX}px, ${pullY}px, 0) rotateX(${tiltX}deg)`;
    });

    const finishDrag = (e) => {
      const ds = this.dragState;
      if (!ds || e.pointerId !== ds.pointerId) return;
      this.dragState = null;
      ds.el.releasePointerCapture?.(e.pointerId);
      ds.el.style.transition = "";
      ds.el.style.transform = "";

      if (e.type === "pointercancel") return;
      if (!ds.moved) {
        // Simple click on active sleeve toggles playback
        this.toggleCurrentPlayback();
        return;
      }
      if (ds.dy > 44 || ds.dx < -64) {
        this.step(1);
      } else if (ds.dy < -44 || ds.dx > 64) {
        this.step(-1);
      }
    };

    deck.addEventListener("pointerup", finishDrag);
    deck.addEventListener("pointercancel", finishDrag);
  }

  _renderDeck() {
    const deck = this.root.querySelector("#crate-deck");
    if (!deck) return;
    const rec = this.currentRecord();
    if (!rec) {
      deck.innerHTML = "";
      return;
    }

    const playing = this.isCurrentPlayingTrack();
    const loaded = this.isCurrentLoadedTrack();

    const cards = [];

    // Trailing sleeves behind (rendered back-to-front so active sits cleanly on top)
    const maxBehind = Math.min(VISIBLE_BEHIND, this.records.length - 1 - this.activeIdx);
    for (let d = maxBehind; d >= 1; d--) {
      const idx = this.activeIdx + d;
      const r = this.records[idx];
      const yOff = -d * 3.2;
      const scale = +(1 - d * 0.038).toFixed(4);
      const scrim = Math.min(0.84, 0.22 + (d - 1) * 0.16).toFixed(2);
      cards.push(`
        <div
          class="crate-sleeve is-behind"
          data-goto-idx="${idx}"
          style="--s-y:${yOff}%;--s-turn:${d % 2 ? d * .67 : d * -.63}deg;--s-scale:${scale};--s-scrim:${scrim};z-index:${20 - d};"
          title="${htmlMsg("crate.028", esc(r.title), esc(r.artist))}"
        >
          <div class="crate-jacket">
            <img src="${esc(r.cover_url)}" alt="${esc(r.title)}" decoding="async" />
            <div class="crate-jacket-spine" aria-hidden="true"></div>
            <div class="crate-jacket-scrim" aria-hidden="true"></div>
          </div>
        </div>
      `);
    }

    // Keep the reflected light stationary while the centre label turns.
    const obiText = rec.curation?.kicker || "";
    const enterCls = this.exitingRecord
      ? this.exitingDir >= 0
        ? "enter-forward"
        : "enter-backward"
      : "";
    cards.push(`
      <div
        class="crate-sleeve is-active ${enterCls} ${playing ? "is-spinning" : ""} ${loaded ? "is-loaded" : ""}"
        data-active-id="${rec.id}" data-song-id="${rec.id}"
        style="z-index:30;"
      >
        <div class="crate-vinyl-wrap" aria-hidden="true">
          <div class="crate-vinyl-disc">
            <div class="crate-vinyl-grooves"></div>
            <div class="crate-vinyl-sheen"></div>
            <div class="crate-vinyl-label" style="--vinyl-label-color:${rec.cluster_color || "#2f5be8"}">
              <img src="${esc(rec.cover_url)}" alt="" draggable="false" />
              <div class="crate-vinyl-ring"></div>
              <div class="crate-vinyl-spindle"></div>
            </div>
          </div>
        </div>

        <div class="crate-jacket" title="${playing ? trText("crate.029") : trText("crate.030")}">
          <img src="${esc(rec.cover_url)}" alt="${esc(rec.title)}" draggable="false" />
          <div class="crate-jacket-spine" aria-hidden="true"></div>
          <div class="crate-jacket-sheen" aria-hidden="true"></div>
          ${obiText
              ? `<div class="crate-obi">
                   <span class="crate-obi-no tnum">${esc(rec.curation?.catalog_no || "")}</span>
                   <span class="crate-obi-txt">${esc(obiText)}</span>
                 </div>`
              : ""}
          <div class="crate-play-cue ${playing ? "is-playing" : ""}" aria-hidden="true">
            ${playing
                ? `<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><path d="M6 5h4v14H6zm8 0h4v14h-4z"/></svg>`
                : `<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>`}
          </div>
        </div>
      </div>
    `);

    // Exiting sleeve leaning softly downward-forward (weighted cardboard flip)
    if (this.exitingRecord && this.exitingRecord.id !== rec.id) {
      const ex = this.exitingRecord;
      const cls = this.exitingDir >= 0 ? "exit-forward" : "exit-backward";
      cards.push(`
        <div class="crate-sleeve is-exiting ${cls}" style="z-index:40;" aria-hidden="true">
          <div class="crate-jacket">
            <img src="${esc(ex.cover_url)}" alt="" />
            <div class="crate-jacket-spine"></div>
          </div>
        </div>
      `);
    }

    deck.innerHTML = cards.join("");

    // Clicking any peeking back sleeve flips directly to it
    deck.querySelectorAll("[data-goto-idx]").forEach((el) => {
      el.addEventListener("click", () => {
        this.goTo(Number(el.dataset.gotoIdx));
      });
    });

    this._renderScrubber();
  }

  _renderScrubber() {
    const block = this.root.querySelector("#crate-scrubber-block");
    if (!block) return;
    const rec = this.currentRecord();
    if (!rec) {
      block.innerHTML = "";
      return;
    }
    const dur = Number(rec.duration_sec || 0);
    const hasChorus = typeof rec.chorus_start_sec === "number" && rec.chorus_start_sec > 2 && dur > 60;
    const chorusPct = hasChorus ? Math.max(4, Math.min(94, (rec.chorus_start_sec / dur) * 100)) : null;

    block.innerHTML = `
      <div class="crate-groove-rail" id="crate-groove-rail" title="${htmlMsg("crate.032")}">
        <div class="crate-groove-track">
          <div class="crate-groove-fill" id="crate-groove-fill"></div>
          ${chorusPct !== null
              ? `<button class="crate-chorus-mark" id="crate-chorus-mark" type="button" style="left:${chorusPct.toFixed(2)}%" title="${htmlMsg("crate.031", fmtTime(rec.chorus_start_sec))}"></button>`
              : ""}
        </div>
      </div>
      <div class="crate-deck-bar">
        <div class="crate-deck-pos tnum">
          <span class="crate-pos-cur">${String(this.activeIdx + 1).padStart(2, "0")}</span>
          <span class="crate-pos-sep">/</span>
          <span class="crate-pos-tot">${this.shelf === "all" ? `${this.totalInShelf} · ∞` : String(Math.max(this.totalInShelf, this.records.length)).padStart(2, "0")}</span>
          <span class="crate-deck-time" id="crate-deck-time">0:00 / ${fmtTime(dur)}</span>
        </div>
        <div class="crate-deck-nav">
          <span class="crate-hint-lbl">${htmlMsg("crate.035")}</span>
          <button class="crate-nav-btn" id="crate-prev-btn" type="button" ${this.activeIdx === 0 ? "disabled" : ""} title="${htmlMsg("crate.033")}">‹</button>
          <button class="crate-nav-btn" id="crate-next-btn" type="button" ${!this.hasMore && this.shelf !== "all" && this.activeIdx >= this.records.length - 1 ? "disabled" : ""} title="${htmlMsg("crate.034")}">›</button>
        </div>
      </div>
    `;

    block.querySelector("#crate-prev-btn")?.addEventListener("click", () => this.step(-1));
    block.querySelector("#crate-next-btn")?.addEventListener("click", () => this.step(1));

    block.querySelector("#crate-chorus-mark")?.addEventListener("click", (e) => {
      e.stopPropagation();
      this.playCurrent({ chorus: true });
    });

    block.querySelector("#crate-groove-rail")?.addEventListener("click", (e) => {
      if (e.target.closest("#crate-chorus-mark")) return;
      const rail = e.currentTarget;
      const rect = rail.getBoundingClientRect();
      const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(1, rect.width)));
      if (player.isAmbientPlaying(rec.id)) {
        const d = player.previewAudio.duration && Number.isFinite(player.previewAudio.duration) ? player.previewAudio.duration : dur;
        if (d > 0) player.previewAudio.currentTime = ratio * d;
      } else if (player.current?.id === rec.id) {
        const d = player.audio.duration && Number.isFinite(player.audio.duration) ? player.audio.duration : dur;
        if (d > 0) player.audio.currentTime = ratio * d;
        if (player.audio.paused) player.audio.play().catch(() => {});
      } else {
        player.play(rec, { queue: this.records, forcePreview: false, startAtStart: true, silent: true });
        player.pendingSeekSec = ratio * dur;
      }
      this._syncProgressRail();
    });

    this._syncProgressRail();
  }

  _syncPlaybackVisuals() {
    const activeEl = this.root.querySelector(".crate-sleeve.is-active");
    if (activeEl) {
      const playing = this.isCurrentPlayingTrack();
      const loaded = this.isCurrentLoadedTrack();
      activeEl.classList.toggle("is-spinning", playing);
      activeEl.classList.toggle("is-loaded", loaded);
      const cue = activeEl.querySelector(".crate-play-cue");
      if (cue) {
        cue.classList.toggle("is-playing", playing);
        cue.innerHTML = playing
          ? `<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><path d="M6 5h4v14H6zm8 0h4v14h-4z"/></svg>`
          : `<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>`;
      }
    }
    const playBtn = this.root.querySelector("#crate-play-primary");
    if (playBtn) {
      const rec = this.currentRecord();
      const playing = this.isCurrentPlayingTrack();
      const hasChorus = Boolean(rec?.chorus_start_sec && rec.chorus_start_sec > 2);
      playBtn.innerHTML = playing
        ? `<svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor"><path d="M6 5h4v14H6zm8 0h4v14h-4z"/></svg><span>${htmlMsg("discovery.033")}</span>`
        : `<svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor"><path d="M8 5v14l11-7z"/></svg><span>${hasChorus ? trText("crate.036") : trText("crate.037")}</span>`;
    }
    this._syncProgressRail();
  }

  _syncProgressRail() {
    const fill = this.root.querySelector("#crate-groove-fill");
    const timeEl = this.root.querySelector("#crate-deck-time");
    const rec = this.currentRecord();
    if (!fill || !rec) return;

    const isAmb = player.isAmbientPlaying(rec.id);
    const audioEl = isAmb ? player.previewAudio : player.audio;
    const isLoaded = isAmb || player.current?.id === rec.id;
    const dur = isLoaded && audioEl.duration && Number.isFinite(audioEl.duration) ? audioEl.duration : Number(rec.duration_sec || 0);
    const cur = isLoaded ? audioEl.currentTime || 0 : 0;
    const pct = dur > 0 ? Math.min(100, (cur / dur) * 100) : 0;
    fill.style.width = `${pct.toFixed(2)}%`;
    if (timeEl) {
      timeEl.textContent = `${fmtTime(cur)} / ${fmtTime(dur)}`;
    }
  }

  _renderNotes() {
    const el = this.root.querySelector("#crate-notes");
    if (!el) return;
    const rec = this.currentRecord();
    if (!rec) {
      el.innerHTML = "";
      return;
    }

    const playing = this.isCurrentPlayingTrack();
    const hasChorus = Boolean(rec.chorus_start_sec && rec.chorus_start_sec > 2);


    const specParts = [];
    if (rec.duration_sec > 0) specParts.push(fmtTime(rec.duration_sec));
    if (rec.bpm) specParts.push(`${Math.round(rec.bpm)} BPM`);
    if (rec.language_zh) specParts.push(rec.language_zh);
    if (rec.era_zh) specParts.push(rec.era_zh);
    if (rec.tonality_zh) specParts.push(rec.tonality_zh);
    if (rec.recording_zh) specParts.push(rec.recording_zh);

    const pair = rec.curation?.pair_track;

    el.innerHTML = `
      <div class="crate-notes-inner">
        <!-- Eyebrow: Catalog No / Family -->
        <div class="crate-eyebrow">
          ${rec.curation
              ? `<span class="crate-eyebrow-accent tnum">${esc(rec.curation.catalog_no || "")}</span>
                 <span class="crate-eyebrow-sep">·</span>
                 <span class="crate-eyebrow-kicker">${esc(rec.curation.kicker || "")}</span>
                 ${rec.curation.metric ? `<span class="crate-eyebrow-metric tnum">${esc(rec.curation.metric)}</span>` : ""}`
              : `<span class="crate-fam-dot" style="background:${rec.cluster_color}"></span>
                 <span class="crate-eyebrow-fam">${esc(rec.cluster_name)}</span>`}
        </div>

        <!-- Title & Artist -->
        <h1 class="crate-title${rec.title.length > 20 ? " long-title" : ""}">${esc(rec.title)}</h1>
        <div class="crate-byline">
          <button class="inline-link crate-artist-link" id="crate-artist-btn" type="button">${esc(rec.artist)}</button>
          ${rec.album ? `<span class="dim"> · </span><button class="inline-link crate-album-link" id="crate-album-btn" type="button">${esc(rec.album)}</button>` : ""}
        </div>

        ${specParts.length ? `<div class="crate-specs tnum">${specParts.map((p) => `<span>${esc(p)}</span>`).join('<span class="crate-spec-dot">·</span>')}</div>` : ""}

        <!-- Editorial Liner Note & Optional Personal Hand-Note -->
        <div class="crate-liner-block">
          ${rec.liner_note ? `<p class="crate-liner-text">${esc(rec.liner_note)}</p>` : ""}
          ${rec.user?.note?.trim()
              ? `<div class="crate-hand-note"><span class="crate-hand-label">${htmlMsg("crate.038")}</span>${esc(rec.user.note.trim())}</div>`
              : ""}
          ${pair
              ? `<button class="crate-pair-pull" id="crate-pair-pull" type="button">
                   <img src="${esc(pair.cover_url)}" alt="" />
                   <div class="crate-pair-meta">
                     <span class="crate-pair-kicker">${esc(rec.curation?.pair_reason || trText("crate.039"))}</span>
                     <span class="crate-pair-title">${esc(pair.title)} — ${esc(pair.artist)}</span>
                   </div>
                   <span class="crate-pair-go">${htmlMsg("crate.040")}</span>
                 </button>`
              : ""}
        </div>

        <!-- Restrained Action Row -->
        <div class="crate-actions">
          <button class="crate-btn-play" id="crate-play-primary" type="button">
            ${playing
                ? `<svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor"><path d="M6 5h4v14H6zm8 0h4v14h-4z"/></svg><span>${htmlMsg("discovery.033")}</span>`
                : `<svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor"><path d="M8 5v14l11-7z"/></svg><span>${hasChorus ? trText("crate.036") : trText("crate.037")}</span>`}
          </button>
          ${hasChorus ? `<button class="crate-btn-ghost" id="crate-play-start" type="button">${htmlMsg("crate.041")}</button>` : ""}
          ${this.selection.button(rec, true)}
          <button class="crate-btn-icon" id="crate-fav-btn" type="button" title="${htmlMsg("index.028")}">
            <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M12 21s-7-4.5-9.2-9C1.3 8.5 3.4 5 7 5c2.1 0 3.7 1.1 5 2.7C13.3 6.1 14.9 5 17 5c3.6 0 5.7 3.5 4.2 7-2.2 4.5-9.2 9-9.2 9Z"/></svg>
          </button>
        </div>

        <div class="crate-links">
          <button class="crate-btn-link" id="crate-roam-btn" type="button" title="${htmlMsg("crate.045")}">${htmlMsg("crate.047")}</button>
          <button class="crate-btn-link" id="crate-bridge-btn" type="button" title="${htmlMsg("crate.046")}">${htmlMsg("crate.048")}</button>
        </div>
        ${rec.mood_axes?.length || rec.rare_tags?.length || rec.top_scenes?.length
          ? `<details class="crate-analysis" ${this.analysisOpen ? "open" : ""}>
            <summary>${htmlMsg("crate.044")}</summary>
            ${rec.mood_axes?.length
                ? `<div class="crate-section">
                     <div class="crate-sec-label">${htmlMsg("crate.042")}</div>
                     <div class="crate-axes-wrap">${renderMoodAxes(rec.mood_axes)}</div>
                   </div>`
                : ""}

            ${rec.rare_tags?.length || rec.top_scenes?.length
                ? `<div class="crate-section">
                     <div class="crate-sec-label">${htmlMsg("crate.043")}</div>
                     <div class="crate-tag-row">
                       ${(rec.rare_tags || [])
                         .map(
                           (tg) => `<button class="crate-tag" type="button" data-crate-tag="${esc(tg.id)}" data-crate-tag-lbl="${esc(tg.name)}" title="${esc(tg.category)}">${esc(tg.name)}</button>`
                         )
                         .join("")}
                       ${(rec.top_scenes || [])
                         .filter((sc) => Number(sc.score || 0) >= 3.0)
                         .slice(0, 2)
                         .map(
                           (sc) => `<button class="crate-tag is-scene" type="button" data-crate-scene="${esc(sc.id)}" data-crate-scene-lbl="${esc(sc.name)}">${esc(sc.name)}</button>`
                         )
                         .join("")}
                     </div>
                   </div>`
                : ""}
          </details>`
          : ""}

        <!-- Companion Sleeves ("顺手再翻") -->
        <div class="crate-section crate-related-sec">
          <div class="crate-sec-label">${htmlMsg("crate.049")}</div>
          <div class="crate-related-list" id="crate-related-list"></div>
        </div>
      </div>
    `;

    el.querySelector(".crate-analysis")?.addEventListener("toggle", (event) => {
      if (event.currentTarget.isConnected) this.analysisOpen = event.currentTarget.open;
    });
    el.querySelector("#crate-artist-btn")?.addEventListener("click", () => this.onArtist?.(rec.artist));
    el.querySelector("#crate-album-btn")?.addEventListener("click", () => this.onAlbum?.(rec.album, rec.artist));
    el.querySelector("#crate-play-primary")?.addEventListener("click", () => this.toggleCurrentPlayback());
    el.querySelector("#crate-play-start")?.addEventListener("click", () => this.playCurrent({ chorus: false }));
    bindFavorite(el.querySelector("#crate-fav-btn"), rec.id);
    el.querySelector("#crate-roam-btn")?.addEventListener("click", () => this.onRoam?.(rec.id));
    el.querySelector("#crate-bridge-btn")?.addEventListener("click", () => this.onBridge?.(rec));

    el.querySelector("#crate-pair-pull")?.addEventListener("click", async () => {
      if (!pair) return;
      try {
        const prof = await api(`/api/track/${pair.id}`);
        this.pullRecordToTop({
          ...pair,
          recording_zh: "",
          mood_axes: prof.mood_axes || [],
          rare_tags: [...(prof.instruments || []), ...(prof.vocals || []), ...(prof.genres || [])].slice(0, 4),
          liner_note: rec.liner_note || "",
          curation: {
            role: "contrast_twin",
            kicker: rec.curation?.kicker || trText("crate.039"),
            catalog_no: "TWIN",
            note: trText("crate.050", rec.title),
          },
          user: prof.user || { favorite: false, important: false, note: "" },
        });
      } catch {
        this.onRoam?.(pair.id);
      }
    });

    el.querySelectorAll("[data-crate-tag]").forEach((btn) => {
      btn.addEventListener("click", () => {
        this.onJumpToQuery?.({ type: "tag", id: btn.dataset.crateTag, label: btn.dataset.crateTagLbl, mode: "loose" });
      });
    });
    el.querySelectorAll("[data-crate-scene]").forEach((btn) => {
      btn.addEventListener("click", () => {
        this.onJumpToQuery?.({
          type: "score",
          id: btn.dataset.crateScene,
          label: btn.dataset.crateSceneLbl,
          min: 3.2,
          max: 5.0,
        });
      });
    });

    this._renderRelatedStrip();
  }

  _renderRelatedStrip() {
    const box = this.root.querySelector("#crate-related-list");
    if (!box) return;
    if (this.relatedLoading) {
      box.innerHTML = `<div class="crate-rel-loading">${htmlMsg("crate.051")}</div>`;
      return;
    }
    if (!this.relatedItems.length) {
      box.innerHTML = `<div class="crate-rel-loading">${htmlMsg("crate.052")}</div>`;
      return;
    }
    box.innerHTML = this.relatedItems
      .map(
        (item, idx) => `
          <button class="crate-rel-card" type="button" data-song-id="${item.id}" data-rel-idx="${idx}" title="${htmlMsg("crate.054", esc(item.title))}">
            <img class="crate-rel-cover" src="${esc(item.cover_url)}" alt="" loading="lazy" />
            <div class="crate-rel-body">
              <div class="crate-rel-angle">${esc(item.relation?.label || trText("crate.053"))}${item.relation?.short_reason ? ` · <span>${esc(item.relation.short_reason)}</span>` : ""}</div>
              <div class="crate-rel-title">${esc(item.title)}</div>
              <div class="crate-rel-artist">${esc(item.artist)}</div>
            </div>
          </button>
        `
      )
      .join("");

    box.querySelectorAll("[data-rel-idx]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const item = this.relatedItems[Number(btn.dataset.relIdx)];
        if (item) this.pullRecordToTop(item);
      });
    });
  }

}
