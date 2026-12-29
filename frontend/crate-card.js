/**
 * Pure Canvas 2D Swiss-editorial archive card renderer for Encore Crate Digging.
 * Generates high-resolution (1080 x 1520) printable gallery PNG cards in two
 * restrained themes: Obsidian (dark charcoal matte) and Archival Paper (warm ivory).
 */

import { fmtTime, toast } from "./utils.js";
import { getTheme } from "./theme.js";

const THEMES = {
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

const FONT_SANS = '"SF Pro Text", "HarmonyOS Sans SC", "PingFang SC", "Noto Sans SC", "Microsoft YaHei UI", sans-serif';
const FONT_SERIF = '"SF Pro Display", "HarmonyOS Sans SC", "PingFang SC", "Noto Sans SC", "Microsoft YaHei UI", sans-serif';
const FONT_MONO = '"SF Mono", "Cascadia Mono", Consolas, monospace';

function loadImage(url) {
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

function fitText(ctx, text, maxW) {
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
        ctx.fillText(fitText(ctx, line + chars.slice(i).join(""), maxW), x, y);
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

function drawCoverSquare(ctx, img, x, y, size, theme, fallbackColor = "#525866") {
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
    ctx.globalAlpha = 0.28;
    ctx.beginPath();
    ctx.arc(x + size / 2, y + size / 2, size * 0.26, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.restore();
  ctx.strokeStyle = theme.rule;
  ctx.lineWidth = 1;
  ctx.strokeRect(x + 0.5, y + 0.5, size - 1, size - 1);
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

export async function renderArchiveCardCanvas({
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
  const theme = THEMES[themeKey] || THEMES.obsidian;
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
  ctx.fillText("Encore · 声音档案卡", pad, y);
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
  ctx.fillText(fitText(ctx, title || "馆藏策展 · 声音图鉴", headTextW), pad, y);

  if (hasMap) {
    drawMiniStarMap(ctx, miniPoints, W - pad - 74, y + 32, 68, theme);
  }

  y += 42;
  if (personaTitle) {
    ctx.fillStyle = theme.accent;
    ctx.font = `500 24px ${FONT_SANS}`;
    ctx.fillText(fitText(ctx, personaTitle, headTextW), pad, y);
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
    ["收录唱片", `${records.length} 张`],
    ["总时长", `${totalMin} 分钟`],
    ["中位速度", avgBpm ? `${Math.round(avgBpm)} BPM` : "—"],
    ["标志音色", rareSignatures.slice(0, 2).map((s) => s.name).join(" / ") || "多维声景"],
  ];
  const colWidths = [150, 175, 165, innerW - 490];
  let sx = pad;
  stats.forEach(([k, v], idx) => {
    ctx.fillStyle = theme.dim;
    ctx.font = `500 13.5px ${FONT_SANS}`;
    ctx.fillText(k, sx, y);
    ctx.fillStyle = theme.ink;
    ctx.font = `500 20px ${FONT_SANS}`;
    ctx.fillText(fitText(ctx, v, colWidths[idx] - 12), sx, y + 30);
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
      drawCoverSquare(ctx, imgs[i], cx, cy, coverSz, theme, r.cluster_color);

      ctx.fillStyle = theme.ink;
      ctx.font = `500 16px ${FONT_SANS}`;
      ctx.fillText(fitText(ctx, r.title, coverSz), cx, cy + coverSz + 22);
      ctx.fillStyle = theme.muted;
      ctx.font = `400 13.5px ${FONT_SANS}`;
      ctx.fillText(fitText(ctx, r.artist, coverSz), cx, cy + coverSz + 42);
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
  ctx.fillText("收录曲目", pad, y);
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
    ctx.fillText(fitText(ctx, `${r.title} — ${r.artist}`, leftW - 96), pad + 34, ty);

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
    ctx.fillText(`等共 ${records.length} 张唱片`, pad + 34, ty + 4);
  }

  // Right: 5 Bipolar Mood Axes
  ctx.fillStyle = theme.dim;
  ctx.font = `500 13.5px ${FONT_SANS}`;
  ctx.fillText("五维情绪轮廓", rightX, y);
  let ay = y + 34;
  const axesToDraw = (avgAxes || []).slice(0, 5);
  for (const a of axesToDraw) {
    const val = typeof a.value === "number" ? a.value : 2.5;
    const pos = Math.max(0, Math.min(1, (val - 1) / 3));
    const extLow = val < 1;
    const extHigh = val > 4;

    ctx.fillStyle = extLow ? (a.left_color || theme.accent) : theme.muted;
    ctx.font = `${extLow ? "600" : "400"} 14px ${FONT_SANS}`;
    ctx.fillText(a.left, rightX, ay);

    ctx.fillStyle = extHigh ? (a.right_color || theme.accent) : theme.muted;
    ctx.font = `${extHigh ? "600" : "400"} 14px ${FONT_SANS}`;
    ctx.textAlign = "right";
    ctx.fillText(a.right, rightX + rightW, ay);
    ctx.textAlign = "left";

    const barX = rightX + 46;
    const barW = rightW - 92;
    const barY = ay - 6;
    ctx.fillStyle = theme.trackBg;
    ctx.fillRect(barX, barY, barW, 5);

    // Center tick
    ctx.fillStyle = theme.rule;
    ctx.fillRect(barX + barW / 2 - 0.5, barY - 4, 1, 13);

    // Fill from center (1-4 range: <=1 or >=4 fills 100% of that half)
    const pX = barX + barW * pos;
    const midX = barX + barW / 2;
    ctx.fillStyle = pos >= 0.5 ? (a.right_color || theme.accent) : (a.left_color || theme.accent);
    ctx.fillRect(Math.min(midX, pX), barY, Math.max(3, Math.abs(pX - midX)), 5);

    ay += 44;
  }

  // Footer colophon
  const footY = H - 64;
  ctx.strokeStyle = theme.ruleSoft;
  ctx.beginPath();
  ctx.moveTo(pad, footY - 26);
  ctx.lineTo(W - pad, footY - 26);
  ctx.stroke();

  ctx.fillStyle = theme.dim;
  ctx.font = `400 14px ${FONT_SANS}`;
  ctx.fillText("Encore · Sonora Atlas 本地音乐档案", pad, footY);
  ctx.textAlign = "right";
  ctx.fillText("33⅓ RPM · 私人珍藏", W - pad, footY);
  ctx.textAlign = "left";

  return canvas;
}

export function openArchiveCardModal(payload) {
  let themeKey = getTheme() === "dark" ? "obsidian" : "paper";
  const backdrop = document.createElement("div");
  backdrop.className = "modal-backdrop crate-card-modal";
  backdrop.innerHTML = `
    <div class="crate-card-dialog" role="dialog" aria-label="声音档案卡">
      <div class="crate-card-head">
        <div>
          <div class="crate-card-title">声音档案卡</div>
          <div class="crate-card-sub">本地离线渲染 · 1080 × 1520 PNG</div>
        </div>
        <div class="crate-card-controls">
          <div class="crate-theme-switch">
            <button type="button" class="crate-theme-btn ${themeKey === "paper" ? "active" : ""}" data-theme="paper">浅色</button>
            <button type="button" class="crate-theme-btn ${themeKey === "obsidian" ? "active" : ""}" data-theme="obsidian">深色</button>
          </div>
          <button type="button" class="btn primary sm" id="crate-card-download">下载 PNG</button>
          <button type="button" class="icon-btn" id="crate-card-close" title="关闭">×</button>
        </div>
      </div>
      <div class="crate-card-stage" id="crate-card-stage">
        <div class="dim" style="font-size:12.5px;">正在排版印刷…</div>
      </div>
    </div>
  `;

  let currentCanvas = null;
  const stage = backdrop.querySelector("#crate-card-stage");

  const redraw = async () => {
    stage.innerHTML = `<div class="dim" style="font-size:12.5px;">正在排版印刷…</div>`;
    const cv = await renderArchiveCardCanvas({ ...payload, themeKey });
    currentCanvas = cv;
    cv.className = "crate-card-preview";
    stage.innerHTML = "";
    stage.appendChild(cv);
  };

  const close = () => {
    window.removeEventListener("keydown", onKey);
    backdrop.remove();
  };
  const onKey = (e) => {
    if (e.key === "Escape") close();
  };

  backdrop.addEventListener("click", (e) => {
    if (e.target === backdrop) close();
  });
  backdrop.querySelector("#crate-card-close").addEventListener("click", close);
  backdrop.querySelectorAll("[data-theme]").forEach((btn) => {
    btn.addEventListener("click", () => {
      themeKey = btn.dataset.theme;
      backdrop.querySelectorAll("[data-theme]").forEach((b) => b.classList.toggle("active", b === btn));
      redraw();
    });
  });
  backdrop.querySelector("#crate-card-download").addEventListener("click", () => {
    if (!currentCanvas) return;
    const safe = String(payload.title || "sonora_crate")
      .replace(/[^\w\u4e00-\u9fff-]+/g, "_")
      .replace(/^_+|_+$/g, "") || "sonora_crate";
    const link = document.createElement("a");
    link.href = currentCanvas.toDataURL("image/png");
    link.download = `${safe}_${themeKey}.png`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    toast("已保存声音档案卡 PNG");
  });

  window.addEventListener("keydown", onKey);
  document.body.appendChild(backdrop);
  redraw();
}
