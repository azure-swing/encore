/**
 * Pure Canvas 2D Wrapped-style Library Summary Poster (声音年鉴展报).
 * Renders a 1080 x 1620 archival summary poster synthesizing the entire
 * showcase: persona, top families, mood quadrant bar, extreme highlights,
 * contrast pair, rare IDF signatures, and miniature constellation map.
 */

import { esc, toast } from "./utils.js";
import { AlmanacArt, scenePaint } from "./showcase-art.js";
import { buildChapters, collectionSummary, formatCount } from "./showcase-score.js";

const THEMES = {
  obsidian: {
    bg: "#0d0e11",
    panel: "#16181d",
    rule: "rgba(255, 255, 255, 0.12)",
    ruleSoft: "rgba(255, 255, 255, 0.06)",
    ink: "#f2f4f7",
    muted: "#949ba8",
    dim: "#626978",
    accent: "#6487f5",
    trackBg: "rgba(255, 255, 255, 0.10)",
  },
  paper: {
    bg: "#ffffff",
    panel: "#f6f7f9",
    rule: "rgba(15, 23, 42, 0.10)",
    ruleSoft: "rgba(15, 23, 42, 0.05)",
    ink: "#0f1115",
    muted: "#525866",
    dim: "#858c99",
    accent: "#2f5be8",
    trackBg: "rgba(15, 23, 42, 0.08)",
  },
};

const FONT_SANS = '"SF Pro Text", "HarmonyOS Sans SC", "PingFang SC", "Noto Sans SC", "Microsoft YaHei UI", sans-serif';
const FONT_SERIF = '"SF Pro Display", "HarmonyOS Sans SC", "PingFang SC", "Noto Sans SC", "Microsoft YaHei UI", sans-serif';
const FONT_MONO = '"SF Mono", "Cascadia Mono", Consolas, monospace';

function loadImage(url) {
  return new Promise((resolve) => {
    if (!url) return resolve(null);
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = url;
  });
}

