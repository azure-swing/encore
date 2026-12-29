import { api, applyCoverAmbient, downloadExport, esc, toast } from "./utils.js";
import { ORBIT_BAND_COUNT, ORBIT_BAR_COUNT, buildOrbitSvgModel, orbitGeometry } from "./press-art.js";
import { extractSoftGalleryTint } from "./cover-tint.js";
import { audition } from "./audition.js";
import { listeningCue } from "./listening.js";
import { player } from "./player.js";
import { renderMoodAxes, renderMoodTags, renderRadar10, renderSpecStrip, renderTopScenesBlock } from "./charts.js";

function getOrbitAudioHub() {
  if (!window.__sonoraOrbitAudio) {
    window.__sonoraOrbitAudio = {
      ctx: null,
      analyser: null,
      sources: new WeakMap(),
      freqBuf: null,
      bandMap: null,
      failed: false,
    };
  }
  return window.__sonoraOrbitAudio;
}

// High-resolution log-spaced fractional bin mapping (fftSize=2048) so all 64
// bands remain independent even in the low end without mushing adjacent bars.
function buildOrbitBandMap(binCount, sampleRate) {
  const nyquist = (sampleRate || 44100) / 2;
  const fMin = 55;
  const fMax = Math.min(10800, nyquist * 0.85);
  return Array.from({ length: ORBIT_BAND_COUNT }, (_, i) => {
    const t0 = i / ORBIT_BAND_COUNT;
    const t1 = (i + 1) / ORBIT_BAND_COUNT;
    const f0 = fMin * Math.pow(fMax / fMin, t0);
    const f1 = fMin * Math.pow(fMax / fMin, t1);
    const p0 = Math.max(1, Math.min(binCount - 2, (f0 / nyquist) * binCount));
    const p1 = Math.max(p0, Math.min(binCount - 2, (f1 / nyquist) * binCount));
    // Gentle treble lift so highs stay lively and meet smoothly across 12 o'clock
    const tilt = 0.78 + 0.92 * Math.pow(t0, 0.7);
    return { p0, p1, tilt };
  });
}

function sampleFracBin(freq, pos) {
  const i0 = Math.floor(pos);
  const i1 = Math.min(freq.length - 1, i0 + 1);
  const frac = pos - i0;
  return freq[i0] + (freq[i1] - freq[i0]) * frac;
}

function connectOrbitAudio(el) {
  if (!el) return null;
  const hub = getOrbitAudioHub();
  if (hub.failed) return null;
  if (!hub.ctx) {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) {
      hub.failed = true;
      return null;
    }
    try {
      const ctx = new AudioCtx();
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 2048;
      analyser.smoothingTimeConstant = 0.68;
      analyser.minDecibels = -82;
      analyser.maxDecibels = -16;
      analyser.connect(ctx.destination);
      hub.ctx = ctx;
      hub.analyser = analyser;
      hub.freqBuf = new Uint8Array(analyser.frequencyBinCount);
      hub.bandMap = buildOrbitBandMap(analyser.frequencyBinCount, ctx.sampleRate);
    } catch {
      hub.failed = true;
      return null;
    }
  }
  if (!hub.sources.has(el)) {
    try {
      const src = hub.ctx.createMediaElementSource(el);
      src.connect(hub.analyser);
      hub.sources.set(el, src);
    } catch {
      hub.sources.set(el, null);
    }
  }
  if (hub.ctx.state === "suspended") hub.ctx.resume().catch(() => {});
  return hub;
}

export class RoamView {
  constructor(rootEl, { onPick, selection, meta, onJumpToQuery, onJumpToBridge, onJumpToMap, onMapTrail, onArtist, onAlbum, onRandomRoam }) {
    this.root = rootEl;
    this.meta = meta;
    this.onPick = onPick;
    this.selection = selection;
    this.onJumpToQuery = onJumpToQuery;
    this.onJumpToBridge = onJumpToBridge;
    this.onJumpToMap = onJumpToMap;
    this.onMapTrail = onMapTrail;
    this.loadId = 0;
    this.onArtist = onArtist;
    this.onAlbum = onAlbum;
    this.onRandomRoam = onRandomRoam;

    this.lens = "hybrid";
    this.excludeSameArtist = true;
    this.data = null;
    this.selectedNbIdx = 0;
    this.inspectorTab = "link"; // "link" | "profile"
    this.trail = []; // [{id, title, artist, cover_url}]
    this.resizeObs = null;
    this.activePlaylist = null;
    this._orbitSvg = null;
    this._orbitModel = null;
    this._orbitLines = [];
    this._orbitPeakDots = [];
    this._orbitVals = new Float32Array(ORBIT_BAR_COUNT);
    this._orbitSmooth = new Float32Array(ORBIT_BAR_COUNT);
    this._orbitBands = new Float32Array(ORBIT_BAND_COUNT);
    this._orbitPeaks = new Float32Array(ORBIT_BAR_COUNT);
    this._orbitPeakVel = new Float32Array(ORBIT_BAR_COUNT);
    this._orbitPeakGroup = null;
    this._orbitActivity = 0;
    this._orbitGain = 1.05;
    this._orbitRaf = 0;
    this._orbitLastTs = 0;
    this._orbitViewObs = null;
    this._orbitReduced = matchMedia("(prefers-reduced-motion: reduce)");

    const syncPlaying = (cur, playing) => {
      const disc = this.root.querySelector(".center-disc");
      if (disc && this.data) {
        disc.classList.toggle("playing", Boolean(playing && cur?.id === this.data.center.id));
      }
      this._syncOrbitMotion();
    };
    player.onChange(syncPlaying);
    player.onAmbientChange(() => syncPlaying(player.current, player.isMainPlaying()));
    for (const el of [player.audio, player.previewAudio]) {
      if (!el) continue;
      el.addEventListener("play", () => this._syncOrbitMotion());
      el.addEventListener("playing", () => this._syncOrbitMotion());
      el.addEventListener("pause", () => this._syncOrbitMotion());
      el.addEventListener("ended", () => this._syncOrbitMotion());
    }
    document.addEventListener("visibilitychange", () => this._syncOrbitMotion());
    this._orbitReduced.addEventListener?.("change", () => this._syncOrbitMotion());
  }

