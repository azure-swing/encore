import { trText } from "./i18n.js";
/**
 * Pure Canvas 2D Wrapped-style Library Summary Poster (声音年鉴展报).
 * Renders a 1080 x 1620 archival summary poster synthesizing the entire
 * showcase: persona, top families, mood quadrant bar, extreme highlights,
 * contrast pair, rare IDF signatures, and miniature constellation map.
 */

import { AlmanacArt, scenePaint } from "./showcase-art.js";
import { buildChapters, collectionSummary, formatCount } from "./showcase-score.js";
import {
  FONT_MONO,
  FONT_SANS,
  FONT_SERIF,
  POSTER_THEMES,
  drawCoverBox,
  drawPosterAxes,
  drawPosterFooter,
  fitCanvasText,
  loadImage,
  openPoster,
} from "./poster-utils.js";

function renderAlmanacPrint(data) {
  const chapter = buildChapters(data).at(-1);
  const part = chapter.parts.at(-1);
  const paint = scenePaint("coda", part, 0);
  const ov = data.overview;
  const canvas = document.createElement("canvas");
  canvas.width = 1080;
  canvas.height = 1620;
  const ctx = canvas.getContext("2d");
  const print = document.createElement("canvas");
  print.width = print.height = 1080;
  const art = new AlmanacArt(print);
  art.setScene({ art: "coda", chapter, part, paint, index: 0 }, 1, true);
  art.draw(0, 0, 0, null, true);

  ctx.fillStyle = paint[0];
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  const write = (text, x, y, size, color, align = "left", maxWidth = 950) => {
    ctx.fillStyle = color;
    ctx.font = `700 ${size}px "Encore Jakarta", ${FONT_SANS}`;
    ctx.textAlign = align;
    ctx.fillText(fitCanvasText(ctx, text, maxWidth), x, y);
  };
  write(trText("showcase-poster.001"), 64, 90, 32, paint[1]);
  write(data.scope.label, 1016, 90, 26, paint[1], "right", 540);
  ctx.fillStyle = paint[1];
  ctx.fillRect(64, 126, 952, 2);
  write(part.title, 540, 298, 144, paint[1], "center");
  if (part.texture) write(part.texture, 540, 384, 54, paint[4], "center");
  ctx.drawImage(print, 12, 356, 1056, 1056);
  const mood = data.mood_climate?.dominant_quad;
  if (mood) write(trText("showcase-poster.002", mood.key, mood.pct, ov.family_count), 540, 1374, 32, paint[1], "center");
  ctx.fillStyle = paint[1];
  ctx.fillRect(64, 1418, 952, 2);
  const stats = [
    [formatCount(ov.track_count), trText("crate-card.009")],
    [formatCount(ov.artist_count), trText("library.015")],
    [ov.median_bpm || "—", trText("showcase-details.011")],
  ];
  stats.forEach(([value, label], i) => {
    const x = 205 + i * 335;
    write(value, x, 1520, 66, paint[4], "center", 310);
    write(label, x, 1570, 26, paint[1], "center");
  });
  return canvas;
}