function fit(ctx, text, maxW) {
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

function drawCover(ctx, img, x, y, sz, theme, fallbackColor = "#525866") {
  ctx.save();
  ctx.beginPath();
  ctx.rect(x, y, sz, sz);
  ctx.clip();
  if (img) {
    const sc = Math.max(sz / img.width, sz / img.height);
    ctx.drawImage(img, x + (sz - img.width * sc) / 2, y + (sz - img.height * sc) / 2, img.width * sc, img.height * sc);
  } else {
    ctx.fillStyle = theme.panel;
    ctx.fillRect(x, y, sz, sz);
    ctx.fillStyle = fallbackColor;
    ctx.globalAlpha = 0.25;
    ctx.fillRect(x, y, sz, sz);
  }
  ctx.restore();
  ctx.strokeStyle = theme.rule;
  ctx.lineWidth = 1;
  ctx.strokeRect(x + 0.5, y + 0.5, sz - 1, sz - 1);
}

async function renderAlmanacPrint(data) {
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
  const art = new AlmanacArt(print, () => {});
  art.setScene({ art: "coda", chapter, part, paint, index: 0 }, 1, true);
  await Promise.all([...art.images.values()].map(img => img.decode().catch(() => {})));
  art.draw(0, 0, 0, null, true);

  ctx.fillStyle = paint[0];
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  const write = (text, x, y, size, color, align = "left", maxWidth = 950) => {
    ctx.fillStyle = color;
    ctx.font = `700 ${size}px "Encore Jakarta", ${FONT_SANS}`;
    ctx.textAlign = align;
    ctx.fillText(fit(ctx, text, maxWidth), x, y);
  };
  write("Encore   /   声音年鉴", 64, 90, 32, paint[1]);
  write(data.scope.label, 1016, 90, 26, paint[1], "right", 540);
  ctx.fillStyle = paint[1];
  ctx.fillRect(64, 126, 952, 2);
  write(part.title, 540, 298, 144, paint[1], "center");
  if (part.texture) write(part.texture, 540, 384, 54, paint[4], "center");
  ctx.drawImage(print, 12, 356, 1056, 1056);
  const mood = data.mood_climate?.dominant_quad;
  if (mood) write(`${mood.key}   ${mood.pct}%  ·  ${ov.family_count} 个声音家族`, 540, 1374, 32, paint[1], "center");
  ctx.fillStyle = paint[1];
  ctx.fillRect(64, 1418, 952, 2);
  const stats = [
    [formatCount(ov.track_count), "收录曲目"],
    [formatCount(ov.artist_count), "艺人"],
    [ov.median_bpm || "—", "中位 BPM"],
  ];
  stats.forEach(([value, label], i) => {
    const x = 205 + i * 335;
    write(value, x, 1520, 66, paint[4], "center", 310);
    write(label, x, 1570, 26, paint[1], "center");
  });
  return canvas;
}

export async function renderShowcasePoster(data, themeKey = "obsidian") {
  if (themeKey === "almanac") return renderAlmanacPrint(data);
  const theme = THEMES[themeKey] || THEMES.obsidian;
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
  ctx.fillText("Encore · 声音年鉴", pad, y);
  ctx.fillStyle = theme.dim;
  ctx.textAlign = "right";
  ctx.fillText(fit(ctx, data.scope?.label || "全部曲库", 320), W - pad, y);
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
  ctx.fillText(fit(ctx, ov.persona_title || "声音年鉴", headW), pad, y);

  y += 38;
  ctx.fillStyle = theme.muted;
  ctx.font = `400 20px ${FONT_SANS}`;
  ctx.fillText(fit(ctx, collectionSummary(data), headW), pad, y);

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
    ["收录曲目", `${ov.track_count || 0} 首`],
    ["音乐时长", `${ov.total_hours || 0} 小时`],
    ["覆盖艺人", `${ov.artist_count || 0} 位`],
    ["声音家族", `${ov.family_count || 0} 个`],
    ["中位速度", ov.median_bpm ? `${ov.median_bpm} BPM` : "—"],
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
    ce.anchor ? { tag: "宇宙重心", tr: ce.anchor.track } : null,
    du.hottest ? { tag: "最热烈燃点", tr: du.hottest.track } : null,
    du.darkest ? { tag: "最沉静低谷", tr: du.darkest.track } : null,
    ce.outlier ? { tag: "星海孤星", tr: ce.outlier.track } : null,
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
  ctx.fillText("核心代表唱片", pad, y);
  y += 22;

  const hGap = 20;
  const hCols = Math.max(1, heroItems.length);
  const hSize = Math.min(218, Math.floor((innerW - hGap * (hCols - 1)) / hCols));
  heroItems.forEach((item, i) => {
    const hx = pad + i * (hSize + hGap);
    drawCover(ctx, heroImgs[i], hx, y, hSize, theme, item.tr?.cluster_color);
    ctx.fillStyle = theme.accent;
    ctx.font = `500 12.5px ${FONT_SANS}`;
    ctx.fillText(item.tag, hx, y + hSize + 22);
    ctx.fillStyle = theme.ink;
    ctx.font = `500 16px ${FONT_SANS}`;
    ctx.fillText(fit(ctx, item.tr?.title, hSize), hx, y + hSize + 44);
    ctx.fillStyle = theme.muted;
    ctx.font = `400 13px ${FONT_SANS}`;
    ctx.fillText(fit(ctx, item.tr?.artist, hSize), hx, y + hSize + 64);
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
  ctx.fillText("主要声音家族", pad, y);
  let fy = y + 32;
  const fams = (gn.top_families || []).slice(0, 5);
  const maxPct = Math.max(1, ...fams.map((f) => Number(f.pct || 0)));
  for (const f of fams) {
    ctx.fillStyle = theme.ink;
    ctx.font = `500 15.5px ${FONT_SANS}`;
    ctx.fillText(fit(ctx, f.name, colL - 80), pad, fy);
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
  ctx.fillText("情绪分布与五维轮廓", colRX, y);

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

  let ay = qy + 38;
  for (const a of (mc.avg_axes || []).slice(0, 5)) {
    const val = typeof a.value === "number" ? a.value : 2.5;
    const pos = Math.max(0, Math.min(1, (val - 1) / 3));
    const extLow = val < 1;
    const extHigh = val > 4;

    ctx.fillStyle = extLow ? a.left_color : theme.muted;
    ctx.font = `${extLow ? "600" : "400"} 13.5px ${FONT_SANS}`;
    ctx.fillText(a.left, colRX, ay);

    ctx.fillStyle = extHigh ? a.right_color : theme.muted;
    ctx.font = `${extHigh ? "600" : "400"} 13.5px ${FONT_SANS}`;
    ctx.textAlign = "right";
    ctx.fillText(a.right, colRX + colRW, ay);
    ctx.textAlign = "left";

    const bx = colRX + 42;
    const bw = colRW - 84;
    const by = ay - 6;
    ctx.fillStyle = theme.trackBg;
    ctx.fillRect(bx, by, bw, 5);
    ctx.fillStyle = theme.rule;
    ctx.fillRect(bx + bw / 2 - 0.5, by - 3, 1, 11);

    const px = bx + bw * pos;
    const mid = bx + bw / 2;
    ctx.fillStyle = pos >= 0.5 ? (a.right_color || theme.accent) : (a.left_color || theme.accent);
    ctx.fillRect(Math.min(mid, px), by, Math.max(3, Math.abs(px - mid)), 5);
    ay += 34;
  }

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
  ctx.fillText("最强反差对照", pad, y);
  ctx.fillText("隐藏音色癖好", colRX, y);

  if (pair) {
    ctx.fillStyle = theme.accent;
    ctx.font = `500 14px ${FONT_SANS}`;
    ctx.fillText(pair.title, pad, y + 32);
    ctx.fillStyle = theme.ink;
    ctx.font = `500 17px ${FONT_SANS}`;
    ctx.fillText(fit(ctx, `${pair.track_a.title}  ×  ${pair.track_b.title}`, colL), pad, y + 60);
    ctx.fillStyle = theme.muted;
    ctx.font = `400 14px ${FONT_SANS}`;
    ctx.fillText(fit(ctx, pair.explain?.summary || pair.tagline, colL), pad, y + 86);
  }

  let sy = y + 34;
  for (const s of (ob.signatures || []).slice(0, 4)) {
    ctx.fillStyle = theme.ink;
    ctx.font = `500 15px ${FONT_SANS}`;
    ctx.fillText(fit(ctx, s.name, colRW - 90), colRX, sy);
    ctx.fillStyle = theme.dim;
    ctx.font = `400 13px ${FONT_MONO}`;
    ctx.textAlign = "right";
    ctx.fillText(`${s.count} 首`, colRX + colRW, sy);
    ctx.textAlign = "left";
    sy += 28;
  }

  // Footer
  const footY = H - 60;
  ctx.strokeStyle = theme.ruleSoft;
  ctx.beginPath();
  ctx.moveTo(pad, footY - 26);
  ctx.lineTo(W - pad, footY - 26);
  ctx.stroke();
  ctx.fillStyle = theme.dim;
  ctx.font = `400 14px ${FONT_SANS}`;
  ctx.fillText("Encore · Sonora Atlas 本地曲库声音年鉴", pad, footY);
  ctx.textAlign = "right";
  ctx.fillText(`${new Date().toISOString().slice(0, 10)}`, W - pad, footY);
  ctx.textAlign = "left";

  return canvas;
}

export function openShowcasePosterModal(data) {
  let themeKey = "almanac";
  const backdrop = document.createElement("dialog");
  backdrop.className = "al-poster";
  backdrop.setAttribute("aria-label", "声音年鉴展报");
  backdrop.innerHTML = `
    <div class="crate-card-dialog">
      <div class="crate-card-head">
        <div>
          <div class="crate-card-title">声音年鉴展报</div>
          <div class="crate-card-sub">${esc(data.scope.label)} · 1080 × 1620 PNG</div>
        </div>
        <div class="crate-card-controls">
          <div class="crate-theme-switch">
            <button type="button" class="crate-theme-btn active" data-theme="almanac">唱片</button>
            <button type="button" class="crate-theme-btn" data-theme="paper">浅色</button>
            <button type="button" class="crate-theme-btn" data-theme="obsidian">深色</button>
          </div>
          <button type="button" class="btn primary sm" id="sc-poster-dl">下载 PNG</button>
          <button type="button" class="icon-btn" id="sc-poster-close" title="关闭">×</button>
        </div>
      </div>
      <div class="crate-card-stage" id="sc-poster-stage">
        <div class="dim" style="font-size:12.5px;">正在排版印刷展报…</div>
      </div>
    </div>
  `;

  let currentCanvas = null;
  let revision = 0;
  const stage = backdrop.querySelector("#sc-poster-stage");
  const download = backdrop.querySelector("#sc-poster-dl");
  const redraw = async () => {
    const id = ++revision;
    download.disabled = true;
    currentCanvas = null;
    stage.textContent = "正在排版展报…";
    try {
      const cv = await renderShowcasePoster(data, themeKey);
      if (revision !== id || !backdrop.open) return;
      currentCanvas = cv;
      cv.className = "crate-card-preview";
      stage.replaceChildren(cv);
      download.disabled = false;
    } catch {
      if (revision === id) stage.textContent = "展报加载失败，请切换样式重试。";
    }
  };

  const close = () => backdrop.close();
  backdrop.addEventListener("close", () => backdrop.remove());
  backdrop.addEventListener("click", (e) => {
    if (e.target === backdrop) close();
  });
  backdrop.querySelector("#sc-poster-close").addEventListener("click", close);
  backdrop.querySelectorAll("[data-theme]").forEach((btn) => {
    btn.addEventListener("click", () => {
      themeKey = btn.dataset.theme;
      backdrop.querySelectorAll("[data-theme]").forEach((b) => b.classList.toggle("active", b === btn));
      redraw();
    });
  });
  backdrop.querySelector("#sc-poster-dl").addEventListener("click", () => {
    if (!currentCanvas) return;
    const safe = String(data.scope?.label || "sonora_almanac")
      .replace(/[^\w\u4e00-\u9fff-]+/g, "_")
      .replace(/^_+|_+$/g, "") || "sonora_almanac";
    const a = document.createElement("a");
    a.href = currentCanvas.toDataURL("image/png");
    a.download = `${safe}_almanac_${themeKey}.png`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    toast("已保存声音年鉴展报 PNG");
  });

  document.body.appendChild(backdrop);
  backdrop.showModal();
  redraw();
  return backdrop;
}