  setPlaylistScope(pl) {
    if (this.activePlaylist?.id !== pl?.id) {
      this.loadId++;
      this.trail = [];
      this.data = null;
    }
    this.activePlaylist = pl && Array.isArray(pl.track_ids) && pl.track_ids.length > 0 ? pl : null;
  }

  async load(trackId, { lens = null, recordTrail = true } = {}) {
    if (lens && lens !== "groove") this.lens = lens;
    if (this.lens === "groove") this.lens = "hybrid";
    if (this.root.classList.contains("active")) audition.stop(false);
    const id = ++this.loadId;
    const prevId = this.data?.center?.id || null;
    const plParam = this.activePlaylist ? `&playlist_id=${encodeURIComponent(this.activePlaylist.id)}` : "";
    const res = await api(
      `/api/roam/${trackId}?lens=${encodeURIComponent(this.lens)}&exclude_same_artist=${this.excludeSameArtist}&limit=8${plParam}`
    );
    if (id !== this.loadId) return;
    this.data = res;
    if (!this._visibleLenses().some(l => l.id === this.lens)) this.lens = "hybrid";
    this.selectedNbIdx = 0;

    if (recordTrail) {
      const existing = this.trail.findIndex((t) => t.id === res.center.id);
      if (existing >= 0) {
        this.trail = this.trail.slice(0, existing + 1);
      } else {
        this.trail.push({
          id: res.center.id,
          title: res.center.title,
          artist: res.center.artist,
          cover_url: res.center.cover_url,
        });
        if (this.trail.length > 24) this.trail.shift();
      }
      if (prevId && prevId !== res.center.id) {
        api("/api/user/roam", {
          method: "POST",
          body: JSON.stringify({ from_track_id: prevId, to_track_id: res.center.id, lens: this.lens }),
        }).catch(() => {});
      }
    }

    const move = prevId && prevId !== trackId && this.root.classList.contains("active")
      && !matchMedia("(prefers-reduced-motion: reduce)").matches;
    const source = move && this.root.querySelector(`.nb-node[data-track-id="${Number(trackId)}"] .nb-avatar`)?.getBoundingClientRect();
    applyCoverAmbient(res.center.cover_url);
    this._updateStageTint(res.center);
    this.render();
    if (move) this._arrive(source);
  }

  _arrive(source) {
    const disc = this.root.querySelector(".center-disc");
    const target = disc.getBoundingClientRect();
    if (!target.width) return;
    const dx = source ? source.left - target.left + (source.width - target.width) / 2 : 0;
    const dy = source ? source.top - target.top + (source.height - target.height) / 2 : 0;
    const scale = source ? source.width / target.width : .84;
    const easing = "cubic-bezier(.18,.82,.22,1)";
    disc.animate([
      { transform: `translate(${dx}px, ${dy}px) scale(${scale})`, opacity: source ? 1 : .6 },
      { transform: "translate(0, 0) scale(1)", opacity: 1 },
    ], { duration: source ? 460 : 290, easing });
    this.root.querySelectorAll(".nb-avatar-wrap").forEach((el, i) => {
      el.animate([
        { transform: "translateY(14%) scale(.85)", opacity: 0 },
        { transform: "translateY(0) scale(1)", opacity: 1 },
      ], { duration: 340, delay: 85 + i * 22, easing, fill: "backwards" });
    });
  }

  renderEmptyState(picks = [], onRandom, onSearch) {
    this._stopOrbitMotion();
    this.root.classList.remove("has-roam-lamp");
    this.releaseArt?.();
    this.resizeObs?.disconnect();
    this.root.innerHTML = `
      <div class="roam-empty-wrap">
        <div class="roam-empty-inner">
          <h2 class="roam-empty-title">从一张唱片开始关联漫游</h2>
          <div style="display:flex;gap:10px;justify-content:center;margin:20px 0 34px;flex-wrap:wrap;">
            <button class="btn primary" id="roam-empty-search">检索唱片</button>
            <button class="btn ghost" id="roam-empty-rand">随机抽一张</button>
          </div>
          ${
            picks.length
              ? `<div class="roam-empty-grid">
                  ${picks
                    .map(
                      (t) => `
                    <button class="roam-empty-card" data-empty-pick="${t.id}">
                      <img src="${esc(t.cover_url)}" alt="${esc(t.title)}" loading="lazy" />
                      <div class="am-album-title">${esc(t.title)}</div>
                      <div class="am-album-artist">${esc(t.artist)}</div>
                    </button>
                  `
                    )
                    .join("")}
                </div>`
              : ""
          }
        </div>
      </div>
    `;
    this.root.querySelector("#roam-empty-search")?.addEventListener("click", () => onSearch?.());
    this.root.querySelector("#roam-empty-rand")?.addEventListener("click", () => onRandom?.());
    this.root.querySelectorAll("[data-empty-pick]").forEach((el) => {
      el.addEventListener("click", () => this.load(Number(el.dataset.emptyPick)));
    });
  }

  _visibleLenses() {
    const track = this.data?.center;
    return (this.meta.lenses || []).filter(l => {
      if (l.id === "groove") return false;
      if (l.id === "vector") return track?.has_embedding !== false && this.meta.stats.embedded_count > 1;
      return l.id === "hybrid" || track?.has_tags !== false;
    }).map(l => l.id === "hybrid" && track?.has_tags === false && !track?.has_embedding
      ? { ...l, label: "本地漫游", desc: "按专辑、艺人、文件夹和曲长寻找下一首" } : l);
  }

  _lensInfo() {
    const list = this._visibleLenses();
    return list.find((l) => l.id === this.lens) || list[0];
  }

