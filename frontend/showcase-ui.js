import { trText, htmlMsg } from "./i18n.js";
import { esc } from "./utils.js";
import { formatCount, pad } from "./showcase-score.js";

// A wheel notch is a deliberate step. A touchpad can instead send dozens
// of small events, followed by a decaying tail after the fingers lift.
export function createWheelStepper() {
  let direction = 0;
  let distance = 0;
  let peak = 0;
  let lastEvent = -Infinity;
  let lastStep = -Infinity;
  return ({ deltaX, deltaY, deltaMode }, now) => {
    const delta = Math.abs(deltaY) >= Math.abs(deltaX) ? deltaY : deltaX;
    if (!delta) return 0;
    const pixels = Math.abs(delta) * (deltaMode === 1 ? 36 : deltaMode === 2 ? 480 : 1);
    if (now - lastEvent > 105 || direction !== Math.sign(delta)) {
      direction = Math.sign(delta);
      lastStep = -Infinity;
      distance = peak = 0;
    }
    lastEvent = now;
    peak = Math.max(peak, pixels);
    const continuing = lastStep !== -Infinity;
    if (continuing && pixels < peak * 0.5) return 0;
    distance += pixels;
    if (distance < (continuing ? 135 : 34) || now - lastStep < 190) return 0;
    distance = 0;
    lastStep = now;
    return direction;
  };
}

const PATHS = {
  wave: "M2 10v4m4-9v14m4-17v20m4-16v12m4-15v18m4-12v6",
  next: "M4 12h16m-7-7 7 7-7 7",
  prev: "M20 12H4m7-7-7 7 7 7",
  down: "m6 9 6 6 6-6",
  play: "M6 4.3c0-.9.9-1.4 1.7-.9L20 11.1c.7.4.7 1.4 0 1.8L7.7 20.6c-.8.5-1.7 0-1.7-.9Z",
  pause: "M5 4h5v16H5zm9 0h5v16h-5z",
  sound: "M3 9v6h4l5 4V5L7 9H3Zm13-1q4 4 0 8m3-11q6 7 0 14",
  mute: "M3 9v6h4l5 4V5L7 9H3Zm13 0 6 6m0-6-6 6",
  enter: "M4 9V4h5m6 0h5v5m0 6v5h-5m-6 0H4v-5",
  exit: "M9 4v5H4m16 0h-5V4M4 15h5v5m6 0v-5h5",
  list: "M4 6h2m4 0h10M4 12h2m4 0h10M4 18h2m4 0h10",
  stats: "M4 19v-6m5 6V4m5 15V9m5 10V6",
  save: "M12 3v12m-5-5 5 5 5-5M4 17v4h16v-4",
  close: "m5 5 14 14m0-14L5 19",
  more: "M4 12h.1M12 12h.1M20 12h.1",
  replay: "M4 11a8 8 0 1 1 2 7M4 5v6h6",
  open: "M6 18 18 6M7 6h11v11",
  shuffle: "M3 6h3c5 0 7 12 12 12h3m-3-3 3 3-3 3M3 18h3q2 0 4-3m4-6q2-3 4-3h3m-3-3 3 3-3 3",
  star: "M12 2Q12 12 22 12Q12 12 12 22Q12 12 2 12Q12 12 12 2Z",
};

export function icon(name, size = 19) {
  const solid = name === "play" || name === "pause";
  return `<svg aria-hidden="true" width="${size}" height="${size}" viewBox="0 0 24 24" fill="${solid ? "currentColor" : "none"}"
    stroke="${solid ? "none" : "currentColor"}" stroke-width="${name === "more" ? 3.6 : 1.9}" stroke-linecap="round" stroke-linejoin="round"><path d="${PATHS[name]}"/></svg>`;
}

function control(action, label, glyph, cls = "") {
  return `<button type="button" class="al-control ${cls}" data-act="${action}" title="${label}" aria-label="${label}">${icon(glyph)}</button>`;
}

