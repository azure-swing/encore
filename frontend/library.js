import { SoundFilters } from "./sound-filters.js";
import { drawPitchLine } from "./pitch-line.js";
import { extractSoftGalleryTint } from "./cover-tint.js";
import { durationGroup, librarySleeves, listeningTime } from "./library-display.js";
import { LibraryViewport } from "./library-viewport.js";
import { api, downloadExport, esc, fmtTime, toast } from "./utils.js";
import { player } from "./player.js";
import { QUAD_COLOR, QUAD_DESC, QUAD_META } from "./palette.js";
import { adaptPigment, getCanvasTheme, onThemeChange } from "./theme.js";

// dims: 0 valence, 1 tension, 2 warmth, 3 scale, 4 tone, 5 energy
const MOOD_DIMS = [
  { k: "valence", l: "低沉", r: "明朗", lc: "#3b6ec2", rc: "#c98528", anchor: 2.5 },
  { k: "tension", l: "松弛", r: "紧绷", lc: "#2b8e87", rc: "#d14d45", anchor: 2.5 },
  { k: "warmth", l: "清冷", r: "温暖", lc: "#3d7fb8", rc: "#cc5876", anchor: 2.5 },
  { k: "scale", l: "私密", r: "宏大", lc: "#6c7587", rc: "#7c52b8", anchor: 2.5 },
  { k: "tone", l: "庄重", r: "俏皮", lc: "#506a9c", rc: "#cf7d32", anchor: 2.5 },
  { k: "energy", l: "低能", r: "高能", lc: "#4b6f82", rc: "#d65a3a", anchor: 2.75 },
];

const MOOD_ORDER = [0, 5, 1, 2, 3, 4];
const SPICE_DEFS = [
  [2, 1], [2, -1],
  [3, 1], [3, -1],
  [4, 1], [4, -1],
  [1, -1], [1, 1],
];

const VAL_ANCHOR = 2.5;
const ENG_ANCHOR = 2.75;
const DEAD_ZONE = 0.3;
const MOD_THRESH = 0.45;
const HERO_COLLAPSE_KEY = "encore.moodHeroOpen.v2";

// Absolute compass display bounds (0-5 scale)
const COMP_X_MIN = 0.65;
const COMP_X_MAX = 4.65;
const COMP_Y_MIN = 0.65;
const COMP_Y_MAX = 4.45;
const COMP_PAD = 24;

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

function compareIndexedText(a, b) {
  const aText = String(a || "");
  const bText = String(b || "");
  return indexKeyOrder(firstIndexLetter(aText)) - indexKeyOrder(firstIndexLetter(bText)) || aText.localeCompare(bText, "zh-CN");
}