  render() {
    if (!this.data) {
      this.root.innerHTML = `<div class="container muted">正在载入漫游星域…</div>`;
      return;
    }
    const { center, neighbors } = this.data;
    const lensInfo = this._lensInfo();
    const isPlayingCenter = player.current?.id === center.id && !player.audio.paused;

    this.root.innerHTML = `
      <div class="roam-layout" style="--lens-color: ${lensInfo.color}">
        <div class="roam-stage-wrap">
          <div class="roam-stage" id="roam-stage">
            <svg class="orbit-print" aria-hidden="true"></svg>
            <svg class="constellation-svg" id="constellation-svg" aria-hidden="true"></svg>
            <h1 class="orbit-mark"><i lang="en">Neon</i> 漫游</h1>
            <button class="orbit-pick" id="roam-pick" type="button">
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <circle cx="10" cy="10" r="7"/><path d="m15 15 6 6"/>
              </svg>选一首歌
            </button>

            <div class="center-node">
              <button type="button" class="center-disc ${isPlayingCenter ? "playing" : ""}" id="roam-center-disc" title="点击播放或暂停">
                <img class="orbit-label" src="${esc(center.cover_url)}" alt="${esc(center.title)}" />
                <div class="center-play-badge">
                  <svg viewBox="0 0 24 24" width="13" height="13" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>
                </div>
              </button>
              <div class="center-caption">
                <div class="center-title">${esc(center.title)}</div>
                <div class="center-artist"><button class="inline-link" data-roam-artist="${esc(center.artist)}">${esc(center.artist)}</button>${center.bpm ? ` · ${Math.round(center.bpm)} BPM` : ""}</div>
              </div>
            </div>

            ${neighbors
              .map(
                (nb, i) => `
              <button type="button" aria-pressed="${i === this.selectedNbIdx}" title="选择《${esc(nb.track.title)}》对照，双击播放并漫游" style="--tilt:${(i * 7 + 2) % 11 - 5}deg" class="nb-node ${i === this.selectedNbIdx ? "active" : ""}" data-nb-idx="${i}" data-track-id="${nb.track.id}" data-preview-id="${nb.track.id}">
                <div class="nb-avatar-wrap">
                  <div class="nb-avatar">
                    <img src="${esc(nb.track.cover_url)}" alt="${esc(nb.track.title)}" loading="lazy" />
                  </div>
                  <span class="nb-affinity">${nb.explain?.basis === "local" ? "本地" : `${nb.affinity}%`}</span>
                </div>
                <div class="nb-label">
                  <div class="nb-title">${esc(nb.track.title)}</div>
                  <div class="nb-artist">${esc(nb.track.artist)}</div>
                </div>
              </button>
            `
              )
              .join("")}
          </div>

          <div class="roam-toolbar">
            <div class="lens-bar">
              ${this._visibleLenses()
                .map(
                  (l) => `
                <button class="lens-btn ${l.id === this.lens ? "active" : ""}" data-lens="${l.id}" style="--btn-color:${l.color}" title="${esc(l.desc)}">
                  <span class="dot" style="background:${l.color}"></span>
                  <span>${esc(l.label)}</span>
                </button>
              `
                )
                .join("")}
            </div>
            <div class="roam-toggles">
              ${
                this.activePlaylist
                  ? `<span class="map-pl-pill" style="padding:3px 9px;font-size:11.5px;">歌单：${esc(this.activePlaylist.name)}</span>`
                  : ""
              }
              <button class="pill-toggle ${this.excludeSameArtist ? "active" : ""}" id="roam-toggle-artist" title="避开同一歌手，更容易发现跨界惊喜">
                避开同歌手
              </button>
              <button class="ghost-sm-btn" id="roam-random-btn" title="随机换一首歌重新出发">随机换一首</button>
              <button class="ghost-sm-btn" id="roam-to-bridge">找桥梁</button>
              <button class="ghost-sm-btn" id="roam-to-map">在星图定位</button>
            </div>
          </div>

          <div class="journey-bar">
            <span class="journey-label">漫游轨迹 · ${this.trail.length}</span>
            ${this.trail
              .map(
                (t, idx) => `
              ${idx > 0 ? `<span class="journey-arrow">→</span>` : ""}
              <button class="journey-node ${idx === this.trail.length - 1 ? "current" : ""}" data-trail-id="${t.id}" title="回到「${esc(t.title)}」">
                <img src="${esc(t.cover_url)}" alt="" />
                <span>${esc(t.title.length > 10 ? t.title.slice(0, 10) + "…" : t.title)}</span>
              </button>
            `
              )
              .join("")}
            <div class="journey-actions">
              ${this.trail.length > 1 ? '<button class="am-text-btn" id="journey-map">轨迹投到星图 ↗</button>' : ""}
              <button class="ghost-sm-btn" id="journey-play-all">连播轨迹</button>
              <button class="ghost-sm-btn" id="journey-export-m3u">导出 M3U</button>
            </div>
          </div>
        </div>

        <aside class="roam-inspector" id="roam-inspector">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">
            <span class="chip" style="border-color:color-mix(in srgb, ${center.cluster_color} 42%, transparent);color:color-mix(in srgb, ${center.cluster_color} calc(100% - var(--pigment-mix)), var(--ink) var(--pigment-mix))">
              ${esc(center.cluster_name)}
            </span>
            <div style="display:flex;gap:4px;">
              <button class="icon-btn ${center.user?.favorite ? "active-heart" : ""}" id="insp-fav" title="收藏">
                <svg viewBox="0 0 24 24" width="16" height="16" fill="${center.user?.favorite ? "currentColor" : "none"}" stroke="currentColor" stroke-width="1.8"><path d="M12 21s-7-4.5-9.2-9C1.3 8.5 3.4 5 7 5c2.1 0 3.7 1.1 5 2.7C13.3 6.1 14.9 5 17 5c3.6 0 5.7 3.5 4.2 7-2.2 4.5-9.2 9-9.2 9Z"/></svg>
              </button>
              <button class="icon-btn ${center.user?.important ? "active-star" : ""}" id="insp-imp" title="对我很重要">
                <svg viewBox="0 0 24 24" width="16" height="16" fill="${center.user?.important ? "currentColor" : "none"}" stroke="currentColor" stroke-width="1.8"><path d="m12 3 2.8 5.7 6.2.9-4.5 4.4 1.1 6.2L12 17.3 6.4 20.2l1.1-6.2L3 9.6l6.2-.9z"/></svg>
              </button>
            </div>
          </div>

          <div class="inspector-tabs">
            <button class="insp-tab ${this.inspectorTab === "link" ? "active" : ""}" data-it="link">对照试听</button>
            <button class="insp-tab ${this.inspectorTab === "profile" ? "active" : ""}" data-it="profile">歌曲画像</button>
          </div>

          <div id="inspector-body">${this._renderInspectorBody()}</div>
        </aside>
      </div>
    `;

    this.releaseArt?.();
    this.releaseArt = this._mountOrbitSvg(
      this.root.querySelector(".orbit-print"),
      neighbors.map((n) => n.affinity),
      center.id
    );
    this._layoutConstellation();
    this._bindEvents();

    if (this.resizeObs) this.resizeObs.disconnect();
    const stage = this.root.querySelector("#roam-stage");
    if (stage) {
      this.resizeObs = new ResizeObserver(() => this._layoutConstellation());
      this.resizeObs.observe(stage);
    }
  }

