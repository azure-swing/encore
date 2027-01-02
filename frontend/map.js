import { trText, htmlMsg, onLanguage } from "./i18n.js";
import { landCover, loading, reducedMotion, reveal } from "./motion.js";
import { api, esc, toast } from "./utils.js";
import { player } from "./player.js";
import { CLUSTER_PALETTE, moodQuadrant, QUAD_COLOR as QUAD_PALETTE, QUAD_ORDER } from "./palette.js";
import { getCanvasTheme } from "./theme.js";
import { drawSky, fitArtwork, starGlow } from "./press-art.js";

const ATLAS = {
  ...getCanvasTheme(true),
  bg: "#090b1b", accent: "#ffce82", accentLine: "#fff0bcdd",
  pillBg: "#080d22d9", tipBg: "#11132af5", outOfPl: "#606789",
};
const pigments = new Map();
function starlight(hex) {
  if (!hex || !/^#[0-9a-f]{6}$/i.test(hex)) return ATLAS.accent;
  if (!pigments.has(hex)) {
    const rgb = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16));
    const gain = 188 / Math.max(130, ...rgb);
    pigments.set(hex, "#" + rgb.map(n => Math.round(56 + n * gain).toString(16).padStart(2, "0")).join(""));
  }
  return pigments.get(hex);
}

const SLEEVE_ZOOM = 1.85;
const FULL_SLEEVE_ZOOM = 2.7;
const MAX_COVER_CACHE_3D = 480;

let COLOR_MODES;
onLanguage(() => { COLOR_MODES = [
  ["cluster", trText("map.001"), trText("map.002")],
  ["quad", trText("library.045"), trText("map.003")],
  ["mood", trText("sound-filters.010"), trText("map.004")],
  ["lang", trText("charts.014"), trText("map.005")],
  ["era", trText("charts.015"), trText("map.006")],
  ["bpm_band", trText("library.020"), trText("map.007")],
]; });

let PROJECTION_METHODS;
onLanguage(() => { PROJECTION_METHODS = [
  ["tsne", trText("map.008"), trText("map.009")],
  ["pca", trText("map.010"), trText("map.011")],
  ["isomap", trText("map.012"), trText("map.013")],
  ["mds", trText("map.014"), trText("map.015")],
  ["spectral", trText("map.016"), trText("map.017")],
  ["lle", trText("map.018"), trText("map.019")],
  ["ica", trText("map.020"), trText("map.021")],
]; });

let AXIS_DEFS;
let AXIS_BY_KEY;
onLanguage(() => {
  AXIS_DEFS = [
    { key: "embed", short: trText("map.022"), label: trText("map.023"), get: null },
    { key: "axis_valence", short: trText("map.024"), label: trText("map.025"), low: trText("library.001"), high: trText("library.002"), anchor: 2.5, unit: "", get: (p) => (Array.isArray(p.mood_axes) ? p.mood_axes[0] : p.valence) },
    { key: "energy", short: trText("map.026"), label: trText("map.027"), low: trText("map.028"), high: trText("library.012"), anchor: 2.75, unit: "", get: (p) => p.energy },
    { key: "axis_tension", short: trText("map.029"), label: trText("map.030"), low: trText("library.003"), high: trText("library.004"), anchor: 2.5, unit: "", get: (p) => (Array.isArray(p.mood_axes) ? p.mood_axes[1] : null) },
    { key: "axis_warmth", short: trText("map.031"), label: trText("map.032"), low: trText("library.005"), high: trText("library.006"), anchor: 2.5, unit: "", get: (p) => (Array.isArray(p.mood_axes) ? p.mood_axes[2] : null) },
    { key: "axis_scale", short: trText("map.033"), label: trText("map.034"), low: trText("library.007"), high: trText("library.008"), anchor: 2.5, unit: "", get: (p) => (Array.isArray(p.mood_axes) ? p.mood_axes[3] : null) },
    { key: "axis_tone", short: trText("map.035"), label: trText("map.036"), low: trText("library.009"), high: trText("library.010"), anchor: 2.5, unit: "", get: (p) => (Array.isArray(p.mood_axes) ? p.mood_axes[4] : null) },
    { key: "electronic", short: trText("map.037"), label: trText("map.038"), low: trText("map.039"), high: trText("sound-filters.015"), anchor: 2.5, unit: "", get: (p) => p.electronic },
    { key: "bpm", short: trText("map.040"), label: trText("map.041"), low: trText("map.042"), high: trText("map.043"), anchor: null, unit: "", digits: 0, get: (p) => p.bpm },
    { key: "duration", short: trText("map.044"), label: trText("map.045"), low: trText("map.046"), high: trText("map.047"), anchor: null, unit: "s", digits: 0, get: (p) => p.duration_sec },
  ];
  AXIS_BY_KEY = Object.fromEntries(AXIS_DEFS.map((a) => [a.key, a]));
});

// Palette imported from ./palette.js (single source of truth across views & backend)

let DEFAULT_BPM_BANDS;
onLanguage(() => { DEFAULT_BPM_BANDS = [
  { id: "slow", label: trText("map.048"), color: "#6a96e0" },
  { id: "mid_slow", label: trText("map.049"), color: "#62c5e8" },
  { id: "mid", label: trText("map.050"), color: "#78c99d" },
  { id: "fast", label: trText("map.051"), color: "#e6cf6a" },
  { id: "very_fast", "label": trText("map.052"), color: "#e87b68" },
  { id: "unknown", label: trText("map.053"), color: "#4c5261" },
]; });

const FALLBACK_COLORS = [
  "#62c5e8", "#e89b5c", "#9fd16b", "#d97ee0", "#ec8cb8", "#e6cf6a", "#6a96e0", "#dce1ec",
];

function computeBpmBandId(bpm) {
  if (typeof bpm !== "number" || !Number.isFinite(bpm) || bpm <= 0) return "unknown";
  if (bpm < 90) return "slow";
  if (bpm < 115) return "mid_slow";
  if (bpm < 140) return "mid";
  if (bpm < 170) return "fast";
  return "very_fast";
}

export class MapView {
  constructor(rootEl, { onRoam, onClearPlaylist }) {
    this.onClearPlaylist = onClearPlaylist;
    this.root = rootEl;
    this.onRoam = onRoam;
    this.data = null;
    this.colorMode = "cluster"; // cluster | quad | mood | lang | era | bpm_band
    this.viewMode = "2d"; // 2d | 3d
    this.projection = "tsne"; // tsne | pca | isomap | mds | spectral | lle | ica
    this.projCache = new Map();
    this.projLoading = null;
    this.projectionRequest = 0;
    this.curPos3D = null;
    this.xAxis = "embed";
    this.yAxis = "embed";
    this.filterGroup = null; // string key matching active colorMode, or null
    this.playlistFilter = null; // { id, name, idSet } | null
    this.search = "";
    this.hovered = null;
    this.selected = null;
    this.route = [];
    this.routeHits = [];
    this.sleeves = [];

    // Camera & smooth orientation morph state
    this.camX = 0;
    this.camY = 0;
    this.zoom = 1.0;
    this.dragging = false;
    this.lastX = 0;
    this.lastY = 0;
    this.moved = false;

    // 3D orbit camera & CD cover cache
    this.yaw = 0.42;
    this.pitch = 0.22;
    this.zoom3d = 1.1;
    this.glows = new Map();
    this.fieldCache = null;
    this.pan3dX = 0;
    this.pan3dY = 0;
    this.velYaw = 0;
    this.velPitch = 0;
    this.autoRotate = false;
    this.orbitRafId = null;
    this.coverCache = new Map(); // id -> { crisp, mid, far } | "loading" | "error"
    this.coverQueue = [];
    this.coverQueuedSet = new Set();
    this.coverActiveLoads = 0;
    this.coverRedrawTimer = null;
    this._projected3d = [];

    this.canvas = null;
    this.ctx = null;
    this.minimapCanvas = null;
    this.minimapCtx = null;
    this.nebula = null;
    this.releaseSky = null;
    this._shellObserver = null;
    this._shellAbort = null;
    this.idMap = new Map();
    this.rafId = null;
    this.animToken = 0;
    this.curPos = null;
    this.axisRanges = {};
    this._rangesDataRef = null;

    this._groupsDataRef = null;
    this.colorGroups = {};
    this.ptGroupKey = {};
    this.ptGroupLabel = {};
    this.ptGroupColor = {};
    this._hudHeight = 96;
    this._railWidth = 96;
    this._yRailWidth = 76;
    this._xBarHeight = 52;
  }

  _buildColorGroups() {
    if (!this.data) return;
    const pts = this.data.points;
    const clusters = this.data.clusters;
    this._groupsDataRef = this.data;

    const palettes = this.data.palettes || {};
    const bpmBands = Array.isArray(palettes.bpm_bands) && palettes.bpm_bands.length ? palettes.bpm_bands : DEFAULT_BPM_BANDS;
    const bpmLabelMap = Object.fromEntries(bpmBands.map((b) => [b.id, b.label]));
    const bpmColorMap = Object.fromEntries(bpmBands.map((b) => [b.id, b.color]));
    const bpmOrder = bpmBands.map((b) => b.id);

    const buildCategorical = (mode, keyFn, labelFn, palette, fixedOrder = null, tailKey = null) => {
      const counts = new Map();
      const labelMap = new Map();
      const keys = new Array(pts.length);
      const labels = new Array(pts.length);
      for (let i = 0; i < pts.length; i++) {
        const k = keyFn(pts[i]);
        const lbl = labelFn(pts[i], k);
        keys[i] = k;
        labels[i] = lbl;
        if (!labelMap.has(k) && lbl) labelMap.set(k, lbl);
        counts.set(k, (counts.get(k) || 0) + 1);
      }

      let orderedKeys;
      if (fixedOrder) {
        orderedKeys = fixedOrder.filter((k) => counts.has(k));
        for (const k of counts.keys()) {
          if (!orderedKeys.includes(k)) orderedKeys.push(k);
        }
      } else {
        orderedKeys = [...counts.keys()].sort((a, b) => {
          if (tailKey && a === tailKey) return 1;
          if (tailKey && b === tailKey) return -1;
          return (counts.get(b) || 0) - (counts.get(a) || 0);
        });
      }

      const colorMap = new Map();
      let fbIdx = 0;
      const groups = orderedKeys.map((k) => {
        const col = (palette && palette[k]) || FALLBACK_COLORS[fbIdx++ % FALLBACK_COLORS.length];
        colorMap.set(k, col);
        return { key: k, label: labelMap.get(k) || k, color: col, count: counts.get(k) || 0 };
      });

      this.colorGroups[mode] = groups;
      this.ptGroupKey[mode] = keys;
      this.ptGroupLabel[mode] = labels;
      this.ptGroupColor[mode] = keys.map((k) => colorMap.get(k) || "#7c7c86");
    };

    // 1. Song families (using high-contrast CLUSTER_PALETTE override)
    const cKeys = pts.map(p => p.has_tags || p.has_embedding ? String(p.c) : "local");
    this.colorGroups.cluster = clusters.filter(c => c.sound_count !== 0).map(c => ({
      key: String(c.id),
      label: c.name,
      color: CLUSTER_PALETTE[c.id % CLUSTER_PALETTE.length] || c.color,
      cx: c.cx,
      cy: c.cy,
      cx3: c.cx3,
      cz3: c.cz3,
    }));
    if (cKeys.includes("local")) {
      this.colorGroups.cluster.push({ key: "local", label: trText("map.054"), color: "#929bb0" });
    }
    const familyByKey = new Map(this.colorGroups.cluster.map(g => [g.key, g]));
    this.ptGroupKey.cluster = cKeys;
    this.ptGroupLabel.cluster = cKeys.map(key => familyByKey.get(key)?.label || "");
    this.ptGroupColor.cluster = cKeys.map(key => familyByKey.get(key)?.color || "#929bb0");

    // 2. Mood quadrants (absolute anchors matching Library view)
    buildCategorical("quad", p => moodQuadrant(p) || trText("map.053"), (_p, k) => k, { ...QUAD_PALETTE, [trText("map.053")]: "#9da4ad" }, QUAD_ORDER);

    // 3. Atmosphere tags (stable mood_tag ID)
    buildCategorical(
      "mood",
      (p) => (p.mood_id && p.mood_id.trim()) || (p.has_tags ? "__default__" : "__unknown__"),
      (p) => (p.mood && p.mood.trim()) || (p.has_tags ? trText("map.055") : trText("map.053")),
      palettes.mood || {},
      null,
      "__default__"
    );

    // 4. Language (stable vocal_language option ID)
    buildCategorical(
      "lang",
      (p) => (p.lang_id && p.lang_id.trim()) || "__unknown__",
      (p) => (p.lang && p.lang.trim()) || trText("map.056"),
      palettes.lang || {},
      null,
      "__unknown__"
    );

    // 5. Era feel (stable era_sonic_feel option ID)
    buildCategorical(
      "era",
      (p) => (p.era_id && p.era_id.trim()) || "__unknown__",
      (p) => (p.era && p.era.trim()) || trText("map.056"),
      palettes.era || {},
      palettes.era_order || null,
      "__unknown__"
    );

    // 6. BPM bands (stable band ID)
    buildCategorical(
      "bpm_band",
      (p) => computeBpmBandId(p.bpm),
      (_p, k) => bpmLabelMap[k] || trText("map.053"),
      bpmColorMap,
      bpmOrder,
      "unknown"
    );
  }