export function stageHtml(data, chapters) {
  const stats = data.scope.id ? trText("portrait.014") : trText("showcase-ui.001");
  const options = [...(data.playlists || [])];
  if (data.scope.id && !options.some(pl => pl.id === data.scope.id)) {
    options.push({ id: data.scope.id, name: data.scope.label });
  }
  return `
    <div class="al-stage" aria-label="${htmlMsg("index.012")}" role="region" tabindex="-1">
      <div class="al-paper" aria-hidden="true"></div>
      <header class="al-header">
        <div class="al-brand">${icon("wave", 23)}<strong>Encore</strong><span> / </span><span>${htmlMsg("index.012")}</span></div>
        <div class="al-scope">
          <select id="sc-scope-select" aria-label="${htmlMsg("showcase-ui.006")}" title="${esc(data.scope.label)}">
            <option value="">${htmlMsg("spotlight.001")}</option>
            ${options.map(pl => `<option value="${Number(pl.id)}" ${pl.id === data.scope.id ? "selected" : ""}>${esc(pl.name)}</option>`).join("")}
          </select>${icon("down", 15)}
        </div>
        <div class="al-tools">
          <button type="button" data-act="portrait" id="sc-goto-portrait">${icon("stats", 16)}${stats}</button>
          <button type="button" data-act="poster" id="sc-poster-btn">${htmlMsg("showcase-ui.011", icon("save", 16))}</button>
          ${control("expand", trText("showcase.020"), "enter")}
          <button type="button" class="al-control" data-act="menu" aria-label="${htmlMsg("showcase-ui.007")}" aria-expanded="false" aria-controls="al-options" title="${htmlMsg("showcase-ui.007")}">${icon("more")}</button>
          <div id="al-options" hidden>
            <button type="button" data-act="portrait">${stats}</button>
            <button type="button" data-act="poster">${htmlMsg("showcase-ui.012")}</button>
            <button type="button" data-act="reroll" id="sc-reroll-btn">${htmlMsg("showcase-ui.013")}</button>
            <button type="button" data-act="export">${htmlMsg("showcase-ui.014")}</button>
            <button type="button" data-act="crate">${htmlMsg("showcase-ui.015")}</button>
            <button type="button" data-act="motion">${htmlMsg("showcase.018")}</button>
          </div>
        </div>
      </header>
      <nav class="al-progress" aria-label="${htmlMsg("showcase-ui.008")}">
        ${chapters.map((ch, i) => `
          <button type="button" data-jump-sec="${ch.id}" data-index="${i}" aria-label="${htmlMsg("showcase-ui.002", i + 1, ch.name)}">
            <i></i><span>${pad(i + 1)}　${ch.name}</span>
          </button>`).join("")}
      </nav>
      <nav class="al-switch" hidden aria-label="${htmlMsg("showcase-ui.009")}"></nav>
      <div class="al-stage-body">
        <section class="al-universe" hidden aria-label="${htmlMsg("showcase-ui.010")}"></section>
        <div class="al-print" aria-hidden="true">
          <div class="al-stack"><canvas class="al-art"></canvas></div>
        </div>
        <div class="al-words" aria-live="polite" aria-atomic="true"></div>
        <div class="al-parts"></div>
      </div>
      <footer class="al-footer">
        <div class="al-caption"></div>
        <button class="al-details" data-act="detail" type="button">${icon("list", 17)}<span>${htmlMsg("showcase-ui.016")}</span></button>
        <div class="al-controls">
          ${control("sound", trText("showcase.013"), "sound")}
          ${control("prev", trText("showcase.015"), "prev")}
          ${control("toggle", trText("showcase.011"), "play", "al-transport")}
          ${control("next", trText("showcase.016"), "next")}
        </div>
      </footer>
      <div class="al-notice" role="status"></div>
      <dialog class="al-dialog" aria-labelledby="al-detail-title">
        <div class="al-dialog-head">
          <h2 id="al-detail-title"></h2>
          ${control("detail-prev", trText("showcase-ui.003"), "prev")}
          ${control("detail-next", trText("showcase-ui.004"), "next")}
          ${control("close", trText("showcase-ui.005"), "close")}
        </div>
        <div class="al-dialog-content"></div>
        <div class="sc-ambient-pill hidden" id="sc-ambient-pill" aria-live="polite"></div>
      </dialog>
    </div>`;
}

const names = {
  bloom: "OVERTURE", fan: "GENRES", tide: "MOOD", split: "POLARITIES",
  pulse: "TEMPO", weave: "CONTRAST", orbit: "ORBIT", strings: "TIMBRE",
  bridge: "BRIDGE", coda: "CODA",
};

// Stagger short Chinese headlines and figures. Leave longer titles and
// mixed scripts intact so the browser can shape and wrap them naturally.
function kinetic(text) {
  if (!/^(?:[\p{Script=Han}]{2,7}|[\d,]{1,10})$/u.test(text)) return esc(text);
  return [...text].map((c, i) => `<span class="al-letter" style="--i:${i}">${esc(c)}</span>`).join("");
}