  _renderInspectorBody() {
    const { center, neighbors } = this.data;
    if (this.inspectorTab === "link") {
      const nb = neighbors[this.selectedNbIdx];
      if (!nb) return `<div class="muted">当前范围还没有可对照的歌曲，可以试试允许同歌手。</div>`;
      const ex = nb.explain;
      const { change, common, cue } = listeningCue(ex);
      const sample = (t, side) => `<button type="button" class="roam-sample" data-audition="${t.id}" aria-label="试听 ${side}《${esc(t.title)}》">
        <img src="${esc(t.cover_url)}" alt="">
        <span><i class="sample-glyph"></i> ${side} <span data-audition-label>试听</span></span>
      </button>`;
      return `
        <div class="roam-comparison">
          ${sample(center, "A")}
          <div class="roam-cord">
            <svg viewBox="0 0 160 50" preserveAspectRatio="none" aria-hidden="true">
              <path d="M0 25C20 25 23 5 40 5S63 45 80 45 103 5 120 5 140 25 160 25"/>
              <path d="M0 25C20 25 23 45 40 45S63 5 80 5 103 45 120 45 140 25 160 25"/>
            </svg>
            <span class="tnum">${ex.basis === "local" ? "本地关联" : `${Math.round(nb.affinity)}% 契合`}</span>
          </div>
          ${sample(nb.track, "B")}
        </div>
        <div class="roam-next">
          <div><button id="insp-nb-play" title="播放整首">${esc(nb.track.title)}</button>
            <div class="roam-credit">
              <button class="inline-link" data-roam-artist="${esc(nb.track.artist)}">${esc(nb.track.artist)}</button>
              ${nb.track.album ? ` · <button class="inline-link" data-roam-album="${esc(nb.track.album)}" data-roam-album-artist="${esc(nb.track.artist)}">${esc(nb.track.album)}</button>` : ""}
            </div>
          </div>
          ${this.selection.button(nb.track)}
          <button class="btn sm primary" id="insp-walk-btn">切到这首</button>
        </div>
        <div class="roam-cue">
          <strong>${esc(common)}</strong>
          <p class="explain-sentence">${esc(cue)}</p>
          ${change ? `<div class="roam-delta">${esc(change.label)} <span class="mono">${change.a.toFixed(1)} → ${change.b.toFixed(1)}</span></div>` : ""}
        </div>
        <details class="roam-fold">
          <summary>${ex.comparison.length ? "关联解读与五维对比" : "关联解读与反馈"}</summary>
          <div class="explain-box">
          ${cue !== ex.summary ? `<p class="explain-sentence">${esc(ex.summary)}</p>` : ""}
          <div style="display:flex;flex-wrap:wrap;gap:5px;">
            ${ex.shared
              .map(
                (s) =>
                  `<span class="chip clickable ${s.rare ? "rare" : ""}" data-facet-kind="${s.kind}" data-facet-id="${esc(s.id)}" data-facet-label="${esc(s.label)}">${s.rare ? "✦ " : ""}${esc(s.label)}</span>`
              )
              .join("")}
          </div>
          <div class="feedback-row">
            <span class="dim" style="font-size:11.5px;">这条关联准吗？</span>
            <button class="fb-btn good ${nb.feedback === 1 ? "active" : ""}" data-verdict="1">贴切</button>
            <button class="fb-btn bad ${nb.feedback === -1 ? "active" : ""}" data-verdict="-1">不相关</button>
          </div>
        </div>

        <div style="margin-top:16px;" ${ex.comparison.length ? "" : "hidden"}>
          <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:8px;">
            <h4 class="profile-block-title" style="margin:0;">五维声学对比</h4>
            <div class="dual-bar-legend" style="margin:0;">
              <span><i class="is-a"></i>中心曲</span>
              <span><i class="is-b"></i>相邻曲</span>
            </div>
          </div>
          <div class="dual-bar-list">
            ${ex.comparison
              .map(
                (c) => `
              <div class="dual-bar-row">
                <div class="dual-bar-head"><span>${esc(c.label)}</span><span>${c.a.toFixed(1)} · ${c.b.toFixed(1)}</span></div>
                <div class="dual-bar-pair">
                  <div class="dual-bar-track"><div class="dual-bar-a" style="width:${(c.a / 5) * 100}%"></div></div>
                  <div class="dual-bar-track"><div class="dual-bar-b" style="width:${(c.b / 5) * 100}%"></div></div>
                </div>
              </div>
            `
              )
              .join("")}
          </div>
        </div>
        </details>

        <div style="margin-top:16px;">
          <h4 class="profile-block-title">备注</h4>
          <textarea class="note-textarea" id="insp-note-input" placeholder="写一句属于这首歌的记忆…">${esc(center.user?.note || "")}</textarea>
        </div>
      `;
    }

    if (center.has_tags === false) {
      return `<p class="ri-section dim">${center.has_embedding
        ? "已生成音频向量，可按听感漫游。"
        : "正在按本地曲目信息漫游。"} 在曲库管理中分析听感标签后，可查看情绪、风格与配器。</p>`;
    }
    const tags = [...center.genres.slice(0, 6), ...center.instruments.slice(0, 8), ...center.vocals.slice(0, 4)];
    return `
      ${renderSpecStrip(center.bpm, center.choices)}

      <div class="ri-section">
        <h4 class="profile-block-title">情绪</h4>
        ${renderMoodAxes(center.mood_axes)}
        ${renderMoodTags(center.mood_tags)}
      </div>

      ${renderTopScenesBlock(center.scene_scores)}

      <div class="ri-section">
        <h4 class="profile-block-title">声学轮廓</h4>
        ${renderRadar10(center.base_scores)}
      </div>

      ${
        tags.length
          ? `<div class="ri-section" style="margin-bottom:0;">
              <h4 class="profile-block-title">风格与乐器</h4>
              <div style="display:flex;flex-wrap:wrap;gap:5px;">
                ${tags.map((t) => `<span class="chip clickable" data-tag-id="${esc(t.id)}" data-tag-lbl="${esc(t.name)}">${esc(t.name)}</span>`).join("")}
              </div>
            </div>`
          : ""
      }
    `;
  }