  _isEmbedView() {
    return this.xAxis === "embed" && this.yAxis === "embed";
  }

  _buildAxisRanges() {
    if (!this.data) return;
    const pts = this.data.points;
    this._rangesDataRef = this.data;
    this.fieldCache = null;
    this.indexById = new Map(pts.map((p, i) => [p.id, i]));
    this.incoming = new Uint32Array(pts.length);
    for (const p of pts) {
      for (const neighbor of p.nn || []) {
        const i = this.indexById.get(neighbor);
        if (i !== undefined) this.incoming[i]++;
      }
    }
    if (!pts.length) return;
    const ranges = {};

    for (const def of AXIS_DEFS) {
      if (def.key === "embed") {
        let xmin = Infinity, xmax = -Infinity, ymin = Infinity, ymax = -Infinity;
        for (const p of pts) {
          if (p.x < xmin) xmin = p.x;
          if (p.x > xmax) xmax = p.x;
          if (p.y < ymin) ymin = p.y;
          if (p.y > ymax) ymax = p.y;
        }
        ranges.embedX = { min: xmin, max: xmax };
        ranges.embedY = { min: ymin, max: ymax };
        continue;
      }
      const vals = [];
      for (const p of pts) {
        const v = def.get(p);
        if (Number.isFinite(v)) vals.push(v);
      }
      if (!vals.length) {
        ranges[def.key] = { min: 0, max: 5 };
        continue;
      }
      vals.sort((a, b) => a - b);
      // Slight 1%-99% winsorize for duration/bpm so single outliers don't compress the plot
      const loIdx = def.key === "duration" || def.key === "bpm" ? Math.floor(vals.length * 0.01) : 0;
      const hiIdx = def.key === "duration" || def.key === "bpm" ? Math.ceil(vals.length * 0.99) - 1 : vals.length - 1;
      const min = vals[Math.max(0, loIdx)];
      const max = vals[Math.max(loIdx + 1, hiIdx)];
      ranges[def.key] = { min, max: max > min ? max : min + 1 };
    }
    this.axisRanges = ranges;

    if (!this.curPos || this.curPos.length !== pts.length * 2) {
      this.curPos = this._computeTargetPos(this.xAxis, this.yAxis);
    }
  }

  _axisNorm(defKey, p, isY) {
    if (defKey === "embed") {
      return isY ? p.y : p.x;
    }
    const def = AXIS_BY_KEY[defKey];
    const r = this.axisRanges[defKey];
    const raw = def?.get ? def.get(p) : NaN;
    if (!r || !Number.isFinite(raw)) return -1.04;
    const t = Math.max(0, Math.min(1, (raw - r.min) / (r.max - r.min)));
    // Canvas Y grows downward, so high Y values map to negative world Y (top)
    const span = t * 1.9 - 0.95;
    return isY ? -span : span;
  }

  _computeTargetPos(xKey, yKey) {
    const pts = this.data.points;
    const out = new Float32Array(pts.length * 2);
    for (let i = 0; i < pts.length; i++) {
      const p = pts[i];
      if (xKey === "embed" && yKey === "embed") {
        out[i * 2] = p.x;
        out[i * 2 + 1] = p.y;
      } else {
        out[i * 2] = this._axisNorm(xKey, p, false);
        out[i * 2 + 1] = this._axisNorm(yKey, p, true);
      }
    }
    return out;
  }

  _animateToAxes() {
    if (this._rangesDataRef !== this.data) this._buildAxisRanges();
    const target = this._computeTargetPos(this.xAxis, this.yAxis);
    if (reducedMotion.matches || !this.curPos || this.curPos.length !== target.length) {
      this.animToken++;
      this.curPos = target;
      this.draw();
      return;
    }
    const from = new Float32Array(this.curPos);
    this.animToken += 1;
    const token = this.animToken;
    const dur = 560;
    const t0 = performance.now();

    const step = (now) => {
      if (token !== this.animToken) return;
      const p = reducedMotion.matches || !this.root.classList.contains("active") ? 1 : Math.min(1, (now - t0) / dur);
      const e = 1 - Math.pow(1 - p, 3);
      for (let i = 0; i < this.curPos.length; i++) {
        this.curPos[i] = from[i] + (target[i] - from[i]) * e;
      }
      this.rafId = p < 1 ? requestAnimationFrame(step) : null;
      this.draw();
    };
    this.rafId = requestAnimationFrame(step);
  }

  _ptCoords(idx) {
    if (this.curPos) return [this.curPos[idx * 2], this.curPos[idx * 2 + 1]];
    const p = this.data.points[idx];
    return [p.x, p.y];
  }

  _hasNative3D() {
    const p0 = this.data?.points?.[0];
    return Boolean(p0 && typeof p0.z3 === "number" && Number.isFinite(p0.z3));
  }

  _ptCoords3D(idx) {
    const p = this.data.points[idx];
    if (this._isEmbedView()) {
      if (this.curPos3D && this.curPos3D.length === this.data.points.length * 3) {
        return [this.curPos3D[idx * 3], this.curPos3D[idx * 3 + 1], this.curPos3D[idx * 3 + 2]];
      }
      if (typeof p.x3 === "number" && typeof p.y3 === "number" && typeof p.z3 === "number") {
        return [p.x3, p.y3, p.z3];
      }
      const ez = Number.isFinite(p.energy) ? (p.energy - 2.75) / 1.8 : 0;
      return [p.x, p.y, Math.max(-0.95, Math.min(0.95, ez))];
    }
    const [wx, wy] = this._ptCoords(idx);
    const wz =
      this.curPos3D && this.curPos3D.length === this.data.points.length * 3
        ? this.curPos3D[idx * 3 + 2]
        : typeof p.z3 === "number" && Number.isFinite(p.z3)
          ? p.z3
          : Math.max(-0.95, Math.min(0.95, ((p.energy ?? 2.75) - 2.75) / 1.8));
    return [wx, wy, wz];
  }

  _buildCurrentPos3D() {
    if (!this.data?.points?.length) return new Float32Array(0);
    const pts = this.data.points;
    const out = new Float32Array(pts.length * 3);
    for (let i = 0; i < pts.length; i++) {
      const p = pts[i];
      if (typeof p.x3 === "number" && typeof p.y3 === "number" && typeof p.z3 === "number") {
        out[i * 3] = p.x3;
        out[i * 3 + 1] = p.y3;
        out[i * 3 + 2] = p.z3;
      } else {
        const ez = Number.isFinite(p.energy) ? (p.energy - 2.75) / 1.8 : 0;
        out[i * 3] = p.x;
        out[i * 3 + 1] = p.y;
        out[i * 3 + 2] = Math.max(-0.95, Math.min(0.95, ez));
      }
    }
    return out;
  }

  async _setProjection(method) {
    if (!this.data || !method || this.projLoading === method) return;
    const request = ++this.projectionRequest;
    const projSel = this.root.querySelector("#map-proj-select");
    const status = this.root.querySelector(".map-busy");
    if (method === this.projection) {
      this.projLoading = null;
      projSel?.classList.remove("is-loading");
      status.hidden = true;
      return;
    }
    this.projLoading = method;
    projSel?.classList.add("is-loading");
    status.hidden = false;

    try {
      let payload = this.projCache.get(method);
      if (!payload) {
        payload = await api(`/api/galaxy/projection?method=${encodeURIComponent(method)}`, { timeout: 600000 });
        if (request !== this.projectionRequest) return;
        this.projCache.set(method, payload);
      }
      if (request !== this.projectionRequest) return;
      if (payload.coords_2d?.length !== this.data.points.length) throw new Error(trText("map.057"));
      this.projection = payload.method === "pca" ? "pca" : method;
      if (this.projection !== method) toast(trText("map.058"));

      this._syncMapControls();
      const pts = this.data.points;
      const c2 = payload.coords_2d || [];
      const c3 = payload.coords_3d || [];
      const from2 = this.curPos ? new Float32Array(this.curPos) : this._computeTargetPos(this.xAxis, this.yAxis);
      const from3 = this.curPos3D ? new Float32Array(this.curPos3D) : this._buildCurrentPos3D();

      for (let i = 0; i < pts.length; i++) {
        if (c2[i]) {
          pts[i].x = c2[i][0];
          pts[i].y = c2[i][1];
        }
        if (c3[i]) {
          pts[i].x3 = c3[i][0];
          pts[i].y3 = c3[i][1];
          pts[i].z3 = c3[i][2];
        }
      }
      if (Array.isArray(payload.clusters)) {
        const byId = new Map(payload.clusters.map((c) => [c.id, c]));
        for (const cl of this.data.clusters) {
          const upd = byId.get(cl.id);
          if (!upd) continue;
          cl.cx = upd.cx;
          cl.cy = upd.cy;
          cl.cx3 = upd.cx3;
          cl.cy3 = upd.cy3;
          cl.cz3 = upd.cz3;
        }
        if (this.colorGroups.cluster) {
          for (const g of this.colorGroups.cluster) {
            const upd = byId.get(Number(g.key));
            if (!upd) continue;
            g.cx = upd.cx;
            g.cy = upd.cy;
            g.cx3 = upd.cx3;
            g.cy3 = upd.cy3;
            g.cz3 = upd.cz3;
          }
        }
      }

      this._buildAxisRanges();
      const target2 = this._computeTargetPos(this.xAxis, this.yAxis);
      const target3 = this._buildCurrentPos3D();
      this.curPos = new Float32Array(from2);
      this.curPos3D = new Float32Array(from3);

      this.animToken += 1;
      const token = this.animToken;
      const dur = 620;
      const t0 = performance.now();
      const step = (now) => {
        if (token !== this.animToken) return;
        const p = reducedMotion.matches || !this.root.classList.contains("active") ? 1 : Math.min(1, (now - t0) / dur);
        const e = 1 - Math.pow(1 - p, 3);
        for (let i = 0; i < this.curPos.length; i++) {
          this.curPos[i] = from2[i] + (target2[i] - from2[i]) * e;
        }
        for (let i = 0; i < this.curPos3D.length; i++) {
          this.curPos3D[i] = from3[i] + (target3[i] - from3[i]) * e;
        }
        this.rafId = p < 1 ? requestAnimationFrame(step) : null;
        this.draw();
      };
      this.rafId = requestAnimationFrame(step);
    } catch (err) {
      if (request !== this.projectionRequest) return;
      this._syncMapControls();
      toast(err.message || trText("map.059"));
    } finally {
      if (request === this.projectionRequest) {
        this.projLoading = null;
        projSel?.classList.remove("is-loading");
        status.hidden = true;
      }
    }
  }

  _project3D(wx, wy, wz) {
    const cy = Math.cos(this.yaw);
    const sy = Math.sin(this.yaw);
    const cp = Math.cos(this.pitch);
    const sp = Math.sin(this.pitch);

    const x1 = wx * cy + wz * sy;
    const z1 = -wx * sy + wz * cy;
    const y2 = wy * cp - z1 * sp;
    const z2 = wy * sp + z1 * cp;

    const camDist = 3.25;
    const depth = camDist + z2;
    if (depth <= 0.35) return null;

    const fov = 2.75;
    const persp = fov / depth;
    const scale = this._baseScale() * this.zoom3d * persp;
    const cx = this._railWidth + Math.max(120, this.w - this._railWidth - this._yRailWidth) / 2;
    const cyS = this._hudHeight + Math.max(120, this.h - this._hudHeight - this._xBarHeight) / 2;
    return {
      sx: cx + (x1 + this.pan3dX) * scale,
      sy: cyS + (y2 + this.pan3dY) * scale,
      z: z2,
      persp,
    };
  }

  _releaseCoverEntry(entry) {
    if (!entry || typeof entry !== "object") return;
    for (const layer of [entry.crisp, entry.mid, entry.far]) {
      if (layer) {
        layer.width = 0;
        layer.height = 0;
      }
    }
  }

  _touchCoverCache(id) {
    if (!this.coverCache.has(id)) return undefined;
    const entry = this.coverCache.get(id);
    this.coverCache.delete(id);
    this.coverCache.set(id, entry);
    return entry;
  }

  _evictCoverCache(limit = MAX_COVER_CACHE_3D) {
    if (this.coverCache.size <= limit) return;
    for (const [id, entry] of this.coverCache) {
      if (this.coverCache.size <= limit) break;
      if (entry === "loading") continue;
      this._releaseCoverEntry(entry);
      this.coverCache.delete(id);
    }
  }

  _setCoverCache(id, value) {
    const prev = this.coverCache.get(id);
    if (prev && prev !== value) this._releaseCoverEntry(prev);
    this.coverCache.delete(id);
    this.coverCache.set(id, value);
    this._evictCoverCache();
  }

  _deleteCoverCache(id) {
    const prev = this.coverCache.get(id);
    if (prev) {
      this._releaseCoverEntry(prev);
      this.coverCache.delete(id);
    }
  }

  _pruneCoverCache() {
    for (const [id, entry] of [...this.coverCache.entries()]) {
      if (!this.idMap.has(id)) {
        this._releaseCoverEntry(entry);
        this.coverCache.delete(id);
      }
    }
    if (this.coverQueue.length) {
      this.coverQueue = this.coverQueue.filter((id) => this.idMap.has(id) && !this.coverCache.has(id));
      this.coverQueuedSet = new Set(this.coverQueue);
    }
    this._evictCoverCache();
  }

