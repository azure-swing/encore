import { trText } from "./i18n.js";
/**
 * Pure Canvas 2D Swiss-editorial archive card renderer for Encore Crate Digging.
 * Generates high-resolution (1080 x 1520) printable gallery PNG cards in two
 * restrained themes: Obsidian (dark charcoal matte) and Archival Paper (warm ivory).
 */

import { fmtTime } from "./utils.js";
import { getTheme } from "./theme.js";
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

function drawWrappedText(ctx, text, x, y, maxW, lineH, maxLines = 2) {
  const chars = Array.from(String(text || "").trim());
  if (!chars.length) return y;
  let line = "";
  let lineCount = 0;
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    const next = line + ch;
    if (ctx.measureText(next).width > maxW && line) {
      lineCount += 1;
      if (lineCount >= maxLines) {
        ctx.fillText(fitCanvasText(ctx, line + chars.slice(i).join(""), maxW), x, y);
        return y + lineH;
      }
      ctx.fillText(line, x, y);
      y += lineH;
      line = ch;
    } else {
      line = next;
    }
  }
  if (line) {
    ctx.fillText(line, x, y);
    y += lineH;
  }
  return y;
}

function drawMiniStarMap(ctx, points, cx, cy, radius, theme) {
  ctx.save();
  ctx.strokeStyle = theme.rule;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.arc(cx, cy, radius, 0, Math.PI * 2);
  ctx.stroke();

  ctx.strokeStyle = theme.ruleSoft;
  ctx.beginPath();
  ctx.moveTo(cx - radius, cy);
  ctx.lineTo(cx + radius, cy);
  ctx.moveTo(cx, cy - radius);
  ctx.lineTo(cx, cy + radius);
  ctx.stroke();

  for (const p of points || []) {
    const px = cx + Number(p.x || 0) * (radius * 0.84);
    const py = cy - Number(p.y || 0) * (radius * 0.84);
    ctx.fillStyle = p.c || theme.accent;
    ctx.globalAlpha = 0.72;
    ctx.beginPath();
    ctx.arc(px, py, 2.2, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.restore();
}

async function renderArchiveCardCanvas({
  title,
  subtitle,
  personaTitle,
  personaLine,
  records = [],
  avgAxes = [],
  rareSignatures = [],
  miniPoints = [],
  avgBpm = null,
  totalDurationSec = 0,
  themeKey = "obsidian",
}) {
  const theme = POSTER_THEMES[themeKey] || POSTER_THEMES.obsidian;
  const W = 1080;
  const H = 1520;
  const pad = 76;
  const innerW = W - pad * 2;

  const canvas = document.createElement("canvas");
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext("2d");

  // Matte archival ground
  ctx.fillStyle = theme.bg;
  ctx.fillRect(0, 0, W, H);

  // Subtle corner registration marks (editorial print aesthetic)
  ctx.strokeStyle = theme.rule;
  ctx.lineWidth = 1;
  const mark = 16;
  for (const [mx, my, dx, dy] of [
    [34, 34, 1, 1],
    [W - 34, 34, -1, 1],
    [34, H - 34, 1, -1],
    [W - 34, H - 34, -1, -1],
  ]) {
    ctx.beginPath();
    ctx.moveTo(mx, my + dy * mark);
    ctx.lineTo(mx, my);
    ctx.lineTo(mx + dx * mark, my);
    ctx.stroke();
  }

  // Top colophon bar
  let y = 84;
  ctx.fillStyle = theme.accent;
  ctx.font = `500 18px ${FONT_SANS}`;
  ctx.fillText(trText("crate-card.001"), pad, y);
  const dateStr = new Date().toISOString().slice(0, 10).replaceAll("-", ".");
  ctx.fillStyle = theme.dim;
  ctx.textAlign = "right";
  ctx.fillText(dateStr, W - pad, y);
  ctx.textAlign = "left";

  y += 22;
  ctx.strokeStyle = theme.rule;
  ctx.beginPath();
  ctx.moveTo(pad, y);
  ctx.lineTo(W - pad, y);
  ctx.stroke();

  // Headline + miniature constellation stamp on top-right
  const hasMap = Array.isArray(miniPoints) && miniPoints.length >= 3;
  const headTextW = hasMap ? innerW - 190 : innerW;
  y += 66;
  ctx.fillStyle = theme.ink;
  ctx.font = `600 46px ${FONT_SERIF}`;
  ctx.fillText(fitCanvasText(ctx, title || trText("crate-card.002"), headTextW), pad, y);

  if (hasMap) {
    drawMiniStarMap(ctx, miniPoints, W - pad - 74, y + 32, 68, theme);
  }

  y += 42;
  if (personaTitle) {
    ctx.fillStyle = theme.accent;
    ctx.font = `500 24px ${FONT_SANS}`;
    ctx.fillText(fitCanvasText(ctx, personaTitle, headTextW), pad, y);
    y += 36;
  }

  ctx.fillStyle = theme.muted;
  ctx.font = `400 20px ${FONT_SANS}`;
  y = drawWrappedText(ctx, personaLine || subtitle || "", pad, y, headTextW, 30, 2);

  // Metric strip
  y = Math.max(y + 18, 294);
  ctx.strokeStyle = theme.ruleSoft;
  ctx.beginPath();
  ctx.moveTo(pad, y);
  ctx.lineTo(W - pad, y);
  ctx.stroke();
  y += 38;

  const totalMin = Math.max(1, Math.round((totalDurationSec || 0) / 60));
  const stats = [
    [trText("crate-card.003"), trText("crate-card.004", records.length)],
    [trText("crate-card.005"), trText("library-display.002", totalMin)],
    [trText("crate-card.006"), avgBpm ? `${Math.round(avgBpm)} BPM` : "—"],
    [trText("crate-card.007"), rareSignatures.slice(0, 2).map((s) => s.name).join(" / ") || trText("crate-card.008")],
  ];
  const colWidths = [150, 175, 165, innerW - 490];
  let sx = pad;
  stats.forEach(([k, v], idx) => {
    ctx.fillStyle = theme.dim;
    ctx.font = `500 13.5px ${FONT_SANS}`;
    ctx.fillText(k, sx, y);
    ctx.fillStyle = theme.ink;
    ctx.font = `500 20px ${FONT_SANS}`;
    ctx.fillText(fitCanvasText(ctx, v, colWidths[idx] - 12), sx, y + 30);
    sx += colWidths[idx];
  });

  // Cover showcase strip (up to 6 crisp 1:1 sleeves in 3x2 or 4x1 architectural grid)
  const shownCovers = records.slice(0, 6);
  const imgs = await Promise.all(shownCovers.map((r) => loadImage(r.cover_url)));

  y += 66;
  ctx.strokeStyle = theme.rule;
  ctx.beginPath();
  ctx.moveTo(pad, y);
  ctx.lineTo(W - pad, y);
  ctx.stroke();
  y += 30;

  const cols = shownCovers.length <= 3 ? Math.max(1, shownCovers.length) : 3;
  const rows = Math.ceil(shownCovers.length / cols);
  const gap = 22;
  const cellW = Math.floor((innerW - gap * (cols - 1)) / cols);
  const coverSz = Math.min(cellW, rows === 1 ? 290 : 210);

  if (shownCovers.length > 0) {
    const gridW = cols * coverSz + (cols - 1) * gap;
    const startX = pad + Math.floor((innerW - gridW) / 2);
    for (let i = 0; i < shownCovers.length; i++) {
      const r = shownCovers[i];
      const col = i % cols;
      const row = Math.floor(i / cols);
      const cx = startX + col * (coverSz + gap);
      const cy = y + row * (coverSz + 58);
      drawCoverBox(ctx, imgs[i], cx, cy, coverSz, theme, r.cluster_color, { circleFallback: true });

      ctx.fillStyle = theme.ink;
      ctx.font = `500 16px ${FONT_SANS}`;
      ctx.fillText(fitCanvasText(ctx, r.title, coverSz), cx, cy + coverSz + 22);
      ctx.fillStyle = theme.muted;
      ctx.font = `400 13.5px ${FONT_SANS}`;
      ctx.fillText(fitCanvasText(ctx, r.artist, coverSz), cx, cy + coverSz + 42);
    }
    y += rows * (coverSz + 58) + 8;
  }

  // Lower editorial split: Tracklist Index (left) + 5 Bipolar Axes (right)
  ctx.strokeStyle = theme.rule;
  ctx.beginPath();
  ctx.moveTo(pad, y);
  ctx.lineTo(W - pad, y);
  ctx.stroke();
  y += 38;

  const leftW = Math.floor(innerW * 0.56);
  const rightX = pad + leftW + 44;
  const rightW = innerW - leftW - 44;

  // Left: catalog track list (up to 8 entries)
  ctx.fillStyle = theme.dim;
  ctx.font = `500 13.5px ${FONT_SANS}`;
  ctx.fillText(trText("crate-card.009"), pad, y);
  let ty = y + 32;
  const maxList = Math.min(records.length, 8);
  for (let i = 0; i < maxList; i++) {
    const r = records[i];
    ctx.fillStyle = theme.accent;
    ctx.font = `500 14px ${FONT_MONO}`;
    ctx.fillText(String(i + 1).padStart(2, "0"), pad, ty);

    ctx.fillStyle = theme.ink;
    ctx.font = `500 16.5px ${FONT_SANS}`;
    const metaRight = r.duration_sec ? fmtTime(r.duration_sec) : "";
    ctx.fillText(fitCanvasText(ctx, `${r.title} — ${r.artist}`, leftW - 96), pad + 34, ty);

    ctx.fillStyle = theme.dim;
    ctx.font = `400 14px ${FONT_MONO}`;
    ctx.textAlign = "right";
    ctx.fillText(metaRight, pad + leftW, ty);
    ctx.textAlign = "left";

    ty += 34;
  }
  if (records.length > maxList) {
    ctx.fillStyle = theme.dim;
    ctx.font = `400 14px ${FONT_SANS}`;
    ctx.fillText(trText("crate-card.010", records.length), pad + 34, ty + 4);
  }

  // Right: 5 Bipolar Mood Axes
  ctx.fillStyle = theme.dim;
  ctx.font = `500 13.5px ${FONT_SANS}`;
  ctx.fillText(trText("crate.042"), rightX, y);
  drawPosterAxes(ctx, theme, avgAxes, rightX, y + 34, rightW);
  drawPosterFooter(ctx, theme, pad, H - 64, trText("crate-card.011"), trText("crate-card.012"));
  return canvas;
}

export function openArchiveCardModal(payload) {
  return openPoster({
    title: trText("crate-card.013"), subtitle: trText("crate-card.014"),
    name: payload.title, fallback: "encore_crate",
    theme: getTheme() === "dark" ? "obsidian" : "paper", themes: ["paper", "obsidian"],
    render: themeKey => renderArchiveCardCanvas({ ...payload, themeKey }),
  });
}