  _layoutConstellation() {
    const stage = this.root.querySelector("#roam-stage");
    const svg = this.root.querySelector("#constellation-svg");
    if (!stage || !svg || !this.data) return;
    const w = stage.clientWidth, h = stage.clientHeight;
    if (w < 100 || h < 100) return;

    const nodes = [...stage.querySelectorAll(".nb-node")];
    const { cx, cy, stations } = orbitGeometry(w, h, nodes.length);
    svg.setAttribute("viewBox", `0 0 ${w} ${h}`);
    svg.innerHTML = nodes.map((el, i) => {
      const { x, y, a } = stations[i];
      el.style.left = `${x}px`;
      el.style.top = `${y}px`;
      const mx = (cx + x) / 2 + Math.sin(a) * 28;
      const my = (cy + y) / 2 - Math.cos(a) * 28;
      return `<path class="edge-line ${i === this.selectedNbIdx ? "active" : ""}" data-edge-idx="${i}" pathLength="1" d="M ${cx} ${cy} Q ${mx} ${my} ${x} ${y}" />`;
    }).join("");
  }

  _selectNeighbor(idx) {
    if (this.selectedNbIdx === idx && this.inspectorTab === "link") return;
    if (audition.track && audition.track.id !== this.data.center.id) audition.stop();
    this.selectedNbIdx = idx;
    this.inspectorTab = "link";
    this.root.querySelectorAll(".nb-node").forEach((el, i) => {
      el.classList.toggle("active", i === idx);
      el.setAttribute("aria-pressed", i === idx);
    });
    this.root.querySelectorAll("[data-edge-idx]").forEach(el => el.classList.toggle("active", Number(el.dataset.edgeIdx) === idx));
    this.root.querySelectorAll(".insp-tab").forEach(t => t.classList.toggle("active", t.dataset.it === "link"));
    this.root.querySelector("#inspector-body").innerHTML = this._renderInspectorBody();
    this.root.querySelector(".roam-inspector").scrollTop = 0;
    this._bindInspectorBodyEvents();
  }

  _bindEvents() {
    const center = this.data.center;
    this.root.querySelector("#roam-center-disc")?.addEventListener("click", () => {
      player.play(center, { queue: [center, ...this.data.neighbors.map((n) => n.track)] });
    });

    this.root.querySelectorAll(".roam-stage [data-roam-artist]").forEach((el) => {
      el.addEventListener("click", (e) => {
        e.stopPropagation();
        this.onArtist?.(e.currentTarget.dataset.roamArtist);
      });
    });

    this.root.querySelectorAll(".nb-node").forEach((el) => {
      const idx = Number(el.dataset.nbIdx);
      const nb = this.data.neighbors[idx];
      el.addEventListener("click", () => this._selectNeighbor(idx));
      el.addEventListener("dblclick", () => {
        if (!nb) return;
        player.play(nb.track, { queue: [center, ...this.data.neighbors.map(n => n.track)] });
        this.load(nb.track.id);
      });
    });

    this.root.querySelectorAll(".lens-btn").forEach((btn) => {
      btn.addEventListener("click", () => this.load(center.id, { lens: btn.dataset.lens, recordTrail: false }));
    });

    this.root.querySelector("#roam-toggle-artist")?.addEventListener("click", () => {
      this.excludeSameArtist = !this.excludeSameArtist;
      this.load(center.id, { recordTrail: false });
    });

    this.root.querySelector("#roam-pick")?.addEventListener("click", () => this.onPick());
    this.root.querySelector("#roam-random-btn")?.addEventListener("click", () => this.onRandomRoam?.());
    this.root.querySelector("#roam-to-bridge")?.addEventListener("click", () => this.onJumpToBridge(center));
    this.root.querySelector("#journey-map")?.addEventListener("click", () => this.onMapTrail(this.trail));
    this.root.querySelector("#roam-to-map")?.addEventListener("click", () => this.onJumpToMap(center.id));

    this.root.querySelectorAll(".journey-node").forEach((btn) => {
      btn.addEventListener("click", () => this.load(Number(btn.dataset.trailId)));
    });
    this.root.querySelector("#journey-play-all")?.addEventListener("click", () => {
      if (this.trail.length === 0) return;
      const queue = this.trail.map((t) => ({ ...t, audio_url: `/api/audio/${t.id}` }));
      player.autoNext = true;
      document.getElementById("toggle-auto-next")?.classList.add("active");
      player.play(queue[0], { queue, forcePreview: false, startAtStart: true });
      toast("开始连播漫游轨迹");
    });
    this.root.querySelector("#journey-export-m3u")?.addEventListener("click", () => {
      downloadExport("/api/export/m3u", this.trail.map((t) => t.id), "encore_journey", "m3u8");
    });

    this.root.querySelector("#insp-fav")?.addEventListener("click", async () => {
      const nextFav = !center.user?.favorite;
      try {
        const res = await api(`/api/user/track/${center.id}`, { method: "POST", body: JSON.stringify({ favorite: nextFav }) });
        center.user = res.user;
        toast(nextFav ? "已收藏这首歌" : "已取消收藏");
        this.render();
      } catch (err) {
        toast(err.message || "保存失败");
      }
    });
    this.root.querySelector("#insp-imp")?.addEventListener("click", async () => {
      const nextImp = !center.user?.important;
      try {
        const res = await api(`/api/user/track/${center.id}`, { method: "POST", body: JSON.stringify({ important: nextImp }) });
        center.user = res.user;
        toast(nextImp ? "已标记为「对我很重要」" : "已取消标记");
        this.render();
      } catch (err) {
        toast(err.message || "保存失败");
      }
    });

    this.root.querySelectorAll(".insp-tab").forEach((tab) => {
      tab.addEventListener("click", () => {
        audition.stop();
        this.inspectorTab = tab.dataset.it;
        this.root.querySelectorAll(".insp-tab").forEach((t) => t.classList.toggle("active", t === tab));
        const body = this.root.querySelector("#inspector-body");
        body.innerHTML = this._renderInspectorBody();
        this._bindInspectorBodyEvents();
      });
    });

    this._bindInspectorBodyEvents();
  }