async function renderShowcasePoster(data, themeKey = "obsidian") {
  if (themeKey === "almanac") return renderAlmanacPrint(data);
  const theme = POSTER_THEMES[themeKey] || POSTER_THEMES.obsidian;
  const W = 1080;
  const H = 1620;
  const pad = 74;
  const innerW = W - pad * 2;

  const canvas = document.createElement("canvas");
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext("2d");

  ctx.fillStyle = theme.bg;
  ctx.fillRect(0, 0, W, H);

  // Corner print ticks
  ctx.strokeStyle = theme.rule;
  ctx.lineWidth = 1;
  for (const [mx, my, dx, dy] of [
    [32, 32, 1, 1],
    [W - 32, 32, -1, 1],
    [32, H - 32, 1, -1],
    [W - 32, H - 32, -1, -1],
  ]) {
    ctx.beginPath();
    ctx.moveTo(mx, my + dy * 16);
    ctx.lineTo(mx, my);
    ctx.lineTo(mx + dx * 16, my);
    ctx.stroke();
  }

  const ov = data.overview || {};
  const gn = data.genres || {};
  const mc = data.mood_climate || {};
  const du = data.duel || {};
  const ce = data.center_and_edge || {};
  const ob = data.obsessions || {};
  const ct = data.contrasts || {};

  // Colophon header
  let y = 80;
  ctx.fillStyle = theme.accent;
  ctx.font = `500 17px ${FONT_SANS}`;
  ctx.fillText(trText("showcase-poster.003"), pad, y);
  ctx.fillStyle = theme.dim;
  ctx.textAlign = "right";
  ctx.fillText(fitCanvasText(ctx, data.scope?.label || trText("spotlight.001"), 320), W - pad, y);
  ctx.textAlign = "left";

  y += 22;
  ctx.strokeStyle = theme.rule;
  ctx.beginPath();
  ctx.moveTo(pad, y);
  ctx.lineTo(W - pad, y);
  ctx.stroke();

  // Headline + Star map badge
  y += 68;
  const mapR = 72;
  const headW = innerW - mapR * 2 - 44;
  ctx.fillStyle = theme.ink;
  ctx.font = `600 48px ${FONT_SERIF}`;
  ctx.fillText(fitCanvasText(ctx, ov.persona_title || trText("index.012"), headW), pad, y);

  y += 38;
  ctx.fillStyle = theme.muted;
  ctx.font = `400 20px ${FONT_SANS}`;
  ctx.fillText(fitCanvasText(ctx, collectionSummary(data), headW), pad, y);

  // Constellation stamp right
  const mcx = W - pad - mapR;
  const mcy = 186;
  ctx.save();
  ctx.strokeStyle = theme.rule;
  ctx.beginPath();
  ctx.arc(mcx, mcy, mapR, 0, Math.PI * 2);
  ctx.stroke();
  for (const p of (ov.star_points || []).slice(0, 320)) {
    ctx.fillStyle = p.c || theme.accent;
    ctx.globalAlpha = 0.72;
    ctx.beginPath();
    ctx.arc(mcx + p.x * (mapR * 0.84), mcy - p.y * (mapR * 0.84), 2.1, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.restore();

  // Big KPI Row
  y = 286;
  ctx.strokeStyle = theme.ruleSoft;
  ctx.beginPath();
  ctx.moveTo(pad, y);
  ctx.lineTo(W - pad, y);
  ctx.stroke();
  y += 34;

  const kpis = [
    [trText("crate-card.009"), trText("library.026", ov.track_count || 0)],
    [trText("showcase-poster.004"), trText("library-display.001", ov.total_hours || 0)],
    [trText("showcase-poster.005"), trText("showcase-poster.006", ov.artist_count || 0)],
    [trText("library.060"), trText("showcase-poster.007", ov.family_count || 0)],
    [trText("crate-card.006"), ov.median_bpm ? `${ov.median_bpm} BPM` : "—"],
  ];
  const kw = innerW / kpis.length;
  kpis.forEach(([k, v], i) => {
    const kx = pad + i * kw;
    ctx.fillStyle = theme.dim;
    ctx.font = `500 13px ${FONT_SANS}`;
    ctx.fillText(k, kx, y);
    ctx.fillStyle = theme.ink;
    ctx.font = `500 25px ${FONT_SANS}`;
    ctx.fillText(v, kx, y + 34);
  });

  // 4 Hero Vinyl Highlights (Anchor / Hottest / Darkest / Outlier)
  const heroItems = [
    ce.anchor ? { tag: trText("showcase-poster.008"), tr: ce.anchor.track } : null,
    du.hottest ? { tag: trText("showcase-poster.009"), tr: du.hottest.track } : null,
    du.darkest ? { tag: trText("showcase-poster.010"), tr: du.darkest.track } : null,
    ce.outlier ? { tag: trText("showcase-poster.011"), tr: ce.outlier.track } : null,
  ].filter(Boolean);

  const heroImgs = await Promise.all(heroItems.map((h) => loadImage(h.tr?.cover_url)));

  y += 74;
  ctx.strokeStyle = theme.rule;
  ctx.beginPath();
  ctx.moveTo(pad, y);
  ctx.lineTo(W - pad, y);
  ctx.stroke();
  y += 32;

  ctx.fillStyle = theme.dim;
  ctx.font = `500 13.5px ${FONT_SANS}`;
  ctx.fillText(trText("showcase-poster.012"), pad, y);
  y += 22;

  const hGap = 20;
  const hCols = Math.max(1, heroItems.length);
  const hSize = Math.min(218, Math.floor((innerW - hGap * (hCols - 1)) / hCols));
  heroItems.forEach((item, i) => {
    const hx = pad + i * (hSize + hGap);
    drawCoverBox(ctx, heroImgs[i], hx, y, hSize, theme, item.tr?.cluster_color);
    ctx.fillStyle = theme.accent;
    ctx.font = `500 12.5px ${FONT_SANS}`;
    ctx.fillText(item.tag, hx, y + hSize + 22);
    ctx.fillStyle = theme.ink;
    ctx.font = `500 16px ${FONT_SANS}`;
    ctx.fillText(fitCanvasText(ctx, item.tr?.title, hSize), hx, y + hSize + 44);
    ctx.fillStyle = theme.muted;
    ctx.font = `400 13px ${FONT_SANS}`;
    ctx.fillText(fitCanvasText(ctx, item.tr?.artist, hSize), hx, y + hSize + 64);
  });

  // Middle Split: Top Sound Families (left) + Mood Quadrants & 5 Axes (right)
  y += hSize + 96;
  ctx.strokeStyle = theme.rule;
  ctx.beginPath();
  ctx.moveTo(pad, y);
  ctx.lineTo(W - pad, y);
  ctx.stroke();
  y += 38;

  const colL = Math.floor(innerW * 0.48);
  const colRX = pad + colL + 44;
  const colRW = innerW - colL - 44;

  // Left: Top 5 Sound Families
  ctx.fillStyle = theme.dim;
  ctx.font = `500 13.5px ${FONT_SANS}`;
  ctx.fillText(trText("showcase-poster.013"), pad, y);
  let fy = y + 32;
  const fams = (gn.top_families || []).slice(0, 5);
  const maxPct = Math.max(1, ...fams.map((f) => Number(f.pct || 0)));
  for (const f of fams) {
    ctx.fillStyle = theme.ink;
    ctx.font = `500 15.5px ${FONT_SANS}`;
    ctx.fillText(fitCanvasText(ctx, f.name, colL - 80), pad, fy);
    ctx.fillStyle = theme.muted;
    ctx.font = `500 14px ${FONT_MONO}`;
    ctx.textAlign = "right";
    ctx.fillText(`${f.pct}%`, pad + colL, fy);
    ctx.textAlign = "left";

    ctx.fillStyle = theme.trackBg;
    ctx.fillRect(pad, fy + 10, colL, 6);
    ctx.fillStyle = f.color || theme.accent;
    ctx.fillRect(pad, fy + 10, Math.max(8, (f.pct / maxPct) * colL), 6);
    fy += 46;
  }

  // Right: Mood Quadrant stacked bar + 5 Axes (1-4 range)
  ctx.fillStyle = theme.dim;
  ctx.font = `500 13.5px ${FONT_SANS}`;
  ctx.fillText(trText("showcase-poster.014"), colRX, y);

  // Stacked quadrant bar
  let qy = y + 22;
  let qx = colRX;
  const quads = mc.quadrants || [];
  for (const q of quads) {
    const w = (Number(q.pct || 0) / 100) * colRW;
    if (w > 0.5) {
      ctx.fillStyle = q.color;
      ctx.fillRect(qx, qy, w, 10);
      qx += w;
    }
  }
  qy += 28;
  ctx.font = `400 12.5px ${FONT_SANS}`;
  let lx = colRX;
  for (const q of quads.slice(0, 4)) {
    ctx.fillStyle = q.color;
    ctx.fillRect(lx, qy - 9, 8, 8);
    ctx.fillStyle = theme.muted;
    const lbl = `${q.key} ${Math.round(q.pct)}%`;
    ctx.fillText(lbl, lx + 13, qy);
    lx += ctx.measureText(lbl).width + 26;
  }

  const ay = drawPosterAxes(ctx, theme, mc.avg_axes, colRX, qy + 38, colRW, true);

  // Lower band: Contrast highlight + Rare IDF Acoustic Obsessions
  y = Math.max(fy, ay) + 24;
  ctx.strokeStyle = theme.rule;
  ctx.beginPath();
  ctx.moveTo(pad, y);
  ctx.lineTo(W - pad, y);
  ctx.stroke();
  y += 36;

  const pair = ct.same_mood_diff_genre || ct.same_genre_diff_mood;
  ctx.fillStyle = theme.dim;
  ctx.font = `500 13.5px ${FONT_SANS}`;
  ctx.fillText(trText("showcase-poster.015"), pad, y);
  ctx.fillText(trText("showcase-poster.016"), colRX, y);

  if (pair) {
    ctx.fillStyle = theme.accent;
    ctx.font = `500 14px ${FONT_SANS}`;
    ctx.fillText(pair.title, pad, y + 32);
    ctx.fillStyle = theme.ink;
    ctx.font = `500 17px ${FONT_SANS}`;
    ctx.fillText(fitCanvasText(ctx, `${pair.track_a.title}  ×  ${pair.track_b.title}`, colL), pad, y + 60);
    ctx.fillStyle = theme.muted;
    ctx.font = `400 14px ${FONT_SANS}`;
    ctx.fillText(fitCanvasText(ctx, pair.explain?.summary || pair.tagline, colL), pad, y + 86);
  }

  let sy = y + 34;
  for (const s of (ob.signatures || []).slice(0, 4)) {
    ctx.fillStyle = theme.ink;
    ctx.font = `500 15px ${FONT_SANS}`;
    ctx.fillText(fitCanvasText(ctx, s.name, colRW - 90), colRX, sy);
    ctx.fillStyle = theme.dim;
    ctx.font = `400 13px ${FONT_MONO}`;
    ctx.textAlign = "right";
    ctx.fillText(trText("library.026", s.count), colRX + colRW, sy);
    ctx.textAlign = "left";
    sy += 28;
  }

  drawPosterFooter(ctx, theme, pad, H - 60, trText("showcase-poster.017"), new Date().toISOString().slice(0, 10));
  return canvas;
}

export function openShowcasePosterModal(data) {
  return openPoster({
    title: trText("showcase-poster.018"), subtitle: `${data.scope.label} · 1080 × 1620 PNG`,
    name: data.scope.label, fallback: "encore_almanac", suffix: "_almanac",
    theme: "almanac", themes: ["almanac", "paper", "obsidian"],
    render: key => renderShowcasePoster(data, key),
  });
}
