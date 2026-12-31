import { trText, htmlMsg, onLanguage, getLanguage } from "./i18n.js";
import { reveal } from "./motion.js";
import { conditionLabel, SoundFilters } from "./sound-filters.js";
import { drawPitchLine } from "./pitch-line.js";
import { extractSoftGalleryTint } from "./cover-tint.js";
import { durationGroup, librarySleeves, listeningTime } from "./library-display.js";
import { LibraryViewport } from "./library-viewport.js";
import { inPlaylist, inRegion, libraryResults, metricText, sortByNumber, sortMetric, sortValue } from "./library-results.js";
import { bindFavorite, favoriteIds, onFavoritesChange, refreshFavorites } from "./favorites.js";
import { downloadExport, esc, fmtTime, toast } from "./utils.js";
import { player } from "./player.js";
import { ENG_ANCHOR, moodQuadrant, VAL_ANCHOR, QUAD_COLOR, QUAD_DESC, QUAD_META } from "./palette.js";
import { adaptPigment, getCanvasTheme, onThemeChange } from "./theme.js";

// dims: 0 valence, 1 tension, 2 warmth, 3 scale, 4 tone, 5 energy
let MOOD_DIMS;
onLanguage(() => { MOOD_DIMS = [
  { k: "valence", l: trText("library.001"), r: trText("library.002"), lc: "#3b6ec2", rc: "#c98528", anchor: 2.5 },
  { k: "tension", l: trText("library.003"), r: trText("library.004"), lc: "#2b8e87", rc: "#d14d45", anchor: 2.5 },
  { k: "warmth", l: trText("library.005"), r: trText("library.006"), lc: "#3d7fb8", rc: "#cc5876", anchor: 2.5 },
  { k: "scale", l: trText("library.007"), r: trText("library.008"), lc: "#6c7587", rc: "#7c52b8", anchor: 2.5 },
  { k: "tone", l: trText("library.009"), r: trText("library.010"), lc: "#506a9c", rc: "#cf7d32", anchor: 2.5 },
  { k: "energy", l: trText("library.011"), r: trText("library.012"), lc: "#4b6f82", rc: "#d65a3a", anchor: 2.75 },
]; });

const MOOD_ORDER = [0, 5, 1, 2, 3, 4];
const SPICE_DEFS = [
  [2, 1], [2, -1],
  [3, 1], [3, -1],
  [4, 1], [4, -1],
  [1, -1], [1, 1],
];

const MOD_THRESH = 0.45;
const isTunable = c => c.hasConfidence || ["tag", "score", "bpm", "reference"].includes(c.type);
const HERO_COLLAPSE_KEY = "encore.moodHeroOpen.v2";

// Reserve the corner labels and keep both endpoints of each 0–5 scale reachable.
function compassScale(width, height) {
  const padX = Math.min(40, width * .14), padY = Math.min(20, height * .16);
  const stepX = (width - 2 * padX) / 5, stepY = (height - 2 * padY) / 5;
  const clamp = value => Math.max(0, Math.min(5, value));
  return {
    x: v => padX + v * stepX, y: e => padY + (5 - e) * stepY,
    v: x => clamp((x - padX) / stepX), e: y => clamp(5 - (y - padY) / stepY),
  };
}

const PINYIN_INITIAL_ANCHORS = [
  ["A", "阿"], ["B", "八"], ["C", "擦"], ["D", "搭"], ["E", "鹅"], ["F", "发"],
  ["G", "嘎"], ["H", "哈"], ["J", "基"], ["K", "咖"], ["L", "拉"], ["M", "妈"],
  ["N", "拿"], ["O", "哦"], ["P", "趴"], ["Q", "七"], ["R", "然"], ["S", "撒"],
  ["T", "他"], ["W", "哇"], ["X", "西"], ["Y", "呀"], ["Z", "咋"],
];
const PINYIN_INDEX_COLLATOR = new Intl.Collator("zh-CN-u-co-pinyin", { sensitivity: "base" });
const JAPANESE_INITIAL_ANCHORS = [
  ["A", "あ"], ["K", "か"], ["S", "さ"], ["T", "た"], ["N", "な"],
  ["H", "は"], ["M", "ま"], ["Y", "や"], ["R", "ら"], ["W", "わ"],
];
const JAPANESE_INDEX_COLLATOR = new Intl.Collator("ja-JP", { sensitivity: "base" });

function firstIndexLetter(value) {
  const text = String(value || "").trim().normalize("NFKD").replace(/\p{M}/gu, "").replace(/^[\p{P}\p{S}\s]+/u, "");
  const first = Array.from(text)[0] || "";
  const latin = first.match(/[a-z]/i)?.[0];
  if (latin) return latin.toUpperCase();
  if (/\d/.test(first)) return "0–9";
  if (/\p{Script=Hiragana}|\p{Script=Katakana}/u.test(first)) {
    let kana = first;
    const code = first.codePointAt(0);
    if (code >= 0x30a1 && code <= 0x30f6) kana = String.fromCodePoint(code - 0x60);
    if (kana === "ん") return "N";
    const smallKanaInitial = { "ぁ": "A", "ぃ": "A", "ぅ": "A", "ぇ": "A", "ぉ": "A", "っ": "T", "ゃ": "Y", "ゅ": "Y", "ょ": "Y", "ゎ": "W", "ゕ": "K", "ゖ": "K" }[kana];
    if (smallKanaInitial) return smallKanaInitial;

    let low = 0;
    let high = JAPANESE_INITIAL_ANCHORS.length;
    while (low < high) {
      const mid = (low + high) >> 1;
      if (JAPANESE_INDEX_COLLATOR.compare(kana, JAPANESE_INITIAL_ANCHORS[mid][1]) >= 0) low = mid + 1;
      else high = mid;
    }
    return JAPANESE_INITIAL_ANCHORS[Math.max(0, low - 1)][0];
  }
  if (!/\p{Script=Han}/u.test(first)) return "#";

  let low = 0;
  let high = PINYIN_INITIAL_ANCHORS.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (PINYIN_INDEX_COLLATOR.compare(first, PINYIN_INITIAL_ANCHORS[mid][1]) >= 0) low = mid + 1;
    else high = mid;
  }
  return PINYIN_INITIAL_ANCHORS[Math.max(0, low - 1)][0];
}

function indexKeyOrder(key) {
  if (/^[A-Z]$/.test(key)) return key.charCodeAt(0) - 65;
  if (key === "0–9") return 26;
  return 27;
}

const textCollator = new Intl.Collator("zh-CN");