function hexA(hex, alpha) {
  const n = parseInt(hex.slice(1), 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${alpha})`;
}

export class LibraryView {
  constructor(rootEl, { meta, galaxy, selection, onRoam, onBridge, onArtist, onAlbum, onInspect, onPlaylistFilterChange, onOpenManage, onOpenSettings }) {
    this.root = rootEl;
    this.meta = meta;
    this.galaxy = galaxy;
    this.selection = selection;
    this.onRoam = onRoam;
    this.onBridge = onBridge;
    this.onArtist = onArtist;
    this.onAlbum = onAlbum;
    this.onInspect = onInspect;
    this.onPlaylistFilterChange = onPlaylistFilterChange;
    this.onOpenManage = onOpenManage;
    this.onOpenSettings = onOpenSettings;

    this.search = "";
    this.filterMode = "all"; // "all" | "fav" | "cluster:<id>"
    this.langFilter = "";
    this.sort = "default";
    this.coverMode = false;
    this.compact = false;
    this.rulesOpen = false;
    this.sound = new SoundFilters({
      getMeta: () => this.meta, getPlaylist: () => this._activePlaylist(),
      getTracks: () => {
        const pl = this._activePlaylist();
        if (!pl) return [...this.rows];
        const ids = new Set(pl.track_ids);
        return this.rows.filter(t => ids.has(t.id));
      },
      onChange: (live, info) => {
        if (info?.addedBpm) this.rulesOpen = true;
        if (!this.sound.size) this.rulesOpen = false;
        if (live) this._refreshTableOnly();
        else { this.sort = "default"; this.render(0); }
      },
    });
    this.coverSize = 160;
    this.loadId = 0;
    try {
      const layout = JSON.parse(localStorage.getItem("encore.library.layout"));
      this.coverMode = layout?.covers === true;
      this.compact = layout?.compact === true;
      if (layout?.size >= 100 && layout.size <= 240) this.coverSize = Number(layout.size);
    } catch {}
    // The virtual window contains several screens. Decode only near the viewport.
    const pitchObserver = new IntersectionObserver(entries => {
      for (const { target, isIntersecting } of entries) {
        if (!isIntersecting || !target.isConnected) continue;
        pitchObserver.unobserve(target);
        drawPitchLine(target, this.pitchLines);
      }
    }, { root: this.root.closest(".app-main"), rootMargin: "120px 0px" });
    this.viewport = new LibraryViewport(this.root, (el, start, end) => {
      pitchObserver.disconnect();
      el.innerHTML = this._renderRowsHtml(this._filtered.slice(start, end), start);
      this._bindTableEvents(el);
      for (const svg of el.querySelectorAll("[data-pitch]")) pitchObserver.observe(svg);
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
    this.favSet = new Set();
    this.playlists = [];
    this.playlistFilter = "";
    this.rows = [];
    this.langs = [];
    this.quadCounts = {};
    this._hasMoodAxes = false;

    this._drag = null;
    this._canvasBox = null;
    this._canvas = null;
    this._popEl = this._ensurePopEl();
    this._jumpTipEl = this._ensureJumpTipEl();
    this._activeHoverId = null;
    this._onWindowMouseUp = () => this._finishDrag();
    this._compassResize = new ResizeObserver(() => this._drawCompass());
    this._onWindowScroll = () => { this._hidePopover(); this._hideJumpTip(); };
    this._onDocPointerDown = (ev) => {
      if (!this.rulesOpen || !this.root.classList.contains("active")) return;
      if (document.querySelector("dialog[open]")) return;
      if (ev.target.closest(".lib-filter-dock")) return;
      this._setRulesOpen(false);
    };
    this._onDocKeyDown = (ev) => {
      if (ev.key !== "Escape" || !this.rulesOpen || !this.root.classList.contains("active")) return;
      if (document.querySelector("dialog[open]")) return;
      this._setRulesOpen(false);
    };

    this._prepareRows();
    this._syncFavListener();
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
    window.addEventListener("mouseup", this._onWindowMouseUp);
    window.addEventListener("scroll", this._onWindowScroll, { passive: true, capture: true });
    document.addEventListener("pointerdown", this._onDocPointerDown);
    document.addEventListener("keydown", this._onDocKeyDown);
  }

  _prepareRows() {
    this.pitchLines = new Map();
    const spectra = new Set(this.meta.spectrum_ids || []);
    const langSet = new Set();
    const qCounts = Object.fromEntries(QUAD_META.map((q) => [q.key, 0]));
    let anyAxes = false;

    this.rows = this.galaxy.points.map((p) => {
      if (p.lang) langSet.add(p.lang);
      const c = this.clusterMap.get(p.c);
      const analyzed = p.has_tags !== false;
      const axes5 = analyzed && Array.isArray(p.mood_axes) && p.mood_axes.length === 5 ? p.mood_axes : null;
      if (axes5) anyAxes = true;
      const eVal = Number.isFinite(Number(p.energy)) ? Number(p.energy) : ENG_ANCHOR;
      const v6 = axes5 ? [...axes5.map((x) => Number(x)), eVal] : [Number(p.valence || VAL_ANCHOR), 2.5, 2.5, 2.5, 2.5, eVal];

      const zv = v6[0] - VAL_ANCHOR;
      const ze = v6[5] - ENG_ANCHOR;
      const quad =
        Math.abs(zv) < DEAD_ZONE && Math.abs(ze) < DEAD_ZONE
          ? "平和"
          : zv >= 0
            ? ze >= 0
              ? "热烈"
              : "惬意"
            : ze >= 0
              ? "激荡"
              : "忧郁";
      if (analyzed) qCounts[quad] = (qCounts[quad] || 0) + 1;

      const sec = [1, 2, 3, 4]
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
      return {
        ...p,
        spectrumUrl: spectra.has(p.id) ? `/api/spectrum/${Number(p.id)}` : "",
        v6,
        quad: analyzed ? quad : "",
        sec: analyzed ? sec : [],
        moodTags,
        moodSearchText: !analyzed ? "" : `${quad} ${sec.map((s) => s.w).join(" ")} ${moodTags.map((t) => t.name).join(" ")}`.toLowerCase(),
        cluster_name: c?.name || "",
        cluster_color: c?.color || "#7c7c86",
        cover_url: `/api/cover/${p.id}`,
        audio_url: `/api/audio/${p.id}`,
      };
    });

    this.langs = [...langSet].sort();
    this.quadCounts = qCounts;
    this._hasMoodAxes = anyAxes;
    if (!anyAxes) {
      this.quadFilter = "";
      this.spiceFilter.clear();
      this.brushRect = null;
      if (["energy", "valence"].includes(this.sort)) this.sort = "default";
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

  _syncFavListener() {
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

  async ensureLoaded(restore = 0) {
    const request = ++this.loadId;
    const existing = this.root.querySelector("#lib-table-body");
    const [favRes, plRes] = await Promise.all([
      api("/api/user/favorites").catch(() => null),
      api("/api/playlists").catch(() => null),
    ]);
    if (request !== this.loadId || !this.root.classList.contains("active")) return;
    if (Array.isArray(favRes?.items)) {
      this.favSet = new Set(favRes.items.filter((x) => x.user?.favorite).map((x) => x.id));
    }
    if (plRes) {
      this.playlists = Array.isArray(plRes?.items) ? plRes.items : [];
      if (this.playlistFilter && !this.playlists.some((p) => String(p.id) === String(this.playlistFilter))) {
        this.playlistFilter = "";
      }
    }
    if (existing === this.root.querySelector("#lib-table-body")) this.render(restore);
  }

  openWithPlaylist(pl) {
    if (!pl) return;
    if (!this.playlists.some((p) => p.id === pl.id)) {
      this.playlists = [pl, ...this.playlists];
    }
    this.filterMode = "all";
    this.playlistFilter = String(pl.id);
    this.root.closest(".app-main").scrollTop = 0;
    this.render();
  }

  clearPlaylistFilter() {
    this.playlistFilter = "";
    this.render();
  }

  _activePlaylist() {
    if (!this.playlistFilter) return null;
    return this.playlists.find((p) => String(p.id) === String(this.playlistFilter)) || null;
  }

  _matchesMood(r) {
    if (r.has_tags === false && (this.quadFilter || this.spiceFilter.size || this.brushRect)) return false;
    if (this.quadFilter && r.quad !== this.quadFilter) return false;
    for (const k of this.spiceFilter) {
      const [dStr, sStr] = k.split(":");
      const d = Number(dStr);
      const s = Number(sStr);
      if ((r.v6[d] - MOOD_DIMS[d].anchor) * s < MOD_THRESH) return false;
    }
    if (this.brushRect) {
      const { v0, v1, e0, e1 } = this.brushRect;
      if (r.v6[0] < v0 || r.v6[0] > v1 || r.v6[5] < e0 || r.v6[5] > e1) return false;
    }
    return true;
  }

  _filteredRows() {
    const q = this.search.trim().toLowerCase();
    let list = this.rows;

    if (this.filterMode === "fav") {
      list = list.filter((r) => this.favSet.has(r.id));
    } else if (this.filterMode.startsWith("cluster:")) {
      const cid = Number(this.filterMode.split(":")[1]);
      list = list.filter((r) => r.c === cid);
    }

    if (this.playlistFilter) {
      const pl = this.playlists.find((p) => String(p.id) === String(this.playlistFilter));
      if (pl && Array.isArray(pl.track_ids)) {
        const idSet = new Set(pl.track_ids);
        list = list.filter((r) => idSet.has(r.id));
      }
    }

    if (this.langFilter) {
      list = list.filter((r) => r.lang === this.langFilter);
    }

    if (this.quadFilter || this.spiceFilter.size > 0 || this.brushRect) {
      list = list.filter((r) => this._matchesMood(r));
    }

    if (q) {
      const tokens = q.split(/\s+/).filter(Boolean);
      list = list.filter((r) => {
        const hay = `${r.title} ${r.artist} ${r.album || ""} ${r.cluster_name} ${r.moodSearchText} ${r.lang} ${r.era}`.toLowerCase();
        return tokens.every((t) => hay.includes(t));
      });
    }

    list = this.sound.filter(list, this.sort);
    if (this.sort === "title") {
      list = [...list].sort((a, b) => compareIndexedText(a.title, b.title));
    } else if (this.sort === "artist") {
      list = [...list].sort((a, b) => compareIndexedText(a.artist, b.artist) || compareIndexedText(a.title, b.title));
    } else if (this.sort === "album") {
      list = [...list].sort((a, b) => compareIndexedText(a.album, b.album));
    } else if (this.sort === "duration_asc" || this.sort === "duration_desc") {
      const sign = this.sort === "duration_asc" ? 1 : -1;
      list = [...list].sort((a, b) => {
        if (!(a.duration_sec > 0) || !(b.duration_sec > 0)) return Number(b.duration_sec > 0) - Number(a.duration_sec > 0);
        return sign * (a.duration_sec - b.duration_sec);
      });
    } else if (this.sort === "bpm_desc") {
      list = [...list].sort((a, b) => (b.bpm || 0) - (a.bpm || 0));
    } else if (this.sort === "bpm_asc") {
      list = [...list].sort((a, b) => (a.bpm || 999) - (b.bpm || 999));
    } else if (this.sort === "energy") {
      list = [...list].sort((a, b) => b.v6[5] - a.v6[5]);
    } else if (this.sort === "valence") {
      list = [...list].sort((a, b) => b.v6[0] - a.v6[0]);
    }

    return list;
  }

  _getJumpIndex(filtered) {
    if (!filtered.length) return { label: "定位", entries: [] };

    const entries = [];
    const seen = new Set();
    const addFirst = (key, label, index, title) => {
      if (seen.has(key)) return;
      seen.add(key);
      entries.push({ key, label, index, title });
    };

    if (["title", "artist", "album"].includes(this.sort)) {
      const field = this.sort;
      const label = { title: "歌名", artist: "艺人", album: "专辑" }[field];
      filtered.forEach((track, index) => {
        const key = firstIndexLetter(track[field]);
        addFirst(key, key, index, `${label} ${key} · ${track[field] || "未命名"}`);
      });
      return { label, entries };
    }

    if (this.sort.startsWith("duration_")) {
      filtered.forEach((track, index) => {
        const key = durationGroup(track.duration_sec);
        addFirst(key, key, index, `时长 ${key} · ${track.title}`);
      });
      return { label: "时长", entries };
    }

    if (this.sort === "bpm_asc" || this.sort === "bpm_desc") {
      const label = "速度";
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
      const axis = this.sort === "energy" ? 5 : 0;
      const label = this.sort === "energy" ? "能量" : "明朗";
      const bucketLabels = ["0", "1", "2", "3", "4+"];
      filtered.forEach((track, index) => {
        const raw = Number(track.v6?.[axis]);
        const key = Number.isFinite(raw) ? String(Math.max(0, Math.min(4, Math.floor(raw)))) : "—";
        addFirst(key, bucketLabels[Number(key)] || key, index, `${label} ${key} · ${track.title}`);
      });
      return { label, entries };
    }

    const sectionSize = Math.max(20, Math.ceil(filtered.length / 24));
    for (let index = 0, section = 1; index < filtered.length; index += sectionSize, section += 1) {
      const end = Math.min(filtered.length, index + sectionSize);
      const key = String(section).padStart(2, "0");
      addFirst(key, String(index + 1), index, `当前顺序 · 第 ${index + 1}–${end} 首`);
    }
    return { label: "顺序", entries };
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
    if (this.brushRect) parts.push("框选区域");
    for (const k of this.spiceFilter) {
      const [dStr, sStr] = k.split(":");
      const dim = MOOD_DIMS[Number(dStr)];
      parts.push(Number(sStr) > 0 ? dim.r : dim.l);
    }
    return parts;
  }

  _countLabel(filtered, activePl) {
    const fullLength = activePl?.matched_count ?? this.rows.length;
    const count = filtered.length.toLocaleString("zh-CN");
    return filtered.length < fullLength
      ? `${count} / ${fullLength.toLocaleString("zh-CN")} 首` : `${count} 首`;
  }

  _renderSummary(filtered) {
    const duration = listeningTime(filtered);
    return `<strong class="lib-count">${this._countLabel(filtered, this._activePlaylist())}</strong>
      ${duration ? `<span class="lib-total-time">${duration}</span>` : ""}`;
  }

  _renderShelf(filtered) {
    this.sleeves = librarySleeves(filtered);
    if (!this.sleeves.length) return "";
    const slots = this.sleeves.map(({ track, index }, i) => `
      <button type="button" data-sleeve-id="${track.id}" data-slot="${i}" style="--position:${i / Math.max(1, this.sleeves.length - 1)}" tabindex="-1"
        aria-label="跳到第 ${index + 1} 首，${esc(track.title)} · ${esc(track.artist)}">
        <span class="lib-jacket"><img src="${esc(track.cover_url)}" alt="" decoding="async" draggable="false"></span>
      </button>`).join("");
    return `<div class="lib-stack" style="--intervals:${this.sleeves.length - 1}">${slots}</div>
      <div class="lib-caption">
        <button type="button" data-shelf-step="-1" aria-label="上一张封面"><svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6"><path d="m12 5-5 5 5 5"/></svg></button>
        <button type="button" class="lib-shelf-link" title="跳到列表中这首歌的位置">
          <strong class="lib-shelf-title"></strong><span class="lib-shelf-sep" aria-hidden="true">·</span><span class="lib-shelf-artist"></span>
        </button>
        <button type="button" data-shelf-step="1" aria-label="下一张封面"><svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6"><path d="m8 5 5 5-5 5"/></svg></button>
      </div>`;
  }

  _initShelf() {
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
    const { track, index: row } = this.sleeves[index];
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
    link.setAttribute("aria-label", `跳到《${track.title}》 · ${track.artist}`);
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
            <div style="font-size:15px;font-weight:550;color:var(--text);margin-bottom:8px;">还没有导入歌曲</div>
            <div class="dim" style="font-size:13px;max-width:480px;margin:0 auto 16px;line-height:1.6;">
              在「设置」选择本机音乐目录，再到「曲库管理」扫描。无需密钥即可播放和收藏。
            </div>
            <div style="display:flex;gap:10px;justify-content:center;flex-wrap:wrap;">
              <button class="btn ghost sm" id="lib-empty-settings" type="button">打开设置</button>
              <button class="btn primary sm" id="lib-empty-manage" type="button">去曲库管理</button>
            </div>
          </div>
        `;
      }
      return `<div class="lib-empty">没有找到符合条件的歌曲${this.filterMode === "fav" ? "，先点开一首歌收藏吧" : ""}</div>`;
    }
    return visible.map((t, idx) => {
      const isFav = this.favSet.has(t.id);
      const isCur = curId === t.id;
      const state = [isCur && "is-current", isPlaying && isCur && "is-playing",
        this.inspectedId === t.id && "is-inspected"].filter(Boolean).join(" ");
      const title = esc(t.title);
      const artist = esc(t.artist);
      const album = esc(t.album);
      const time = t.duration_sec > 0 ? fmtTime(t.duration_sec) : "—";
      const art = `<button type="button" class="${this.coverMode ? "lib-tile-art" : "lib-cover"}" data-play-id="${t.id}" aria-label="播放或暂停《${title}》">
        <img src="${esc(t.cover_url)}" alt="" loading="lazy" decoding="async" />
        <span class="lib-play-ov"><svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor" aria-hidden="true">
          <path d="M7 4v16l13-8z"/><path d="M6 5h4v14H6zM14 5h4v14h-4z"/>
        </svg></span></button>`;
      const fav = `<button type="button" data-no-preview class="${this.coverMode ? "lib-tile-fav" : "lib-icon-act"} ${isFav ? "fav-on" : ""}" data-fav-id="${t.id}" aria-pressed="${isFav}" title="${isFav ? "取消收藏" : "收藏"}">
        <svg viewBox="0 0 24 24" width="16" height="16" fill="${isFav ? "currentColor" : "none"}" stroke="currentColor" stroke-width="1.75"><path d="M12 21s-7-4.5-9.2-9C1.3 8.5 3.4 5 7 5c2.1 0 3.7 1.1 5 2.7C13.3 6.1 14.9 5 17 5c3.6 0 5.7 3.5 4.2 7-2.2 4.5-9.2 9-9.2 9Z"/></svg>
      </button>`;
      const name = `<button type="button" class="inline-link lib-song-title" title="${title}" aria-label="查看《${title}》的档案">${title}</button>`;
      const by = `<button type="button" class="inline-link" data-artist-link="${artist}" title="${artist}">${artist}</button>`;
      if (this.coverMode) {
        const qColor = QUAD_COLOR[t.quad] || "#7c7c86";
        const tileMeta = this.sound.size
          ? `<div class="sf-evidence">${this.sound.summary(t)}</div>`
          : t.has_tags === false
            ? `<span class="lib-tile-tag dim">${t.has_embedding ? "已有向量" : "未打标"}</span>`
            : `<span class="lib-tile-tag" title="${esc(t.quad)}${t.cluster_name ? ` · ${esc(t.cluster_name)}` : ""}">
                <span class="lib-fam-dot" style="background:${esc(t.cluster_color)}"></span>
                <span class="lib-tile-q" style="color:${qColor}">${esc(t.quad)}</span>
                ${t.cluster_name ? `<span class="lib-tile-fam">${esc(t.cluster_name)}</span>` : ""}
              </span>`;
        return `<article class="lib-tile ${state}" data-track-id="${t.id}" data-preview-id="${t.id}">
          ${art}${fav}${this.selection.button(t)}
          ${name}<div class="lib-song-artist">${by}<span class="mono">${time}</span></div>
          <div class="lib-tile-meta">${tileMeta}</div>
        </article>`;
      }
      const qColor = QUAD_COLOR[t.quad] || "#7c7c86";
      const secText = t.sec.length ? t.sec.map(s => esc(s.w)).join(" · ") : "均衡";
      const detail = t.quad || t.spectrumUrl ? `data-mood-id="${t.id}" tabindex="0"` : "";
      const activeSoundCluster = this.sound.entries.find(e => e.type === "cluster")?.cluster_id;
      const isActiveCluster = this.filterMode === `cluster:${t.c}` || activeSoundCluster === t.c;
      return `<div class="lib-row ${state}" data-track-id="${t.id}" data-preview-id="${t.id}" style="--q:${qColor}">
        ${this._pitchLine(t)}
        <div class="col-idx mono tnum" data-play-id="${t.id}" title="播放或暂停">
          <span class="lib-idx-num">${String(offset + idx + 1).padStart(2, "0")}</span>
          <span class="lib-idx-play" aria-hidden="true"><svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor"><path d="M8 5v14l11-7z"/></svg></span>
          <span class="lib-idx-eq" aria-hidden="true"><i></i><i></i><i></i></span>
        </div>
        <div class="col-song">
          ${art}
          <div class="lib-song-meta">
            ${name}
            <div class="lib-song-artist">${by}${t.lang ? `<span>${esc(t.lang)}</span>` : ""}</div>
          </div>
        </div>
        <div class="col-album">
          ${t.album ? `<button class="inline-link lib-album-link" title="${album}" data-album-name="${album}" data-album-artist="${artist}">${album}</button>` : "—"}
        </div>
        <div class="col-mood">
          <div class="lib-mood-cell" ${detail} data-no-preview
            ${t.spectrumUrl ? `data-duration="${Number(t.duration_sec) || 0}" aria-description="相对音高走势，左右移动指针查看时间"` : ""}>
            ${t.has_tags === false
              ? `<span class="lib-ms lib-unrated">${t.has_embedding ? "已有向量" : "未打标"}</span>`
              : `<span class="lib-mq">${t.quad}</span><span class="lib-ms">${secText}</span>`}
          </div>
        </div>
        <div class="col-family">
          ${this.sound.size ? `<div class="sf-evidence">${this.sound.summary(t)}</div>` : `<button type="button" class="lib-family-tag ${isActiveCluster ? "is-active" : ""}" data-cluster-id="${t.c}" data-no-preview title="${isActiveCluster ? `取消筛选「${esc(t.cluster_name)}」` : `筛选声音家族「${esc(t.cluster_name)}」`}">
            <span class="lib-fam-dot" style="background:${esc(t.cluster_color)}"></span>
            <span class="lib-fam-name">${esc(t.cluster_name)}</span>
          </button>`}
        </div>
        <div class="col-time mono tnum">${time}</div>
        <div class="col-actions" data-no-preview>
          <button type="button" class="lib-text-act" data-roam-id="${t.id}" aria-label="从《${title}》漫游" title="从这首漫游">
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
      const hint = next === "default" ? "恢复默认排序" : `按${label}${numeric ? desc ? "升序" : "降序" : " A–Z 排序"}`;
      return `<button type="button" data-lib-sort="${next}" aria-pressed="${sorted}" title="${hint}">${label}<span class="lib-sort-ind${sorted ? " is-sorted" : ""}" aria-hidden="true">${sorted ? (desc ? "↓" : "↑") : "⇅"}</span></button>`;
    };
    return `<div class="col-idx mono">#</div>
      <div class="col-song">${sorter("title", "歌曲")}<span>/</span>${sorter("artist", "艺人")}</div>
      <div class="col-album">${sorter("album", "专辑")}</div>
      <div class="col-mood">情绪</div>
      <div class="col-family">${this.sound.size ? "匹配依据" : "声音家族"}</div>
      <div class="col-time">${sorter("duration", "时长", true)}</div>
      <div class="col-actions"></div>`;
  }

  _setRulesOpen(open) {
    this.rulesOpen = Boolean(open && this.sound.size);
    const toggle = this.root.querySelector("#lib-rules-toggle");
    const panel = this.root.querySelector("#lib-rule-panel");
    if (toggle) toggle.setAttribute("aria-expanded", String(this.rulesOpen));
    if (panel) panel.hidden = !this.rulesOpen;
  }

  _renderActiveFiltersBar(activePl) {
    const chips = [];
    if (this.quadFilter) {
      const qCol = QUAD_COLOR[this.quadFilter] || "var(--accent)";
      chips.push(`<span class="lib-filter-chip"><i class="lib-chip-dot" style="background:${qCol}"></i><span>情绪：${esc(this.quadFilter)}</span><button type="button" data-clear-chip="quad" aria-label="移除情绪筛选">×</button></span>`);
    }
    if (this.brushRect) {
      chips.push(`<span class="lib-filter-chip"><span>情绪框选区域</span><button type="button" data-clear-chip="brush" aria-label="移除框选区域">×</button></span>`);
    }
    for (const k of this.spiceFilter) {
      const [dStr, sStr] = k.split(":");
      const dim = MOOD_DIMS[Number(dStr)];
      const label = Number(sStr) > 0 ? dim.r : dim.l;
      const col = Number(sStr) > 0 ? dim.rc : dim.lc;
      chips.push(`<span class="lib-filter-chip"><i class="lib-chip-dot" style="background:${col}"></i><span>气质：${esc(label)}</span><button type="button" data-clear-chip="spice:${esc(k)}" aria-label="移除气质筛选">×</button></span>`);
    }
    if (this.filterMode.startsWith("cluster:")) {
      const cid = Number(this.filterMode.split(":")[1]);
      const cluster = this.clusterMap.get(cid);
      if (cluster) {
        chips.push(`<span class="lib-filter-chip"><i class="lib-chip-dot" style="background:${esc(cluster.color)}"></i><span>家族：${esc(cluster.name)}</span><button type="button" data-clear-chip="cluster" aria-label="移除声音家族筛选">×</button></span>`);
      }
    }
    if (this.langFilter) {
      chips.push(`<span class="lib-filter-chip"><span>语言：${esc(this.langFilter)}</span><button type="button" data-clear-chip="lang" aria-label="移除语言筛选">×</button></span>`);
    }
    if (activePl) {
      chips.push(`<span class="lib-filter-chip"><span>歌单：${esc(activePl.name)}</span><button type="button" data-clear-chip="playlist" aria-label="移除歌单筛选">×</button></span>`);
    }
    const tunable = this.sound.entries.some(c => ["tag", "score", "bpm", "reference", "embedding"].includes(c.type));
    this.sound.entries.forEach((c, idx) => {
      const isTunable = ["tag", "score", "bpm", "reference", "embedding"].includes(c.type);
      const prefix = c.type === "reference" ? "参考：" : c.type === "cluster" ? "家族：" : c.negate ? "排除 " : "";
      const range = c.type === "score" ? ` ${c.min}–${c.max}分` : c.type === "bpm" ? ` ${c.min}–${c.max} BPM` : "";
      const conf = c.confidence ? ` · ≥${c.confidence}%` : "";
      const dot = c.color ? `<i class="lib-chip-dot" style="background:${esc(c.color)}"></i>` : "";
      const labelHtml = isTunable
        ? `<button type="button" class="lib-chip-edit" data-tune-chip title="点击调整此条件的参数">${dot}<span>${esc(prefix + c.label + range + conf)}</span></button>`
        : `${dot}<span>${esc(prefix + c.label + range + conf)}</span>`;
      chips.push(`<span class="lib-filter-chip">${labelHtml}<button type="button" class="lib-chip-rm" data-clear-chip="sound:${idx}" aria-label="移除${esc(c.label)}">×</button></span>`);
    });
    if (!chips.length) return "";
    return `<div class="lib-active-bar" role="region" aria-label="当前生效筛选">
      ${chips.join("")}
      ${tunable ? `<button type="button" class="lib-tune-btn" id="lib-rules-toggle" aria-expanded="${this.rulesOpen}">${this.rulesOpen ? "收起参数" : "调整参数"}</button>` : ""}
      ${chips.length > 1 ? `<button type="button" class="lib-clear-all-btn" id="lib-clear-all-filters">清除全部</button>` : ""}
    </div>`;
  }

  _mountTracks(restore) {
    this.viewport.mount(this._filtered.length, this.coverMode ? this.coverSize : 0, restore, this.compact);
  }

  _refreshTableOnly() {
    this._hidePopover();
    const filtered = this._filtered = this._filteredRows();
    this.root.querySelector(".lib-sleeve-index").innerHTML = this._renderShelf(filtered);
    this.root.querySelector(".lib-summary").innerHTML = this._renderSummary(filtered);
    this._initShelf();
    const jumpHtml = this._renderJumpButtons(filtered);
    this.root.querySelector("#lib-jump-rail").innerHTML = jumpHtml;
    this.root.querySelector(".lib-table-wrap").classList.toggle("has-jump-index", Boolean(jumpHtml));
    this.root.querySelector("#lib-clear-search").style.display = this.search ? "" : "none";
    this._mountTracks(0);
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
        const first = this.viewport.target?.index ?? this.viewport.first;
        const isScrolled = this.viewport.target || this.viewport.offset > 0;
        this.coverMode = mode === "wall";
        this.compact = mode === "compact";
        this._saveLayout();
        this.render(this.viewport.scroller.scrollTop);
        if (isScrolled) this.viewport.jump(first);
        this.root.querySelector('[data-lib-view="' + mode + '"]').focus({ preventScroll: true });
      };
    });
    const toggle = this.root.querySelector("#lib-filter-toggle");
    toggle.onclick = () => {
      this._setRulesOpen(false);
      this.sound.pickConditions();
    };
    this.root.querySelector("#lib-rules-toggle")?.addEventListener("click", () => {
      this._setRulesOpen(!this.rulesOpen);
      const btn = this.root.querySelector("#lib-rules-toggle");
      if (btn) btn.textContent = this.rulesOpen ? "收起参数" : "调整参数";
    });
    this.root.querySelectorAll("[data-tune-chip]").forEach((btn) => {
      btn.addEventListener("click", () => {
        this._setRulesOpen(!this.rulesOpen);
        const tb = this.root.querySelector("#lib-rules-toggle");
        if (tb) tb.textContent = this.rulesOpen ? "收起参数" : "调整参数";
      });
    });
    this.root.querySelector("#lib-rules-close")?.addEventListener("click", () => {
      this._setRulesOpen(false);
      const tb = this.root.querySelector("#lib-rules-toggle");
      if (tb) tb.textContent = "调整参数";
    });
    this.root.querySelector("#lib-rules-edit")?.addEventListener("click", () => {
      this._setRulesOpen(false);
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
    const activePl = this._activePlaylist();
    const filterCount = this.sound.size + [this.filterMode.startsWith("cluster:"), activePl, this.langFilter].filter(Boolean).length;
    const jumpHtml = this._renderJumpButtons(filtered);

    this.root.innerHTML = `
      <div class="lib-wrap">
        <header class="lib-head">
          <div class="lib-mast">
            ${activePl ? `<button class="inline-link lib-back" id="lib-back-all" type="button">← 全部曲库</button>` : ""}
            <div class="lib-name">
              ${activePl
                ? activePl.cover_url ? `<img class="lib-pl-head-cover" src="${esc(activePl.cover_url)}" alt="" referrerpolicy="no-referrer">` : ""
                : `<i lang="en" aria-hidden="true">Opus</i>`}
              <h1 class="${activePl ? "lib-pl-name" : ""}" title="${esc(activePl?.name || "曲库")}">${esc(activePl?.name || "曲库")}</h1>
            </div>
            <div class="lib-summary tnum" role="status">${this._renderSummary(filtered)}</div>
            <div class="am-page-actions">
            <button class="btn primary sm" id="lib-play-all" type="button">
              <svg viewBox="0 0 24 24" width="13" height="13" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>
              <span>播放全部</span>
            </button>
            <button class="btn sm" id="lib-shuffle-play" type="button">
              <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h2c6 0 7 12 13 12h3m-3-3 3 3-3 3M3 18h2c2 0 3.5-1.5 4.6-3.3M14.5 8.8C16 6.6 17 6 19 6h2m-3-3 3 3-3 3"/></svg>
              <span>随机播放</span>
            </button>
            <button class="btn ghost sm" id="lib-export-m3u" type="button" title="导出当前筛选结果为 M3U8 歌单">
              <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v12m-5-5 5 5 5-5M4 15v5h16v-5"/></svg>
              <span>导出</span>
            </button>
            </div>
          </div>
          <div class="lib-sleeve-index" role="group" aria-label="浏览封套并跳到对应歌曲">${this._renderShelf(filtered)}</div>
        </header>

        <!-- Clean inline filter toolbar -->
        <div class="lib-filter-dock">
          <div class="lib-toolbar">
            <div class="lib-search-box">
              <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>
              <input id="lib-search-input" type="text" aria-label="搜索曲库" aria-keyshortcuts="/" placeholder="歌名、艺人、专辑或情绪…" value="${esc(this.search)}" autocomplete="off" />
              <kbd aria-hidden="true">/</kbd>
              <button class="lib-clear-x" id="lib-clear-search" type="button" title="清空" style="${this.search ? "" : "display:none"}">×</button>
            </div>

            <div class="lib-seg">
              <button class="lib-seg-btn ${this.filterMode === "all" ? "active" : ""}" data-fmode="all" type="button">全部</button>
              <button class="lib-seg-btn ${this.filterMode === "fav" ? "active" : ""}" data-fmode="fav" type="button">收藏 <span class="tnum dim">${this.favSet.size}</span></button>
            </div>

            ${
              this._hasMoodAxes
                ? `<button class="btn sm lib-compass-toggle ${!this.heroCollapsed || pillParts.length ? "is-active" : ""}" id="lib-toggle-hero" aria-expanded="${!this.heroCollapsed}" type="button">
                    <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><polygon points="16 8 14 14 8 16 10 10 16 8"/></svg>
                    <span>情绪罗盘</span>
                    ${pillParts.length ? `<span class="lib-compass-badge tnum">${pillParts.length}</span>` : ""}
                  </button>`
                : ""
            }

            <button type="button" class="btn sm lib-filter-toggle" id="lib-filter-toggle" aria-haspopup="dialog" title="打开条件筛选弹窗">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M3 5h18M6 12h12M10 19h4"/></svg>
              筛选${filterCount ? `<span class="lib-compass-badge tnum">${filterCount}</span>` : ""}
            </button>
            <select class="lib-select lib-sort" id="lib-sort-select" aria-label="排序方式">
              <option value="default" ${this.sort === "default" ? "selected" : ""}>${this.sound.vector ? "相似度由高到低" : this.sound.ranked.length ? "符合度由高到低" : "默认排序"}</option>
              ${this.sound.vector && this.sound.ranked.length ? `<option value="match" ${this.sort === "match" ? "selected" : ""}>符合度由高到低</option>` : ""}
              <option value="title" ${this.sort === "title" ? "selected" : ""}>歌名 A–Z</option>
              <option value="artist" ${this.sort === "artist" ? "selected" : ""}>艺人 A–Z</option>
              <option value="album" ${this.sort === "album" ? "selected" : ""}>专辑 A–Z</option>
              <option value="duration_desc" ${this.sort === "duration_desc" ? "selected" : ""}>时长由长到短</option>
              <option value="duration_asc" ${this.sort === "duration_asc" ? "selected" : ""}>时长由短到长</option>
              <option value="energy" ${this._hasMoodAxes ? "" : "disabled"} ${this.sort === "energy" ? "selected" : ""}>能量由高到低</option>
              <option value="valence" ${this._hasMoodAxes ? "" : "disabled"} ${this.sort === "valence" ? "selected" : ""}>明朗由高到低</option>
              <option value="bpm_desc" ${this.sort === "bpm_desc" ? "selected" : ""}>速度由快到慢</option>
              <option value="bpm_asc" ${this.sort === "bpm_asc" ? "selected" : ""}>速度由慢到快</option>
            </select>
            <div class="lib-layout">
              <button type="button" data-lib-view="list" aria-pressed="${!this.coverMode && !this.compact}" title="标准列表" aria-label="标准列表">
                <svg width="17" height="17" viewBox="0 0 18 18" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M2 4h2m2 0h10M2 9h2m2 0h10M2 14h2m2 0h10"/></svg>
              </button>
              <button type="button" data-lib-view="compact" aria-pressed="${!this.coverMode && this.compact}" title="紧凑列表" aria-label="紧凑列表">
                <svg width="17" height="17" viewBox="0 0 18 18" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M2 3h14M2 7h14M2 11h14M2 15h14"/></svg>
              </button>
              <button type="button" data-lib-view="wall" aria-pressed="${this.coverMode}" title="封面墙" aria-label="封面墙">
                <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor"><path d="M1 1h6v6H1zM9 1h6v6H9zM1 9h6v6H1zM9 9h6v6H9z"/></svg>
              </button>
              ${this.coverMode ? `<input type="range" min="100" max="240" step="10" value="${this.coverSize}" id="lib-cover-size" aria-label="封面大小" title="封面大小">` : ""}
            </div>
          </div>
          ${this._renderActiveFiltersBar(activePl)}
          ${
            this.sound.size
              ? `<div id="lib-rule-panel" class="lib-filter-popover" ${this.rulesOpen ? "" : "hidden"}>
                  <div class="lib-filter-pop-head">
                    <strong>调整已选条件参数</strong>
                    <div class="lib-filter-pop-acts">
                      <button type="button" class="btn ghost sm" id="lib-rules-edit">增删条件…</button>
                      <button type="button" class="btn sm" id="lib-rules-close">完成</button>
                    </div>
                  </div>
                  <div class="sf-controls" id="lib-sound"></div>
                </div>`
              : ""
          }
        </div>

        ${
          this._hasMoodAxes && !this.heroCollapsed
            ? `
          <section class="mood-hero">
            <div class="mood-hero-left">
              <div class="mood-quads">
                ${QUAD_META.map(
                  (q) => `
                  <button class="mood-qc ${this.quadFilter === q.key ? "on" : ""}" data-quad="${q.key}" style="--q:${q.color}" aria-pressed="${this.quadFilter === q.key}" type="button">
                    <div class="mood-qn">
                      <span class="mood-q-title"><i class="mood-q-dot"></i>${q.key}</span>
                      <span class="mood-qk tnum">${this.quadCounts[q.key] || 0}</span>
                    </div>
                    <div class="mood-qd">${q.desc}</div>
                  </button>`
                ).join("")}
              </div>
              <div class="mood-spice">
                <span class="mood-spice-lbl">气质微调</span>
                ${SPICE_DEFS.map(([d, s]) => {
                  const k = `${d}:${s}`;
                  const dim = MOOD_DIMS[d];
                  const col = s > 0 ? dim.rc : dim.lc;
                  return `<button class="mood-sp ${this.spiceFilter.has(k) ? "on" : ""}" data-spice="${k}" aria-pressed="${this.spiceFilter.has(k)}" style="--sc:${col}" type="button">${s > 0 ? dim.r : dim.l}</button>`;
                }).join("")}
              </div>
            </div>
            <div class="mood-compass" id="lib-compass" title="拖动框选想听的情绪区间 · 共 ${this.rows.length} 首">
              <canvas id="lib-compass-cv"></canvas>
              <span class="mood-ax t">高能</span>
              <span class="mood-ax b">低能</span>
              <span class="mood-ax l">低沉</span>
              <span class="mood-ax r">明朗</span>
              <div class="mood-dot-tip" id="lib-dot-tip"></div>
            </div>
          </section>
          `
            : ""
        }

        <div class="lib-table-wrap ${this.coverMode ? "is-wall" : this.compact ? "is-compact" : ""} ${jumpHtml ? "has-jump-index" : ""}">
          <div class="lib-table-content">
            <div class="lib-table-head">${this._renderColumns()}</div>

            <!-- Track Rows -->
            <div class="lib-table-body" id="lib-table-body"><div class="lib-window"></div></div>
          </div>

          <nav class="lib-jump-rail" id="lib-jump-rail" aria-label="按当前排序快速定位">${jumpHtml}</nav>
        </div>
      </div>
    `;

    this._popEl = this._ensurePopEl();
    this._compassResize.disconnect();
    this._canvasBox = this.root.querySelector("#lib-compass");
    this._canvas = this.root.querySelector("#lib-compass-cv");
    const soundHost = this.root.querySelector("#lib-sound");
    if (soundHost) this.sound.mount(soundHost, { rulesOnly: true });
    this._bindEvents(filtered);
    this._mountTracks(restore);
    if (this._canvas && this._canvasBox) {
      this._bindCompassEvents();
      this._compassResize.observe(this._canvasBox);
    }
  }

  _toPx(val, eng, W, H) {
    const x = COMP_PAD + ((val - COMP_X_MIN) / (COMP_X_MAX - COMP_X_MIN)) * (W - COMP_PAD * 2);
    const y = COMP_PAD + ((COMP_Y_MAX - eng) / (COMP_Y_MAX - COMP_Y_MIN)) * (H - COMP_PAD * 2);
    return [x, y];
  }

  _fromPx(x, y, W, H) {
    const val = COMP_X_MIN + ((x - COMP_PAD) / (W - COMP_PAD * 2)) * (COMP_X_MAX - COMP_X_MIN);
    const eng = COMP_Y_MAX - ((y - COMP_PAD) / (H - COMP_PAD * 2)) * (COMP_Y_MAX - COMP_Y_MIN);
    return [val, eng];
  }

  _drawCompass() {
    if (!this._canvas || !this._canvasBox) return;
    if (!this.root.classList.contains("active")) return;
    const dpr = window.devicePixelRatio || 1;
    const W = this._canvasBox.clientWidth;
    const H = this._canvasBox.clientHeight;
    if (W <= 0 || H <= 0) return;

    this._canvas.width = Math.round(W * dpr);
    this._canvas.height = Math.round(H * dpr);
    const ctx = this._canvas.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);

    const ct = getCanvasTheme();
    const [cx, cy] = this._toPx(VAL_ANCHOR, ENG_ANCHOR, W, H);
    ctx.strokeStyle = ct.gridStrong;
    ctx.lineWidth = 1;
    ctx.setLineDash([4, 4]);
    ctx.beginPath();
    ctx.moveTo(COMP_PAD / 2, cy);
    ctx.lineTo(W - COMP_PAD / 2, cy);
    ctx.moveTo(cx, COMP_PAD / 2);
    ctx.lineTo(cx, H - COMP_PAD / 2);
    ctx.stroke();
    ctx.setLineDash([]);

    ctx.font = '500 11px "HarmonyOS Sans SC","PingFang SC","Microsoft YaHei UI",system-ui,sans-serif';
    ctx.fillStyle = hexA(adaptPigment(QUAD_COLOR["激荡"], ct.dark), ct.dark ? 0.56 : 0.65);
    ctx.textAlign = "left";
    ctx.fillText("激荡", 10, 18);
    ctx.fillStyle = hexA(adaptPigment(QUAD_COLOR["热烈"], ct.dark), ct.dark ? 0.56 : 0.65);
    ctx.textAlign = "right";
    ctx.fillText("热烈", W - 10, 18);
    ctx.fillStyle = hexA(adaptPigment(QUAD_COLOR["忧郁"], ct.dark), ct.dark ? 0.56 : 0.65);
    ctx.textAlign = "left";
    ctx.fillText("忧郁", 10, H - 8);
    ctx.fillStyle = hexA(adaptPigment(QUAD_COLOR["惬意"], ct.dark), ct.dark ? 0.56 : 0.65);
    ctx.textAlign = "right";
    ctx.fillText("惬意", W - 10, H - 8);

    const R = this._drag || this.brushRect;
    const anyFilter = Boolean(this.quadFilter || this.spiceFilter.size > 0 || R);

    if (R) {
      const [x0, y0] = this._toPx(R.v0, R.e1, W, H);
      const [x1, y1] = this._toPx(R.v1, R.e0, W, H);
      ctx.fillStyle = ct.accentSoft;
      ctx.strokeStyle = ct.accent;
      ctx.lineWidth = 1.2;
      ctx.fillRect(x0, y0, x1 - x0, y1 - y0);
      ctx.strokeRect(x0, y0, x1 - x0, y1 - y0);
    }

    const matched = [];
    for (const r of this.rows) {
      if (r.has_tags === false) continue;
      let ok = true;
      if (this._drag) {
        if (r.v6[0] < this._drag.v0 || r.v6[0] > this._drag.v1 || r.v6[5] < this._drag.e0 || r.v6[5] > this._drag.e1) ok = false;
        for (const k of this.spiceFilter) {
          const [dStr, sStr] = k.split(":");
          const d = Number(dStr);
          if ((r.v6[d] - MOOD_DIMS[d].anchor) * Number(sStr) < MOD_THRESH) ok = false;
        }
      } else {
        ok = this._matchesMood(r);
      }

      const [x, y] = this._toPx(r.v6[0], r.v6[5], W, H);
      if (ok && anyFilter) {
        matched.push([x, y, r]);
      } else {
        const dotCol = adaptPigment(QUAD_COLOR[r.quad] || "#7c7c86", ct.dark);
        ctx.fillStyle = hexA(dotCol, anyFilter ? 0.14 : (ct.dark ? 0.44 : 0.50));
        ctx.beginPath();
        ctx.arc(x, y, anyFilter ? 1.5 : 1.8, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    for (const [x, y, r] of matched) {
      const dotCol = adaptPigment(QUAD_COLOR[r.quad] || "#7c7c86", ct.dark);
      ctx.fillStyle = hexA(dotCol, 0.92);
      ctx.beginPath();
      ctx.arc(x, y, 2.35, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  _bindCompassEvents() {
    const box = this._canvasBox;
    const cv = this._canvas;
    const dtip = box.querySelector("#lib-dot-tip");

    cv.addEventListener("mousedown", (ev) => {
      const b = cv.getBoundingClientRect();
      const [v, e] = this._fromPx(ev.clientX - b.left, ev.clientY - b.top, b.width, b.height);
      this._drag = { vStart: v, eStart: e, v0: v, v1: v, e0: e, e1: e, moved: false };
      if (dtip) dtip.style.display = "none";
    });

    cv.addEventListener("mousemove", (ev) => {
      const b = cv.getBoundingClientRect();
      const x = ev.clientX - b.left;
      const y = ev.clientY - b.top;
      if (this._drag) {
        const [v, e] = this._fromPx(x, y, b.width, b.height);
        this._drag.v0 = Math.min(this._drag.vStart, v);
        this._drag.v1 = Math.max(this._drag.vStart, v);
        this._drag.e0 = Math.min(this._drag.eStart, e);
        this._drag.e1 = Math.max(this._drag.eStart, e);
        if (this._drag.v1 - this._drag.v0 > 0.08 || this._drag.e1 - this._drag.e0 > 0.08) {
          this._drag.moved = true;
        }
        this._drawCompass();
        return;
      }

      if (!dtip) return;
      let best = null;
      let bestD = 9 * 9;
      for (const r of this.rows) {
      if (r.has_tags === false) continue;
        const [px, py] = this._toPx(r.v6[0], r.v6[5], b.width, b.height);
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
        dtip.style.top = `${Math.max(6, y - 32)}px`;
      } else {
        dtip.style.display = "none";
      }
    });

    cv.addEventListener("mouseleave", () => {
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
      this._drawCompass();
      return;
    }
    this.render();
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

    const barsHtml = !r.quad ? "" : MOOD_ORDER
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
        <div class="lmp-time mono"><span>0:00</span><span>相对音高走势</span><span>${r.duration_sec > 0 ? fmtTime(r.duration_sec) : ""}</span></div>
      </div>` : ""}
      ${barsHtml}
      ${tagsHtml}
      ${r.quad ? '<div class="lmp-foot">中线为参考锚点（明暗等 2.5 · 能量 2.75）</div>' : ""}
    `;

    const line = pop.querySelector("[data-pitch]");
    if (line) drawPitchLine(line, this.pitchLines);
    const rect = el.getBoundingClientRect();
    pop.classList.add("show");
    const pw = pop.offsetWidth || 308;
    const ph = pop.offsetHeight || 220;
    const left = rect.right + pw + 12 < window.innerWidth ? rect.right + 10 : rect.left - pw - 10;
    const top = (rect.top + rect.bottom - ph) / 2;
    pop.style.left = `${Math.max(8, Math.min(left, window.innerWidth - pw - 8))}px`;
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
      this.clearPlaylistFilter();
      this.onPlaylistFilterChange?.("");
    });

    this.root.querySelector("#lib-toggle-hero")?.addEventListener("click", () => {
      this.heroCollapsed = !this.heroCollapsed;
      try {
        localStorage.setItem(HERO_COLLAPSE_KEY, this.heroCollapsed ? "0" : "1");
      } catch {
        // ignore
      }
      this.render(0);
    });

    this.root.querySelectorAll("[data-quad]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const q = btn.dataset.quad;
        this.quadFilter = this.quadFilter === q ? null : q;
        this.brushRect = null;
        this.render();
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
        this.render();
      });
    });

    this.root.querySelectorAll("[data-clear-chip]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const key = btn.dataset.clearChip;
        if (key === "quad") this.quadFilter = null;
        else if (key === "brush") this.brushRect = null;
        else if (key.startsWith("spice:")) this.spiceFilter.delete(key.slice(6));
        else if (key === "cluster") this.filterMode = "all";
        else if (key === "lang") this.langFilter = "";
        else if (key === "playlist") {
          this.playlistFilter = "";
          this.onPlaylistFilterChange?.("");
        } else if (key.startsWith("sound:")) {
          const idx = Number(key.slice(6));
          if (Number.isInteger(idx) && idx >= 0 && idx < this.sound.entries.length) {
            this.sound.entries.splice(idx, 1);
            if (!this.sound.size) {
              this.rulesOpen = false;
              if (this.sort === "match") this.sort = "default";
            }
          }
        }
        this.render(0);
      });
    });

    this.root.querySelector("#lib-clear-all-filters")?.addEventListener("click", () => {
      this.quadFilter = null;
      this.brushRect = null;
      this.spiceFilter.clear();
      this.sound.reset();
      if (this.sort === "match") this.sort = "default";
      if (this.filterMode.startsWith("cluster:")) this.filterMode = "all";
      this.langFilter = "";
      if (this.playlistFilter) {
        this.playlistFilter = "";
        this.onPlaylistFilterChange?.("");
      }
      this.render(0);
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
    searchInput?.addEventListener("input", (event) => {
      if (event.isComposing) return;
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (!searchInput.isConnected) return;
        this.search = searchInput.value;
        this._refreshTableOnly();
      }, 140);
    });
    searchInput?.addEventListener("compositionend", () => {
      clearTimeout(timer);
      this.search = searchInput.value;
      this._refreshTableOnly();
    });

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
      this.sort = ev.target.value;
      this.render(0);
    });

    this.root.querySelector("#lib-export-m3u")?.addEventListener("click", () => {
      const ids = (this._filtered || filtered).map((r) => r.id);
      if (!ids.length) return toast("当前列表为空");
      downloadExport("/api/export/m3u", ids, "encore_library", "m3u8");
    });

    this.root.querySelector("#lib-play-all")?.addEventListener("click", () => {
      const curList = this._filtered || filtered;
      if (!curList.length) return toast("当前列表为空");
      player.play(curList[0], { queue: curList });
      toast(`开始播放当前列表 · 共 ${curList.length} 首`);
    });

    this.root.querySelector("#lib-shuffle-play")?.addEventListener("click", () => {
      const curList = this._filtered || filtered;
      if (!curList.length) return toast("当前列表为空");
      const shuffled = [...curList].sort(() => Math.random() - 0.5);
      player.play(shuffled[0], { queue: shuffled });
      toast(`已随机播放 ${shuffled.length} 首`);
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
    container.querySelector("#lib-empty-settings")?.addEventListener("click", () => this.onOpenSettings?.());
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
        if (this.filterMode === `cluster:${cid}`) {
          this.filterMode = "all";
          this.render(0);
          return;
        }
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
            category: "声音家族",
            color: cluster.color,
          });
        }
      });
    });

    container.querySelectorAll("[data-fav-id]").forEach((el) => {
      el.addEventListener("click", async (ev) => {
        ev.stopPropagation();
        const tid = Number(el.dataset.favId);
        const nextFav = !this.favSet.has(tid);
        try {
          await api(`/api/user/track/${tid}`, {
            method: "POST",
            body: JSON.stringify({ favorite: nextFav }),
          });
          if (nextFav) this.favSet.add(tid);
          else this.favSet.delete(tid);
          el.classList.toggle("fav-on", nextFav);
          el.setAttribute("aria-pressed", nextFav);
          el.title = nextFav ? "取消收藏" : "收藏";
          if (this.filterMode === "fav") this._refreshTableOnly();
          const svg = el.querySelector("svg");
          if (svg) svg.setAttribute("fill", nextFav ? "currentColor" : "none");
          const favNum = this.root.querySelector('[data-fmode="fav"] span');
          if (favNum) favNum.textContent = String(this.favSet.size);
          toast(nextFav ? "已加入收藏" : "已取消收藏");
        } catch (err) {
          toast(`操作失败：${err.message}`);
        }
      });
    });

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