  _bindInspectorBodyEvents() {
    const center = this.data.center;
    const nb = this.data.neighbors[this.selectedNbIdx];
    audition.sync();
    this.root.querySelectorAll("#inspector-body [data-audition]").forEach(btn => {
      btn.onclick = () => audition.toggle(Number(btn.dataset.audition) === center.id ? center : nb?.track);
    });

    this.root.querySelectorAll("#inspector-body [data-roam-artist]").forEach((el) => {
      el.addEventListener("click", (e) => {
        e.stopPropagation();
        this.onArtist?.(e.currentTarget.dataset.roamArtist);
      });
    });
    this.root.querySelectorAll("[data-roam-album]").forEach((el) => {
      el.addEventListener("click", (e) => {
        e.stopPropagation();
        this.onAlbum?.(e.currentTarget.dataset.roamAlbum, e.currentTarget.dataset.roamAlbumArtist || "");
      });
    });

    this.root.querySelector("#insp-nb-play")?.addEventListener("click", () => {
      if (nb) player.play(nb.track, { queue: [center, ...this.data.neighbors.map((n) => n.track)] });
    });
    this.root.querySelector("#insp-walk-btn")?.addEventListener("click", () => {
      if (nb) this.load(nb.track.id);
    });

    this.root.querySelectorAll(".fb-btn").forEach((btn) => {
      btn.addEventListener("click", async () => {
        if (!nb) return;
        const v = Number(btn.dataset.verdict);
        const nextV = nb.feedback === v ? 0 : v;
        try {
          await api("/api/user/feedback", {
            method: "POST",
            body: JSON.stringify({ track_a: center.id, track_b: nb.track.id, lens: this.lens, verdict: nextV }),
          });
          nb.feedback = nextV;
          toast(nextV === 1 ? "已记下：贴切" : nextV === -1 ? "已记下：不相关" : "已清除评价");
          const body = this.root.querySelector("#inspector-body");
          if (body) {
            body.innerHTML = this._renderInspectorBody();
            this._bindInspectorBodyEvents();
          }
        } catch (err) {
          toast(err.message || "评价保存失败");
        }
      });
    });

    const noteEl = this.root.querySelector("#insp-note-input");
    if (noteEl) {
      let timer = null;
      noteEl.addEventListener("input", () => {
        clearTimeout(timer);
        timer = setTimeout(async () => {
          try {
            const res = await api(`/api/user/track/${center.id}`, {
              method: "POST",
              body: JSON.stringify({ note: noteEl.value }),
            });
            center.user = res.user;
            toast("备注已保存");
          } catch (err) {
            toast(err.message || "备注保存失败");
          }
        }, 550);
      });
    }

    // Clicking shared or profile tags jumps straight to Curiosity Query!
    this.root.querySelectorAll("[data-tag-id]").forEach((el) => {
      el.addEventListener("click", () => {
        this.onJumpToQuery({ type: "tag", id: el.dataset.tagId, label: el.dataset.tagLbl, mode: "loose" });
      });
    });
    this.root.querySelectorAll("[data-choice-id]").forEach((el) => {
      el.addEventListener("click", () => {
        this.onJumpToQuery({ type: "choice", id: `${el.dataset.choiceId}:${el.dataset.choiceVal}`, choice_id: el.dataset.choiceId, value: el.dataset.choiceVal, label: el.dataset.choiceLbl });
      });
    });
    this.root.querySelectorAll("[data-facet-kind]").forEach((el) => {
      el.addEventListener("click", () => {
        const k = el.dataset.facetKind;
        if (k === "tag") {
          this.onJumpToQuery({ type: "tag", id: el.dataset.facetId, label: el.dataset.facetLabel, mode: "loose" });
        } else if (k === "score") {
          this.onJumpToQuery({ type: "score", id: el.dataset.facetId, label: el.dataset.facetLabel, min: 3.0, max: 5.0 });
        }
      });
    });
  }

  async _updateStageTint(track) {
    if (!track) return;
    const tint = await extractSoftGalleryTint(track.cover_url, track.cluster_color || "#5d5784");
    if (this.data?.center?.id !== track.id) return;
    this.root.style.setProperty("--roam-lamp", tint);
    this.root.classList.add("has-roam-lamp");
  }