  _enqueueCovers3D() {
    if (!this.data?.points?.length) return;
    const pts = this.data.points;
    const cy = Math.cos(this.yaw);
    const sy = Math.sin(this.yaw);
    const cp = Math.cos(this.pitch);
    const sp = Math.sin(this.pitch);
    const candidates = [];
    for (let i = 0; i < pts.length; i++) {
      const p = pts[i];
      const [wx, wy, wz] = this._ptCoords3D(i);
      const z1 = -wx * sy + wz * cy;
      const z2 = wy * sp + z1 * cp;
      const dimmed = this.highlighted ? !this.highlighted[i] : false;
      candidates.push([dimmed ? 1 : 0, z2, p.id]);
    }
    // Load non-dimmed foreground (closest to camera) CD sleeves first, bounded to the LRU cap
    candidates.sort((a, b) => (a[0] - b[0]) || (a[1] - b[1]));
    const nextQueue = [];
    const limit = Math.min(candidates.length, MAX_COVER_CACHE_3D);
    for (let i = 0; i < limit; i++) {
      const id = candidates[i][2];
      if (!this.coverCache.has(id)) nextQueue.push(id);
    }
    this.coverQueue = nextQueue;
    this.coverQueuedSet = new Set(nextQueue);
    this._pumpCoverQueue();
  }

  _enqueueVisibleCovers3D(items) {
    // items is sorted farthest-first with the focused cover last.
    // Prioritize focused, matched, and non-dimmed foreground tracks up to MAX_COVER_CACHE_3D.
    const primary = [];
    const fallback = [];
    for (let i = items.length - 1; i >= 0; i--) {
      const it = items[i];
      if (it.isFocus || it.matched || !it.dimmed) {
        primary.push(it.p.id);
        if (primary.length >= MAX_COVER_CACHE_3D) break;
      } else if (fallback.length < MAX_COVER_CACHE_3D) {
        fallback.push(it.p.id);
      }
    }
    const budget = MAX_COVER_CACHE_3D - primary.length;
    const target = budget > 0 ? primary.concat(fallback.slice(0, budget)) : primary;
    for (let i = target.length - 1; i >= 0; i--) {
      const id = target[i];
      if (this.coverCache.has(id)) this._touchCoverCache(id);
    }
    const nextQueue = [];
    for (const id of target) {
      if (!this.coverCache.has(id)) nextQueue.push(id);
    }
    this.coverQueue = nextQueue;
    this.coverQueuedSet = new Set(nextQueue);
    this._pumpCoverQueue();
  }

  _pumpCoverQueue() {
    const MAX_CONCURRENT = 10;
    while (this.coverActiveLoads < MAX_CONCURRENT && this.coverQueue.length > 0) {
      const id = this.coverQueue.shift();
      this.coverQueuedSet.delete(id);
      if (!this.idMap.has(id) || this.coverCache.has(id)) continue;
      this._setCoverCache(id, "loading");
      this.coverActiveLoads += 1;

      const img = new Image();
      img.decoding = "async";
      img.onload = () => {
        if (!this.idMap.has(id)) {
          this._deleteCoverCache(id);
          this.coverActiveLoads -= 1;
          this._pumpCoverQueue();
          return;
        }
        try {
          const iw = img.naturalWidth || img.width || 72;
          const ih = img.naturalHeight || img.height || 72;
          const side = Math.min(iw, ih);
          const ox = (iw - side) / 2;
          const oy = (ih - side) / 2;

          const crisp = document.createElement("canvas");
          crisp.width = crisp.height = 72;
          const cctx = crisp.getContext("2d");
          cctx.imageSmoothingQuality = "high";
          cctx.beginPath();
          cctx.roundRect(0, 0, 72, 72, 2);
          cctx.clip();
          cctx.drawImage(img, ox, oy, side, side, 0, 0, 72, 72);

          // Blur the silhouette too. A quarter-width margin on each side keeps
          // the soft edge intact. Filtering is done once, never during orbit.
          const defocus = (blur, brightness, saturation) => {
            const layer = document.createElement("canvas");
            layer.width = layer.height = 36;
            const painter = layer.getContext("2d");
            painter.filter = `blur(${blur}px) brightness(${brightness}) saturate(${saturation})`;
            painter.drawImage(crisp, 6, 6, 24, 24);
            return layer;
          };
          const mid = defocus(1.15, 0.66, 0.78);
          const far = defocus(2.7, 0.48, 0.55);
          this._setCoverCache(id, { crisp, mid, far });
        } catch {
          this._setCoverCache(id, "error");
        }
        this.coverActiveLoads -= 1;
        this._scheduleCoverRedraw();
        this._pumpCoverQueue();
      };
      img.onerror = () => {
        if (this.idMap.has(id)) this._setCoverCache(id, "error");
        else this._deleteCoverCache(id);
        this.coverActiveLoads -= 1;
        this._pumpCoverQueue();
      };
      img.src = `/api/cover/${id}`;
    }
  }

  _scheduleCoverRedraw() {
    if (this.coverRedrawTimer) return;
    this.coverRedrawTimer = setTimeout(() => {
      this.coverRedrawTimer = null;
      if (this.root.classList.contains("active") && (this.viewMode === "3d" || this.zoom >= SLEEVE_ZOOM)) {
        this.draw();
      }
    }, 60);
  }

  _ensureOrbitLoop() {
    if (this.orbitRafId) return;
    const tick = () => {
      this.orbitRafId = null;
      if (this.viewMode !== "3d" || !this.root.classList.contains("active")) return;

      let dirty = false;
      if (!this.dragging) {
        if (Math.abs(this.velYaw) > 0.00015 || Math.abs(this.velPitch) > 0.00015) {
          this.yaw += this.velYaw;
          this.pitch = Math.max(-1.38, Math.min(1.38, this.pitch + this.velPitch));
          this.velYaw *= 0.91;
          this.velPitch *= 0.91;
          dirty = true;
        } else {
          this.velYaw = 0;
          this.velPitch = 0;
          if (this.autoRotate) {
            this.yaw += 0.0032;
            dirty = true;
          }
        }
      }
      if (dirty) {
        this.draw();
      }
      if (this.autoRotate || Math.abs(this.velYaw) > 0.00015 || Math.abs(this.velPitch) > 0.00015) {
        this.orbitRafId = requestAnimationFrame(tick);
      }
    };
    this.orbitRafId = requestAnimationFrame(tick);
  }

  _setViewMode(mode) {
    if (mode !== "2d" && mode !== "3d") return;
    if (this.viewMode === mode) return;
    if (mode === "3d" && this.route.length) this.setRoute([]);
    this.viewMode = mode;
    this.root.querySelectorAll("[data-vmode]").forEach((b) => b.classList.toggle("active", b.dataset.vmode === mode));
    const spinBtn = this.root.querySelector("#map-spin-btn");
    const hint = this.root.querySelector("#map-3d-hint");
    const minimap = this.root.querySelector("#map-3d-minimap");
    const axesPanel = this.root.querySelector("#map-axes-panel");
    if (spinBtn) spinBtn.classList.toggle("hidden", mode !== "3d");
    if (hint) hint.classList.toggle("hidden", mode !== "3d");
    if (minimap) minimap.classList.toggle("hidden", mode !== "3d");
    if (axesPanel) axesPanel.classList.toggle("hidden", mode === "3d");
    if (mode === "3d") {
      this._enqueueCovers3D();
      this._ensureOrbitLoop();
    } else {
      this.coverQueue = [];
      this.coverQueuedSet.clear();
      if (this.orbitRafId) {
        cancelAnimationFrame(this.orbitRafId);
        this.orbitRafId = null;
      }
    }
    this._measureHud();
    this.draw();
  }

  resetLocale() {
    this.animToken++;
    if (this.rafId) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    if (this.orbitRafId) {
      cancelAnimationFrame(this.orbitRafId);
      this.orbitRafId = null;
    }
    if (this.coverRedrawTimer) {
      clearTimeout(this.coverRedrawTimer);
      this.coverRedrawTimer = null;
    }
    this.releaseSky?.();
    this.releaseSky = null;
    this._shellObserver?.disconnect();
    this._shellObserver = null;
    this._shellAbort?.abort();
    this._shellAbort = null;
    this.dragging = false;
    this.canvas = null;
    this.ctx = null;
    this.minimapCanvas = null;
    this.minimapCtx = null;
    this.nebula = null;
    this._rangesDataRef = null;
    this._groupsDataRef = null;
  }

  setGalaxy(data) {
    // Projection coordinates change in place. Leave the home miniature untouched.
    this.projectionRequest++;
    this.animToken++;
    this.projCache.clear();
    this.projLoading = null;
    this.projection = data.projection === "pca" ? "pca" : "tsne";
    this.data = { ...data, points: data.points.map(p => ({ ...p })), clusters: (data.clusters || []).map(c => ({ ...c })) };
    this.idMap = new Map(this.data.points.map(p => [p.id, p]));
    this._pruneCoverCache();
    this.curPos = this.curPos3D = this.fieldCache = null;
    this.selected = this.hovered = null;
    this.route = [];
    if (!this.canvas) {
      this.renderShell();
    } else {
      this.root.querySelector(".map-busy").hidden = true;
      this.root.querySelector("#map-proj-select")?.classList.remove("is-loading");
      this._syncMapControls();
      this._renderChips();
      this._syncPlaylistPill();
      this._updateCard();
      this.setRoute([]);
    }
  }

  navigationState() {
    const { projection, colorMode, filterGroup, xAxis, yAxis, viewMode, search,
      camX, camY, zoom, yaw, pitch, zoom3d, pan3dX, pan3dY, autoRotate } = this;
    return {
      projection, viewMode, selectedId: this.selected?.id, route: this.route.map(p => ({ id: p.id })),
      legend: this.root.querySelector(".map-legend")?.open,
      fields: { colorMode, filterGroup, xAxis, yAxis, search, camX, camY, zoom, yaw, pitch, zoom3d, pan3dX, pan3dY, autoRotate },
    };
  }

  async restoreNavigation(state, stillHere) {
    await this.ensureLoaded();
    if (!stillHere()) return;
    if (this.projection !== state.projection || this.projLoading) {
      this.projLoading = null;
      await this._setProjection(state.projection);
      if (!stillHere()) return;
    }
    this.animToken++;
    this._setViewMode(state.viewMode);
    this.setRoute(state.route);
    Object.assign(this, state.fields);
    this.velPitch = this.velYaw = 0;
    this.hovered = null;
    this.selected = this.idMap.get(state.selectedId) || null;
    this.curPos = this._computeTargetPos(this.xAxis, this.yAxis);
    this.curPos3D = this._buildCurrentPos3D();
    this.fieldCache = null;
    this.root.querySelector("#map-search").value = this.search;
    this.root.querySelector(".map-legend").open = Boolean(state.legend);
    this.root.querySelector("#map-spin-btn")?.classList.toggle("active", this.autoRotate);
    this._renderChips();
    this._updateCard();
    if (this.viewMode === "3d") this._ensureOrbitLoop();
    this.draw();
  }

  async ensureLoaded(focusTrackId = null, source = null) {
    if (!this.data) {
      this.setGalaxy(await api("/api/galaxy"));
    } else {
      if (this._rangesDataRef !== this.data) this._buildAxisRanges();
      if (this._groupsDataRef !== this.data) {
        this._buildColorGroups();
        this._renderChips();
      }
    }
    this._resize();
    this._measureHud();
    if (this.viewMode === "3d") this._ensureOrbitLoop();
    if (focusTrackId && this.idMap.has(focusTrackId)) {
      this.hovered = null;
      const idx = this.data.points.findIndex((x) => x.id === focusTrackId);
      const p = this.data.points[idx];
      const [wx, wy] = this._ptCoords(idx);
      if (this.selected !== p || this.viewMode !== "2d" || this.camX !== -wx || this.camY !== -wy) {
        this._setViewMode("2d");
        this.camX = -wx;
        this.camY = -wy;
        this.zoom = Math.max(2.8, this.zoom);
      }
      this.selected = p;
      this._updateCard();
      if (source && this.root.classList.contains("active")) {
        const [x, y] = this._worldToScreen(wx, wy);
        const box = this.canvas.getBoundingClientRect();
        landCover(source, { left: box.left + x - 7, top: box.top + y - 7, width: 14, height: 14 }, true);
      }
    }
    this.draw();
    // Only the sky moves. Keep the interactive canvas aligned with hit testing.
    reveal(this.root, ".map-sky", { from: { scale: "1.075", opacity: .25 }, duration: 720 });
    reveal(this.root, "#galaxy-canvas", { from: { opacity: .15 }, duration: 510 });
    reveal(this.root, ".map-signature", { from: { translate: "0 13px", opacity: 0 }, delay: 100, duration: 470 });
  }

  async openWithPreset({ colorMode = null, filterGroup = null, focusId = null } = {}) {
    await this.ensureLoaded(focusId);
    const validModes = new Set(COLOR_MODES.map(([id]) => id));
    if (colorMode && validModes.has(colorMode)) {
      this.colorMode = colorMode;
    }
    this.filterGroup = filterGroup ?? null;
    if (!focusId) {
      this.hovered = null;
      this.selected = null;
      this._updateCard();
      this._setViewMode("2d");
      this.camX = 0;
      this.camY = 0;
      this.zoom = 1.0;
    }
    this._renderChips();
    const leg = this.root.querySelector(".map-legend");
    if (leg && colorMode && !focusId) leg.open = true;
    this.draw();
  }

