import { trText } from "./i18n.js";
import { sampleCovers } from "./cover-tint.js";

// De-duplication can pick a replacement from an earlier block. Keep the physical
// order of sleeves aligned with the list and its jump rail.
export function librarySleeves(rows, limit = 15) {
  const picked = new Set(sampleCovers(rows, limit));
  const sleeves = [];
  for (let i = 0; i < rows.length && picked.size; i++) {
    if (picked.delete(rows[i])) sleeves.push({ track: rows[i], index: i });
  }
  return sleeves;
}

export function listeningTime(rows) {
  let seconds = 0, known = 0;
  for (const track of rows) {
    const value = Number(track.duration_sec);
    if (!Number.isFinite(value) || value <= 0) continue;
    seconds += value;
    known++;
  }
  if (!known) return "";
  const minutes = Math.floor(seconds / 60);
  const hours = Math.floor(minutes / 60);
  const parts = [];
  if (hours) parts.push(trText("library-display.001", hours));
  if (minutes % 60) parts.push(trText("library-display.002", minutes % 60));
  if (!minutes || (!hours && seconds % 60 >= 1)) parts.push(trText("library-display.003", Math.floor(seconds % 60)));
  return (known < rows.length ? trText("library-display.004") : "") + parts.join(" ");
}

export function durationGroup(seconds) {
  if (!Number.isFinite(seconds) || seconds <= 0) return "—";
  if (seconds < 120) return "<2′";
  if (seconds >= 480) return "8′+";
  return Math.floor(seconds / 60) + "′";
}