  _mountOrbitSvg(svg, scores, id) {
    this._stopOrbitMotion();
    if (!svg) return () => {};
    this._orbitSvg = svg;
    let lastW = 0;
    let lastH = 0;
    let frame = 0;

    const rebuild = () => {
      frame = 0;
      const w = svg.clientWidth;
      const h = svg.clientHeight;
      if (!w || !h || !svg.isConnected || (w === lastW && h === lastH)) return;
      lastW = w;
      lastH = h;
      const m = buildOrbitSvgModel(w, h, scores, id);
      this._orbitModel = m;

      svg.setAttribute("viewBox", `0 0 ${w} ${h}`);
      const gradId = `orbit-sun-grad-${id}`;
      const ringsHtml = m.rings
        .map(
          (r, i) =>
            `<ellipse cx="${m.cx.toFixed(1)}" cy="${m.cy.toFixed(1)}" rx="${r.rx.toFixed(1)}" ry="${r.ry.toFixed(1)}" fill="none" stroke="${i === 1 ? `var(--orbit-ring, ${r.stroke})` : `var(--orbit-ring-soft, ${r.stroke})`}" stroke-width="1"/>`
        )
        .join("");
      const ticksHtml = m.ticks
        .map(
          (t, i) =>
            `<line x1="${t.x1.toFixed(1)}" y1="${t.y1.toFixed(1)}" x2="${t.x2.toFixed(1)}" y2="${t.y2.toFixed(1)}" stroke="${i % 15 === 0 ? `var(--orbit-tick-major, ${t.stroke})` : `var(--orbit-tick, ${t.stroke})`}" stroke-width="1"/>`
        )
        .join("");
      const specklesHtml = m.speckles
        .map(
          (s) =>
            `<circle cx="${s.cx.toFixed(1)}" cy="${s.cy.toFixed(1)}" r="${s.r.toFixed(2)}" fill="var(--orbit-speckle, #d63318)" fill-opacity="${(s.opacity * 0.65).toFixed(2)}"/>`
        )
        .join("");
      const barsHtml = m.bars
        .map(
          (b) =>
            `<line x1="${b.x1.toFixed(2)}" y1="${b.y1.toFixed(2)}" x2="${(b.x1 + b.cos * b.restLen).toFixed(2)}" y2="${(b.y1 + b.sin * b.restLen).toFixed(2)}"/>`
        )
        .join("");
      const dotR = Math.max(1.25, m.barWidth * 0.58);
      const dotGap = Math.max(3.5, dotR + 2.4);
      const peaksHtml = m.bars
        .map(
          (b) =>
            `<circle cx="${(b.x1 + b.cos * (b.restLen + dotGap)).toFixed(2)}" cy="${(b.y1 + b.sin * (b.restLen + dotGap)).toFixed(2)}" r="${dotR.toFixed(2)}"/>`
        )
        .join("");

      svg.innerHTML = `
        <defs>
          <linearGradient id="${gradId}" gradientUnits="userSpaceOnUse" x1="${(m.cx - m.radius).toFixed(1)}" y1="${(m.cy + m.radius).toFixed(1)}" x2="${(m.cx + m.radius).toFixed(1)}" y2="${(m.cy - m.radius).toFixed(1)}">
            <stop offset="0" stop-color="var(--orbit-bar-a, #fd9c19)"/>
            <stop offset="0.5" stop-color="var(--orbit-bar-b, #fd4015)"/>
            <stop offset="1" stop-color="var(--orbit-bar-c, #e62326)"/>
          </linearGradient>
        </defs>
        <g class="orbit-backdrop">${ringsHtml}${ticksHtml}${specklesHtml}</g>
        <g class="orbit-spectrum" stroke="url(#${gradId})" stroke-width="${m.barWidth.toFixed(2)}" stroke-linecap="butt">${barsHtml}</g>
        <g class="orbit-peaks" fill="url(#${gradId})" opacity="0">${peaksHtml}</g>
      `;
      this._orbitLines = [...svg.querySelectorAll(".orbit-spectrum line")];
      this._orbitPeakDots = [...svg.querySelectorAll(".orbit-peaks circle")];
      this._orbitPeakGroup = svg.querySelector(".orbit-peaks");
      this._paintOrbitBars();
    };

    const ro = new ResizeObserver(() => {
      if (!frame) frame = requestAnimationFrame(rebuild);
    });
    ro.observe(svg);
    this._orbitViewObs = new MutationObserver(() => this._syncOrbitMotion());
    this._orbitViewObs.observe(this.root, { attributes: true, attributeFilter: ["class"] });
    rebuild();
    this._syncOrbitMotion();

    return () => {
      ro.disconnect();
      cancelAnimationFrame(frame);
      this._stopOrbitMotion();
    };
  }

  _stopOrbitMotion() {
    if (this._orbitRaf) {
      cancelAnimationFrame(this._orbitRaf);
      this._orbitRaf = 0;
    }
    this._orbitViewObs?.disconnect();
    this._orbitViewObs = null;
    this._orbitSvg = null;
    this._orbitLines = [];
    this._orbitPeakDots = [];
    this._orbitPeakGroup = null;
  }

  _isOrbitPlaying() {
    const main = player?.audio;
    const prev = player?.previewAudio;
    return Boolean(
      (main && !main.paused && !main.ended && main.currentSrc) ||
      (prev && !prev.paused && !prev.ended && prev.currentSrc)
    );
  }

  _syncOrbitMotion() {
    const visible = Boolean(
      this._orbitSvg?.isConnected &&
      this._orbitLines.length === ORBIT_BAR_COUNT &&
      !document.hidden &&
      this.root.classList.contains("active")
    );
    const active = visible && !this._orbitReduced.matches && this._isOrbitPlaying();
    if (active) {
      const el = player.audio && !player.audio.paused && player.audio.currentSrc ? player.audio : player.previewAudio;
      connectOrbitAudio(el);
      if (!this._orbitRaf) {
        this._orbitLastTs = performance.now();
        this._orbitRaf = requestAnimationFrame((ts) => this._tickOrbit(ts));
      }
    } else if (!visible || this._orbitReduced.matches) {
      if (this._orbitRaf) {
        cancelAnimationFrame(this._orbitRaf);
        this._orbitRaf = 0;
      }
      this._orbitActivity = 0;
      this._orbitVals.fill(0);
      this._orbitBands.fill(0);
      this._orbitPeaks.fill(0);
      this._orbitPeakVel.fill(0);
      this._paintOrbitBars();
    }
  }