export function copyHtml({ chapter, part, art, number, index }, data) {
  const ov = data.overview;
  if (art === "cover") return `
    <div class="al-overline">SONIC ALMANAC</div>
    <h1 class="al-cover-title"><span>${htmlMsg("showcase-ui.017")}</span><span>${htmlMsg("showcase-ui.018")}</span></h1>
    <p class="al-caption-line">${htmlMsg("showcase-score.088", formatCount(ov.track_count))}<i></i>${htmlMsg("showcase-ui.019", formatCount(ov.artist_count))}<i></i>${chapter.hours}</p>
    <div class="al-actions">
      <button type="button" class="al-primary" data-act="start">${htmlMsg("showcase-ui.020", icon("play", 19))}</button>
      <button type="button" class="al-link" data-act="silent">${htmlMsg("showcase-ui.021", icon("next", 16))}</button>
    </div>
    <button type="button" class="al-explore-link" data-act="universe">${htmlMsg("showcase-ui.022", icon("star", 17), icon("open", 13))}</button>`;
  if (part.recap) return "";
  let extra = part.prelude || "";
  if (art === "fan") extra = trText("showcase-ui.023", chapter.count, index + 1);
  if (art === "bridge") extra = trText("showcase-ui.024", index + 1, chapter.parts.filter(p => p.track).length);
  if (art === "orbit" && !extra) extra = part.label;
  if (art === "strings" && chapter.signature) extra = trText("showcase-ui.025", formatCount(chapter.signature.count));
  const len = [...(part.title || "")].reduce((n, c) => n + (c.charCodeAt(0) < 128 ? 0.57 : 1), 0);
  const title = part.number
    ? `<h2 class="al-headline al-figure" style="--digits:${Math.max(4, part.number.replaceAll(",", "").length)}" aria-label="${esc(part.number)} ${esc(part.unit)}"><span>${kinetic(part.number)}</span><small>${esc(part.unit)}</small></h2>`
    : `<h2 class="al-headline ${len > 8 ? "is-small" : len > 5 ? "is-medium" : len > 3 ? "is-four" : ""}" aria-label="${esc(part.title)}">${kinetic(part.title)}</h2>`;
  return `
    <div class="al-overline">${chapter.topic ? trText("index.044") : pad(number)}<i></i>${esc(chapter.name)}　${names[art]}</div>
    ${extra ? `<div class="al-prelude">${esc(extra)}</div>` : ""}
    ${title}
    ${art === "pulse" && part.number ? '<div class="al-beats" aria-hidden="true"><i></i><i></i><i></i><i></i></div>' : ""}
    ${part.texture ? `<div class="al-texture">${esc(part.texture)}</div>` : ""}
    <p class="al-line">${esc(part.text)}</p>`;
}

export function partHtml({ chapter, index, art }) {
  const parts = chapter.parts.filter(p => p.track);
  if (parts.length < 2 || art === "coda") return "";
  return parts.map((part, i) => {
    const label = `${esc(part.label)} · ${esc(part.track.title)}`;
    return `<button type="button" data-part="${i}" aria-pressed="${i === index}" title="${label}" aria-label="${htmlMsg("showcase-ui.026", label)}">
      ${art === "bridge" || art === "fan" ? `<img src="${esc(part.track.cover_url)}" alt="" />` : ""}
      <span>${esc(part.label)}</span>
    </button>`;
  }).join("");
}

export function captionHtml({ art, chapter, part }, count) {
  if (art === "cover") return `<div class="al-intro-hint"><strong>${htmlMsg("showcase-ui.027", pad(count))}</strong><i></i>${htmlMsg("showcase-ui.028")}</div>`;
  if (part.recap) return `
    <button type="button" class="al-save" data-act="poster">${htmlMsg("showcase-ui.030", icon("save", 17))}</button>
    <button type="button" data-act="sc-fin-play-all">${htmlMsg("showcase-ui.031", icon("play", 17))}</button>
    <button type="button" class="al-replay" data-act="replay" aria-label="${htmlMsg("showcase-ui.029")}">${icon("replay", 17)} <span>${htmlMsg("showcase-ui.032")}</span></button>`;
  const track = part.track;
  if (!track) return esc(chapter.name);
  return `<button type="button" class="al-track" title="${htmlMsg("showcase-ui.033", esc(track.title))}" data-act="full">
      <img alt="" src="${esc(track.cover_url)}" />
      <span><strong>${esc(track.title)}</strong><span>${esc(track.artist)}</span></span>
      ${icon("open", 16)}
    </button>`;
}

// Positions are fractions of the available stage. Small playlists get a
// balanced constellation too, without empty or disabled destinations.
const orbits = [
  [], [[50, 83]], [[18, 49], [82, 49]],
  [[19, 32], [81, 32], [50, 82]],
  [[23, 21], [77, 21], [18, 73], [82, 73]],
  [[24, 20], [76, 20], [16, 68], [84, 68], [50, 82]],
];

