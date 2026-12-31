import { trText, htmlMsg, onLanguage } from "./i18n.js";
import { ENG_ANCHOR, VAL_ANCHOR } from "./palette.js";
import { adaptPigment, getCanvasTheme } from "./theme.js";
import { esc } from "./utils.js";

export function chartContext(canvas, w, h) {
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  canvas.width = Math.floor(w * dpr);
  canvas.height = Math.floor(h * dpr);
  const ctx = canvas.getContext("2d");
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return ctx;
}

// The almanac zooms into the middle range. The full portrait uses all five points.
export function drawMoodScatter(canvas, points, w, h, compact = false) {
  const ctx = chartContext(canvas, w, h);
  const ct = getCanvasTheme();
  const pad = compact ? 22 : 26;
  const unit = compact ? v => Math.max(0, Math.min(1, (v - 0.6) / 4)) : v => v / 5;
  const mapX = v => pad + unit(v) * (w - pad * 2);
  const mapY = e => h - pad - unit(e) * (h - pad * 2);

  ctx.strokeStyle = ct.gridStrong;
  ctx.setLineDash(compact ? [3, 3] : [4, 4]);
  ctx.beginPath();
  ctx.moveTo(mapX(VAL_ANCHOR), pad);
  ctx.lineTo(mapX(VAL_ANCHOR), h - pad);
  ctx.moveTo(pad, mapY(ENG_ANCHOR));
  ctx.lineTo(w - pad, mapY(ENG_ANCHOR));
  ctx.stroke();
  ctx.setLineDash([]);

  const inset = pad + (compact ? 4 : 6);
  ctx.fillStyle = ct.inkMuted;
  ctx.font = '11px "HarmonyOS Sans SC", "PingFang SC", sans-serif';
  ctx.fillText(compact ? trText("library.115") : trText("charts.001"), inset, inset + 8);
  ctx.textAlign = "right";
  ctx.fillText(compact ? trText("library.116") : trText("charts.002"), w - inset, inset + 8);
  ctx.fillText(compact ? trText("library.118") : trText("charts.003"), w - inset, h - inset);
  ctx.textAlign = "left";
  ctx.fillText(compact ? trText("library.117") : trText("charts.004"), inset, h - inset);

  ctx.globalAlpha = compact ? 0.74 : ct.dark ? 0.72 : 0.78;
  for (const p of points) {
    ctx.fillStyle = adaptPigment(p.c || ct.accent, ct.dark);
    ctx.beginPath();
    ctx.arc(mapX(p.v), mapY(p.e), compact ? 2.6 : 2.9, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.globalAlpha = 1;
  return { mapX, mapY };
}

let SHORT_BASE_LABELS;
onLanguage(() => { SHORT_BASE_LABELS = {
  aggression_tension: trText("charts.005"),
  arrangement_density: trText("charts.006"),
  danceability_groove: trText("charts.007"),
  electronic_ratio: trText("sound-filters.015"),
  emotional_valence: trText("library.002"),
  energy_intensity: trText("library.021"),
  melodic_prominence: trText("charts.008"),
  spatial_reverb: trText("charts.009"),
  vintage_texture: trText("charts.010"),
  vocal_prominence: trText("charts.011"),
}; });

let CHOICE_KEY_SHORT;
onLanguage(() => { CHOICE_KEY_SHORT = {
  meter_groove: trText("charts.012"),
  tonality_mode: trText("charts.013"),
  vocal_language: trText("charts.014"),
  era_sonic_feel: trText("charts.015"),
  recording_context: trText("charts.016"),
}; });

function shortChoiceVal(lbl) {
  if (!lbl) return "";
  return lbl
    .replace(trText("charts.017"), "")
    .replace(trText("charts.018"), "")
    .replace(trText("charts.019"), "")
    .replace(trText("charts.020"), "")
    .replace(trText("charts.021"), "")
    .replace(trText("charts.022"), "")
    .trim();
}

export function renderSpecStrip(bpm, choices = []) {
  const items = [];
  if (bpm) items.push({ k: "BPM", v: String(Math.round(bpm)), num: true });
  for (const c of choices) {
    if (CHOICE_KEY_SHORT[c.id]) {
      items.push({ k: CHOICE_KEY_SHORT[c.id], v: shortChoiceVal(c.label), num: false });
    }
  }
  if (!items.length) return "";
  return `
    <div class="spec-grid">
      ${items
        .map(
          (it) => `
        <div class="spec-cell${it.k === "BPM" ? " track-bpm" : ""}">
          <div class="spec-val ${it.num ? "tnum mono" : ""}">${esc(it.v)}</div>
          <div class="spec-key">${esc(it.k)}</div>
        </div>
      `
        )
        .join("")}
    </div>
  `;
}

export function renderMoodAxes(axes = []) {
  if (!axes || axes.length === 0) return "";
  return `
    <div class="mood-axes">
      ${axes
        .map((a) => {
          const hasRaw = typeof a.value === "number";
          const pos = hasRaw ? Math.max(0, Math.min(1, (a.value - 1) / 3)) : a.pos;
          const isExtremeLow = hasRaw && a.value < 1;
          const isExtremeHigh = hasRaw && a.value > 4;
          const pct = Math.max(0, Math.min(100, Math.round(pos * 100)));
          const isNeutral = pos >= 0.45 && pos <= 0.55;
          const isRight = pos >= 0.5;
          const fillStart = isRight ? 50 : pct;
          const fillWidth = Math.max(3, Math.abs(pct - 50));
          const leftStrong = pos < 0.45 ? "active" : "";
          const rightStrong = pos > 0.55 ? "active" : "";
          const leftExtreme = isExtremeLow ? "extreme" : "";
          const rightExtreme = isExtremeHigh ? "extreme" : "";
          const barExtreme = isExtremeLow || isExtremeHigh ? "extreme" : "";
          const hoverVal = hasRaw
            ? isExtremeLow || isExtremeHigh
              ? trText("charts.023", a.value.toFixed(2))
              : `${a.value.toFixed(2)} / 5`
            : typeof a.left_val === "number" && typeof a.right_val === "number"
              ? `${a.left} ${a.left_val.toFixed(1)} · ${a.right} ${a.right_val.toFixed(1)}`
              : `${isRight ? a.right : a.left} ${Math.round(Math.abs(pos - 0.5) * 200)}%`;
          return `
            <div class="axis-row" title="${esc(hoverVal)}">
              <span class="axis-pole left ${leftStrong} ${leftExtreme}" style="--pole-color:${a.left_color}">${esc(a.left)}</span>
              <div class="axis-track ${barExtreme}">
                <div class="axis-center-tick"></div>
                ${
                  isNeutral
                    ? `<div class="axis-neutral-pill"></div>`
                    : `<div class="axis-bar-fill ${barExtreme}" style="--bar-color:${isRight ? a.right_color : a.left_color};left:${fillStart}%;width:${fillWidth}%;"></div>`
                }
              </div>
              <span class="axis-pole right ${rightStrong} ${rightExtreme}" style="--pole-color:${a.right_color}">${esc(a.right)}</span>
            </div>
          `;
        })
        .join("")}
    </div>
  `;
}

export function renderMoodTags(moodTags = []) {
  if (!moodTags || moodTags.length === 0) return "";
  return `
    <div class="mood-tag-badges">
      ${moodTags
        .slice(0, 3)
        .map(
          (t) => `<span class="mood-tag-badge" title="${Math.round(Number(t.prob || 0) * 100)}%">${esc(t.name)}</span>`
        )
        .join("")}
    </div>
  `;
}

export function renderTopScenesBlock(sceneScores = []) {
  const top = sceneScores.filter((s) => Number(s.score) >= 3.5).slice(0, 2);
  if (top.length === 0) return "";
  return `
    <div class="ri-section">
      <h4 class="profile-block-title">${htmlMsg("sound-filters.008")}</h4>
      <div class="scene-badges">
        ${top
          .map(
            (s) => `
          <span class="scene-badge">
            <span class="scene-badge-dot"></span>
            <span>${esc(s.name)}</span>
          </span>
        `
          )
          .join("")}
      </div>
    </div>
  `;
}

export function renderRadar10(baseScores = [], comparison = null) {
  if (!baseScores || baseScores.length < 3) return "";
  const w = 276;
  const h = 236;
  const cx = w / 2;
  const cy = h / 2 + 2;
  const maxR = 76;
  const n = baseScores.length;

  const pt = (i, ratio) => {
    const ang = -Math.PI / 2 + (i * Math.PI * 2) / n;
    return [cx + Math.cos(ang) * maxR * ratio, cy + Math.sin(ang) * maxR * ratio];
  };

  const rings = [0.25, 0.5, 0.75, 1.0]
    .map((r) => {
      const d = baseScores.map((_, i) => pt(i, r).map((v) => v.toFixed(1)).join(",")).join(" ");
      return `<polygon points="${d}" class="radar-ring" />`;
    })
    .join("");

  const spokes = baseScores
    .map((_, i) => {
      const [x, y] = pt(i, 1);
      return `<line x1="${cx}" y1="${cy}" x2="${x.toFixed(1)}" y2="${y.toFixed(1)}" class="radar-spoke" />`;
    })
    .join("");

  const points = scores => scores.map((s, i) => pt(i, Math.max(0, Math.min(1, Number(s.score) / 5))));
  const polygon = pts => pts.map(p => p.map(v => v.toFixed(1)).join(",")).join(" ");
  const dataPts = points(baseScores);
  const poly = polygon(dataPts);

  const dots = dataPts
    .map((p) => `<circle cx="${p[0].toFixed(1)}" cy="${p[1].toFixed(1)}" r="2.6" class="radar-dot" />`)
    .join("");

  const labels = baseScores
    .map((s, i) => {
      const [x, y] = pt(i, 1.24);
      const short = SHORT_BASE_LABELS[s.id] || s.name.slice(0, 2);
      const anchor = Math.abs(x - cx) < 10 ? "middle" : x > cx ? "start" : "end";
      return `<text x="${x.toFixed(1)}" y="${(y + 4).toFixed(1)}" text-anchor="${anchor}" class="radar-label">${esc(short)}</text>`;
    })
    .join("");

  return `
    <svg class="radar-svg" viewBox="0 0 ${w} ${h}" role="img" aria-label="${htmlMsg("charts.024")}">
      ${rings}
      ${spokes}
      <polygon points="${poly}" class="radar-poly" />
      ${comparison ? `<polygon points="${polygon(points(comparison))}" class="radar-poly radar-b"/>` : dots}
      ${labels}
    </svg>
  `;
}