  _paintOrbitBars() {
    const m = this._orbitModel;
    const lines = this._orbitLines;
    const dots = this._orbitPeakDots;
    if (!m || lines.length !== ORBIT_BAR_COUNT) return;
    const act = this._orbitActivity;
    const minLen = 4;
    const dotR = Math.max(1.25, m.barWidth * 0.58);
    const dotGap = Math.max(3.5, dotR + 2.4);
    const span = m.maxLen - minLen;
    for (let i = 0; i < ORBIT_BAR_COUNT; i++) {
      const b = m.bars[i];
      const liveLen = minLen + this._orbitVals[i] * span;
      const len = b.restLen + (liveLen - b.restLen) * act;
      const el = lines[i];
      el.setAttribute("x2", (b.x1 + b.cos * len).toFixed(2));
      el.setAttribute("y2", (b.y1 + b.sin * len).toFixed(2));

      if (dots.length === ORBIT_BAR_COUNT) {
        const peakLen = minLen + Math.max(this._orbitVals[i], this._orbitPeaks[i]) * span;
        const pDist = b.restLen + (peakLen - b.restLen) * act + dotGap;
        const dot = dots[i];
        dot.setAttribute("cx", (b.x1 + b.cos * pDist).toFixed(2));
        dot.setAttribute("cy", (b.y1 + b.sin * pDist).toFixed(2));
      }
    }
    if (this._orbitPeakGroup) {
      this._orbitPeakGroup.setAttribute("opacity", Math.min(1, act).toFixed(3));
    }
  }

  _tickOrbit(now) {
    if (!this._orbitSvg?.isConnected || !this.root.classList.contains("active") || document.hidden) {
      this._orbitRaf = 0;
      return;
    }
    const dt = Math.min(0.05, Math.max(0.001, (now - this._orbitLastTs) / 1000));
    this._orbitLastTs = now;

    const playing = !this._orbitReduced.matches && this._isOrbitPlaying();
    const hub = getOrbitAudioHub();
    const hasAnalyser = Boolean(hub.analyser && hub.freqBuf && hub.bandMap && hub.ctx?.state === "running");

    this._orbitActivity += ((playing ? 1 : 0) - this._orbitActivity) * Math.min(1, dt * (playing ? 6 : 3.5));

    if (playing && hasAnalyser) {
      hub.analyser.getByteFrequencyData(hub.freqBuf);
      const freq = hub.freqBuf;
      let peak = 0;
      for (let i = 1; i < freq.length; i++) {
        const v = freq[i] / 255;
        if (v > peak) peak = v;
      }
      if (peak > 0.02) {
        const targetGain = Math.max(0.86, Math.min(2.0, 0.86 / Math.max(0.32, peak)));
        this._orbitGain += (targetGain - this._orbitGain) * Math.min(1, dt * 1.6);
      }
      const gain = peak > 0.015 ? this._orbitGain : 0;

      // Sample 64 log-spaced bands with fractional bin interpolation
      for (let k = 0; k < ORBIT_BAND_COUNT; k++) {
        const { p0, p1, tilt } = hub.bandMap[k];
        let val;
        if (p1 - p0 < 1.0) {
          val = sampleFracBin(freq, (p0 + p1) * 0.5);
        } else {
          const i0 = Math.floor(p0);
          const i1 = Math.ceil(p1);
          let sum = 0;
          for (let b = i0; b <= i1; b++) sum += freq[b];
          val = sum / (i1 - i0 + 1);
        }
        const norm = Math.min(1, Math.max(0, (val / 255) * gain * tilt) ** 1.06);
        const speed = norm > this._orbitBands[k] ? 22 : 8.5;
        this._orbitBands[k] += (norm - this._orbitBands[k]) * Math.min(1, dt * speed);
      }

      // Mirror seamlessly around the continuous circle using each bar's bandIdx:
      // 0..63 (6h -> 12h right) and 64..127 (12h -> 6h left), then blend gently
      // mod 128 so both seams join head-to-tail without any abrupt jump.
      const bars = this._orbitModel?.bars;
      for (let i = 0; i < ORBIT_BAR_COUNT; i++) {
        this._orbitSmooth[i] = this._orbitBands[bars ? bars[i].band : (i < ORBIT_BAND_COUNT ? i : ORBIT_BAR_COUNT - 1 - i)];
      }
      for (let i = 0; i < ORBIT_BAR_COUNT; i++) {
        const prev = this._orbitSmooth[(i - 1 + ORBIT_BAR_COUNT) % ORBIT_BAR_COUNT];
        const curr = this._orbitSmooth[i];
        const next = this._orbitSmooth[(i + 1) % ORBIT_BAR_COUNT];
        this._orbitVals[i] = prev * 0.14 + curr * 0.72 + next * 0.14;
      }
    } else {
      const decay = Math.exp(-dt * 5.5);
      for (let k = 0; k < ORBIT_BAND_COUNT; k++) this._orbitBands[k] *= decay;
      for (let i = 0; i < ORBIT_BAR_COUNT; i++) this._orbitVals[i] *= decay;
    }

    // Floating peak-hold dots: tossed outward when a rising bar catches them,
    // lingering briefly at the apex, then drifting back inward under gravity.
    const gravity = 2.8;
    const maxLaunchVel = 0.78;
    const maxFallVel = -0.46;
    let maxPeak = 0;
    for (let i = 0; i < ORBIT_BAR_COUNT; i++) {
      const v = this._orbitVals[i];
      let p = this._orbitPeaks[i];
      let vel = this._orbitPeakVel[i];
      if (v >= p) {
        const jump = v - p;
        p = v;
        if (playing) {
          vel = Math.max(vel, Math.min(maxLaunchVel, jump * 10.5 + 0.14));
        } else {
          vel = 0;
        }
      } else {
        vel = Math.max(maxFallVel, vel - gravity * dt);
        p += vel * dt;
        if (p < v) {
          p = v;
          vel = 0;
        }
      }
      p = Math.min(1.06, Math.max(0, p));
      this._orbitPeaks[i] = p;
      this._orbitPeakVel[i] = vel;
      if (p > maxPeak) maxPeak = p;
    }

    this._paintOrbitBars();

    if (!playing && this._orbitActivity < 0.005 && maxPeak < 0.01) {
      this._orbitActivity = 0;
      this._orbitBands.fill(0);
      this._orbitVals.fill(0);
      this._orbitPeaks.fill(0);
      this._orbitPeakVel.fill(0);
      this._paintOrbitBars();
      this._orbitRaf = 0;
      return;
    }

    this._orbitRaf = requestAnimationFrame((ts) => this._tickOrbit(ts));
  }
}
