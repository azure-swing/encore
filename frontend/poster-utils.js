/**
 * Shared Canvas 2D primitives for printable gallery posters (crate archive card
 * and showcase almanac poster).
 */

export const POSTER_THEMES = {
  obsidian: {
    label: "深色",
    bg: "#0d0e11",
    panel: "#16181d",
    rule: "rgba(255, 255, 255, 0.12)",
    ruleSoft: "rgba(255, 255, 255, 0.06)",
    ink: "#f2f4f7",
    muted: "#949ba8",
    dim: "#626978",
    accent: "#6487f5",
    accentSoft: "rgba(100, 135, 245, 0.16)",
    trackBg: "rgba(255, 255, 255, 0.10)",
  },
  paper: {
    label: "浅色",
    bg: "#ffffff",
    panel: "#f6f7f9",
    rule: "rgba(15, 23, 42, 0.10)",
    ruleSoft: "rgba(15, 23, 42, 0.05)",
    ink: "#0f1115",
    muted: "#525866",
    dim: "#858c99",
    accent: "#2f5be8",
    accentSoft: "rgba(47, 91, 232, 0.11)",
    trackBg: "rgba(15, 23, 42, 0.08)",
  },
};

export const FONT_SANS = '"SF Pro Text", "HarmonyOS Sans SC", "PingFang SC", "Noto Sans SC", "Microsoft YaHei UI", sans-serif';
export const FONT_SERIF = '"SF Pro Display", "HarmonyOS Sans SC", "PingFang SC", "Noto Sans SC", "Microsoft YaHei UI", sans-serif';
export const FONT_MONO = '"SF Mono", "Cascadia Mono", Consolas, monospace';

export function loadImage(url) {
  return new Promise((resolve) => {
    if (!url) {
      resolve(null);
      return;
    }
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = url;
  });
}

export function fitCanvasText(ctx, text, maxW) {
  const s = String(text || "").trim();
  if (!s) return "";
  if (ctx.measureText(s).width <= maxW) return s;
  let lo = 0;
  let hi = s.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (ctx.measureText(s.slice(0, mid) + "…").width <= maxW) lo = mid;
    else hi = mid - 1;
  }
  return s.slice(0, Math.max(1, lo)) + "…";
}

export function drawCoverBox(ctx, img, x, y, size, theme, fallbackColor = "#525866", { circleFallback = false } = {}) {
  ctx.save();
  ctx.beginPath();
  ctx.rect(x, y, size, size);
  ctx.clip();
  if (img) {
    const scale = Math.max(size / img.width, size / img.height);
    const dw = img.width * scale;
    const dh = img.height * scale;
    ctx.drawImage(img, x + (size - dw) / 2, y + (size - dh) / 2, dw, dh);
  } else {
    ctx.fillStyle = theme.panel;
    ctx.fillRect(x, y, size, size);
    ctx.fillStyle = fallbackColor;
    if (circleFallback) {
      ctx.globalAlpha = 0.28;
      ctx.beginPath();
      ctx.arc(x + size / 2, y + size / 2, size * 0.26, 0, Math.PI * 2);
      ctx.fill();
    } else {
      ctx.globalAlpha = 0.25;
      ctx.fillRect(x, y, size, size);
    }
  }
  ctx.restore();
  ctx.strokeStyle = theme.rule;
  ctx.lineWidth = 1;
  ctx.strokeRect(x + 0.5, y + 0.5, size - 1, size - 1);
}