function hexA(hex, alpha) {
  const n = parseInt(hex.slice(1), 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${alpha})`;
}

export class LibraryView {
  constructor(rootEl, { meta, galaxy, selection, onRoam, onArtist, onAlbum, onInspect, getPlaylist, onClearPlaylist, onRefine, onOpenManage, onAddMusic }) {
    this.root = rootEl;
    this.meta = meta;
    this.galaxy = galaxy;
    this.selection = selection;
    this.onRoam = onRoam;
    this.onArtist = onArtist;
    this.onAlbum = onAlbum;
    this.onInspect = onInspect;
    this.getPlaylist = getPlaylist;
    this.onClearPlaylist = onClearPlaylist;
    this.onRefine = onRefine;
    this.onOpenManage = onOpenManage;
    this.onAddMusic = onAddMusic;

    this.search = "";
    this.filterMode = "all";
    this.sort = "default";
    this.coverMode = false;
    this.compact = false;
    this.rulesOpen = false;
    this.sound = new SoundFilters({
      getMeta: () => this.meta, getPlaylist: () => this.getPlaylist(),
      getTracks: () => inPlaylist(this.rows, this.getPlaylist()),
      onChange: (live, info) => {
        if (info?.addedBpm) this.rulesOpen = true;
        if (!this.sound.entries.some(isTunable)) this.rulesOpen = false;
        if (live) this._refreshTableOnly();
        else {
          if (!this.rulesOpen || this.sort === "match") this.sort = "default";
          this.render(0);
          if (info?.addedBpm) this._focusRule(this.sound.entries.findIndex(c => c.type === "bpm"));
          else if (info?.applied) this.root.querySelector("#lib-filter-toggle")?.focus({ preventScroll: true });
        }
      },
    });
    this.coverSize = 160;
    try {
      const layout = JSON.parse(localStorage.getItem("encore.library.layout"));
      this.coverMode = layout?.covers === true;
      this.compact = layout?.compact === true;
      if (layout?.size >= 100 && layout.size <= 240) this.coverSize = Number(layout.size);
    } catch {}
    // The virtual window contains several screens. Decode only near the viewport.
    const pitchObserver = this.pitchObserver = new IntersectionObserver(entries => {
      for (const { target, isIntersecting } of entries) {
        if (!isIntersecting || !target.isConnected) continue;
        pitchObserver.unobserve(target);
        drawPitchLine(target, this.pitchLines);
      }
    }, { root: this.root.closest(".app-main"), rootMargin: "120px 0px" });
    this.viewport = new LibraryViewport(this.root, (start, end) => {
      const template = document.createElement("template");
      template.innerHTML = this._renderRowsHtml(this._filtered.slice(start, end), start);
      this._bindTableEvents(template.content);
      for (const svg of template.content.querySelectorAll("[data-pitch]")) pitchObserver.observe(svg);
      return template.content;
    }, el => {
      for (const svg of el.querySelectorAll("[data-pitch]")) pitchObserver.unobserve(svg);
    });

    // Mood-first controls (collapsed by default so first screen is calm & breathable)
    this.quadFilter = null;
    this.spiceFilter = new Set();
    this.brushRect = null;
    this.heroCollapsed = true;
    try {
      this.heroCollapsed = localStorage.getItem(HERO_COLLAPSE_KEY) !== "1";
    } catch {
      this.heroCollapsed = true;
    }

    this.clusterMap = new Map(meta.clusters.map((c) => [c.id, c]));
    this.rows = [];
    this.compassFloating = false;

    this._drag = null;
    this._canvasBox = null;
    this._canvas = null;
    this._popEl = this._ensurePopEl();
    this._jumpTipEl = this._ensureJumpTipEl();
    this._activeHoverId = null;
    this._compassResize = new ResizeObserver(() => this._drawCompass());
    this._onWindowScroll = () => { this._hidePopover(); this._hideJumpTip(); };
    this._onDocPointerDown = (ev) => {
      if (!this.root.classList.contains("active") || document.querySelector("dialog[open]")) return;
      if (this.rulesOpen && !ev.target.closest("#lib-rule-panel, [data-tune-chip], #lib-rules-toggle")) this._setRulesOpen(false);
      if (this.compassFloating && !ev.target.closest("#lib-compass-panel, #lib-toggle-hero")) this._floatCompass(false);
    };
    this._onDocKeyDown = (ev) => {
      if (ev.key !== "Escape" || ev.defaultPrevented || !this.root.classList.contains("active")) return;
      if (document.querySelector("dialog[open]")) return;
      if (this._drag) {
        this._drag = null;
        this._syncCompass();
      } else if (this.rulesOpen) {
        this._setRulesOpen(false);
        this.root.querySelector("#lib-rules-toggle")?.focus({ preventScroll: true });
      } else if (this.compassFloating) {
        this._floatCompass(false);
        this.root.querySelector("#lib-toggle-hero")?.focus({ preventScroll: true });
      } else return;
      ev.preventDefault();
    };

    this._prepareRows();
    this._syncPlayback();
    onFavoritesChange(() => {
      if (!this.viewport.active) return;
      if (this.filterMode === "fav") {
        this._refreshTableOnly(this.viewport.position());
      } else {
        this.result.savedCount = this.result.scope.filter(t => favoriteIds.has(t.id)).length;
      }
      this.root.querySelector('[data-fmode="fav"] span').textContent = this.result.savedCount;
    });
    onThemeChange(() => this._drawCompass());
    window.addEventListener("keydown", ev => {
      if (ev.key !== "/" || ev.isComposing || ev.defaultPrevented || ev.ctrlKey || ev.altKey || ev.metaKey) return;
      if (!this.root.classList.contains("active") || document.querySelector("dialog[open]")) return;
      if (ev.target.closest("input,textarea,select,[contenteditable]")) return;
      const input = this.root.querySelector("#lib-search-input");
      if (!input) return;
      ev.preventDefault();
      input.focus({ preventScroll: this.viewport.dockHeight > 0 });
      input.select();
    });
    window.addEventListener("scroll", this._onWindowScroll, { passive: true, capture: true });
    document.addEventListener("pointerdown", this._onDocPointerDown);
    document.addEventListener("keydown", this._onDocKeyDown);
  }

  _prepareRows() {
    // Initial extraction includes Unicode normalization and a pinyin search.
    // Share it across sorting and the jump rail, only for the current index.
    this.initials = new Map();
    this.pitchLines = new Map();
    const spectra = new Set(this.meta.spectrum_ids || []);

    let anyAxes = false;

    this.rows = this.galaxy.points.map((p) => {
      const c = this.clusterMap.get(p.c);
      const quad = moodQuadrant(p);
      if (quad) anyAxes = true;
      const v6 = [p.mood_axes?.[0] ?? p.valence, ...[1, 2, 3, 4].map(d => p.mood_axes?.[d]), p.energy];
      const sec = [1, 2, 3, 4].filter(d => Number.isFinite(v6[d]))
        .map((d) => ({
          d,
          dev: v6[d] - MOOD_DIMS[d].anchor,
          abs: Math.abs(v6[d] - MOOD_DIMS[d].anchor),
        }))
        .filter((x) => x.abs >= MOD_THRESH)
        .sort((a, b) => b.abs - a.abs)
        .slice(0, 2)
        .map((x) => ({
          d: x.d,
          w: x.dev >= 0 ? MOOD_DIMS[x.d].r : MOOD_DIMS[x.d].l,
          c: x.dev >= 0 ? MOOD_DIMS[x.d].rc : MOOD_DIMS[x.d].lc,
        }));

      const moodTags = p.mood_tags || [];
      const cluster = (p.has_tags || p.has_embedding) && c?.name || "";
      const mood = quad ? [quad, ...sec.map(s => s.w), ...moodTags.map(t => t.name)] : [];
      return {
        ...p,
        spectrumUrl: spectra.has(p.id) ? `/api/spectrum/${Number(p.id)}` : "",
        v6,
        quad,
        sec,
        moodTags,
        searchText: [p.title, p.artist, p.album, cluster, ...mood, p.lang, p.era, p.mood].join(" ").toLowerCase(),
        cluster_name: cluster,
        cluster_color: c?.color || "#7c7c86",
        cover_url: `/api/cover/${p.id}`,
        audio_url: `/api/audio/${p.id}`,
      };
    });

    if (!anyAxes) {
      this.quadFilter = "";
      this.spiceFilter.clear();
      this.brushRect = null;
    }
  }

  _ensurePopEl() {
    let el = document.getElementById("lib-mood-pop");
    if (!el) {
      el = document.createElement("div");
      el.id = "lib-mood-pop";
      el.className = "lib-mood-pop";
      document.body.appendChild(el);
    }
    return el;
  }

  _ensureJumpTipEl() {
    let el = document.getElementById("lib-jump-tip");
    if (!el) {
      el = document.createElement("div");
      el.id = "lib-jump-tip";
      el.className = "lib-jump-tip";
      el.setAttribute("aria-hidden", "true");
      document.body.appendChild(el);
    }
    return el;
  }

  _showJumpTip(btn) {
    if (!btn?.dataset.jumpIndex || !this.root.classList.contains("active")) return this._hideJumpTip();
    const rail = this.root.querySelector("#lib-jump-rail");
    if (!rail || getComputedStyle(rail).flexDirection === "row") return this._hideJumpTip();
    const idx = Number(btn.dataset.jumpIndex);
    const track = this._filtered?.[idx];
    if (!track) return this._hideJumpTip();
    const tip = this._jumpTipEl = this._ensureJumpTipEl();
    const badge = btn.textContent?.trim() || "";
    tip.innerHTML = `<span class="lib-jump-tip-key mono">${esc(badge)}</span><span class="lib-jump-tip-meta"><strong>${esc(track.title)}</strong><small>${esc(track.artist)}</small></span>`;
    tip.classList.add("show");
    const railRect = rail.getBoundingClientRect();
    const btnRect = btn.getBoundingClientRect();
    const h = tip.offsetHeight || 42;
    const top = Math.max(10, Math.min(btnRect.top + btnRect.height / 2 - h / 2, window.innerHeight - h - 10));
    const right = Math.max(12, window.innerWidth - railRect.left + 10);
    tip.style.top = `${top}px`;
    tip.style.right = `${right}px`;
  }

  _hideJumpTip() {
    this._jumpTipEl?.classList.remove("show");
  }

  markInspected(id) {
    if (this.inspectedId === id) return;
    this.inspectedId = id;
    this.root.querySelector(".is-inspected")?.classList.remove("is-inspected");
    if (id) this.root.querySelector(`[data-track-id="${Number(id)}"]`)?.classList.add("is-inspected");
  }

  _syncPlayback() {
    player.onChange((cur, playing) => {
      if (!this.root.classList.contains("active")) return;
      this.root.querySelectorAll(".lib-row, .lib-tile").forEach((el) => {
        const id = Number(el.dataset.trackId);
        const isCurrent = Boolean(cur && cur.id === id);
        el.classList.toggle("is-current", isCurrent);
        el.classList.toggle("is-playing", isCurrent && playing);
      });
    });
  }

  ensureLoaded(restore = 0) {
    this.render(restore);
    if (this.viewport.scroller.scrollTop < 8) {
      reveal(this.root, ".lib-mast");
      if (!this.heroCollapsed) this._revealCompass();
      reveal(this.root, "[data-sleeve-id]", {
        from: { translate: "calc((.5 - var(--position)) * min(44cqi, 580px)) 7px", opacity: .1, scale: ".94" },
        duration: 570, limit: this.sleeves.length, step: 13,
      });
      reveal(this.root, ".lib-caption", { delay: 160 });
      reveal(this.root, ".lib-window > :is(.lib-row,.lib-tile)", {
        from: { opacity: .4, translate: "0 6px" }, step: 17, delay: 48, duration: 300, limit: 10,
      });
    }
    refreshFavorites().catch(() => {});
  }

  _initial(value) {
    if (!this.initials.has(value)) this.initials.set(value, firstIndexLetter(value));
    return this.initials.get(value);
  }

  _filteredRows() {
    const state = this.result = libraryResults(this.rows, {
      playlist: this.getPlaylist(), favorites: favoriteIds,
      onlyFavorites: this.filterMode === "fav", search: this.search,
      sound: this.sound, sort: this.sort, quad: this.quadFilter,
      spices: this.spiceFilter, brush: this.brushRect,
    });
    this.sort = state.sort;
    let list = state.results;
    if (["title", "artist", "album"].includes(this.sort)) {
      const field = this.sort;
      const compare = (a, b) => indexKeyOrder(this._initial(a)) - indexKeyOrder(this._initial(b))
        || textCollator.compare(a || "", b || "");
      list = [...list].sort((a, b) => compare(a[field], b[field]) || (field === "artist" ? compare(a.title, b.title) : 0));
    } else if (this.sort.startsWith("duration_") || sortMetric(this.sort)) {
      list = sortByNumber(list, this.sort);
    }

    return list;
  }

  _getJumpIndex(filtered) {
    if (!filtered.length) return { label: trText("library.013"), entries: [] };

    const entries = [];
    const seen = new Set();
    const addFirst = (key, label, index, title) => {
      if (seen.has(key)) return;
      seen.add(key);
      entries.push({ key, label, index, title });
    };

    if (["title", "artist", "album"].includes(this.sort)) {
      const field = this.sort;
      const label = { title: trText("library.014"), artist: trText("library.015"), album: trText("library.016") }[field];
      filtered.forEach((track, index) => {
        const key = this._initial(track[field]);
        addFirst(key, key, index, `${label} ${key} · ${track[field] || trText("library.017")}`);
      });
      return { label, entries };
    }

    if (this.sort.startsWith("duration_")) {
      filtered.forEach((track, index) => {
        const key = durationGroup(track.duration_sec);
        addFirst(key, key, index, trText("library.018", key, track.title));
      });
      return { label: trText("library.019"), entries };
    }

    if (this.sort === "bpm_asc" || this.sort === "bpm_desc") {
      const label = trText("library.020");
      const rangeFor = (value) => {
        const bpm = Number(value);
        if (!Number.isFinite(bpm) || bpm <= 0) return "—";
        if (bpm < 80) return "<80";
        if (bpm < 100) return "80–99";
        if (bpm < 120) return "100–119";
        if (bpm < 140) return "120–139";
        if (bpm < 160) return "140–159";
        return "160+";
      };
      filtered.forEach((track, index) => {
        const key = rangeFor(track.bpm);
        addFirst(key, key, index, `${label} ${key} · ${track.title}`);
      });
      return { label, entries };
    }

    if (this.sort === "energy" || this.sort === "valence") {
      const label = this.sort === "energy" ? trText("library.021") : trText("library.002");
      const bucketLabels = ["0", "1", "2", "3", "4+"];
      filtered.forEach((track, index) => {
        const raw = sortValue(track, this.sort);
        const key = Number.isFinite(raw) ? String(Math.max(0, Math.min(4, Math.floor(raw)))) : "—";
        addFirst(key, bucketLabels[Number(key)] || key, index, `${label} ${key} · ${track.title}`);
      });
      return { label, entries };
    }

    const sectionSize = Math.max(20, Math.ceil(filtered.length / 24));
    for (let index = 0, section = 1; index < filtered.length; index += sectionSize, section += 1) {
      const end = Math.min(filtered.length, index + sectionSize);
      const key = String(section).padStart(2, "0");
      addFirst(key, String(index + 1), index, trText("library.022", index + 1, end));
    }
    return { label: trText("library.023"), entries };
  }

  _renderJumpButtons(filtered) {
    const index = this._getJumpIndex(filtered);
    if (index.entries.length < 2) return "";
    return `<span class="lib-jump-heading">${esc(index.label)}</span>${index.entries
      .map(
        (entry) => `<button class="lib-jump-btn" type="button" data-jump-index="${entry.index}" data-jump-key="${esc(entry.key)}" title="${esc(entry.title)}" aria-label="${esc(entry.title)}">${esc(entry.label)}</button>`
      )
      .join("")}`;
  }

  _moodPillParts() {
    const parts = [];
    if (this.quadFilter) parts.push(this.quadFilter);
    if (this.brushRect) parts.push(trText("library.024"));
    for (const k of this.spiceFilter) {
      const [dStr, sStr] = k.split(":");
      const dim = MOOD_DIMS[Number(dStr)];
      parts.push(Number(sStr) > 0 ? dim.r : dim.l);
    }
    return parts;
  }

  _countLabel(filtered) {
    const fullLength = this.result.scope.length;
    const count = filtered.length.toLocaleString(getLanguage());
    return filtered.length < fullLength
      ? trText("library.025", count, fullLength.toLocaleString(getLanguage())) : trText("library.026", count);
  }

  _renderSummary(filtered) {
    const duration = listeningTime(filtered);
    return `<strong class="lib-count">${this._countLabel(filtered)}</strong>
      ${duration ? `<span class="lib-total-time">${duration}</span>` : ""}`;
  }

  _renderShelf(filtered) {
    this.sleeves = librarySleeves(filtered);
    if (!this.sleeves.length) return "";
    const slots = this.sleeves.map(({ track, index }, i) => `
      <button type="button" data-sleeve-id="${track.id}" data-slot="${i}" style="--position:${i / Math.max(1, this.sleeves.length - 1)}" tabindex="-1"
        aria-label="${htmlMsg("library.027", index + 1, esc(track.title), esc(track.artist))}">
        <span class="lib-jacket"><img src="${esc(track.cover_url)}" alt="" loading="lazy" decoding="async" draggable="false"></span>
      </button>`).join("");
    return `<div class="lib-stack" style="--intervals:${this.sleeves.length - 1}">${slots}</div>
      <div class="lib-caption">
        <button type="button" data-shelf-step="-1" aria-label="${htmlMsg("library.028")}"><svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6"><path d="m12 5-5 5 5 5"/></svg></button>
        <button type="button" class="lib-shelf-link" title="${htmlMsg("library.029")}">
          <strong class="lib-shelf-title"></strong><span class="lib-shelf-sep" aria-hidden="true">·</span><span class="lib-shelf-artist"></span>
        </button>
        <button type="button" data-shelf-step="1" aria-label="${htmlMsg("library.030")}"><svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6"><path d="m8 5 5 5-5 5"/></svg></button>
      </div>`;
  }

  _initShelf() {
    const limited = this._filtered.length && this._filtered.length < this.result.scope.length;
    this.root.querySelector("#lib-play-all span").textContent = limited
      ? trText("library.031", this._filtered.length.toLocaleString(getLanguage())) : trText("library.032");
    this.root.querySelectorAll("#lib-play-all, #lib-shuffle-play, #lib-export-m3u").forEach(el => {
      el.disabled = !this._filtered.length;
    });
    this.slot = -1;
    clearTimeout(this.tintTimer);
    if (!this.sleeves.length) {
      this.root.style.removeProperty("--lib-wash");
      return;
    }
    const current = this.sleeves.findIndex(item => item.track.id === this.featuredId);
    this._showSleeve(current < 0 ? Math.floor(this.sleeves.length / 2) : current, true);
  }

  _showSleeve(index, initial = false) {
    if (this.slot === index || !this.sleeves[index]) return;
    this.slot = index;
    const { track } = this.sleeves[index];
    this.featuredId = track.id;
    const shelf = this.root.querySelector(".lib-sleeve-index");
    shelf.querySelectorAll("[data-slot]").forEach((btn, i) => {
      const side = Math.sign(i - index);
      const dist = Math.abs(i - index);
      btn.tabIndex = side ? -1 : 0;
      btn.style.zIndex = 20 - dist;
      btn.style.setProperty("--side", side);
      btn.style.setProperty("--depth", Math.min(dist, 7));
      btn.classList.toggle("is-front", !side);
    });
    const prev = shelf.querySelector('[data-shelf-step="-1"]');
    const next = shelf.querySelector('[data-shelf-step="1"]');
    prev.disabled = !index;
    next.disabled = index === this.sleeves.length - 1;
    const link = shelf.querySelector(".lib-shelf-link");
    link.querySelector(".lib-shelf-title").textContent = track.title;
    link.querySelector(".lib-shelf-artist").textContent = track.artist;
    link.setAttribute("aria-label", trText("library.033", track.title, track.artist));
    clearTimeout(this.tintTimer);
    const tint = async () => {
      const color = await extractSoftGalleryTint(track.cover_url, track.cluster_color);
      if (shelf.isConnected && this.featuredId === track.id) this.root.style.setProperty("--lib-wash", color);
    };
    if (initial) tint();
    else this.tintTimer = setTimeout(tint, 110);
  }

  _bindShelf() {
    const shelf = this.root.querySelector(".lib-sleeve-index");
    const follow = ev => {
      const btn = ev.target.closest("[data-slot]");
      if (btn) this._showSleeve(Number(btn.dataset.slot));
    };
    shelf.addEventListener("pointerover", follow);
    shelf.addEventListener("focusin", follow);
    shelf.addEventListener("keydown", ev => {
      if (!ev.target.closest("[data-slot]")) return;
      const target = { ArrowLeft: this.slot - 1, ArrowRight: this.slot + 1, Home: 0, End: this.sleeves.length - 1 }[ev.key];
      if (!Number.isInteger(target)) return;
      ev.preventDefault();
      shelf.querySelector(`[data-slot="${target}"]`)?.focus({ preventScroll: true });
    });
    shelf.addEventListener("click", ev => {
      const btn = ev.target.closest("button");
      if (!btn) return;
      if (btn.dataset.shelfStep) return this._showSleeve(this.slot + Number(btn.dataset.shelfStep));
      const item = this.sleeves[Number(btn.dataset.slot ?? this.slot)];
      if (item) {
        this.viewport.jump(item.index);
        this.root.querySelector(".jump-target .lib-song-title")?.focus({ preventScroll: true });
      }
    });
    this._initShelf();
  }

  _pitchLine(track, detail = false) {
    if (!track.spectrumUrl) return "";
    return `<svg class="lib-pitch" data-pitch="${track.spectrumUrl}" viewBox="0 0 100 30" preserveAspectRatio="none"
      aria-hidden="true">
      ${detail ? '<path data-layer="detail" vector-effect="non-scaling-stroke" />' : `
        <path data-layer="swell" />
        <path data-layer="wave" transform="translate(0 3) scale(1 .9)" />
        <path data-layer="ripple" transform="translate(0 10.5) scale(1 .65)" />`}
    </svg>`;
  }

  _renderRowsHtml(visible, offset = 0) {
    const curId = player.current?.id;
    const isPlaying = !player.audio.paused;
    if (visible.length === 0) {
      if (this.rows.length === 0) {
        return `
          <div class="lib-empty" style="padding:48px 20px;">
            <div style="font-size:15px;font-weight:550;color:var(--text);margin-bottom:8px;">${htmlMsg("library.034")}</div>
            <div class="dim" style="font-size:13px;max-width:480px;margin:0 auto 16px;line-height:1.6;">
              ${htmlMsg("library.035")}
            </div>
            <div style="display:flex;gap:10px;justify-content:center;flex-wrap:wrap;">
              <button class="btn primary sm" id="lib-empty-add" type="button">${htmlMsg("onboarding.022")}</button>
              <button class="btn ghost sm" id="lib-empty-manage" type="button">${htmlMsg("index.016")}</button>
            </div>
          </div>
        `;
      }
      const pl = this.getPlaylist();
      const message = pl?.source === "local" && !pl.track_ids.length ? trText("track.empty")
        : !this.result.scope.length ? trText("library.036")
        : this.filterMode === "fav" && !this.result.savedCount
          ? (pl ? trText("library.037") : trText("library.038"))
          : trText("library.039");
      return `<div class="lib-empty"><p>${message}</p>
        <button class="btn sm" id="lib-reset-results" type="button">${pl && this.result.scope.length ? trText("library.040") : trText("library.041")}</button></div>`;
    }
    return visible.map((t, idx) => {
      const isCur = curId === t.id;
      const state = [isCur && "is-current", isPlaying && isCur && "is-playing",
        this.inspectedId === t.id && "is-inspected"].filter(Boolean).join(" ");
      const title = esc(t.title);
      const artist = esc(t.artist);
      const album = esc(t.album);
      const time = t.duration_sec > 0 ? fmtTime(t.duration_sec) : "—";
      const metric = sortMetric(this.sort);
      const stat = metric ? metricText(t, this.sort) : "";
      const family = t.cluster_name && (t.has_tags || t.has_embedding);
      const art = `<button type="button" class="${this.coverMode ? "lib-tile-art" : "lib-cover"}" data-play-id="${t.id}" aria-label="${htmlMsg("library.042", title)}">
        <img src="${esc(t.cover_url)}" alt="" loading="lazy" decoding="async" />
        <span class="lib-play-ov"><svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor" aria-hidden="true">
          <path d="M7 4v16l13-8z"/><path d="M6 5h4v14H6zM14 5h4v14h-4z"/>
        </svg></span></button>`;
      const fav = `<button type="button" data-no-preview class="${this.coverMode ? "lib-tile-fav" : "lib-icon-act"}" data-fav-id="${t.id}" title="${htmlMsg("index.028")}">
        <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.75"><path d="M12 21s-7-4.5-9.2-9C1.3 8.5 3.4 5 7 5c2.1 0 3.7 1.1 5 2.7C13.3 6.1 14.9 5 17 5c3.6 0 5.7 3.5 4.2 7-2.2 4.5-9.2 9-9.2 9Z"/></svg>
      </button>`;
      const name = `<button type="button" class="inline-link lib-song-title" title="${title}" aria-label="${htmlMsg("library.043", title)}">${title}</button>`;
      const by = `<button type="button" class="inline-link" data-artist-link="${artist}" title="${artist}">${artist}</button>`;
      if (this.coverMode) {
        const qColor = QUAD_COLOR[t.quad] || "#7c7c86";
        const tileMeta = metric
          ? `<span class="lib-tile-tag mono">${metric} · ${stat}</span>`
          : this.sound.size ? `<div class="sf-evidence">${this.sound.summary(t)}</div>`
          : `<span class="lib-tile-tag" title="${esc([t.quad, t.cluster_name].filter(Boolean).join(" · "))}">
              ${t.quad ? `<span class="lib-tile-q" style="--q:${qColor}">${esc(t.quad)}</span>` : ""}
              ${family ? `<span class="lib-tile-fam">${esc(t.cluster_name)}</span>` : ""}
            </span>`;
        return `<article class="lib-tile ${state}" data-track-id="${t.id}" data-preview-id="${t.id}">
          ${art}${fav}${this.selection.button(t)}
          ${name}<div class="lib-song-artist">${by}<span class="mono">${time}</span></div>
          <div class="lib-tile-meta">${tileMeta}</div>
        </article>`;
      }
      const qColor = QUAD_COLOR[t.quad] || "#7c7c86";
      const secText = t.sec.length ? t.sec.map(s => esc(s.w)).join(" · ") : trText("library.044");
      const detail = t.quad || t.spectrumUrl ? `data-mood-id="${t.id}" tabindex="0" data-no-preview
        aria-label="${htmlMsg("library.047", title, t.quad ? trText("library.045") : "", t.spectrumUrl ? trText("library.046") : "")}"
        ${t.spectrumUrl ? `data-duration="${Number(t.duration_sec) || 0}"` : ""}` : "";
      const showMood = this.result.hasMood || metric;
      const activeSoundCluster = this.sound.entries.find(e => e.type === "cluster")?.cluster_id;
      const isActiveCluster = activeSoundCluster === t.c;
      return `<div class="lib-row ${state}" data-track-id="${t.id}" data-preview-id="${t.id}" style="--q:${qColor}">
        ${this._pitchLine(t)}
        <div class="col-idx mono tnum" data-play-id="${t.id}" title="${htmlMsg("library.050")}">
          <span class="lib-idx-num">${String(offset + idx + 1).padStart(2, "0")}</span>
          <span class="lib-idx-play" aria-hidden="true"><svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor"><path d="M8 5v14l11-7z"/></svg></span>
          <span class="lib-idx-eq" aria-hidden="true"><i></i><i></i><i></i></span>
        </div>
        <div class="col-song">
          ${art}
          <div class="lib-song-meta">
            ${name}
            <div class="lib-song-artist">${by}${t.lang && !metric ? `<span>${esc(t.lang)}</span>` : ""}${metric ? `<span class="lib-mini-stat mono">${stat}</span>` : ""}</div>
          </div>
        </div>
        <div class="col-album">
          ${t.album ? `<button class="inline-link lib-album-link" title="${album}" data-album-name="${album}" data-album-artist="${artist}">${album}</button>` : "—"}
        </div>
        <div class="col-mood">
          <div class="lib-mood-cell" ${showMood ? detail : ""}>
            ${metric ? `<span class="lib-metric mono">${stat}</span><span class="lib-ms">${esc(t.quad)}</span>`
              : t.quad ? `<span class="lib-mq">${t.quad}</span><span class="lib-ms">${secText}</span>`
              : `<span class="lib-ms lib-unrated" title="${htmlMsg("library.048")}">—</span>`}
          </div>
        </div>
        <div class="col-family">
          ${this.sound.size ? `<div class="sf-evidence">${this.sound.summary(t)}</div>` : family ? `<button type="button" class="lib-family-tag ${isActiveCluster ? "is-active" : ""}" data-cluster-id="${t.c}" data-no-preview title="${htmlMsg("library.049", esc(t.cluster_name))}">
            <span class="lib-fam-dot" style="background:${esc(t.cluster_color)}"></span>
            <span class="lib-fam-name">${esc(t.cluster_name)}</span>
          </button>` : "—"}
        </div>
        <div class="col-time mono tnum" ${showMood ? "" : detail}>${time}</div>
        <div class="col-actions" data-no-preview>
          <button type="button" class="lib-text-act" data-roam-id="${t.id}" aria-label="${htmlMsg("library.051", title)}" title="${htmlMsg("library.052")}">
            <svg viewBox="0 0 22 22" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.6"><circle cx="11" cy="11" r="3"/><circle cx="4" cy="5" r="2.5"/><circle cx="18" cy="17" r="2.5"/><path d="m6 6.6 2.8 2.5m4.4 3.8 2.8 2.5"/></svg>
          </button>
          ${this.selection.button(t)}${fav}
        </div>
      </div>`;
    }).join("");
  }

  _renderColumns() {
    const sorter = (key, label, numeric = false) => {
      const sorted = numeric ? this.sort.startsWith(key + "_") : this.sort === key;
      const desc = sorted && this.sort.endsWith("_desc");
      const next = numeric ? key + (desc ? "_asc" : "_desc") : sorted ? "default" : key;
      const hint = next === "default" ? trText("library.053") : trText("library.057", label, numeric ? desc ? trText("library.054") : trText("library.055") : trText("library.056"));
      return `<button type="button" data-lib-sort="${next}" aria-pressed="${sorted}" title="${hint}">${label}<span class="lib-sort-ind${sorted ? " is-sorted" : ""}" aria-hidden="true">${sorted ? (desc ? "↓" : "↑") : "⇅"}</span></button>`;
    };
    return `<div class="col-idx mono">#</div>
      <div class="col-song">${sorter("title", trText("library.058"))}<span>/</span>${sorter("artist", trText("library.015"))}</div>
      <div class="col-album">${sorter("album", trText("library.016"))}</div>
      <div class="col-mood">${sortMetric(this.sort) || trText("library.045")}</div>
      <div class="col-family">${this.sound.size ? trText("library.059") : trText("library.060")}</div>
      <div class="col-time">${sorter("duration", trText("library.019"), true)}</div>
      <div class="col-actions"></div>`;
  }

  _setRulesOpen(open) {
    this.rulesOpen = Boolean(open && this.sound.entries.some(isTunable));
    const toggle = this.root.querySelector("#lib-rules-toggle");
    const panel = this.root.querySelector("#lib-rule-panel");
    if (toggle) {
      toggle.setAttribute("aria-expanded", String(this.rulesOpen));
      toggle.textContent = this.rulesOpen ? trText("library.061") : trText("library.062");
    }
    if (panel) panel.hidden = !this.rulesOpen;
    if (this.rulesOpen) this.viewport.fitPanel();
    this.root.querySelectorAll("[data-tune-chip]").forEach(btn => btn.setAttribute("aria-expanded", String(this.rulesOpen)));
  }

  _focusRule(index) {
    const rule = this.root.querySelector(`#lib-sound [data-rule="${index}"]`);
    if (!rule) return;
    const control = rule.querySelector("[data-bound], [data-invert], summary, [data-metric]");
    control?.focus({ preventScroll: true });
    rule.scrollIntoView({ block: "nearest" });
  }

  _renderActiveFiltersBar() {
    const chips = [];
    const smart = this.smart?.items.find(item => item.id === this.smart.active);
    if (smart) {
      chips.push(`<span class="lib-filter-chip smart-chip"><span title="${esc(smart.name)}">✧ ${esc(smart.name)}</span><button type="button" data-exit-smart aria-label="${htmlMsg("library.063")}" title="${htmlMsg("library.063")}">×</button></span>`);
    }
    if (this.quadFilter) {
      const qCol = QUAD_COLOR[this.quadFilter] || "var(--accent)";
      chips.push(`<span class="lib-filter-chip"><i class="lib-chip-dot" style="background:${qCol}"></i><span>${htmlMsg("library.065", esc(this.quadFilter))}</span><button type="button" data-clear-chip="quad" aria-label="${htmlMsg("library.064")}">×</button></span>`);
    }
    if (this.brushRect) {
      chips.push(`<span class="lib-filter-chip"><span>${htmlMsg("library.067")}</span><button type="button" data-clear-chip="brush" aria-label="${htmlMsg("library.066")}">×</button></span>`);
    }
    for (const k of this.spiceFilter) {
      const [dStr, sStr] = k.split(":");
      const dim = MOOD_DIMS[Number(dStr)];
      const label = Number(sStr) > 0 ? dim.r : dim.l;
      const col = Number(sStr) > 0 ? dim.rc : dim.lc;
      chips.push(`<span class="lib-filter-chip"><i class="lib-chip-dot" style="background:${col}"></i><span>${htmlMsg("library.069", esc(label))}</span><button type="button" data-clear-chip="spice:${esc(k)}" aria-label="${htmlMsg("library.068")}">×</button></span>`);
    }
    const tunable = this.sound.entries.some(isTunable);
    this.sound.entries.forEach((c, idx) => {
      const caption = esc(conditionLabel(c));
      const dot = c.color ? `<i class="lib-chip-dot" style="background:${esc(c.color)}"></i>` : "";
      const labelHtml = isTunable(c)
        ? `<button type="button" class="lib-chip-edit" data-tune-chip="${idx}" aria-expanded="${this.rulesOpen}" aria-controls="lib-rule-panel" title="${htmlMsg("library.070", caption)}">${dot}<span>${caption}</span></button>`
        : `${dot}<span>${caption}</span>`;
      chips.push(`<span class="lib-filter-chip">${labelHtml}<button type="button" class="lib-chip-rm" data-clear-chip="sound:${idx}" aria-label="${htmlMsg("library.071", esc(c.label))}">×</button></span>`);
    });
    if (!chips.length && !this.search.trim() && this.filterMode !== "fav" && !this.smart?.active) return "";
    return `<div class="lib-active-bar" role="region" aria-label="${htmlMsg("library.077")}">
      <div class="lib-chips">${chips.join("")}</div>
      ${tunable ? `<button type="button" class="lib-tune-btn" id="lib-rules-toggle" aria-controls="lib-rule-panel" aria-expanded="${this.rulesOpen}">${this.rulesOpen ? trText("library.061") : trText("library.062")}</button>` : ""}
      ${chips.length > 1 ? `<button type="button" class="lib-clear-all-btn" id="lib-clear-all-filters">${htmlMsg("library.072")}</button>` : ""}
      <span class="lib-result-actions">
        <button type="button" class="lib-refine" id="lib-smart-save">${this.smart?.active ? trText("library.073") : trText("library.074")}</button>
        <span class="tnum">${htmlMsg("library.026", this._filtered.length.toLocaleString(getLanguage()))}</span>
        ${this._filtered.length ? `<button type="button" class="lib-refine" id="lib-refine" title="${htmlMsg("library.075")}">${htmlMsg("library.076")}</button>` : ""}
      </span>
    </div>`;
  }

  resetFilters() {
    this.search = "";
    this.filterMode = "all";
    this.sort = "default";
    this.quadFilter = this.brushRect = null;
    this.spiceFilter.clear();
    this.sound.reset();
    this.rulesOpen = false;
  }

  _clearConditions() {
    this.quadFilter = this.brushRect = null;
    this.spiceFilter.clear();
    this.sound.reset();
    this.rulesOpen = false;
    if (this.sort === "match") this.sort = "default";
    this.render(0);
  }

  _removeCondition(key) {
    if (key === "quad") this.quadFilter = null;
    else if (key === "brush") this.brushRect = null;
    else if (key.startsWith("spice:")) this.spiceFilter.delete(key.slice(6));
    else if (key.startsWith("sound:")) {
      this.sound.entries.splice(Number(key.slice(6)), 1);
      if (!this.sound.entries.some(isTunable)) this.rulesOpen = false;
      if (!this.sound.ranked.length && this.sort === "match") this.sort = "default";
    }
    this.render(0);
  }

  _bindConditions() {
    this.root.querySelector(".lib-conditions").onclick = ev => {
      const btn = ev.target.closest("button");
      if (!btn) return;
      if (btn.hasAttribute("data-exit-smart")) {
        this.smart.active = null;
        this.resetFilters();
        this.render(0);
        this.root.querySelector("#lib-search-input")?.focus({ preventScroll: true });
      } else if (btn.id === "lib-smart-save") {
        this.smart.edit(this.smart.items.find(i => i.id === this.smart.active), true);
      } else if (btn.id === "lib-refine") {
        this.onRefine?.(this._filtered.map(t => t.id));
      } else if (btn.id === "lib-clear-all-filters") {
        this._clearConditions();
      } else if (btn.hasAttribute("data-clear-chip")) {
        this._removeCondition(btn.dataset.clearChip);
      } else if (btn.hasAttribute("data-tune-chip")) {
        this._setRulesOpen(true);
        this._focusRule(btn.dataset.tuneChip);
      } else if (btn.id === "lib-rules-toggle") {
        this._setRulesOpen(!this.rulesOpen);
      }
    };
  }

  _mountTracks(restore) {
    this.smart?.sync();
    this.pitchObserver.disconnect();
    this.viewport.mount(this._filtered.length, this.coverMode ? this.coverSize : 0, restore, this.compact);
  }

  _refreshTableOnly(restore = 0) {
    this._hidePopover();
    const filtered = this._filtered = this._filteredRows();
    this.root.querySelector(".lib-sleeve-index").innerHTML = this._renderShelf(filtered);
    this.root.querySelector(".lib-conditions").innerHTML = this._renderActiveFiltersBar();
    this._syncCompass();
    this.root.querySelector(".lib-summary").innerHTML = this._renderSummary(filtered);
    this._initShelf();
    const jumpHtml = this._renderJumpButtons(filtered);
    this.root.querySelector("#lib-jump-rail").innerHTML = jumpHtml;
    const table = this.root.querySelector(".lib-table-wrap");
    table.classList.toggle("has-jump-index", Boolean(jumpHtml));
    table.classList.toggle("no-mood", !this.result.hasMood && !sortMetric(this.sort));
    this.root.querySelector("#lib-clear-search").style.display = this.search ? "" : "none";
    this._mountTracks(this.compassFloating ? this.root.querySelector(".lib-head").offsetHeight : restore);
  }

  _bindLibraryLayout() {
    this._bindShelf();
    const rail = this.root.querySelector("#lib-jump-rail");
    const jump = btn => {
      if (!btn?.dataset.jumpIndex) return;
      this.viewport.jump(Number(btn.dataset.jumpIndex));
      this._showJumpTip(btn);
    };
    rail.addEventListener("click", ev => jump(ev.target.closest("button")));
    rail.addEventListener("pointerover", ev => {
      const btn = ev.target.closest(".lib-jump-btn");
      if (btn) this._showJumpTip(btn);
    });
    rail.addEventListener("focusin", ev => {
      const btn = ev.target.closest(".lib-jump-btn");
      if (btn) this._showJumpTip(btn);
    });
    rail.addEventListener("pointerleave", () => { if (!dragging) this._hideJumpTip(); });
    rail.addEventListener("focusout", ev => {
      if (!rail.contains(ev.relatedTarget)) this._hideJumpTip();
    });
    let dragging = false;
    rail.addEventListener("pointerdown", ev => {
      if (ev.button !== 0 || !ev.target.closest("button") || getComputedStyle(rail).flexDirection === "row") return;
      dragging = true;
      rail.classList.add("is-dragging");
      rail.setPointerCapture(ev.pointerId);
      jump(ev.target.closest("button"));
    });
    rail.addEventListener("pointermove", ev => {
      if (!dragging) return;
      const rect = rail.getBoundingClientRect();
      const y = Math.max(rect.top + 8, Math.min(rect.bottom - 8, ev.clientY));
      jump(document.elementFromPoint(rect.left + rect.width / 2, y)?.closest(".lib-jump-btn"));
    });
    rail.addEventListener("lostpointercapture", () => {
      dragging = false;
      rail.classList.remove("is-dragging");
      this._hideJumpTip();
    });
    this.root.querySelectorAll("[data-lib-view]").forEach(btn => {
      btn.onclick = () => {
        if (btn.getAttribute("aria-pressed") === "true") return;
        const mode = btn.dataset.libView;
        const position = this.viewport.position();
        this.coverMode = mode === "wall";
        this.compact = mode === "compact";
        this._saveLayout();
        this.render(position);
        this.root.querySelector('[data-lib-view="' + mode + '"]').focus({ preventScroll: true });
      };
    });
    const toggle = this.root.querySelector("#lib-filter-toggle");
    toggle.onclick = () => {
      this._setRulesOpen(false);
      this.sound.pickConditions();
    };
    this._bindConditions();
    this.root.querySelector("#lib-rules-close")?.addEventListener("click", () => {
      this._setRulesOpen(false);
      this.root.querySelector("#lib-rules-toggle")?.focus({ preventScroll: true });
    });
    this.root.querySelector("#lib-rules-edit")?.addEventListener("click", () => {
      this._setRulesOpen(false);
      toggle.focus({ preventScroll: true });
      this.sound.pickConditions();
    });
    const slider = this.root.querySelector("#lib-cover-size");
    slider?.addEventListener("input", () => {
      this.coverSize = Number(slider.value);
      this.viewport.size = this.coverSize;
      this.viewport.layout();
    });
    slider?.addEventListener("change", () => this._saveLayout());
  }

  _saveLayout() {
    try {
      localStorage.setItem("encore.library.layout", JSON.stringify({ covers: this.coverMode, compact: this.compact, size: this.coverSize }));
    } catch {}
  }

  render(restore = null) {
    this._hidePopover();
    this._hideJumpTip();
    const filtered = this._filtered = this._filteredRows();
    const pillParts = this._moodPillParts();
    const hasCompass = this.result.hasMood || pillParts.length > 0;
    const active = document.activeElement;
    const focusKey = active?.closest("#view-library") ? (active.id ? "#" + active.id
      : ["data-quad", "data-spice", "data-fmode", "data-lib-view"].map(name =>
          active.hasAttribute(name) ? `[${name}="${CSS.escape(active.getAttribute(name))}"]` : "").find(Boolean)
      || (active.hasAttribute("data-clear-chip") ? "#lib-filter-toggle" : "")) : "";
    this.compassFloating = false;
    this._drag = null;
    const activePl = this.getPlaylist();
    const title = activePl?.name || trText(this.filterMode === "fav" && !this.smart?.active ? "nav.favorites" : "index.007");
    const filterCount = this.sound.size;
    const jumpHtml = this._renderJumpButtons(filtered);

    this.root.innerHTML = `
      <div class="lib-wrap">
        <header class="lib-head">
          <div class="lib-mast">
            ${activePl ? `<button class="inline-link lib-back" id="lib-back-all" type="button">${htmlMsg("library.078")}</button>` : ""}
            <div class="lib-name">
              ${activePl
                ? activePl.cover_url ? `<img class="lib-pl-head-cover" src="${esc(activePl.cover_url)}" alt="" referrerpolicy="no-referrer">` : ""
                : `<i lang="en" aria-hidden="true">Opus</i>`}
              <h1 class="${activePl ? "lib-pl-name" : ""}" title="${esc(title)}">${esc(title)}</h1>
            </div>
            <div class="lib-summary tnum" role="status">${this._renderSummary(filtered)}</div>
            <div class="am-page-actions">
            <button class="btn primary sm" id="lib-play-all" type="button">
              <svg viewBox="0 0 24 24" width="13" height="13" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>
              <span>${htmlMsg("library.032")}</span>
            </button>
            <button class="btn sm" id="lib-shuffle-play" type="button" title="${htmlMsg("player.001")}" aria-label="${htmlMsg("player.001")}">
              <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h2c6 0 7 12 13 12h3m-3-3 3 3-3 3M3 18h2c2 0 3.5-1.5 4.6-3.3M14.5 8.8C16 6.6 17 6 19 6h2m-3-3 3 3-3 3"/></svg>
              <span>${htmlMsg("player.001")}</span>
            </button>
            <button class="btn ghost sm" id="lib-export-m3u" type="button" aria-label="${htmlMsg("library.087")}" title="${htmlMsg("library.088")}">
              <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v12m-5-5 5 5 5-5M4 15v5h16v-5"/></svg>
              <span>${htmlMsg("library.097")}</span>
            </button>
            </div>
          </div>
          <div class="lib-sleeve-index" role="group" aria-label="${htmlMsg("library.089")}">${this._renderShelf(filtered)}</div>
          ${hasCompass ? this._renderCompass() : ""}
        </header>

        <!-- Clean inline filter toolbar -->
        <div class="lib-filter-dock">
          <div class="lib-toolbar">
            <div class="lib-search-box">
              <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>
              <input id="lib-search-input" type="text" aria-label="${htmlMsg("index.040")}" aria-keyshortcuts="/" placeholder="${htmlMsg("library.090")}" value="${esc(this.search)}" autocomplete="off" />
              <kbd aria-hidden="true">/</kbd>
              <button class="lib-clear-x" id="lib-clear-search" type="button" title="${htmlMsg("selection.021")}" style="${this.search ? "" : "display:none"}">×</button>
            </div>

            <div class="lib-seg">
              <button class="lib-seg-btn ${this.filterMode === "all" ? "active" : ""}" data-fmode="all" aria-pressed="${this.filterMode === "all"}" type="button">${htmlMsg("library.098")}</button>
              <button class="lib-seg-btn ${this.filterMode === "fav" ? "active" : ""}" data-fmode="fav" aria-pressed="${this.filterMode === "fav"}" type="button">${htmlMsg("index.028")} <span class="tnum dim">${this.result.savedCount}</span></button>
            </div>

            ${hasCompass
                ? `<button class="btn sm lib-compass-toggle ${!this.heroCollapsed || pillParts.length ? "is-active" : ""}" id="lib-toggle-hero" aria-label="${htmlMsg("library.079")}" title="${htmlMsg("library.079")}" aria-controls="lib-compass-panel" aria-expanded="${!this.heroCollapsed}" type="button">
                    <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><polygon points="16 8 14 14 8 16 10 10 16 8"/></svg>
                    <span>${htmlMsg("library.079")}</span>
                    <span class="lib-compass-badge tnum" hidden></span>
                  </button>`
                : ""}

            <button type="button" class="btn sm lib-filter-toggle" id="lib-filter-toggle" aria-haspopup="dialog" title="${htmlMsg("library.091")}">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M3 5h18M6 12h12M10 19h4"/></svg>
              ${htmlMsg("library.099", filterCount ? `<span class="lib-compass-badge tnum">${filterCount}</span>` : "")}
            </button>
            <select class="lib-select lib-sort" id="lib-sort-select" aria-label="${htmlMsg("library.092")}">
              <option value="default" ${this.sort === "default" ? "selected" : ""}>${this.sound.vector ? trText("library.080") : this.sound.ranked.length ? trText("library.081") : trText("library.082")}</option>
              ${this.sound.vector && this.sound.ranked.length ? `<option value="match" ${this.sort === "match" ? "selected" : ""}>${htmlMsg("library.081")}</option>` : ""}
              <option value="title" ${this.sort === "title" ? "selected" : ""}>${htmlMsg("library.100")}</option>
              <option value="artist" ${this.sort === "artist" ? "selected" : ""}>${htmlMsg("library.101")}</option>
              <option value="album" ${this.result.hasAlbum ? "" : "disabled"} ${this.sort === "album" ? "selected" : ""}>${htmlMsg("library.102")}</option>
              <option value="duration_desc" ${this.sort === "duration_desc" ? "selected" : ""}>${htmlMsg("library.103")}</option>
              <option value="duration_asc" ${this.sort === "duration_asc" ? "selected" : ""}>${htmlMsg("library.104")}</option>
              <option value="energy" ${this.result.hasEnergy ? "" : "disabled"} ${this.sort === "energy" ? "selected" : ""}>${htmlMsg("library.105")}</option>
              <option value="valence" ${this.result.hasValence ? "" : "disabled"} ${this.sort === "valence" ? "selected" : ""}>${htmlMsg("library.106")}</option>
              <option value="bpm_desc" ${this.result.hasTempo ? "" : "disabled"} ${this.sort === "bpm_desc" ? "selected" : ""}>${htmlMsg("library.107")}</option>
              <option value="bpm_asc" ${this.result.hasTempo ? "" : "disabled"} ${this.sort === "bpm_asc" ? "selected" : ""}>${htmlMsg("library.108")}</option>
            </select>
            <div class="lib-layout">
              <button type="button" data-lib-view="list" aria-pressed="${!this.coverMode && !this.compact}" title="${htmlMsg("library.093")}" aria-label="${htmlMsg("library.093")}">
                <svg width="17" height="17" viewBox="0 0 18 18" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M2 4h2m2 0h10M2 9h2m2 0h10M2 14h2m2 0h10"/></svg>
              </button>
              <button type="button" data-lib-view="compact" aria-pressed="${!this.coverMode && this.compact}" title="${htmlMsg("library.094")}" aria-label="${htmlMsg("library.094")}">
                <svg width="17" height="17" viewBox="0 0 18 18" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M2 3h14M2 7h14M2 11h14M2 15h14"/></svg>
              </button>
              <button type="button" data-lib-view="wall" aria-pressed="${this.coverMode}" title="${htmlMsg("library.095")}" aria-label="${htmlMsg("library.095")}">
                <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor"><path d="M1 1h6v6H1zM9 1h6v6H9zM1 9h6v6H1zM9 9h6v6H9z"/></svg>
              </button>
              ${this.coverMode ? `<input type="range" min="100" max="240" step="10" value="${this.coverSize}" id="lib-cover-size" aria-label="${htmlMsg("library.083")}" title="${htmlMsg("library.083")}">` : ""}
            </div>
          </div>
          <div class="lib-conditions">${this._renderActiveFiltersBar()}</div>
          ${this.sound.size
              ? `<div id="lib-rule-panel" class="lib-filter-popover" ${this.rulesOpen ? "" : "hidden"}>
                  <div class="lib-filter-pop-head">
                    <strong>${htmlMsg("library.084")}</strong>
                    <div class="lib-filter-pop-acts">
                      <button type="button" class="btn ghost sm" id="lib-rules-edit">${htmlMsg("library.085")}</button>
                      <button type="button" class="btn sm" id="lib-rules-close">${htmlMsg("library.086")}</button>
                    </div>
                  </div>
                  <div class="sf-controls" id="lib-sound"></div>
                </div>`
              : ""}
        </div>

        <div class="lib-table-wrap ${this.result.hasAlbum ? "" : "no-album"} ${this.result.hasFamily || this.sound.size ? "" : "no-family"} ${this.result.hasMood || sortMetric(this.sort) ? "" : "no-mood"} ${this.coverMode ? "is-wall" : this.compact ? "is-compact" : ""} ${jumpHtml ? "has-jump-index" : ""}">
          <div class="lib-table-content">
            <div class="lib-table-head">${this._renderColumns()}</div>

            <!-- Track Rows -->
            <div class="lib-table-body" id="lib-table-body"><div class="lib-window"></div></div>
          </div>

          <nav class="lib-jump-rail" id="lib-jump-rail" aria-label="${htmlMsg("library.096")}">${jumpHtml}</nav>
        </div>
      </div>
    `;

    this._popEl = this._ensurePopEl();
    this._compassResize.disconnect();
    this._canvasBox = this.root.querySelector("#lib-compass");
    this._canvas = this.root.querySelector("#lib-compass-cv");
    const soundHost = this.root.querySelector("#lib-sound");
    if (soundHost) this.sound.mountRules(soundHost);
    this._bindEvents(filtered);
    this._syncCompass();
    this._mountTracks(restore);
    if (focusKey) this.root.querySelector(focusKey)?.focus({ preventScroll: true });
    if (this._canvas && this._canvasBox) {
      this._bindCompassEvents();
      this._compassResize.observe(this._canvasBox);
    }
  }

  _renderCompass() {
    return `<section class="mood-hero" id="lib-compass-panel" aria-label="${htmlMsg("library.079")}" hidden>
      <div class="mood-quads">
        ${QUAD_META.map(q => `
          <button class="mood-qc" data-quad="${q.key}" style="--q:${q.color}" title="${q.desc}" type="button">
            <span class="mood-q-title">${q.key}</span><span class="mood-qk tnum"></span>
          </button>`).join("")}
      </div>
      <div class="mood-compass" id="lib-compass">
        <canvas id="lib-compass-cv" aria-label="${htmlMsg("library.109")}"></canvas>
        <span class="mood-ax t">${htmlMsg("library.012")}</span><span class="mood-ax b">${htmlMsg("library.011")}</span>
        <span class="mood-ax l">${htmlMsg("library.001")}</span><span class="mood-ax r">${htmlMsg("library.002")}</span>
        <div class="mood-dot-tip" id="lib-dot-tip"></div>
        <span class="mood-coverage"></span>
      </div>
      <div class="mood-spice" role="group" aria-label="${htmlMsg("library.110")}">
        ${SPICE_DEFS.map(([d, sign]) => {
          const dim = MOOD_DIMS[d];
          return `<button type="button" class="mood-sp" data-spice="${d}:${sign}" style="--sc:${sign > 0 ? dim.rc : dim.lc}">${sign > 0 ? dim.r : dim.l}</button>`;
        }).join("")}
      </div>
    </section>`;
  }

  // The same canvas lives on the mast at the top or next to the sticky
  // controls when the user is already deep in the library.
  _floatCompass(open) {
    const panel = this.root.querySelector("#lib-compass-panel");
    if (!panel) return;
    this.compassFloating = open;
    this.root.querySelector(open ? ".lib-filter-dock" : ".lib-head").append(panel);
    this._syncCompass();
  }

  _revealCompass() {
    reveal(this.root, ".mood-compass canvas", {
      from: [{ clipPath: "inset(0 49%)", opacity: .15 }, { clipPath: "inset(0)", opacity: 1 }], duration: 460,
    });
    reveal(this.root, ".mood-spice", { delay: 60, duration: 320 });
  }

  _syncCompass() {
    const panel = this.root.querySelector("#lib-compass-panel");
    if (!panel) return;
    const open = this.compassFloating || !this.heroCollapsed;
    panel.hidden = !open;
    const toggle = this.root.querySelector("#lib-toggle-hero");
    toggle.setAttribute("aria-expanded", String(open));
    const n = this._moodPillParts().length;
    toggle.classList.toggle("is-active", open || n > 0);
    const badge = toggle.querySelector(".lib-compass-badge");
    badge.textContent = n;
    badge.hidden = !n;
    const { compass, counts, matchCount, taggedCount } = this.result;
    this.root.querySelector(".lib-sleeve-index").hidden = !this.heroCollapsed;
    if (!open) return;
    for (const btn of panel.querySelectorAll("[data-quad]")) {
      const key = btn.dataset.quad;
      btn.querySelector(".mood-qk").textContent = counts[key] || 0;
      btn.setAttribute("aria-pressed", String(this.quadFilter === key));
      btn.disabled = !counts[key] && this.quadFilter !== key;
    }
    for (const btn of panel.querySelectorAll("[data-spice]")) {
      const active = this.spiceFilter.has(btn.dataset.spice);
      const dim = Number(btn.dataset.spice.split(":")[0]);
      btn.setAttribute("aria-pressed", String(active));
      btn.disabled = !active && !this.result.scope.some(t => Number.isFinite(t.v6[dim]));
    }
    const coverage = panel.querySelector(".mood-coverage");
    coverage.textContent = !compass.length
      ? (taggedCount ? trText("library.111") : trText("library.112"))
      : taggedCount < matchCount ? trText("library.113", compass.length, matchCount - taggedCount) : "";
    this._canvasBox.title = trText("library.114", compass.length);
    this._canvasBox.classList.toggle("is-empty", !compass.length);
    this._drawCompass();
  }

  _drawCompass() {
    if (!this._canvas || !this._canvasBox) return;
    if (!this.root.classList.contains("active")) return;
    const dpr = window.devicePixelRatio || 1;
    const W = this._canvasBox.clientWidth;
    const H = this._canvasBox.clientHeight;
    if (W <= 0 || H <= 0) return;

    const w = Math.round(W * dpr), h = Math.round(H * dpr);
    if (this._canvas.width !== w) this._canvas.width = w;
    if (this._canvas.height !== h) this._canvas.height = h;
    const ctx = this._canvas.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);

    const ct = getCanvasTheme();
    const scale = compassScale(W, H);
    const cx = scale.x(VAL_ANCHOR), cy = scale.y(ENG_ANCHOR);
    const colors = Object.fromEntries(QUAD_META.map(q => [q.key, adaptPigment(q.color, ct.dark)]));
    ctx.strokeStyle = ct.gridStrong;
    ctx.lineWidth = 1;
    ctx.setLineDash([4, 4]);
    ctx.beginPath();
    ctx.moveTo(10, cy);
    ctx.lineTo(W - 10, cy);
    ctx.moveTo(cx, 10);
    ctx.lineTo(cx, H - 10);
    ctx.stroke();
    ctx.setLineDash([]);

    ctx.font = '500 11px "HarmonyOS Sans SC","PingFang SC","Microsoft YaHei UI",system-ui,sans-serif';
    ctx.fillStyle = hexA(colors[trText("library.115")], ct.dark ? 0.56 : 0.65);
    ctx.textAlign = "left";
    ctx.fillText(trText("library.115"), 10, 18);
    ctx.fillStyle = hexA(colors[trText("library.116")], ct.dark ? 0.56 : 0.65);
    ctx.textAlign = "right";
    ctx.fillText(trText("library.116"), W - 10, 18);
    ctx.fillStyle = hexA(colors[trText("library.117")], ct.dark ? 0.56 : 0.65);
    ctx.textAlign = "left";
    ctx.fillText(trText("library.117"), 10, H - 8);
    ctx.fillStyle = hexA(colors[trText("library.118")], ct.dark ? 0.56 : 0.65);
    ctx.textAlign = "right";
    ctx.fillText(trText("library.118"), W - 10, H - 8);

    const R = this._drag || this.brushRect;
    const anyFilter = Boolean(this.quadFilter || R);

    if (R) {
      const x0 = scale.x(R.v0), y0 = scale.y(R.e1);
      const x1 = scale.x(R.v1), y1 = scale.y(R.e0);
      ctx.fillStyle = ct.accentSoft;
      ctx.strokeStyle = ct.accent;
      ctx.lineWidth = 1.2;
      ctx.fillRect(x0, y0, x1 - x0, y1 - y0);
      ctx.strokeRect(x0, y0, x1 - x0, y1 - y0);
    }

    const matched = [];
    const dots = this.result.compass;
    const radius = Math.min(2, Math.max(1.1, Math.sqrt(W * H / Math.max(1, dots.length)) * .22));
    const draw = (r, size) => {
      ctx.fillStyle = colors[r.quad];
      ctx.beginPath();
      ctx.arc(scale.x(r.v6[0]), scale.y(r.v6[5]), size, 0, Math.PI * 2);
      ctx.fill();
    };
    ctx.globalAlpha = anyFilter ? .14 : (ct.dark ? .48 : .52);
    for (const r of dots) {
      if (R ? inRegion(r, R) : r.quad === this.quadFilter) matched.push(r);
      else draw(r, radius);
    }
    ctx.globalAlpha = .92;
    for (const r of matched) draw(r, radius + .55);
    ctx.globalAlpha = 1;
    if (this._drag) this._canvasBox.querySelector(".mood-coverage").textContent = trText("library.119", matched.length);
  }

  _bindCompassEvents() {
    const box = this._canvasBox;
    const cv = this._canvas;
    const dtip = box.querySelector("#lib-dot-tip");

    cv.addEventListener("pointerdown", (ev) => {
      if (ev.button !== 0 || !ev.isPrimary || !this.result.compass.length) return;
      cv.setPointerCapture(ev.pointerId);
      const b = cv.getBoundingClientRect();
      const scale = compassScale(b.width, b.height);
      const v = scale.v(ev.clientX - b.left), e = scale.e(ev.clientY - b.top);
      this._drag = { vStart: v, eStart: e, v0: v, v1: v, e0: e, e1: e, moved: false };
      if (dtip) dtip.style.display = "none";
    });

    cv.addEventListener("pointermove", (ev) => {
      if (!ev.isPrimary) return;
      const b = cv.getBoundingClientRect();
      const x = ev.clientX - b.left;
      const y = ev.clientY - b.top;
      const scale = compassScale(b.width, b.height);
      if (this._drag) {
        const v = scale.v(x), e = scale.e(y);
        this._drag.v0 = Math.min(this._drag.vStart, v);
        this._drag.v1 = Math.max(this._drag.vStart, v);
        this._drag.e0 = Math.min(this._drag.eStart, e);
        this._drag.e1 = Math.max(this._drag.eStart, e);
        if (this._drag.v1 - this._drag.v0 > 0.08 || this._drag.e1 - this._drag.e0 > 0.08) {
          this._drag.moved = true;
        }
        if (!this._dragFrame) this._dragFrame = requestAnimationFrame(() => {
          this._dragFrame = null;
          if (this._drag) this._drawCompass();
        });
        return;
      }

      if (!dtip) return;
      let best = null;
      let bestD = 9 * 9;
      for (const r of this.result.compass) {
        const px = scale.x(r.v6[0]), py = scale.y(r.v6[5]);
        const d2 = (px - x) ** 2 + (py - y) ** 2;
        if (d2 < bestD) {
          bestD = d2;
          best = r;
        }
      }
      if (best) {
        const tag = best.moodTags?.[0]?.name;
        dtip.innerHTML = `${esc(best.title)}<small>${esc(best.quad)}${tag ? ` · ${esc(tag)}` : ""}</small>`;
        dtip.style.display = "block";
        dtip.style.left = `${Math.max(6, Math.min(x + 12, b.width - dtip.offsetWidth - 8))}px`;
        dtip.style.top = `${Math.max(4, Math.min(b.height - dtip.offsetHeight - 4, y - 32))}px`;
      } else {
        dtip.style.display = "none";
      }
    });

    cv.addEventListener("pointerup", (ev) => {
      if (ev.isPrimary) this._finishDrag();
    });
    cv.addEventListener("lostpointercapture", () => {
      if (!this._drag) return;
      this._drag = null;
      this._syncCompass();
    });
    cv.addEventListener("pointerleave", () => {
      if (dtip) dtip.style.display = "none";
    });
  }

  _finishDrag() {
    if (!this._drag) return;
    const d = this._drag;
    this._drag = null;
    if (d.moved && d.v1 - d.v0 > 0.14 && d.e1 - d.e0 > 0.14) {
      this.brushRect = { v0: d.v0, v1: d.v1, e0: d.e0, e1: d.e1 };
      this.quadFilter = null;
    } else if (!d.moved && this.brushRect) {
      this.brushRect = null;
    } else {
      this._syncCompass();
      return;
    }
    this._refreshTableOnly();
  }

  _showPopover(el) {
    if (!this.root.classList.contains("active")) return;
    const pop = this._ensurePopEl();
    this._popEl = pop;
    if (!pop) return;
    const r = this.rows.find((x) => x.id === Number(el.dataset.moodId));
    if (!r) return;
    this._activeHoverId = r.id;
    this._renderPopoverContent(el, r);

  }

  _renderPopoverContent(el, r) {
    const pop = this._popEl;
    if (!pop) return;
    const qColor = QUAD_COLOR[r.quad] || "#7c7c86";
    pop.style.setProperty("--q", qColor);

    const barsHtml = MOOD_ORDER.filter(d => Number.isFinite(r.v6[d]))
      .map((d) => {
        const dim = MOOD_DIMS[d];
        const val = Math.max(0, Math.min(5, r.v6[d]));
        const pct = 4 + (val / 5) * 92;
        const anchorPct = 4 + (dim.anchor / 5) * 92;
        const fillLeft = Math.min(pct, anchorPct);
        const fillW = Math.max(2, Math.abs(pct - anchorPct));
        const activeCol = val >= dim.anchor ? dim.rc : dim.lc;
        const leftStrong = val < dim.anchor - 0.45 ? "strong" : "";
        const rightStrong = val > dim.anchor + 0.45 ? "strong" : "";
        return `
          <div class="lmp-bar" title="${val.toFixed(2)} / 5">
            <span class="lmp-lr ${leftStrong}">${dim.l}</span>
            <div class="lmp-track">
              <span class="lmp-fill" style="left:${fillLeft.toFixed(1)}%;width:${fillW.toFixed(1)}%;background:${activeCol}"></span>
              <span class="lmp-tick" style="left:${anchorPct.toFixed(1)}%"></span>
              <span class="lmp-kn" style="left:${pct.toFixed(1)}%"></span>
            </div>
            <span class="lmp-rr ${rightStrong}">${dim.r}</span>
          </div>`;
      })
      .join("");

    const tagsHtml = r.moodTags.length
      ? `<div class="lmp-tags">${r.moodTags
          .slice(0, 3)
          .map(
            (t) =>
              `<span class="lmp-tag">${esc(t.name)}${typeof t.prob === "number" ? ` <small class="tnum">${Math.round(t.prob * 100)}%</small>` : ""}</span>`
          )
          .join("")}</div>`
      : "";

    pop.innerHTML = `
      ${r.quad ? `<div class="lmp-head"><span class="lib-mood-dot"></span><strong>${r.quad}</strong><span>${QUAD_DESC[r.quad]}</span></div>` : ""}
      <div class="lmp-sub">${esc(r.title)} · ${esc(r.artist)}</div>
      ${r.spectrumUrl ? `<div class="lmp-spectrum">
        <div class="lmp-field">
          ${this._pitchLine(r, true)}
          <span class="lmp-position"></span>
        </div>
        <div class="lmp-time mono"><span>0:00</span><span>${htmlMsg("library.120")}</span><span>${r.duration_sec > 0 ? fmtTime(r.duration_sec) : ""}</span></div>
      </div>` : ""}
      ${barsHtml}
      ${tagsHtml}
      ${r.quad ? `<div class="lmp-foot">${htmlMsg("library.121")}</div>` : ""}
    `;

    const line = pop.querySelector("[data-pitch]");
    if (line) drawPitchLine(line, this.pitchLines);
    const rect = el.getBoundingClientRect();
    pop.classList.add("show");
    const pw = pop.offsetWidth || 308;
    const ph = pop.offsetHeight || 220;
    const main = this.viewport.scroller.getBoundingClientRect();
    const inspector = document.getElementById("right-inspector").getBoundingClientRect();
    const right = document.body.classList.contains("inspector-open") ? Math.min(main.right, inspector.left) : main.right;
    const left = rect.right + pw + 12 < right ? rect.right + 10 : rect.left - pw - 10;
    const top = (rect.top + rect.bottom - ph) / 2;
    pop.style.left = `${Math.max(8, Math.min(left, right - pw - 8))}px`;
    pop.style.top = `${Math.max(8, Math.min(top, window.innerHeight - ph - 8))}px`;
    el.classList.add("hl");
  }

  _hidePopover() {
    this._activeHoverId = null;
    this._popEl?.classList.remove("show");
    this.root.querySelectorAll(".lib-mood-cell.hl").forEach((e) => e.classList.remove("hl"));
  }

  _bindEvents(filtered) {
    this.root.querySelector("#lib-back-all")?.addEventListener("click", () => {
      this.onClearPlaylist();
      this.render(0);
    });

    this.root.querySelector("#lib-toggle-hero")?.addEventListener("click", (ev) => {
      this._setRulesOpen(false);
      const head = this.root.querySelector(".lib-head").getBoundingClientRect();
      if (this.compassFloating) {
        this._floatCompass(false);
      } else if (this.viewport.dockHeight && head.top < this.viewport.scroller.getBoundingClientRect().top - 24) {
        this._floatCompass(true);
      } else {
        this.heroCollapsed = !this.heroCollapsed;
        try { localStorage.setItem(HERO_COLLAPSE_KEY, this.heroCollapsed ? "0" : "1"); } catch {}
        this._syncCompass();
      }
      if (this.compassFloating || !this.heroCollapsed) this._revealCompass();
      if (!ev.detail && (this.compassFloating || !this.heroCollapsed)) {
        this.root.querySelector(".mood-qc:not(:disabled)")?.focus({ preventScroll: true });
      }
    });

    this.root.querySelectorAll("[data-quad]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const q = btn.dataset.quad;
        this.quadFilter = this.quadFilter === q ? null : q;
        this.brushRect = null;
        this._refreshTableOnly();
      });
    });

    this.root.querySelectorAll("[data-spice]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const k = btn.dataset.spice;
        const dim = k.split(":")[0];
        for (const old of [...this.spiceFilter]) {
          if (old.split(":")[0] === dim && old !== k) this.spiceFilter.delete(old);
        }
        if (this.spiceFilter.has(k)) this.spiceFilter.delete(k);
        else this.spiceFilter.add(k);
        this._refreshTableOnly();
      });
    });

    const searchInput = this.root.querySelector("#lib-search-input");
    let timer = null;
    searchInput?.addEventListener("keydown", ev => {
      if (ev.key !== "Escape" || ev.isComposing) return;
      ev.preventDefault();
      clearTimeout(timer);
      if (searchInput.value) this.root.querySelector("#lib-clear-search").click();
      else searchInput.blur();
    });
    const applySearch = () => {
      clearTimeout(timer);
      if (!searchInput.isConnected || this.search === searchInput.value) return;
      this.search = searchInput.value;
      this._refreshTableOnly();
    };
    searchInput.addEventListener("input", event => {
      if (event.isComposing) return;
      clearTimeout(timer);
      timer = setTimeout(applySearch, 120);
    });
    searchInput.addEventListener("compositionend", applySearch);
    searchInput.addEventListener("change", applySearch);

    this.root.querySelector("#lib-clear-search")?.addEventListener("click", () => {
      clearTimeout(timer);
      this.search = "";
      if (searchInput) {
        searchInput.value = "";
        searchInput.focus();
      }
      this._refreshTableOnly();
    });

    this.root.querySelectorAll("[data-fmode]").forEach((btn) => {
      btn.addEventListener("click", () => {
        this.filterMode = btn.dataset.fmode;
        this.render(0);
      });
    });

    this.root.querySelector(".lib-table-head").addEventListener("click", event => {
      const btn = event.target.closest("[data-lib-sort]");
      if (!btn) return;
      this.sort = btn.dataset.libSort;
      this.root.querySelector("#lib-sort-select").value = this.sort;
      const cell = btn.parentElement.className;
      const idx = [...btn.parentElement.children].indexOf(btn);
      this.root.querySelector(".lib-table-head").innerHTML = this._renderColumns();
      this._refreshTableOnly();
      if (event.detail === 0) this.root.querySelector(`.lib-table-head .${cell}`).children[idx]?.focus({ preventScroll: true });
    });

    this.root.querySelector("#lib-sort-select")?.addEventListener("change", (ev) => {
      clearTimeout(timer);
      this.search = searchInput.value;
      this.sort = ev.target.value;
      this.render(0);
    });

    this.root.querySelector("#lib-export-m3u")?.addEventListener("click", () => {
      const ids = (this._filtered || filtered).map((r) => r.id);
      if (!ids.length) return toast(trText("library.122"));
      downloadExport("/api/export/m3u", ids, "encore_library", "m3u8");
    });

    this.root.querySelector("#lib-play-all")?.addEventListener("click", () => {
      const curList = this._filtered || filtered;
      if (!curList.length) return toast(trText("library.122"));
      player.play(curList[0], { queue: curList });
      toast(trText("library.123", curList.length));
    });

    this.root.querySelector("#lib-shuffle-play")?.addEventListener("click", () => {
      const curList = this._filtered || filtered;
      if (!curList.length) return toast(trText("library.122"));
      const shuffled = [...curList].sort(() => Math.random() - 0.5);
      player.play(shuffled[0], { queue: shuffled });
      toast(trText("library.124", shuffled.length));
    });

    this._bindLibraryLayout();
    this._bindMiddlePan();
  }

  _bindMiddlePan() {
    const surface = this.root.querySelector(".lib-table-wrap");
    const scroller = this.root.closest(".app-main");
    if (!surface || !scroller) return;

    let pan = null;
    const finish = () => {
      if (!pan) return;
      pan = null;
      surface.classList.remove("is-middle-panning");
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", finish);
      window.removeEventListener("pointercancel", finish);
      window.removeEventListener("blur", finish);
    };
    const move = (event) => {
      if (!pan || event.pointerId !== pan.pointerId) return;
      if ((event.buttons & 4) === 0) {
        finish();
        return;
      }
      event.preventDefault();
      scroller.scrollTop = pan.scrollTop - (event.clientY - pan.y);
    };

    surface.addEventListener("lostpointercapture", finish);
    surface.addEventListener("pointerdown", (event) => {
      if (event.pointerType !== "mouse" || event.button !== 1) return;
      if (event.target.closest("input, select, textarea, a, .lib-jump-rail")) return;
      event.preventDefault();
      pan = { pointerId: event.pointerId, y: event.clientY, scrollTop: scroller.scrollTop };
      surface.classList.add("is-middle-panning");
      try {
        surface.setPointerCapture(event.pointerId);
      } catch {
        // The global move listeners still handle browsers without pointer capture here.
      }
      window.addEventListener("pointermove", move);
      window.addEventListener("pointerup", finish);
      window.addEventListener("pointercancel", finish);
      window.addEventListener("blur", finish);
    });
  }

  _bindTableEvents(container) {
    container.querySelector("#lib-reset-results")?.addEventListener("click", () => {
      this.search = "";
      this.filterMode = "all";
      if (!this.result.scope.length && this.getPlaylist()) this.onClearPlaylist();
      this._clearConditions();
      this.root.querySelector("#lib-search-input")?.focus({ preventScroll: true });
    });
    container.querySelector("#lib-empty-add")?.addEventListener("click", () => this.onAddMusic());
    container.querySelector("#lib-empty-manage")?.addEventListener("click", () => this.onOpenManage?.());

    container.querySelectorAll("[data-mood-id]").forEach((el) => {
      el.addEventListener("mouseenter", () => this._showPopover(el));
      el.addEventListener("mouseleave", () => this._hidePopover());
      el.addEventListener("focus", () => this._showPopover(el));
      el.addEventListener("blur", () => this._hidePopover());
      if (!Number(el.dataset.duration)) return;
      el.addEventListener("pointermove", event => {
        if (this._activeHoverId !== Number(el.dataset.moodId)) return;
        const position = this._popEl.querySelector(".lmp-position");
        if (!position) return;
        const rect = el.getBoundingClientRect();
        const fraction = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width));
        position.style.setProperty("--cursor", fraction * 100 + "%");
        position.style.setProperty("--stamp-offset", fraction < .08 ? "0%" : fraction > .92 ? "-100%" : "-50%");
        position.dataset.time = fmtTime(fraction * Number(el.dataset.duration));
      });
    });

    container.querySelectorAll("[data-play-id]").forEach((el) => {
      el.addEventListener("click", (ev) => {
        ev.stopPropagation();
        const tid = Number(el.dataset.playId);
        const curList = this._filtered || [];
        const track = curList.find((r) => r.id === tid);
        if (track) player.play(track, { queue: curList });
      });
    });

    container.querySelectorAll("[data-artist-link]").forEach((el) => {
      el.addEventListener("click", (ev) => {
        ev.stopPropagation();
        this.onArtist?.(el.dataset.artistLink);
      });
    });

    container.querySelectorAll("[data-album-name]").forEach((el) => {
      el.addEventListener("click", (ev) => {
        ev.stopPropagation();
        this.onAlbum?.(el.dataset.albumName, el.dataset.albumArtist || "");
      });
    });

    container.querySelectorAll("[data-roam-id]").forEach((el) => {
      el.addEventListener("click", (ev) => {
        ev.stopPropagation();
        this.onRoam?.(Number(el.dataset.roamId));
      });
    });

    container.querySelectorAll("[data-cluster-id]").forEach((el) => {
      el.addEventListener("click", (ev) => {
        ev.stopPropagation();
        const cid = Number(el.dataset.clusterId);
        const cluster = this.clusterMap.get(cid);
        const existingIdx = this.sound.entries.findIndex(e => e.type === "cluster" && e.cluster_id === cid);
        if (existingIdx >= 0) {
          this.sound.entries.splice(existingIdx, 1);
          if (!this.sound.size) this.rulesOpen = false;
          this.render(0);
          return;
        }
        if (cluster) {
          this.sound.add({
            type: "cluster",
            id: `cluster:${cid}`,
            cluster_id: cid,
            label: cluster.name,
            category: trText("library.060"),
            color: cluster.color,
          });
        }
      });
    });

    container.querySelectorAll("[data-fav-id]").forEach(el => bindFavorite(el, Number(el.dataset.favId)));

    container.querySelectorAll(".lib-song-title").forEach((el) => {
      el.addEventListener("click", (ev) => {
        ev.stopPropagation();
        const row = el.closest(".lib-row, .lib-tile");
        if (row) this.onInspect?.(Number(row.dataset.trackId));
      });
    });

    container.querySelectorAll(".lib-row").forEach((row) => {
      row.addEventListener("click", (ev) => {
        if (ev.target.closest("button")) return;
        this.onInspect?.(Number(row.dataset.trackId));
      });
      row.addEventListener("dblclick", (ev) => {
        if (ev.target.closest("button:not(.lib-song-title), [data-play-id]")) {
          return;
        }
        const tid = Number(row.dataset.trackId);
        const curList = this._filtered || [];
        const track = curList.find((r) => r.id === tid);
        if (track) player.play(track, { queue: curList });
      });
    });
  }
}
