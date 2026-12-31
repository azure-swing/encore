import { trText, htmlMsg, onLanguage } from "./i18n.js";
/**
 * Shared Canvas 2D primitives for printable gallery posters (crate archive card
 * and showcase almanac poster).
 */

import { esc, toast } from "./utils.js";

export let POSTER_THEMES;
onLanguage(() => { POSTER_THEMES = {
  obsidian: {
    label: trText("index.051"),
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
    label: trText("index.050"),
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
}; });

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

export function drawPosterAxes(ctx, theme, axes, x, y, width, compact = false) {
  const inset = compact ? 42 : 46;
  const tick = compact ? 3 : 4;
  const font = (compact ? "13.5px " : "14px ") + FONT_SANS;
  const barX = x + inset, barW = width - 2 * inset, middle = x + width / 2;
  for (const axis of (axes || []).slice(0, 5)) {
    const value = typeof axis.value === "number" ? axis.value : 2.5;
    const pos = Math.max(0, Math.min(1, (value - 1) / 3));
    const left = axis.left_color || theme.accent, right = axis.right_color || theme.accent;
    ctx.fillStyle = value < 1 ? left : theme.muted;
    ctx.font = (value < 1 ? "600 " : "400 ") + font;
    ctx.fillText(axis.left, x, y);
    ctx.fillStyle = value > 4 ? right : theme.muted;
    ctx.font = (value > 4 ? "600 " : "400 ") + font;
    ctx.textAlign = "right";
    ctx.fillText(axis.right, x + width, y);
    ctx.textAlign = "left";

    const barY = y - 6, end = barX + barW * pos;
    ctx.fillStyle = theme.trackBg;
    ctx.fillRect(barX, barY, barW, 5);
    ctx.fillStyle = theme.rule;
    ctx.fillRect(middle - 0.5, barY - tick, 1, 5 + tick * 2);
    ctx.fillStyle = pos >= 0.5 ? right : left;
    ctx.fillRect(Math.min(middle, end), barY, Math.max(3, Math.abs(end - middle)), 5);
    y += compact ? 34 : 44;
  }
  return y;
}

export function drawPosterFooter(ctx, theme, pad, y, left, right) {
  const edge = ctx.canvas.width - pad;
  ctx.strokeStyle = theme.ruleSoft;
  ctx.beginPath();
  ctx.moveTo(pad, y - 26);
  ctx.lineTo(edge, y - 26);
  ctx.stroke();
  ctx.fillStyle = theme.dim;
  ctx.font = "400 14px " + FONT_SANS;
  ctx.fillText(left, pad, y);
  ctx.textAlign = "right";
  ctx.fillText(right, edge, y);
  ctx.textAlign = "left";
}

// Both exports use the same dialog. A slower render must never replace a newer theme.
export function openPoster({ title, subtitle, name, fallback, suffix = "", theme, themes, render }) {
  const dialog = document.createElement("dialog");
  dialog.className = "al-poster";
  dialog.setAttribute("aria-label", title);
  dialog.innerHTML = `
    <div class="crate-card-dialog">
      <div class="crate-card-head">
        <div>
          <div class="crate-card-title">${esc(title)}</div>
          <div class="crate-card-sub">${esc(subtitle)}</div>
        </div>
        <div class="crate-card-controls">
          <div class="crate-theme-switch">
            ${themes.map(key => `<button type="button" class="crate-theme-btn" data-theme="${key}">${POSTER_THEMES[key]?.label ?? trText("poster-utils.001")}</button>`).join("")}
          </div>
          <button type="button" class="btn primary sm" data-download>${htmlMsg("poster-utils.002")}</button>
          <button type="button" class="icon-btn" data-close title="${htmlMsg("history.023")}">×</button>
        </div>
      </div>
      <div class="crate-card-stage"></div>
    </div>`;

  const stage = dialog.querySelector(".crate-card-stage");
  const download = dialog.querySelector("[data-download]");
  const buttons = dialog.querySelectorAll("[data-theme]");
  let revision = 0;
  const redraw = async key => {
    const id = ++revision;
    buttons.forEach(btn => btn.classList.toggle("active", btn.dataset.theme === key));
    download.disabled = true;
    download.onclick = null;
    stage.textContent = trText("poster-utils.003");
    try {
      const canvas = await render(key);
      if (revision !== id || !dialog.open) return;
      canvas.className = "crate-card-preview";
      stage.replaceChildren(canvas);
      download.onclick = () => {
        const safe = String(name || fallback).replace(/[^\w\u4e00-\u9fff-]+/g, "_").replace(/^_+|_+$/g, "") || fallback;
        const link = document.createElement("a");
        link.href = canvas.toDataURL("image/png");
        link.download = `${safe}${suffix}_${key}.png`;
        link.click();
        toast(trText("poster-utils.004", title));
      };
      download.disabled = false;
    } catch {
      if (revision === id) stage.textContent = trText("poster-utils.005", title);
    }
  };
  buttons.forEach(btn => { btn.onclick = () => redraw(btn.dataset.theme); });
  dialog.onclick = event => {
    if (event.target === dialog || event.target.closest("[data-close]")) dialog.close();
  };
  dialog.onclose = () => dialog.remove();
  document.body.appendChild(dialog);
  dialog.showModal();
  redraw(theme);
  return dialog;
}
