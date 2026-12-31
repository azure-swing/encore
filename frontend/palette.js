import { trText, onLanguage } from "./i18n.js";
// Single source of truth for Encore semantic palettes across Library, Map, and Charts.
// Calibrated for Cool Optical White (#ffffff) and Pure Obsidian (#0d0e11).

const QUAD_DEFS = [
  { id: "bright", labelKey: "library.116", descKey: "palette.001", legacy: "热烈", color: "#d95f43" },
  { id: "calm", labelKey: "library.118", descKey: "palette.002", legacy: "惬意", color: "#22966e" },
  { id: "quiet", labelKey: "library.117", descKey: "palette.003", legacy: "忧郁", color: "#3867d6" },
  { id: "intense", labelKey: "library.115", descKey: "palette.004", legacy: "激荡", color: "#7950c4" },
  { id: "neutral", labelKey: "palette.005", descKey: "palette.006", legacy: "平和", color: "#7a8291" },
];

export let QUAD_META;
onLanguage(() => {
  QUAD_META = QUAD_DEFS.map((q) => ({
    id: q.id,
    key: trText(q.labelKey),
    color: q.color,
    desc: trText(q.descKey),
  }));
});

export let QUAD_ORDER;
onLanguage(() => { QUAD_ORDER = [trText("library.116"), trText("library.115"), trText("library.117"), trText("library.118"), trText("palette.005")]; });
export let QUAD_COLOR;
onLanguage(() => { QUAD_COLOR = Object.fromEntries(QUAD_META.map((q) => [q.key, q.color])); });
export let QUAD_DESC;
onLanguage(() => { QUAD_DESC = Object.fromEntries(QUAD_META.map((q) => [q.key, q.desc])); });

export function quadIdOf(value) {
  if (!value) return null;
  const def = QUAD_DEFS.find((q) => q.id === value || q.legacy === value || trText(q.labelKey) === value);
  return def ? def.id : null;
}

export function quadLabelOf(value) {
  const id = quadIdOf(value);
  if (!id) return null;
  const def = QUAD_DEFS.find((q) => q.id === id);
  return def ? trText(def.labelKey) : null;
}

export const VAL_ANCHOR = 2.5;
export const ENG_ANCHOR = 2.75;

export function moodQuadrant(point) {
  const valence = point.mood_axes?.[0] ?? point.valence;
  if (point.has_tags === false || !Number.isFinite(valence) || !Number.isFinite(point.energy)) return "";
  const dv = valence - VAL_ANCHOR, de = point.energy - ENG_ANCHOR;
  if (Math.abs(dv) < .3 && Math.abs(de) < .3) return trText("palette.005");
  if (dv >= 0) return de >= 0 ? trText("library.116") : trText("library.118");
  return de >= 0 ? trText("library.115") : trText("library.117");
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