  _measureHud() {
    const hud = this.root.querySelector(".map-hud-top");
    const shell = this.canvas?.parentElement;
    this._hudHeight = hud && hud.offsetHeight > 0 ? hud.offsetHeight + 22 : 68;
    this._xBarHeight = 24;
    this._railWidth = 28;
    this._yRailWidth = 28;
    if (shell) {
      shell.style.setProperty("--tools-top", `${this._hudHeight}px`);
    }
  }

  _syncMapControls() {
    const legendLbl = this.root.querySelector("#map-legend-label");
    if (legendLbl) {
      legendLbl.textContent = COLOR_MODES.find(([id]) => id === this.colorMode)[1] + trText("map.060");
    }
    const projSel = this.root.querySelector("#map-proj-select");
    if (projSel) {
      projSel.value = this.projection;
      const pMeta = PROJECTION_METHODS.find(([id]) => id === this.projection);
      if (pMeta) projSel.title = pMeta[2];
    }
    const colSel = this.root.querySelector("#map-color-select");
    if (colSel) colSel.value = this.colorMode;
    const xSel = this.root.querySelector("#map-xaxis-select");
    if (xSel) xSel.value = this.xAxis;
    const ySel = this.root.querySelector("#map-yaxis-select");
    if (ySel) ySel.value = this.yAxis;
    const axesReset = this.root.querySelector("#map-axes-reset");
    if (axesReset) axesReset.classList.toggle("hidden", this._isEmbedView());

    const current = this.root.querySelector("#map-group-current");
    const group = this.colorGroups[this.colorMode]?.find((g) => g.key === this.filterGroup);
    if (current) {
      current.hidden = !group;
      current.querySelector("span").textContent = group?.label || "";
      current.title = group ? trText("map.061", group.label) : "";
      current.setAttribute("aria-label", current.title);
    }
    for (const btn of this.root.querySelectorAll(".map-vmode-panel button, .map-chip")) {
      btn.setAttribute("aria-pressed", String(btn.classList.contains("active")));
    }
  }

  // Recompute on filter changes, never in the orbit loop. The legend shows
  // the choices before selecting one group, just like the library compass.
  _syncHighlights() {
    const points = this.data.points;
    const keys = this.ptGroupKey[this.colorMode];
    const labels = this.ptGroupLabel[this.colorMode];
    const scope = this.playlistFilter?.idSet;
    const q = this.search;
    const counts = new Map();
    const matches = this.highlighted = new Uint8Array(points.length);
    let total = 0;
    for (let i = 0; i < points.length; i++) {
      const p = points[i];
      if (scope && !scope.has(p.id)) continue;
      if (q && ![p.title, p.artist, p.album, p.mood, labels[i]].some(s => s?.toLowerCase().includes(q))) continue;
      const key = keys[i];
      counts.set(key, (counts.get(key) || 0) + 1);
      if (this.filterGroup !== null && this.filterGroup !== key) continue;
      matches[i] = 1;
      total++;
    }
    this.hovered = null;
    if (this.selected && !matches[this.indexById?.get(this.selected.id)] && !this.route.includes(this.selected)) {
      this.selected = null;
      this._updateCard();
    }
    const summary = this.root.querySelector("#map-match-count");
    summary.textContent = q || this.filterGroup !== null ? trText("map.062", total.toLocaleString()) : "";
    this.root.querySelectorAll(".map-chip").forEach(btn => {
      const count = counts.get(btn.dataset.gkey) || 0;
      btn.querySelector(".map-chip-cnt").textContent = count;
      btn.title = trText("map.063", btn.querySelector(".map-chip-lbl").textContent, count);
      btn.disabled = count === 0 && btn.dataset.gkey !== this.filterGroup;
    });
  }

  _renderChips() {
    const bar = this.root.querySelector("#map-chips-bar");
    if (!bar) return;
    if (this._groupsDataRef !== this.data) this._buildColorGroups();
    const groups = this.colorGroups[this.colorMode] || [];
    if (!groups.some(g => g.key === this.filterGroup)) this.filterGroup = null;
    bar.innerHTML = groups
      .map(
        (g) => `
      <button class="map-chip ${this.filterGroup === g.key ? "active" : ""}" data-gkey="${esc(g.key)}">
        <span class="map-chip-dot" style="background:${starlight(g.color)}"></span>
        <span class="map-chip-lbl">${esc(g.label)}</span>
        <span class="map-chip-cnt tnum"></span>
      </button>`
      )
      .join("");

    bar.querySelectorAll(".map-chip").forEach((chip) => {
      chip.addEventListener("click", () => {
        const key = chip.dataset.gkey;
        this.filterGroup = this.filterGroup === key ? null : key;
        bar.querySelectorAll(".map-chip").forEach((c) => {
          c.classList.toggle("active", c.dataset.gkey === this.filterGroup);
        });
        this._syncHighlights();
        this._syncMapControls();
        this._measureHud();
        if (this.filterGroup !== null && this.colorMode === "cluster" && this._isEmbedView()) {
          const grp = (this.colorGroups.cluster || []).find((g) => g.key === this.filterGroup);
          if (this.viewMode === "3d" && Number.isFinite(grp?.cx)) {
            const tx = typeof grp.cx3 === "number" ? grp.cx3 : grp.cx;
            const tz = typeof grp.cz3 === "number" ? grp.cz3 : 0;
            this.yaw = Math.atan2(-tx, Math.max(0.05, Math.abs(tz) < 0.05 ? 0.5 : -tz));
            this.velYaw = 0;
            this.velPitch = 0;
          } else if (grp && typeof grp.cx === "number" && typeof grp.cy === "number") {
            this.camX = -grp.cx;
            this.camY = -grp.cy;
            this.zoom = 1.45;
          }
        }
        this.draw();
      });
    });
    this._syncHighlights();
    this._syncMapControls();
    this._measureHud();
  }

  setRoute(steps) {
    this.route = steps.map(t => this.idMap.get(t.id)).filter(Boolean);
    const strip = this.root.querySelector("#map-route");
    strip.hidden = this.route.length < 2;
    strip.replaceChildren();
    if (!strip.hidden) {
      this._setViewMode("2d");
      this.root.querySelector(".map-legend").open = false;
      this.selected = this.hovered = null;
      this._updateCard();
      strip.innerHTML = `<button class="map-inline-btn" data-fit>${htmlMsg("map.065")}</button>
        <div>${this.route.map((p, i) => `<button data-stop="${i}" title="${esc(p.title)} · ${esc(p.artist)}">
          <img src="/api/cover/${p.id}" alt="">${i+1}<span>${esc(p.title)}</span></button>`).join("")}</div>
        <button class="map-inline-btn" data-clear aria-label="${htmlMsg("map.064")}">×</button>`;
      strip.querySelector("[data-fit]").onclick = () => this._fitRoute();
      strip.querySelector("[data-clear]").onclick = () => this.setRoute([]);
      strip.querySelectorAll("[data-stop]").forEach(btn => {
        btn.onclick = () => this.ensureLoaded(this.route[Number(btn.dataset.stop)].id);
      });
      this._fitRoute();
    }
    this._measureHud();
    this.draw();
  }

  _fitRoute() {
    this._setViewMode("2d");
    this.selected = this.hovered = null;
    this._updateCard();
    this._measureHud();
    const coords = this.route.map(p => this._ptCoords(this.data.points.indexOf(p)));
    const [dx, dy] = [0, 1].map(axis => {
      const values = coords.map(pt => pt[axis]);
      const lo = Math.min(...values);
      const hi = Math.max(...values);
      if (axis === 0) this.camX = -(lo + hi) / 2;
      else this.camY = -(lo + hi) / 2;
      return Math.max(0.01, hi - lo);
    });
    const fit = Math.min((this.w - 120) / dx, (this.h - this._hudHeight - 105) / dy);
    this.zoom = Math.max(0.65, Math.min(5, fit / this._baseScale()));
    this.draw();
  }

  _drawRoute(ctx, indices, theme) {
    this.routeHits = [];
    if (this.route.length < 2) return;
    const coords = this.route.map((p, i) => {
      const idx = indices.get(p.id);
      if (idx == null) return null;
      const [x, y] = this._worldToScreen(...this._ptCoords(idx));
      return { x, y, p, i };
    }).filter(Boolean);
    this.routeHits = coords;
    ctx.save();
    ctx.beginPath();
    coords.forEach(({ x, y }) => ctx.lineTo(x, y));
    ctx.strokeStyle = theme.bg;
    ctx.lineWidth = 4;
    ctx.stroke();
    ctx.strokeStyle = theme.accent;
    ctx.lineWidth = 1.7;
    ctx.stroke();
    ctx.font = "600 11px system-ui";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    for (const {x, y, p, i} of coords) {
      ctx.beginPath();
      ctx.arc(x, y, this.selected === p || this.hovered === p ? 13 : 10, 0, Math.PI * 2);
      ctx.fillStyle = theme.accent;
      ctx.strokeStyle = theme.bg;
      ctx.lineWidth = 2;
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = theme.bg;
      ctx.fillText(String(i + 1), x, y);
    }
    ctx.restore();
  }

  _sleeveOpacity() {
    const ratio = Math.min(1, Math.max(0, (this.zoom - SLEEVE_ZOOM) / (FULL_SLEEVE_ZOOM - SLEEVE_ZOOM)));
    return ratio * ratio * (3 - 2 * ratio);
  }

  _drawSleeves(ctx, candidates, theme) {
    this.sleeves = [];
    if (this.zoom < SLEEVE_ZOOM || !this.root.classList.contains("active")) return;
    const size = Math.min(54, 10 + (this.zoom - SLEEVE_ZOOM) * 9);
    ctx.globalAlpha = this._sleeveOpacity();
    // Keep one sleeve per neighbourhood and draw the selected song first.
    candidates.sort((a, b) => b.priority - a.priority);
    const reserved = [];
    const missing = [];
    for (const item of candidates) {
      const { p, x, y, priority } = item;
      const half = priority ? Math.max(18, size / 2) : size / 2;
      if (reserved.some(t => Math.abs(t.x - x) < t.half + half + 4 && Math.abs(t.y - y) < t.half + half + 4)) continue;
      reserved.push({ x, y, half });
      const art = this._touchCoverCache(p.id);
      if (art?.crisp) {
        ctx.fillStyle = priority ? theme.accent : theme.bg;
        ctx.fillRect(x-half-2, y-half-2, 2*half+4, 2*half+4);
        ctx.drawImage(art.crisp, x-half, y-half, 2*half, 2*half);
        if (ctx.globalAlpha >= 0.4) this.sleeves.push({ x, y, half, p });
      } else if (!art) {
        missing.push(p.id);
      }
      if (reserved.length >= 90) break;
    }
    ctx.globalAlpha = 1;
    this.coverQueue = missing;
    this.coverQueuedSet = new Set(missing);
    this._pumpCoverQueue();
  }

  setPlaylistFilter(pl) {
    if (this.playlistFilter?.id !== pl?.id) {
      if (this.route.length) this.setRoute([]);
      this.hovered = this.selected = null;
      this._updateCard();
    }
    if (Array.isArray(pl?.track_ids)) {
      this.playlistFilter = {
        id: pl.id,
        name: pl.name,
        idSet: new Set(pl.track_ids),
      };
    } else {
      this.playlistFilter = null;
    }
    this._syncHighlights();
    this._syncPlaylistPill();
    this.draw();
  }

  _syncPlaylistPill() {
    const slot = this.root.querySelector("#map-pl-pill-slot");
    if (!slot) return;
    const signature = this.root.querySelector(".map-signature span");
    const total = this.data.points.length.toLocaleString();
    if (!this.playlistFilter) {
      signature.textContent = trText("map.066", total);
      slot.innerHTML = "";
      this._measureHud();
      return;
    }
    const inScope = [...this.playlistFilter.idSet].filter(id => this.idMap.has(id)).length;
    signature.textContent = trText("map.067", inScope.toLocaleString(), total);
    slot.innerHTML = `<span class="map-pl-pill" title="${htmlMsg("map.063", esc(this.playlistFilter.name), inScope)}">
      <span>${htmlMsg("map.069", esc(this.playlistFilter.name))}</span><b class="tnum">${inScope}</b>
      <button id="map-pl-clear" type="button" aria-label="${htmlMsg("map.068")}" title="${htmlMsg("map.068")}">×</button>
    </span>`;
    this._measureHud();
    slot.querySelector("#map-pl-clear")?.addEventListener("click", () => {
      this.onClearPlaylist();
    });
  }

