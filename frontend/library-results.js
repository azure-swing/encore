import { trText } from "./i18n.js";
// Keep the playlist, optional favorites, sound filters and mood selection distinct.
// The compass describes the candidates *before* its own selection. Changing
// quadrants must not erase the counts of the other possible destinations.
export function inPlaylist(rows, playlist) {
  if (!playlist) return rows;
  const ids = new Set(playlist.track_ids);
  return rows.filter(t => ids.has(t.id));
}

export function inRegion(t, rect) {
  const { v0, v1, e0, e1 } = rect;
  return t.v6[0] >= v0 && t.v6[0] <= v1 && t.v6[5] >= e0 && t.v6[5] <= e1;
}

export function libraryResults(rows, { playlist, favorites, onlyFavorites, search, sound, sort, quad, spices, brush }) {
  const scope = inPlaylist(rows, playlist);
  const fields = {
    hasAlbum: scope.some(t => t.album),
    hasMood: scope.some(t => t.quad),
    hasEnergy: scope.some(t => Number.isFinite(t.v6[5])),
    hasValence: scope.some(t => Number.isFinite(t.v6[0])),
    hasFamily: scope.some(t => t.cluster_name && (t.has_tags || t.has_embedding)),
    hasTempo: scope.some(t => tempo(t) != null),
  };
  // A playlist can have less coverage than the library we just left.
  if ((sort === "energy" && !fields.hasEnergy) || (sort === "valence" && !fields.hasValence) ||
      (sort.startsWith("bpm_") && !fields.hasTempo) || (sort === "album" && !fields.hasAlbum) ||
      (sort === "match" && (!sound.vector || !sound.ranked.length))) sort = "default";
  const saved = scope.filter(t => favorites.has(t.id));
  const source = onlyFavorites ? saved : scope;
  const words = search.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const matches = sound.filter(words.length
    ? source.filter(t => words.every(w => t.searchText.includes(w)))
    : source, sort);
  const eligible = matches.filter(t => t.quad);
  const tones = [...spices].map(k => k.split(":").map(Number));
  const compass = tones.length ? eligible.filter(t =>
    tones.every(([axis, sign]) => Number.isFinite(t.v6[axis]) && (t.v6[axis] - 2.5) * sign >= .45)) : eligible;
  const counts = Object.create(null);
  for (const t of compass) counts[t.quad] = (counts[t.quad] || 0) + 1;
  const results = brush ? compass.filter(t => inRegion(t, brush))
    : quad ? compass.filter(t => t.quad === quad)
    : tones.length ? compass : matches;

  return {
    scope, sort, ...fields, savedCount: saved.length, compass, counts, results,
    taggedCount: eligible.length, matchCount: matches.length,
  };
}

function tempo(t) {
  return Number.isFinite(t.bpm) && t.bpm > 0 ? t.bpm : null;
}

export function sortValue(t, sort) {
  if (sort.startsWith("bpm_")) return tempo(t);
  if (sort.startsWith("duration_")) return t.duration_sec > 0 ? t.duration_sec : null;
  const value = t.v6[sort === "energy" ? 5 : 0];
  return Number.isFinite(value) ? value : null;
}

export function sortMetric(sort) {
  if (sort.startsWith("bpm_")) return trText("library.020");
  if (sort === "energy") return trText("library.021");
  if (sort === "valence") return trText("library.002");
  return "";
}

export function metricText(t, sort) {
  const value = sortValue(t, sort);
  if (value == null) return "—";
  return sort.startsWith("bpm_") ? `${value} BPM` : `${value.toFixed(2)} / 5`;
}

// Unknown values follow all measured values, even for ascending order.
export function sortByNumber(rows, sort) {
  const sign = sort.endsWith("_asc") ? 1 : -1;
  return [...rows].sort((a, b) => {
    const x = sortValue(a, sort), y = sortValue(b, sort);
    if (x == null || y == null) return Number(x == null) - Number(y == null);
    return sign * (x - y);
  });
}
