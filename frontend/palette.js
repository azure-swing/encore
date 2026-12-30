// Single source of truth for Encore semantic palettes across Library, Map, and Charts.
// Calibrated for Cool Optical White (#ffffff) and Pure Obsidian (#0d0e11).

export const QUAD_META = [
  { key: "热烈", color: "#d95f43", desc: "明朗 · 高能量" },
  { key: "惬意", color: "#22966e", desc: "明朗 · 低能量" },
  { key: "忧郁", color: "#3867d6", desc: "低沉 · 低能量" },
  { key: "激荡", color: "#7950c4", desc: "低沉 · 高能量" },
  { key: "平和", color: "#7a8291", desc: "情绪柔和均衡" },
];

export const QUAD_ORDER = ["热烈", "激荡", "忧郁", "惬意", "平和"];
export const QUAD_COLOR = Object.fromEntries(QUAD_META.map((q) => [q.key, q.color]));
export const QUAD_DESC = Object.fromEntries(QUAD_META.map((q) => [q.key, q.desc]));

export const VAL_ANCHOR = 2.5;
export const ENG_ANCHOR = 2.75;

export function moodQuadrant(point) {
  const valence = point.mood_axes?.[0] ?? point.valence;
  if (point.has_tags === false || !Number.isFinite(valence) || !Number.isFinite(point.energy)) return "";
  const dv = valence - VAL_ANCHOR, de = point.energy - ENG_ANCHOR;
  if (Math.abs(dv) < .3 && Math.abs(de) < .3) return "平和";
  if (dv >= 0) return de >= 0 ? "热烈" : "惬意";
  return de >= 0 ? "激荡" : "忧郁";
}

// Cool-balanced data pigments for Galaxy Map & Family dots
export const CLUSTER_PALETTE = [
  "#3867d6", // 0 cobalt
  "#219683", // 1 teal-emerald
  "#7950c4", // 2 indigo-violet
  "#d46b42", // 3 coral-amber
  "#2a8fb3", // 4 cerulean
  "#c4547e", // 5 muted rose
  "#4c9949", // 6 moss
  "#bd8c2a", // 7 studio amber
  "#5266c7", // 8 slate blue
  "#2f9664", // 9 jade
  "#b57452", // 10 bronze
  "#6e778a", // 11 graphite slate
  "#9c54ad", // 12 plum
  "#cf5151", // 13 vermilion
];

export const ACCENT_HEX = "#2f5be8";