  renderShell() {
    const activeProjDesc = PROJECTION_METHODS.find(([id]) => id === this.projection)?.[2] || "";
    this.root.innerHTML = `
      <div class="map-shell">
        <canvas class="map-sky" aria-hidden="true"></canvas>
        <canvas class="map-nebula" hidden aria-hidden="true"></canvas>
        <canvas id="galaxy-canvas"></canvas>
        <div class="map-families" hidden></div>
        <div class="map-busy" hidden>${loading(trText("map.070"), "orbit")}</div>
        <div class="map-signature">
          <div><i lang="en">Astra</i> ${htmlMsg("index.009")}</div>
          <span>${htmlMsg("map.066", this.data.points.length.toLocaleString())}</span>
        </div>

        <div class="map-hud-top">
          <div class="map-hud-row">
            <div class="map-panel map-search-panel">
              <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" style="color:var(--ink-3)"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>
              <input class="map-search-input" id="map-search" type="search" placeholder="${htmlMsg("map.071")}" aria-label="${htmlMsg("map.072")}" />
              <button class="map-inline-btn" id="map-reset-btn" type="button" title="${htmlMsg("map.073")}">${htmlMsg("map.085")}</button>
            </div>

            <div class="map-panel map-vmode-panel" aria-label="${htmlMsg("map.074")}">
              <button class="map-mode-btn ${this.viewMode === "2d" ? "active" : ""}" data-vmode="2d" type="button">2D</button>
              <button class="map-mode-btn ${this.viewMode === "3d" ? "active" : ""}" data-vmode="3d" type="button" title="${htmlMsg("map.075")}">${htmlMsg("map.086")}</button>
              <button class="map-mode-btn ${this.autoRotate ? "active" : ""} ${this.viewMode !== "3d" ? "hidden" : ""}" id="map-spin-btn" type="button" title="${htmlMsg("map.076")}">${htmlMsg("map.087")}</button>
            </div>

            <div class="map-panel map-select-group">
              <label class="map-select-wrap">
                <span class="map-panel-lbl">${htmlMsg("map.088")}</span>
                <select class="map-hud-select" id="map-color-select" aria-label="${htmlMsg("map.077")}">
                  ${COLOR_MODES.map(([id, label]) =>
                    `<option value="${id}" ${this.colorMode === id ? "selected" : ""}>${esc(label)}</option>`
                  ).join("")}
                </select>
              </label>
            </div>

            <details class="map-options">
              <summary class="map-panel">
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><path d="M3 7h9m5 0h4M3 17h4m5 0h9"/><circle cx="14.5" cy="7" r="2.5"/><circle cx="9.5" cy="17" r="2.5"/></svg>
                ${htmlMsg("map.089")}
              </summary>
              <div class="map-options-body">
                  <label class="map-select-wrap">
                    <span class="map-panel-lbl">${htmlMsg("map.090")}</span>
                    <select class="map-hud-select" id="map-proj-select" aria-label="${htmlMsg("map.078")}" title="${esc(activeProjDesc)}">
                      ${PROJECTION_METHODS.map(([id, lbl]) =>
                        `<option value="${id}" ${this.projection === id ? "selected" : ""}>${esc(lbl)}</option>`
                      ).join("")}
                    </select>
                  </label>
                <div class="map-axes ${this.viewMode === "3d" ? "hidden" : ""}" id="map-axes-panel">
                  <label class="map-select-wrap">
                    <span class="map-panel-lbl">${htmlMsg("map.091")}</span>
                    <select class="map-hud-select" id="map-xaxis-select" aria-label="${htmlMsg("map.079")}">
                      ${AXIS_DEFS.map((a) =>
                        `<option value="${a.key}" ${this.xAxis === a.key ? "selected" : ""}>${esc(a.short)}</option>`
                      ).join("")}
                    </select>
                  </label>
                  <label class="map-select-wrap">
                    <span class="map-panel-lbl">${htmlMsg("map.092")}</span>
                    <select class="map-hud-select" id="map-yaxis-select" aria-label="${htmlMsg("map.080")}">
                      ${AXIS_DEFS.map((a) =>
                        `<option value="${a.key}" ${this.yAxis === a.key ? "selected" : ""}>${esc(a.short)}</option>`
                      ).join("")}
                    </select>
                  </label>
                  <button class="map-inline-btn ${this._isEmbedView() ? "hidden" : ""}" id="map-axes-reset" type="button" title="${htmlMsg("map.081")}">${htmlMsg("map.093")}</button>
                </div>
              </div>
            </details>

            <span class="map-3d-hint ${this.viewMode !== "3d" ? "hidden" : ""}" id="map-3d-hint">${htmlMsg("map.094")}</span>

            <div class="map-active-filters">
              <div id="map-pl-pill-slot"></div>
              <button id="map-group-current" type="button" hidden title="${htmlMsg("map.082")}"><span></span>×</button>
            </div>
          </div>
          <div id="map-route" hidden></div>
        </div>

        <div class="map-color-stack">
          <details class="map-legend">
            <summary title="${htmlMsg("map.083")}">
              <span id="map-legend-label"></span>
              <span id="map-match-count" class="tnum" role="status"></span>
              <svg class="map-chevron" viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="m4 6 4 4 4-4"/></svg>
            </summary>
            <div class="map-chips-bar" id="map-chips-bar"></div>
          </details>
        </div>

        <div class="map-3d-minimap ${this.viewMode !== "3d" ? "hidden" : ""}" id="map-3d-minimap" aria-label="${htmlMsg("map.084")}">
          <canvas id="galaxy-minimap-canvas"></canvas>
        </div>

        <div class="map-card hidden" id="map-card"></div>
      </div>
    `;

    this._shellAbort?.abort();
    this._shellAbort = new AbortController();
    const { signal } = this._shellAbort;

    this.releaseSky?.();
    this.releaseSky = fitArtwork(this.root.querySelector(".map-sky"), drawSky);
    this.nebula = this.root.querySelector(".map-nebula");
    this.fieldCache = null;
    this.familyHtml = "";
    this.familyLinks = this.root.querySelector(".map-families");
    this.familyLinks.addEventListener("click", e => {
      const btn = e.target.closest("[data-family]");
      if (!btn) return;
      this.root.querySelector(`.map-chip[data-gkey="${btn.dataset.family}"]`)?.click();
      this.root.querySelector("#map-group-current")?.focus({ preventScroll: true });
    });
    this.canvas = this.root.querySelector("#galaxy-canvas");
    this.dpr = null;
    this.ctx = this.canvas.getContext("2d");
    this.minimapCanvas = this.root.querySelector("#galaxy-minimap-canvas");
    this.minimapCtx = this.minimapCanvas ? this.minimapCanvas.getContext("2d") : null;
    this._renderChips();
    this._syncPlaylistPill();

    const shell = this.canvas.parentElement;
    this.root.querySelector(".map-legend").addEventListener("toggle", () => this.draw());
    const options = shell.querySelector(".map-options");
    shell.addEventListener("pointerdown", (event) => {
      if (options.open && !options.contains(event.target)) options.open = false;
    });
    options.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && options.open) {
        event.stopPropagation();
        options.open = false;
        options.querySelector("summary").focus();
      }
    });
    this.canvas.addEventListener("mouseleave", () => {
      this.hovered = null;
      this.draw();
    });
    this.root.querySelector("#map-group-current")?.addEventListener("click", () => {
      this.filterGroup = null;
      this._renderChips();
      this.draw();
    });
    this._shellObserver?.disconnect();
    this._shellObserver = new ResizeObserver(() => {
      if (this.root.classList.contains("active")) {
        const resized = this._resize();
        const previousHeight = this._hudHeight;
        this._measureHud();
        if (resized || previousHeight !== this._hudHeight) this.draw();
      }
    });

    this._shellObserver.observe(shell);
    this._shellObserver.observe(shell.querySelector(".map-hud-top"));
    this.root.querySelector("#map-search").addEventListener("input", (e) => {
      this.search = e.target.value.trim().toLowerCase();
      this._syncHighlights();
      this.draw();
    });

    this.root.querySelector("#map-reset-btn").addEventListener("click", () => {
      this.setRoute([]);
      this.hovered = this.selected = null;
      this._updateCard();
      this.camX = 0;
      this.camY = 0;
      this.zoom = 1.0;
      this.yaw = 0.42;
      this.pitch = 0.22;
      this.zoom3d = 1.1;
      this.pan3dX = 0;
      this.pan3dY = 0;
      this.velYaw = 0;
      this.velPitch = 0;
      this.filterGroup = null;
      this.search = "";
      const sIn = this.root.querySelector("#map-search");
      if (sIn) sIn.value = "";
      if (!this._isEmbedView()) {
        this.xAxis = "embed";
        this.yAxis = "embed";
        this._syncMapControls();
        this._animateToAxes();
      }
      this._syncPlaylistPill();
      this._renderChips();
      this.draw();
    });

    this.root.querySelectorAll("[data-vmode]").forEach((btn) => {
      btn.addEventListener("click", () => this._setViewMode(btn.dataset.vmode));
    });
    this.root.querySelector("#map-spin-btn")?.addEventListener("click", (e) => {
      this.autoRotate = !this.autoRotate;
      e.currentTarget.classList.toggle("active", this.autoRotate);
      if (this.autoRotate) this._ensureOrbitLoop();
    });
    this.root.querySelector("#map-proj-select")?.addEventListener("change", (e) => {
      this._setProjection(e.target.value);
    });

    this.root.querySelector("#map-color-select")?.addEventListener("change", (e) => {
      const next = e.target.value;
      if (next === this.colorMode) return;
      this.colorMode = next;
      const leg = this.root.querySelector(".map-legend");
      if (leg) leg.scrollTop = 0;
      this.filterGroup = null;
      this._renderChips();
      this._updateCard();
      this.draw();
    });

    this.root.querySelector("#map-xaxis-select")?.addEventListener("change", (e) => {
      const next = e.target.value;
      if (next === this.xAxis) return;
      this.xAxis = next;
      this.camX = 0;
      this.camY = 0;
      this.zoom = 1.0;
      this._syncMapControls();
      this._animateToAxes();
    });

    this.root.querySelector("#map-yaxis-select")?.addEventListener("change", (e) => {
      const next = e.target.value;
      if (next === this.yAxis) return;
      this.yAxis = next;
      this.camX = 0;
      this.camY = 0;
      this.zoom = 1.0;
      this._syncMapControls();
      this._animateToAxes();
    });

    this.root.querySelector("#map-axes-reset")?.addEventListener("click", () => {
      this.xAxis = "embed";
      this.yAxis = "embed";
      this.camX = 0;
      this.camY = 0;
      this.zoom = 1.0;
      this._syncMapControls();
      this._animateToAxes();
    });

    // Pan & Zoom & Hit-test
    this.canvas.addEventListener("mousedown", (e) => {
      this.dragging = true;
      this.moved = false;
      this.lastX = e.clientX;
      this.lastY = e.clientY;
      this.velYaw = 0;
      this.velPitch = 0;
    });
    window.addEventListener("mouseup", () => {
      if (this.dragging && this.viewMode === "3d") {
        this.dragging = false;
        this._ensureOrbitLoop();
      } else {
        this.dragging = false;
      }
    }, { signal });
    this.canvas.addEventListener("mousemove", (e) => {
      const rect = this.canvas.getBoundingClientRect();
      const mx = e.clientX - rect.left;
      const my = e.clientY - rect.top;
      if (this.dragging) {
        const dx = e.clientX - this.lastX;
        const dy = e.clientY - this.lastY;
        if (Math.abs(dx) > 2 || Math.abs(dy) > 2) this.moved = true;
        this.lastX = e.clientX;
        this.lastY = e.clientY;
        if (this.viewMode === "3d") {
          if (e.shiftKey || e.buttons === 2 || e.buttons === 4) {
            const scale = this._baseScale() * this.zoom3d;
            this.pan3dX += dx / scale;
            this.pan3dY += dy / scale;
          } else {
            const dyaw = dx * 0.0068;
            const dpitch = dy * 0.0062;
            this.yaw += dyaw;
            this.pitch = Math.max(-1.38, Math.min(1.38, this.pitch + dpitch));
            this.velYaw = reducedMotion.matches ? 0 : dyaw * 0.6;
            this.velPitch = reducedMotion.matches ? 0 : dpitch * 0.6;
          }
          this.draw();
          return;
        }
        const scale = this._baseScale() * this.zoom;
        this.camX += dx / scale;
        this.camY += dy / scale;
        this.draw();
        return;
      }
      const hit = this._hitTest(mx, my);
      if (hit !== this.hovered) {
        this.hovered = hit;
        this.canvas.style.cursor = hit ? "pointer" : "grab";
        this.draw();
      }
    });
    this.canvas.addEventListener("contextmenu", (e) => {
      if (this.viewMode === "3d") e.preventDefault();
    });
    this.canvas.addEventListener("click", (e) => {
      if (this.moved) return;
      const rect = this.canvas.getBoundingClientRect();
      const hit = this._hitTest(e.clientX - rect.left, e.clientY - rect.top);
      this.selected = hit;
      this._updateCard();
      this.draw();
    });
    this.canvas.addEventListener("dblclick", (e) => {
      const rect = this.canvas.getBoundingClientRect();
      const hit = this._hitTest(e.clientX - rect.left, e.clientY - rect.top);
      if (!hit) return;
      e.preventDefault();
      this.selected = hit;
      this._updateCard();
      this.draw();
      this._playPoint(hit);
    });
    this.canvas.addEventListener(
      "wheel",
      (e) => {
        e.preventDefault();
        const factor = e.deltaY < 0 ? 1.14 : 0.87;
        if (this.viewMode === "3d") {
          this.zoom3d = Math.max(0.55, Math.min(4.2, this.zoom3d * factor));
        } else {
          const rect = this.canvas.getBoundingClientRect();
          const [cx, cy] = this._worldToScreen(-this.camX, -this.camY);
          const next = Math.max(0.65, Math.min(8.5, this.zoom * factor));
          const shift = (1 / next - 1 / this.zoom) / this._baseScale();
          this.camX += (e.clientX - rect.left - cx) * shift;
          this.camY += (e.clientY - rect.top - cy) * shift;
          this.zoom = next;
        }
        this.draw();
      },
      { passive: false }
    );
  }

  _resize() {
    if (!this.canvas || !this.root.classList.contains("active")) return false;
    const rect = this.canvas.parentElement.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    // Setting width/height discards both backing stores, even at the same size.
    if (this.w === rect.width && this.h === rect.height && this.dpr === dpr) return false;
    this.dpr = dpr;
    this.canvas.width = Math.max(1, Math.floor(rect.width * dpr));
    this.canvas.height = Math.max(1, Math.floor(rect.height * dpr));
    this.w = rect.width;
    this.h = rect.height;
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    if (this.minimapCanvas && this.minimapCtx) {
      const mSize = 136;
      this.minimapCanvas.width = Math.floor(mSize * dpr);
      this.minimapCanvas.height = Math.floor(mSize * dpr);
      this.minimapCanvas.style.width = `${mSize}px`;
      this.minimapCanvas.style.height = `${mSize}px`;
      this.minimapCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
    }
    return true;
  }

  _baseScale() {
    const availW = Math.max(260, (this.w || 800) - this._railWidth - this._yRailWidth - 28);
    const availH = Math.max(220, (this.h || 600) - this._hudHeight - this._xBarHeight - 28);
    if (this.viewMode === "2d" && this._isEmbedView()) {
      const sideLabels = this.w >= 920 ? (this.w - 426) / 2 : Infinity;
      return Math.min(availW * .485, availH * .51, sideLabels);
    }
    return Math.min(availW * 0.43, availH * 0.44);
  }

  _worldToScreen(wx, wy) {
    const s = this._baseScale() * this.zoom;
    const cx = this._railWidth + Math.max(120, this.w - this._railWidth - this._yRailWidth) / 2;
    const cy = this._hudHeight + Math.max(120, this.h - this._hudHeight - this._xBarHeight) / 2;
    return [cx + (wx + this.camX) * s, cy + (wy + this.camY) * s];
  }

  _hitTest(mx, my) {
    if (!this.data) return null;
    if (this.viewMode === "3d") {
      // _projected3d is sorted back-to-front; scan reverse for top-most visible CD cover
      for (let i = this._projected3d.length - 1; i >= 0; i--) {
        const it = this._projected3d[i];
        if (it.dimmed && !it.isFocus) continue;
        const half = Math.max(8, it.size * 0.52);
        if (Math.abs(mx - it.sx) <= half && Math.abs(my - it.sy) <= half) {
          return it.p;
        }
      }
      return null;
    }
    let best = null;
    const stop = this.routeHits.findLast(t => Math.hypot(t.x - mx, t.y - my) <= 11);
    if (stop) return stop.p;
    const sleeve = this.sleeves.find(t => Math.abs(t.x - mx) <= t.half && Math.abs(t.y - my) <= t.half);
    if (sleeve) return sleeve.p;
    let bestD2 = 11 * 11;
    const pts = this.data.points;
    for (let i = 0; i < pts.length; i++) {
      if (!this.highlighted[i]) continue;
      const [wx, wy] = this._ptCoords(i);
      const [sx, sy] = this._worldToScreen(wx, wy);
      const dx = sx - mx;
      const dy = sy - my;
      const d2 = dx * dx + dy * dy;
      if (d2 < bestD2) {
        bestD2 = d2;
        best = pts[i];
      }
    }
    return best;
  }

  _draw3D(ctx, pts, idxById, gKeys, gColors) {
    const ct = ATLAS;

    // Subtle 3D orbital wireframe guide ring on Y=0 plane
    ctx.strokeStyle = ct.grid;
    ctx.lineWidth = 1;
    ctx.beginPath();
    let started = false;
    for (let s = 0; s <= 64; s++) {
      const a = (s / 64) * Math.PI * 2;
      const pr = this._project3D(Math.cos(a) * 1.05, 0, Math.sin(a) * 1.05);
      if (!pr) continue;
      if (!started) {
        ctx.moveTo(pr.sx, pr.sy);
        started = true;
      } else {
        ctx.lineTo(pr.sx, pr.sy);
      }
    }
    ctx.stroke();

    const q = this.search;
    const focus = this.hovered || this.selected;
    const gLabels = this.ptGroupLabel[this.colorMode] || gKeys;
    const items = [];
    const depths = [];
    for (let i = 0; i < pts.length; i++) {
      const p = pts[i];
      const [wx, wy, wz] = this._ptCoords3D(i);
      const pr = this._project3D(wx, wy, wz);
      if (!pr) continue;
      depths.push(pr.z);

      const glblText = gLabels[i] || "";
      const col = gColors[i] || "#7c7c86";
      const dimmed = !this.highlighted[i];
      const matched = Boolean(q && !dimmed);

      const isFocus = Boolean(focus && focus.id === p.id);
      let size = Math.max(9, Math.min(72, 20 * pr.persp * Math.pow(this.zoom3d, 0.45)));
      if (dimmed && !isFocus && !matched) size *= 0.72;
      if (matched) size = Math.max(size * 1.28, 28);
      if (isFocus) size = Math.max(size * 1.55, 58);

      const pad = size + 16;
      if (pr.sx < -pad || pr.sx > this.w + pad || pr.sy < -pad || pr.sy > this.h + pad) continue;

      items.push({ i, p, sx: pr.sx, sy: pr.sy, z: pr.z, persp: pr.persp, size, col, glbl: glblText, dimmed, matched, isFocus });
    }

    // Painter's algorithm: farthest first, keep focused cover last on top
    items.sort((a, b) => {
      if (a.isFocus !== b.isFocus) return a.isFocus ? 1 : -1;
      return b.z - a.z;
    });
    this._projected3d = items;

    // 3D nearest-neighbor constellation lines for focused cover
    if (focus) {
      const fi = idxById.get(focus.id);
      if (fi !== undefined) {
        const [fwx, fwy, fwz] = this._ptCoords3D(fi);
        const fp = this._project3D(fwx, fwy, fwz);
        if (fp) {
          ctx.save();
          ctx.strokeStyle = ct.accentLine;
          ctx.lineWidth = 1.4;
          for (const nid of focus.nn || []) {
            const ni = idxById.get(nid);
            if (ni === undefined) continue;
            const [nwx, nwy, nwz] = this._ptCoords3D(ni);
            const np = this._project3D(nwx, nwy, nwz);
            if (!np) continue;
            ctx.beginPath();
            ctx.moveTo(fp.sx, fp.sy);
            ctx.lineTo(np.sx, np.sy);
            ctx.stroke();
          }
          ctx.restore();
        }
      }
    }

    // Use the full cloud, including offscreen tracks, so zooming or panning
    // cannot change which sleeves are sharp. Rotate through a gradual focus falloff.
    if (!depths.length) return;
    depths.sort((a, b) => a - b);
    const nearZ = depths[Math.floor((depths.length - 1) * 0.12)];
    const farZ = depths[Math.floor((depths.length - 1) * 0.8)];
    const span = Math.max(0.08, farZ - nearZ);
    const smooth = (v) => {
      const t = Math.min(1, Math.max(0, v));
      return t * t * (3 - 2 * t);
    };

    // Draw floating CD covers with depth-of-field blur & distance fade
    const hasFilter = this.filterGroup !== null || Boolean(q) || Boolean(this.playlistFilter);
    ctx.imageSmoothingEnabled = true;
    for (const it of items) {
      const { p, sx, sy, z, size, col, dimmed, matched, isFocus } = it;
      const depth = isFocus || matched ? 0 : (z - nearZ) / span;
      const soft = smooth(depth / 0.47);
      const distant = smooth((depth - 0.42) / 0.58);
      const alpha = dimmed && !isFocus ? 0.09 : 1 - 0.22 * soft - 0.39 * distant;
      const isBlurredFar = distant > 0.5;
      const half = size / 2;
      const x = sx - half;
      const y = sy - half;
      const r = Math.max(2, Math.min(8, size * 0.12));

      ctx.save();
      ctx.globalAlpha = alpha;

      // Subtle vinyl disc peeking out to the right for closer / focused covers
      if (size >= 22 && soft < 1 && (!dimmed || isFocus || matched)) {
        ctx.globalAlpha = alpha * (1 - soft);
        const discR = size * 0.44;
        const discX = sx + size * 0.22;
        ctx.fillStyle = ct.discEdge;
        ctx.beginPath();
        ctx.arc(discX, sy, discR, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = ct.discHole;
        ctx.beginPath();
        ctx.arc(discX, sy, discR * 0.24, 0, Math.PI * 2);
        ctx.fill();
      }

      // Soft contact shadow separating front sleeves
      if (!dimmed && soft < 1) {
        ctx.globalAlpha = (1 - soft) * (ct.dark ? 0.8 : 0.36);
        ctx.fillStyle = ct.sleeveShadow;
        ctx.beginPath();
        ctx.roundRect(x - 1, y + 1, size + 2, size + 3, 2);
        ctx.fill();
      }
      ctx.globalAlpha = alpha;

      // Subtle elevation shadow for focused sleeves (no neon glow)
      if (isFocus) {
        ctx.shadowColor = ct.sleeveShadow;
        ctx.shadowBlur = 18;
      } else if (matched) {
        ctx.shadowColor = ct.sleeveShadow;
        ctx.shadowBlur = 10;
      }

      const cached = this._touchCoverCache(p.id);
      ctx.beginPath();
      ctx.roundRect(x, y, size, size, r);
      if (cached && cached !== "loading" && cached !== "error") {
        // Keep the near image opaque. Only blend the two adjacent focus levels.
        if (distant > 0) {
          ctx.globalAlpha = alpha * distant;
          ctx.drawImage(cached.far, x - size / 4, y - size / 4, size * 1.5, size * 1.5);
        }
        if (soft > 0 && distant < 1) {
          ctx.globalAlpha = alpha * soft * (1 - distant);
          ctx.drawImage(cached.mid, x - size / 4, y - size / 4, size * 1.5, size * 1.5);
        }
        if (soft < 1) {
          ctx.globalAlpha = alpha * (1 - soft);
          ctx.drawImage(cached.crisp, x, y, size, size);
        }
      } else {
        ctx.fillStyle = `${col}cc`;
        ctx.fill();
        if (size >= 14 && !isBlurredFar) {
          ctx.strokeStyle = "rgba(255,255,255,0.22)";
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.arc(sx, sy, size * 0.26, 0, Math.PI * 2);
          ctx.stroke();
        }
      }

      // Sleeve border (sharp archival framing)
      ctx.shadowBlur = 0;
      ctx.globalAlpha = alpha;
      ctx.beginPath();
      ctx.roundRect(x, y, size, size, 2);
      if (isFocus) {
        ctx.strokeStyle = ct.accent;
        ctx.lineWidth = 2.2;
      } else if (matched) {
        ctx.strokeStyle = ct.focusStroke;
        ctx.lineWidth = 1.6;
      } else if (hasFilter && !dimmed) {
        ctx.strokeStyle = starlight(col);
        ctx.lineWidth = isBlurredFar ? 0.9 : 1.4;
      } else if (this.colorMode !== "cluster") {
        ctx.strokeStyle = starlight(col);
        ctx.lineWidth = isBlurredFar ? 0.7 : 1.0;
      } else {
        ctx.globalAlpha = alpha * (1 - soft) * 0.72;
        ctx.strokeStyle = ct.sleeveBorder;
        ctx.lineWidth = 0.8;
      }
      ctx.stroke();
      ctx.restore();
    }

    // Hover tooltip in 3D mode
    if (this.hovered && this.hovered !== this.selected) {
      const fItem = items.find((it) => it.p === this.hovered);
      if (fItem) {
        const p = fItem.p;
        const extra = this.colorMode !== "cluster" ? ` · ${fItem.glbl}` : "";
        const label = `${p.title} — ${p.artist}${extra}`;
        ctx.font = '500 12px "HarmonyOS Sans SC", "PingFang SC", sans-serif';
        const tw = ctx.measureText(label).width;
        const bx = Math.min(this.w - tw - 28, Math.max(12, fItem.sx + fItem.size * 0.6));
        const by = Math.max(this._hudHeight + 6, fItem.sy - 14);
        ctx.fillStyle = ct.tipBg;
        ctx.strokeStyle = ct.tipBorder;
        ctx.beginPath();
        ctx.roundRect(bx, by, tw + 18, 26, 3);
        ctx.fill();
        ctx.stroke();
        ctx.fillStyle = ct.ink;
        ctx.fillText(label, bx + 9, by + 17);
      }
    }

    this._enqueueVisibleCovers3D(items);
  }

  // Cache the graph in world coordinates. Moving the camera translates one layer,
  // while the interactive canvas still handles dots, hits, labels and selection.
  _positionField(colors) {
    const layer = this.nebula;
    const scale = this._baseScale();
    const pts = this.data.points;
    if (!this.fieldCache || this.fieldCache.colors !== colors || this.fieldCache.scale !== scale || this.fieldCache.dpr !== this.dpr) {
      let extent = 1;
      for (const p of pts) extent = Math.max(extent, Math.abs(p.x), Math.abs(p.y));
      const half = Math.ceil(scale * extent + 60);
      const side = 2 * half;
      const pixels = Math.min(1900, Math.ceil(side * this.dpr));
      layer.width = layer.height = pixels;
      layer.style.width = layer.style.height = `${side}px`;
      const ctx = layer.getContext("2d");
      ctx.scale(pixels / side, pixels / side);
      const positions = pts.map((p, i) => ({
        x: half + scale * p.x, y: half + scale * p.y,
        col: starlight(colors[i]), weight: Math.min(1, this.incoming[i] / 12),
      }));
      this._drawGlows(ctx, positions);
      const limit = Math.min(92, scale * .23);
      const stride = Math.max(1, Math.ceil(pts.length / 1800));
      ctx.lineWidth = .7;
      ctx.strokeStyle = "#bbc6ff4a";
      ctx.beginPath();
      for (let i = 0; i < pts.length; i += stride) {
        const { x, y } = positions[i];
        for (const id of (pts[i].nn || []).slice(0, 2)) {
          const to = positions[this.indexById.get(id)];
          if (!to || (x - to.x) ** 2 + (y - to.y) ** 2 > limit * limit) continue;
          ctx.moveTo(x, y);
          ctx.lineTo(to.x, to.y);
        }
      }
      ctx.stroke();
      this.fieldCache = { colors, scale, half, dpr: this.dpr };
    }
    const [x, y] = this._worldToScreen(0, 0);
    const half = this.fieldCache.half * this.zoom;
    layer.style.transform = `translate3d(${x - half}px, ${y - half}px, 0) scale(${this.zoom})`;
    layer.style.opacity = Math.min(1, (SLEEVE_ZOOM - this.zoom) * 2.5);
  }

  _drawGlows(ctx, points) {
    ctx.save();
    const stride = Math.ceil(points.length / 2600) || 1;
    ctx.globalAlpha = Math.min(.56, this.w * this.h / (Math.min(points.length, 2600) * 2570));
    for (let i = 0; i < points.length; i += stride) {
      const { x, y, col: color, weight } = points[i];
      if (!this.glows.has(color)) this.glows.set(color, starGlow(color));
      const size = 58 + weight * 58;
      ctx.drawImage(this.glows.get(color), x - size / 2, y - size / 2, size, size);
    }
    ctx.restore();
  }

  _drawFamilyIndex(ctx, labels, points) {
    if (!labels.length || !points.length || this.w < 920 || this.h < 550) return false;
    const widest = Math.max(...labels.map(l => l.w)) + 44;
    let left = this.w, right = 0;
    for (const { x } of points) {
      left = Math.min(left, x);
      right = Math.max(right, x);
    }
    if (left < widest + 7 || right > this.w - widest - 7) return false;
    const top = Math.max(this._hudHeight + 60, this.h * .18);
    const bottom = this.h - Math.max(196, this.h * .226);
    const sorted = [...labels].sort((a, b) => a.x - b.x);
    const links = [];
    const half = Math.ceil(sorted.length / 2);
    if (bottom - top < (half - 1) * 38) return false;
    const spread = Math.min(bottom - top, (half - 1) * 75);
    ctx.save();
    for (const side of [-1, 1]) {
      const group = (side < 0 ? sorted.slice(0, half) : sorted.slice(half)).sort((a, b) => a.y - b.y);
      const anchor = side < 0 ? widest + 3 : this.w - widest - 3;
      group.forEach((item, i) => {
        const y = (top + bottom) * .5 + (i / Math.max(1, group.length - 1) - .5) * spread;
        ctx.strokeStyle = item.col + "74";
        ctx.lineWidth = .8;
        ctx.beginPath();
        ctx.moveTo(item.x, item.y);
        ctx.lineTo(anchor - side * 39, y);
        ctx.lineTo(anchor, y);
        ctx.stroke();
        ctx.fillStyle = item.col;
        ctx.beginPath();
        ctx.arc(anchor, y, 2, 0, Math.PI * 2);
        ctx.fill();
        links.push(`<button type="button" data-family="${item.id}"
          style="${side < 0 ? "left" : "right"}:30px; top:${Math.round(y - 10)}px; text-align:${side < 0 ? "left" : "right"}; color:${item.col}">
          ${esc(item.name)}<span>${htmlMsg("library.026", item.count)}</span>
        </button>`);
      });
    }
    ctx.restore();
    const html = links.join("");
    if (this.familyHtml !== html) {
      this.familyLinks.innerHTML = html;
      this.familyHtml = html;
    }
    if (this.familyLinks.hidden) this.familyLinks.hidden = false;
    return true;
  }

  draw() {
    // Playlist and projection changes can arrive while the almanac is open.
    if (!this.root.classList.contains("active") || !this.ctx || !this.data || !this.w || !this.h) return;
    if (this._rangesDataRef !== this.data) this._buildAxisRanges();
    if (this._groupsDataRef !== this.data) this._buildColorGroups();

    const ctx = this.ctx;
    const pts = this.data.points;
    const idxById = this.indexById;

    const gKeys = this.ptGroupKey[this.colorMode] || [];
    const gLabels = this.ptGroupLabel[this.colorMode] || gKeys;
    const gColors = this.ptGroupColor[this.colorMode] || [];

    ctx.clearRect(0, 0, this.w, this.h);
    const header = this.viewMode === "2d" && !this.route.length && !this.search &&
      !this.selected && this.zoom < 1.24 && !this.filterGroup && this._isEmbedView() &&
      Math.abs(this.camX) + Math.abs(this.camY) < .15;
    this.canvas.parentElement.classList.toggle("map-overview", header);
    if (!this.familyLinks.hidden && (!header || this.colorMode !== "cluster" || this.playlistFilter)) {
      this.familyLinks.hidden = true;
    }

    const overview = this.viewMode === "2d" && this._isEmbedView() && !this.route.length && this.zoom < SLEEVE_ZOOM;
    const field = overview && !this.rafId && !this.playlistFilter && !this.search && this.filterGroup === null;
    if (this.nebula.hidden !== !field) this.nebula.hidden = !field;
    if (field) this._positionField(gColors);

    if (this.viewMode === "3d") {
      this._draw3D(ctx, pts, idxById, gKeys, gColors);
      this._drawMiniMap3D(pts, gColors);
      return;
    }

    const ct = ATLAS;

    // Open L-style axis guides & dashed anchor crosshairs
    if (!this._isEmbedView()) {
      const [x0, yTop] = this._worldToScreen(-0.98, -0.98);
      const [x1, yBot] = this._worldToScreen(0.98, 0.98);
      const xDef = AXIS_BY_KEY[this.xAxis];
      const yDef = AXIS_BY_KEY[this.yAxis];
      const xR = this.axisRanges[this.xAxis];
      const yR = this.axisRanges[this.yAxis];

      ctx.setLineDash([4, 5]);
      ctx.strokeStyle = ct.gridStrong;
      ctx.lineWidth = 1;
      if (xDef && typeof xDef.anchor === "number" && xR) {
        const ax = ((xDef.anchor - xR.min) / (xR.max - xR.min)) * 1.9 - 0.95;
        const [sx] = this._worldToScreen(ax, 0);
        if (sx > x0 && sx < x1) {
          ctx.beginPath(); ctx.moveTo(sx, yTop); ctx.lineTo(sx, yBot); ctx.stroke();
        }
      }
      if (yDef && typeof yDef.anchor === "number" && yR) {
        const ay = -(((yDef.anchor - yR.min) / (yR.max - yR.min)) * 1.9 - 0.95);
        const [, sy] = this._worldToScreen(0, ay);
        if (sy > yTop && sy < yBot) {
          ctx.beginPath(); ctx.moveTo(x0, sy); ctx.lineTo(x1, sy); ctx.stroke();
        }
      }
      ctx.setLineDash([]);

      ctx.font = '500 11px "HarmonyOS Sans SC", "PingFang SC", sans-serif';
      const fmtVal = (def, v) => {
        if (!def || def.key === "embed") return "";
        const d = typeof def.digits === "number" ? def.digits : 1;
        return `${v.toFixed(d)}${def.unit || ""}`;
      };
      const gy = Math.min(this.h - this._xBarHeight - 8, yBot + 16);
      if (xDef.key !== "embed" && xR) {
        ctx.fillStyle = ct.inkMuted;
        ctx.textAlign = "left";
        ctx.fillText(`${xDef.low} ${fmtVal(xDef, xR.min)}`, x0, gy);
        ctx.textAlign = "right";
        ctx.fillText(`${fmtVal(xDef, xR.max)} ${xDef.high}`, x1, gy);
        ctx.fillStyle = ct.accent;
        ctx.textAlign = "center";
        ctx.fillText(xDef.label, (x0 + x1) / 2, gy);
      } else {
        ctx.fillStyle = ct.inkMuted;
        ctx.textAlign = "center";
        ctx.fillText(trText("map.095"), (x0 + x1) / 2, gy);
      }

      const gx = Math.min(this.w - this._yRailWidth - 6, x1 + 10);
      if (yDef.key !== "embed" && yR) {
        ctx.fillStyle = ct.inkMuted;
        ctx.textAlign = "left";
        ctx.fillText(`${yDef.high} ${fmtVal(yDef, yR.max)}`, gx, yTop + 10);
        ctx.fillText(`${yDef.low} ${fmtVal(yDef, yR.min)}`, gx, yBot);
        ctx.fillStyle = ct.accent;
        ctx.fillText(yDef.short, gx, (yTop + yBot) / 2 + 4);
      }
      ctx.textAlign = "left";
    }

    // Nearest-neighbor constellation lines for hovered or selected point
    const focus = this.hovered || this.selected;
    if (focus) {
      const fi = idxById.get(focus.id);
      const [fwx, fwy] = fi !== undefined ? this._ptCoords(fi) : [focus.x, focus.y];
      const [fx, fy] = this._worldToScreen(fwx, fwy);
      ctx.strokeStyle = ct.accentLine;
      ctx.lineWidth = 1.3;
      for (const nid of focus.nn || []) {
        const ni = idxById.get(nid);
        if (ni === undefined) continue;
        const [nwx, nwy] = this._ptCoords(ni);
        const [nx, ny] = this._worldToScreen(nwx, nwy);
        ctx.beginPath();
        ctx.moveTo(fx, fy);
        ctx.lineTo(nx, ny);
        ctx.stroke();
      }
    }

    const q = this.search;
    const activeDraw = [];
    const sleeves = [];
    for (let i = 0; i < pts.length; i++) {
      const p = pts[i];
      const [wx, wy] = this._ptCoords(i);
      const [sx, sy] = this._worldToScreen(wx, wy);
      if (sx < -20 || sx > this.w + 20 || sy < -20 || sy > this.h + 20) continue;

      const col = starlight(gColors[i] || ct.accent);
      const outOfPlaylist = Boolean(this.playlistFilter && !this.playlistFilter.idSet.has(p.id));
      const dimmed = !this.highlighted[i];
      const matched = Boolean(q && !dimmed);

      const isFocus = Boolean(focus && focus.id === p.id);
      if (!dimmed || isFocus || matched) {
        const weight = Math.min(1, this.incoming[i] / 12);
        activeDraw.push({ x: sx, y: sy, col, isFocus, matched, outOfPlaylist, weight });
        if (this.zoom >= SLEEVE_ZOOM && !outOfPlaylist) {
          sleeves.push({ p, x: sx, y: sy, priority: isFocus ? 3 : this.selected === p ? 2 : matched ? 1 : 0 });
        }
      } else {
        ctx.globalAlpha = outOfPlaylist ? 0.36 : 0.16;
        ctx.fillStyle = outOfPlaylist ? ct.outOfPl : col;
        ctx.beginPath();
        ctx.arc(sx, sy, Math.min(3.6, 2.2 + this.zoom * 0.34), 0, Math.PI * 2);
        ctx.fill();
      }
    }

    const hasPl = Boolean(this.playlistFilter);
    if (overview && !field && !this.rafId) this._drawGlows(ctx, activeDraw);
    for (const { x: sx, y: sy, col, isFocus, matched, outOfPlaylist, weight } of activeDraw) {
      const baseR = Math.min(3.8, 1.25 + weight * 1.9 + this.zoom * .47) + (hasPl && !outOfPlaylist ? 0.55 : 0);
      const rad = isFocus ? 6.2 : matched ? 4.6 : baseR;
      ctx.globalAlpha = isFocus || matched ? 1.0 : hasPl && !outOfPlaylist ? 0.96 : this.filterGroup !== null ? 0.92 : .84 + .16 * weight;
      ctx.fillStyle = outOfPlaylist && !isFocus ? ct.outOfPl : col;
      ctx.beginPath();
      ctx.arc(sx, sy, rad, 0, Math.PI * 2);
      ctx.fill();
      if (overview && weight >= .75) {
        ctx.fillStyle = "#fff";
        ctx.beginPath();
        ctx.arc(sx, sy, rad * .52, 0, Math.PI * 2);
        ctx.fill();
      }
      if (isFocus || matched) {
        ctx.strokeStyle = ct.focusStroke;
        ctx.lineWidth = isFocus ? 1.8 : 1.1;
        ctx.stroke();
      }
    }
    ctx.globalAlpha = 1;

    this._drawSleeves(ctx, sleeves, ct);
    this._drawRoute(ctx, idxById, ct);
    if (this.zoom < FULL_SLEEVE_ZOOM && !this.route.length && !this.search && !this.playlistFilter && this.colorMode === "cluster" && this._isEmbedView()) {
      ctx.font = '600 11px "HarmonyOS Sans SC", "PingFang SC", "Microsoft YaHei UI", sans-serif';
      const items = [];
      for (const c of this.data.clusters) {
        if (c.sound_count === 0) continue;
        if (this.filterGroup !== null && this.filterGroup !== String(c.id)) continue;
        const [sx, sy] = this._worldToScreen(c.cx, c.cy);
        if (sx < this._railWidth || sx > this.w - 30 || sy < this._hudHeight || sy > this.h - 32) continue;
        const col = starlight(CLUSTER_PALETTE[c.id % CLUSTER_PALETTE.length] || c.color);
        const tw = ctx.measureText(c.name).width;
        const bw = tw + 16;
        const bh = 20;
        items.push({ id: c.id, name: c.name, col, count: c.sound_count ?? c.count, x: sx, y: sy, w: bw, h: bh });
      }
      const indexVisible = header && !this.root.querySelector(".map-legend").open &&
        this._drawFamilyIndex(ctx, items, activeDraw);
      if (indexVisible) items.length = 0;
      else this.familyLinks.hidden = true;
      items.sort((a, b) => b.count - a.count);
      const placed = [];
      const pad = 4;
      for (const it of items) {
        let px = it.x;
        let py = it.y;
        const overlaps = (cx, cy) =>
          placed.some(
            (q) => Math.abs(cx - q.x) < (it.w + q.w) / 2 + pad && Math.abs(cy - q.y) < (it.h + q.h) / 2 + pad
          );
        if (overlaps(px, py) || px - it.w / 2 <= this._railWidth || px + it.w / 2 >= this.w - 10 || py - it.h / 2 < this._hudHeight) {
          let found = false;
          for (let step = 1; step <= 6 && !found; step++) {
            const dy = step * 22;
            const dx = step * 18;
            const tries = [
              [px, py - dy], [px, py + dy],
              [px - dx, py - dy * 0.5], [px + dx, py - dy * 0.5],
              [px - dx, py + dy * 0.5], [px + dx, py + dy * 0.5],
              [px - dx * 1.4, py], [px + dx * 1.4, py],
            ];
            for (const [tx, ty] of tries) {
              if (tx - it.w / 2 < this._railWidth + 4 || tx + it.w / 2 > this.w - 10) continue;
              if (ty - it.h / 2 < this._hudHeight + 4 || ty + it.h / 2 > this.h - 24) continue;
              if (!overlaps(tx, ty)) {
                px = tx;
                py = ty;
                found = true;
                break;
              }
            }
          }
          if (!found) continue;
        }
        placed.push({ ...it, x: px, y: py });
      }
      ctx.globalAlpha = 1 - this._sleeveOpacity();
      for (const it of placed) {
        const bx = it.x - it.w / 2;
        const by = it.y - it.h / 2;
        ctx.fillStyle = ct.pillBg;
        ctx.beginPath();
        ctx.roundRect(bx, by, it.w, it.h, 10);
        ctx.fill();

        ctx.fillStyle = it.col;
        ctx.textAlign = "center";
        ctx.fillText(it.name, it.x, it.y + 3.8);
      }
      ctx.textAlign = "left";
      ctx.globalAlpha = 1;
    }

    // Hover tooltip
    if (this.hovered && this.hovered !== this.selected) {
      const p = this.hovered;
      const hi = idxById.get(p.id);
      const [hwx, hwy] = hi !== undefined ? this._ptCoords(hi) : [p.x, p.y];
      const [sx, sy] = this._worldToScreen(hwx, hwy);
      const extraParts = [];
      if (hi !== undefined && this.colorMode !== "cluster") extraParts.push(gLabels[hi]);
      const fmtTipAxis = (k) => {
        const def = AXIS_BY_KEY[k];
        if (!def || k === "embed" || !def.get) return null;
        const v = def.get(p);
        if (!Number.isFinite(v)) return trText("map.096", def.label);
        const d = typeof def.digits === "number" ? def.digits : 2;
        return `${def.label}:${v.toFixed(d)}${def.unit || ""}`;
      };
      const xt = fmtTipAxis(this.xAxis);
      const yt = fmtTipAxis(this.yAxis);
      if (xt) extraParts.push(xt);
      if (yt && yt !== xt) extraParts.push(yt);
      const extra = extraParts.length ? ` · ${extraParts.join(" · ")}` : "";
      const label = `${p.title} — ${p.artist}${extra}`;
      ctx.font = '500 12px "HarmonyOS Sans SC", "PingFang SC", sans-serif';
      const tw = ctx.measureText(label).width;
      const bx = Math.min(this.w - tw - 28, Math.max(12, sx + 12));
      const by = Math.max(this._hudHeight + 6, sy - 28);
      ctx.fillStyle = ct.tipBg;
      ctx.strokeStyle = ct.tipBorder;
      ctx.beginPath();
      ctx.roundRect(bx, by, tw + 18, 26, 8);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = ct.ink;
      ctx.fillText(label, bx + 9, by + 17);
    }
  }

  _drawMiniMap3D(pts, gColors) {
    const mctx = this.minimapCtx;
    if (!mctx) return;
    const S = 136;
    const cx = S / 2;
    const cy = S / 2;
    const rUnit = 46;

    const ct = ATLAS;
    mctx.clearRect(0, 0, S, S);

    // Subtle circular bounding frame
    mctx.strokeStyle = ct.gridStrong;
    mctx.lineWidth = 1;
    mctx.beginPath();
    mctx.arc(cx, cy, rUnit + 8, 0, Math.PI * 2);
    mctx.stroke();

    const cosY = Math.cos(this.yaw);
    const sinY = Math.sin(this.yaw);
    const cosP = Math.cos(this.pitch);
    const sinP = Math.sin(this.pitch);
    const proj = (wx, wy, wz) => {
      const x1 = wx * cosY + wz * sinY;
      const z1 = -wx * sinY + wz * cosY;
      const y2 = wy * cosP - z1 * sinP;
      const z2 = wy * sinP + z1 * cosP;
      const p = 3.2 / (3.2 + z2);
      return [cx + x1 * rUnit * p, cy + y2 * rUnit * p, z2];
    };

    // Draw albums as tiny depth-sorted dots
    const q = this.search;
    const focus = this.hovered || this.selected;
    const dots = [];
    for (let i = 0; i < pts.length; i++) {
      const p = pts[i];
      const [wx, wy, wz] = this._ptCoords3D(i);
      const [sx, sy, z] = proj(wx, wy, wz);
      const col = gColors[i] || "#7c7c86";
      const dimmed = !this.highlighted[i];
      const matched = Boolean(q && !dimmed);
      const isFocus = Boolean(focus && focus.id === p.id);
      dots.push([sx, sy, z, col, dimmed, matched, isFocus]);
    }
    dots.sort((a, b) => {
      if (a[6] !== b[6]) return a[6] ? 1 : -1;
      return b[2] - a[2];
    });
    for (const [sx, sy, z, col, dimmed, matched, isFocus] of dots) {
      const dAlpha = Math.max(0.28, Math.min(0.92, 0.96 - (z + 1.0) * 0.3));
      mctx.globalAlpha = isFocus || matched ? 1.0 : dimmed ? 0.14 : dAlpha;
      mctx.fillStyle = isFocus ? ct.accent : matched ? ct.ink : starlight(col);
      mctx.beginPath();
      mctx.arc(sx, sy, isFocus ? 3.2 : matched ? 2.1 : 1.15, 0, Math.PI * 2);
      mctx.fill();
    }
    mctx.globalAlpha = 1;

    // Draw 3D coordinate axes (negative faint, positive solid + label)
    const xLabel = this.xAxis === "embed" ? "X" : (AXIS_BY_KEY[this.xAxis]?.short || "X");
    const yLabel = this.yAxis === "embed" ? "Y" : (AXIS_BY_KEY[this.yAxis]?.short || "Y");
    const zLabel = this._hasNative3D() ? "Z" : trText("library.021");
    const axes = [
      { v: [1, 0, 0], col: "#e87373", lbl: xLabel },
      { v: [0, -1, 0], col: "#78c99d", lbl: yLabel },
      { v: [0, 0, 1], col: "#62c5e8", lbl: zLabel },
    ];
    axes.sort((a, b) => proj(...b.v)[2] - proj(...a.v)[2]);

    const [ox, oy] = proj(0, 0, 0);
    mctx.font = "600 9.5px system-ui, 'PingFang SC', 'Microsoft YaHei UI', sans-serif";
    mctx.textAlign = "center";
    mctx.textBaseline = "middle";
    for (const ax of axes) {
      const [px, py] = proj(ax.v[0] * 1.1, ax.v[1] * 1.1, ax.v[2] * 1.1);
      const [nx, ny] = proj(-ax.v[0] * 0.85, -ax.v[1] * 0.85, -ax.v[2] * 0.85);
      // Negative faint axis
      mctx.strokeStyle = `${ax.col}38`;
      mctx.lineWidth = 1;
      mctx.setLineDash([2, 2]);
      mctx.beginPath();
      mctx.moveTo(ox, oy);
      mctx.lineTo(nx, ny);
      mctx.stroke();
      mctx.setLineDash([]);
      // Positive solid axis
      mctx.strokeStyle = ax.col;
      mctx.lineWidth = 1.5;
      mctx.beginPath();
      mctx.moveTo(ox, oy);
      mctx.lineTo(px, py);
      mctx.stroke();
      // Axis tip dot
      mctx.fillStyle = ax.col;
      mctx.beginPath();
      mctx.arc(px, py, 2.1, 0, Math.PI * 2);
      mctx.fill();
      // Label slightly beyond tip
      const [lx, ly] = proj(ax.v[0] * 1.32, ax.v[1] * 1.32, ax.v[2] * 1.32);
      mctx.fillText(
        ax.lbl,
        Math.max(12, Math.min(S - 12, lx)),
        Math.max(10, Math.min(S - 10, ly))
      );
    }
    // Origin dot
    mctx.fillStyle = ct.inkMuted;
    mctx.beginPath();
    mctx.arc(ox, oy, 1.8, 0, Math.PI * 2);
    mctx.fill();
  }

  _playPoint(p) {
    if (!p) return;
    player.play({
      id: p.id,
      title: p.title,
      artist: p.artist,
      bpm: p.bpm,
      duration_sec: p.duration_sec,
      chorus_start_sec: p.chorus_start_sec,
      preview_start_sec: p.preview_start_sec,
      cover_url: `/api/cover/${p.id}`,
      audio_url: `/api/audio/${p.id}`,
    });
  }

  _updateCard() {
    const card = this.root.querySelector("#map-card");
    if (!card) return;
    this.root.querySelectorAll("[data-stop]").forEach(btn => {
      btn.classList.toggle("current", this.route[Number(btn.dataset.stop)] === this.selected);
    });
    if (!this.selected) {
      card.classList.add("hidden");
      return;
    }
    const p = this.selected;
    const idx = this.data.points.indexOf(p);
    const famCol = this.ptGroupColor.cluster[idx];
    const family = this.ptGroupLabel.cluster[idx];
    const activeLbl = idx >= 0 && this.colorMode !== "cluster" ? this.ptGroupLabel[this.colorMode]?.[idx] : null;
    const activeCol = idx >= 0 && this.colorMode !== "cluster" ? this.ptGroupColor[this.colorMode]?.[idx] : null;
    card.dataset.songId = p.id;
    card.classList.remove("hidden");
    card.innerHTML = `
      <div style="display:flex;gap:12px;align-items:center;margin-bottom:12px;">
        <img src="/api/cover/${p.id}" style="width:54px;height:54px;border-radius:2px;object-fit:cover;flex-shrink:0;" alt=""/>
        <div style="min-width:0;flex:1;">
          <div style="font-weight:500;font-size:14.5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${esc(p.title)}</div>
          <div class="muted" style="font-size:12px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${esc(p.artist)}</div>
        </div>
        <button class="icon-btn" id="map-card-close" style="width:26px;height:26px;">×</button>
      </div>
      <div style="display:flex;flex-wrap:wrap;gap:5px;margin-bottom:12px;">
        <span class="chip" style="border-color:color-mix(in srgb, ${famCol} 42%, transparent);color:color-mix(in srgb, ${famCol} calc(100% - var(--pigment-mix)), var(--ink) var(--pigment-mix))">${esc(family)}</span>
        ${activeLbl && activeCol ? `<span class="chip" style="border-color:color-mix(in srgb, ${activeCol} 42%, transparent);color:color-mix(in srgb, ${activeCol} calc(100% - var(--pigment-mix)), var(--ink) var(--pigment-mix))">${esc(activeLbl)}</span>` : ""}
        ${p.mood && activeLbl !== p.mood ? `<span class="chip">${esc(p.mood)}</span>` : ""}
        ${p.bpm ? `<span class="chip tnum">${Math.round(p.bpm)} BPM</span>` : ""}
        ${p.lang && activeLbl !== p.lang ? `<span class="chip">${esc(p.lang)}</span>` : ""}
      </div>
      <div style="display:flex;gap:8px;">
        <button class="btn ghost sm" style="flex:1" id="map-card-play">${htmlMsg("audition.002")}</button>
        <button class="btn primary sm" style="flex:1" id="map-card-roam">${htmlMsg("library.052")}</button>
      </div>
    `;
    card.querySelector("#map-card-close").addEventListener("click", () => {
      this.selected = null;
      this._updateCard();
      this.draw();
    });
    card.querySelector("#map-card-play").addEventListener("click", () => {
      this._playPoint(p);
    });
    card.querySelector("#map-card-roam").addEventListener("click", () => this.onRoam(p.id));
  }
}