function motif(id) {
  const repeat = (n, make) => Array.from({ length: n }, (_, i) => make(i)).join("");
  switch (id) {
    case "gem_spotlight":
      return repeat(24, i => `<path transform="rotate(${15 * i})" d="M-4-39 0-${i % 2 ? 56 : 72} 4-39Z"/>`);
    case "obsessions":
      return repeat(21, i => {
        const h = 16 + 36 * Math.abs(Math.cos(i * 0.48));
        return `<rect x="${i * 8 - 82}" y="-${h}" width="5" height="${h * 2}" rx="2.5"/>`;
      });
    case "contrast_pair":
      return repeat(6, i => `<ellipse rx="85" ry="33" transform="rotate(${i * 12 - 30})" fill="none" stroke="currentColor" stroke-width="2"/>`);
    case "poles":
      return `<circle cx="35" r="48"/><circle cx="-43" cy="-32" r="17"/><circle cx="-74" cy="9" r="7"/>
        <ellipse rx="93" ry="31" transform="rotate(-24)" stroke="currentColor" stroke-width="2" fill="none"/>`;
    default:
      return repeat(7, i => `<path d="M-100 ${42 - i * 7} C-26 -100 26 100 100 ${-42 + i * 7}" stroke="currentColor" fill="none" stroke-width="2.4"/>`);
  }
}

function destination(topic, position) {
  const group = topic.groups[topic.selected];
  const tracks = group.parts.map(p => p.track);
  const covers = tracks.length > 2 ? [tracks[0], tracks.at(-1), tracks[Math.floor(tracks.length / 2)]] : tracks;
  const [x, y] = position;
  return `<button type="button" class="al-planet" data-topic="${topic.id}" style="--x:${x}%;--y:${y}%;--dx:${50-x}cqw;--dy:${42-y}cqh">
    <span class="al-float" aria-hidden="true">
      <svg viewBox="-106 -74 212 148" fill="currentColor">${motif(topic.id)}</svg>
      ${covers.map(tr => `<img src="${esc(tr.cover_url)}" alt="" draggable="false" />`).join("")}
    </span>
    <strong>${topic.name} ${icon("open", 14)}</strong>
    <small>${topic.hint}</small>
  </button>`;
}

export function universeHtml(part, topics, pending) {
  const points = orbits[topics.length];
  const [tracks, families, tempo] = part.stats;
  const stars = Array.from({ length: 105 }, (_, i) => {
    const x = (i * 317 + 17) % 1000;
    const y = (i * i * 29 + 103 * i + 11) % 600;
    return `<circle cx="${x}" cy="${y}" r="${i % 9 ? 0.9 : 1.8}" opacity="${0.25 + (i % 5) / 8}"/>`;
  }).join("");
  return `<div class="al-cosmos" data-count="${topics.length}">
    <svg class="al-orbits" viewBox="0 0 1000 600" preserveAspectRatio="none" aria-hidden="true">
      <g fill="#fff8db">${stars}</g>
      <g stroke="#c3bbff" opacity=".32" stroke-width=".9" fill="none">
        <ellipse cx="500" cy="281" rx="390" ry="216"/>
        <ellipse cx="500" cy="281" rx="405" ry="227" stroke-dasharray="2 7"/>
        <ellipse cx="500" cy="281" rx="542" ry="121" transform="rotate(-15 500 281)"/>
        <ellipse cx="500" cy="281" rx="542" ry="121" transform="rotate(15 500 281)"/>
      </g>
    </svg>
    <div class="al-core">
      <div class="al-grooves" aria-hidden="true"></div>
      <div class="al-label">
        <span>${htmlMsg("showcase-ui.036", icon("star", 15))}</span>
        <h2>${esc(part.title)}</h2>
        <strong>${esc(part.texture || "")}</strong>
        <small>${esc(tracks)} · ${esc(families)}<br>${esc(tempo)}</small>
      </div>
    </div>
    ${topics.map((t, i) => destination(t, points[i])).join("")}
    ${!topics.length ? `<p class="al-solo">${pending ? trText("showcase-ui.034") : trText("showcase-ui.035")}</p>` : ""}
  </div>`;
}

export function switchHtml(topics, active, canRefresh) {
  return `<button type="button" class="al-back" data-act="universe">${htmlMsg("showcase-ui.039", icon("prev", 16))}</button>
    <div class="al-tabs">${topics.map(t => `<button type="button" data-topic="${t.id}" aria-pressed="${t === active}">${t.name}</button>`).join("")}</div>
    <select aria-label="${htmlMsg("showcase-ui.038")}" class="al-pick">${topics.map(t => `<option value="${t.id}" ${t === active ? "selected" : ""}>${t.name}</option>`).join("")}</select>
    ${canRefresh ? `<button type="button" data-act="more" class="al-refresh">${htmlMsg("showcase-ui.037", icon("shuffle", 16))}</button>` : ""}
    <span class="al-topic-progress" aria-hidden="true"><i></i></span>`;
}
