import { trText, htmlMsg, getLanguage } from "./i18n.js";
import { extractSoftGalleryTint } from "./cover-tint.js";
import { loading, reveal } from "./motion.js";
import { inPlaylist } from "./library-results.js";
import { showImport } from "./onboarding.js";
import { applyCoverAmbient, esc, fmtTime } from "./utils.js";
import { player } from "./player.js";
import { CLUSTER_PALETTE } from "./palette.js";
import { adaptPigment, getCanvasTheme, onThemeChange } from "./theme.js";

const PLAY_SVG = '<svg viewBox="0 0 16 16" width="14" height="14" fill="currentColor" aria-hidden="true"><path d="M4.2 2.4 13.4 8 4.2 13.6z"/></svg>';
const PAUSE_SVG = '<svg viewBox="0 0 16 16" width="14" height="14" fill="currentColor" aria-hidden="true"><path d="M3.5 2.5h3.2v11H3.5zm5.8 0h3.2v11H9.3z"/></svg>';
const SHUFFLE_SVG = '<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 4.5h2.2a3 3 0 0 1 2.4 1.2l2.8 3.6a3 3 0 0 0 2.4 1.2H14"/><path d="m12 8.5 2 2-2 2"/><path d="M2 11.5h2.2a3 3 0 0 0 2.4-1.2l.4-.5"/><path d="M9.6 6.2l.2-.3a3 3 0 0 1 2.4-1.4H14"/><path d="m12 2.5 2 2-2 2"/></svg>';

const pad = (n) => String(n).padStart(2, "0");

function playBadgeHtml(trackId) {
  const playing = player.current?.id === trackId && player.isMainPlaying();
  return `<span class="disc-play-ic" aria-hidden="true">${playing ? PAUSE_SVG : PLAY_SVG}</span>`;
}

function trackStateClass(trackId) {
  if (!player.current || player.current.id !== trackId) return "";
  return player.isMainPlaying() ? "is-current is-playing" : "is-current";
}

// The server curates features. If it is unavailable, reuse the already loaded songs.
export function localShelf(tracks, playlist) {
  const pool = inPlaylist(Array.from(tracks.values()), playlist);
  const start = Math.floor(Math.random() * pool.length);
  return {
    empty: !pool.length, scope: { count: pool.length }, offline: true,
    shelf: Array.from({ length: Math.min(12, pool.length) }, (_, i) => pool[(start + i) % pool.length]),
  };
}

function shortClusterName(name) {
  const text = String(name || "").trim();
  if (!text) return "";
  const parts = text.split("·").map(s => s.trim()).filter(Boolean);
  return parts[parts.length - 1] || text;
}

function comparisonCue(lead, track) {
  if (!lead || !track) return "";
  const bits = [];
  if (Number.isFinite(track.energy) && Number.isFinite(lead.energy)) {
    const de = track.energy - lead.energy;
    if (de >= 0.55) bits.push(trText("discovery.001"));
    else if (de <= -0.55) bits.push(trText("discovery.002"));
  }
  if (!bits.length && Number.isFinite(track.valence) && Number.isFinite(lead.valence)) {
    const dv = track.valence - lead.valence;
    if (dv >= 0.55) bits.push(trText("discovery.003"));
    else if (dv <= -0.55) bits.push(trText("discovery.004"));
  }
  if (Number.isFinite(track.bpm) && track.bpm > 0 && Number.isFinite(lead.bpm) && lead.bpm > 0 && Math.abs(track.bpm - lead.bpm) >= 14) {
    bits.push(`${Math.round(track.bpm)} BPM`);
  }
  const fam = shortClusterName(track.cluster_name);
  const leadFam = shortClusterName(lead.cluster_name);
  if (fam && fam !== leadFam && bits.length < 2) {
    bits.push(fam);
  } else if (track.language_zh && track.language_zh !== lead.language_zh && bits.length < 2) {
    bits.push(track.language_zh);
  } else if (track.top_moods?.[0]?.name && bits.length < 2) {
    bits.push(track.top_moods[0].name);
  } else if (fam && !bits.length) {
    bits.push(fam);
  }
  return bits.slice(0, 2).join(" · ");
}

export class DiscoveryView {
  constructor(rootEl, callbacks) {
    this.root = rootEl;
    this.cb = callbacks;
    this.data = null;
    this.galaxy = null;
    this.playlist = null;
    this.featureIdx = 0;
    this.insightIdx = 0;
    this.miniMapHits = [];
    this.miniMapHitById = new Map();
    this.miniMapHover = null;
    this.miniMapCanvas = null;
    this.miniMapTooltip = null;
    this._ro = null;

    player.onChange(() => this._syncPlaybackStates());
    onThemeChange(() => this._drawMiniMap());
  }

  setData(payload, { galaxy, playlist = null, preserveIndices = false } = {}) {
    this.data = payload;
    this.galaxy = galaxy;
    this.playlist = playlist;
    if (!preserveIndices) {
      this.featureIdx = 0;
      this.insightIdx = 0;
    } else {
      const fLen = payload?.features?.length || 0;
      const iLen = payload?.insights?.length || 0;
      if (this.featureIdx >= fLen) this.featureIdx = 0;
      if (this.insightIdx >= iLen) this.insightIdx = 0;
    }
    this.render();
  }

  updateShelf(shelfItems) {
    if (!this.data) return;
    this.data.shelf = shelfItems || [];
    const grid = this.root.querySelector("#disc-shelf-grid");
    if (grid && this.data.features?.length) {
      grid.innerHTML = this._renderShelfCards(this.data.shelf);
      this._bindShelfEvents(grid);
      this._dealShelf(grid);
    } else {
      this.render();
    }
  }

  _dealShelf(grid) {
    reveal(grid, ".disc-shelf-item", {
      from: (_, i) => ({ translate: "0 15px", rotate: i % 2 ? "1deg" : "-1deg", opacity: .2 }),
      step: 32, duration: 410, limit: 10,
    });
  }

  arrive() {
    reveal(this.root, ".disc-feat-lead, .disc-local-art, .first-copy", {
      from: { opacity: .6, translate: "0 6px" }, duration: 260,
    });
  }

  renderEmpty() {
    this._ro?.disconnect();
    this.miniMapCanvas = this.miniMapTooltip = this.miniMapHover = this._highlight = null;
    this.miniMapHits = [];
    showImport(this.root, this.cb);
  }

  render() {
    this._ro?.disconnect();
    this.miniMapCanvas = this.miniMapTooltip = this.miniMapHover = this._highlight = null;
    this.miniMapHits = [];

    if (!this.data) {
      this.root.innerHTML = loading(trText("discovery.005"), "record");
      return;
    }
    if (this.data.empty) {
      if (this.playlist) {
        this.root.innerHTML = `
          <div class="disc-page">
            <header class="disc-top">
              <div class="disc-top-left">
                <h1 class="disc-page-title">${esc(this.playlist.name)}</h1>
                <button class="disc-scope-clear" id="disc-clear-pl" type="button">${htmlMsg("discovery.006")}</button>
              </div>
            </header>
            <p class="muted" style="margin-top:24px;">${htmlMsg("discovery.007")}</p>
          </div>
        `;
        this.root.querySelector("#disc-clear-pl")?.addEventListener("click", () => this.cb.onClearPlaylist?.());
      } else {
        this.renderEmpty();
      }
      return;
    }

    const { features = [], shelf = [], insights = [] } = this.data;
    const hasFeature = features.length > 0;
    const lead = !hasFeature && shelf[0];
    const stats = this.cb.getMeta().stats;
    const localNote = this.data.offline ? trText("discovery.008") :
      !stats.tagged_count ? (stats.embedded_count ? trText("discovery.009") :
        trText("discovery.010")) : "";
    const hasInsights = insights.length > 0;

    this.root.innerHTML = `
      <div class="disc-page">
        ${this.playlist
            ? `<header class="disc-top">
                 <div class="disc-top-left">
                   <h1 class="disc-page-title">${esc(this.playlist.name)}</h1>
                   <span class="disc-scope-count tnum">${htmlMsg("library.026", this.data.scope?.count || 0)}</span>
                   <button class="disc-scope-clear" id="disc-clear-pl" type="button">${htmlMsg("discovery.011")}</button>
                 </div>
               </header>`
            : ""}
        ${lead ? `<section class="disc-feature-band disc-local">
          <div class="disc-local-art">
            <span class="disc-local-vinyl" aria-hidden="true"></span>
            <button type="button" class="disc-sleeve ${trackStateClass(lead.id)}" data-track-id="${lead.id}"
              data-shelf-play="0" data-preview-id="${lead.id}" aria-label="${htmlMsg("library.042", esc(lead.title))}">
              <img src="${esc(lead.cover_url)}" alt="">
              ${playBadgeHtml(lead.id)}
            </button>
          </div>
          <div class="disc-local-info">
            <span class="disc-sec-kicker">${htmlMsg("discovery.013", (this.data.scope?.count || shelf.length).toLocaleString(getLanguage()))}</span>
            <h1><button class="inline-link" data-inspect-id="${lead.id}" title="${htmlMsg("library.043", esc(lead.title))}">${esc(lead.title)}</button></h1>
            <div class="disc-local-byline">
              <button class="inline-link" data-artist-name="${esc(lead.artist)}">${esc(lead.artist)}</button>
              ${lead.duration_sec ? `<span class="mono">${fmtTime(lead.duration_sec)}</span>` : ""}
            </div>
            <div class="disc-local-actions">
              <button class="btn primary" data-shelf-play="0" data-track-id="${lead.id}" data-local-play></button>
              <button class="btn" data-local-library>${htmlMsg("discovery.014")}</button>
            </div>
            ${localNote ? `<p>${localNote} <button class="inline-link" data-local-manage>${htmlMsg("discovery.012")}</button></p>` : ""}
          </div>
        </section>` : ""}
        ${hasFeature ? `<section class="disc-section disc-feature-band" id="disc-feature-band"></section>` : ""}
        ${shelf.length > (lead ? 1 : 0) ? `<section class="disc-section disc-shelf-band" id="disc-shelf-band">
          <div class="disc-sec-head">
            <h2 class="disc-sec-title">${htmlMsg("discovery.016")}</h2>
            ${shelf.length > 1 ? `<button class="disc-subtle-btn" id="disc-shelf-shuffle" type="button">${SHUFFLE_SVG}<span>${htmlMsg("discovery.015")}</span></button>` : ""}
          </div>
          <div class="disc-shelf-grid" id="disc-shelf-grid">${this._renderShelfCards(shelf, lead ? 1 : 0)}</div>
        </section>` : ""}
        <section class="disc-section" id="rediscover" hidden></section>
        ${hasInsights ? `<section class="disc-section disc-insight-band" id="disc-insight-band"></section>` : ""}
      </div>
    `;

    this.root.querySelector("#disc-clear-pl")?.addEventListener("click", () => this.cb.onClearPlaylist?.());
    this.root.querySelector("#disc-shelf-shuffle")?.addEventListener("click", (e) => {
      e.currentTarget.blur();
      this.cb.onShuffleShelf?.();
    });
    this.root.querySelector("[data-local-manage]")?.addEventListener("click", this.cb.onOpenManage);
    this.root.querySelector("[data-local-library]")?.addEventListener("click", this.cb.onOpenLibrary);
    const shelfGrid = this.root.querySelector("#disc-shelf-grid");
    if (shelfGrid) this._bindShelfEvents(shelfGrid);

    if (hasFeature) this._renderFeatureSection();
    else if (lead) {
      const band = this.root.querySelector(".disc-local");
      this._bindShelfEvents(band);
      this._syncPlaybackStates();
      extractSoftGalleryTint(lead.cover_url).then(color => {
        if (band.isConnected) band.style.setProperty("--feature-color", color);
      });
      reveal(band, ".disc-sleeve", { from: { translate: "0 16px", rotate: "-4deg", opacity: .25 } });
      reveal(band, ".disc-local-vinyl", { from: { translate: "-36% 0", rotate: "-65deg" }, duration: 680, delay: 90 });
      reveal(band, ".disc-local-info > *", { step: 34, limit: 5 });
      if (shelfGrid) this._dealShelf(shelfGrid);
    }
    this.cb.onRediscover();
    if (hasInsights) this._renderInsightSection();
  }

  /* ==================== LAYER 1: SOUND FEATURE ==================== */
  _renderFeatureSection(direction = 1) {
    const band = this.root.querySelector("#disc-feature-band");
    const features = this.data?.features || [];
    if (!band || !features.length) return;

    const feat = features[this.featureIdx] || features[0];
    const tracks = feat.tracks || [];
    const lead = tracks[0];
    const companions = tracks.slice(1, 4);
    if (!lead) return;

    // Keep this issue's paper tied to its sleeve even while another song is playing.
    if (lead.cover_url) {
      extractSoftGalleryTint(lead.cover_url).then(color => {
        if (band.isConnected && this.data?.features?.[this.featureIdx] === feat) {
          band.style.setProperty("--feature-color", color);
        }
      });
    }
    if (!player.current && lead.cover_url) {
      applyCoverAmbient(lead.cover_url);
    }

    band.innerHTML = `
      <div class="disc-sec-head">
        <span class="disc-sec-kicker">${feat.source === "curated" ? trText("discovery.017") : trText("discovery.018")}</span>
        ${features.length > 1
            ? `<div class="disc-pager">
                 <span class="disc-pager-num tnum">${pad(this.featureIdx + 1)} / ${pad(features.length)}</span>
                 <button class="disc-pager-btn" data-feat-step="-1" type="button" aria-label="${htmlMsg("discovery.019")}">←</button>
                 <button class="disc-pager-btn" data-feat-step="1" type="button" aria-label="${htmlMsg("discovery.020")}">→</button>
               </div>`
            : ""}
      </div>

      <div class="disc-feat-grid">
        <div class="disc-feat-lead">
          <button
            class="disc-sleeve disc-lead-sleeve ${trackStateClass(lead.id)}"
            type="button"
            data-feat-play="0"
            data-track-id="${lead.id}"
            data-preview-id="${lead.id}"
            aria-label="${htmlMsg("selection.014", esc(lead.title))}"
          >
            <img src="${esc(lead.cover_url)}" alt="${esc(lead.title)}" />
            ${playBadgeHtml(lead.id)}
          </button>
          <div class="disc-sleeve-cap disc-lead-cap">
            <button class="disc-track-title ${trackStateClass(lead.id)}" type="button" data-inspect-id="${lead.id}" data-track-title-id="${lead.id}" title="${esc(lead.title)}">${esc(lead.title)}</button>
            <button class="disc-track-artist" type="button" data-artist-name="${esc(lead.artist)}" title="${esc(lead.artist)}">${esc(lead.artist)}</button>
          </div>
        </div>

        <div class="disc-feat-story">
          <div class="disc-feat-meta">
            <span>${esc(feat.label)}</span>
            <span class="disc-dot" aria-hidden="true">·</span>
            <span class="tnum">${htmlMsg("discovery.022", feat.total)}</span>
          </div>
          <h1 class="disc-feat-title">${esc(feat.title)}</h1>
          <p class="disc-feat-cue">${esc(feat.listening_cue)}</p>

          <div class="disc-feat-acts">
            <button class="disc-play-set-btn" id="disc-feat-play-all" type="button">
              ${PLAY_SVG}
              <span>${htmlMsg("discovery.023", tracks.length)}</span>
            </button>
            <button class="disc-link-btn" id="disc-feat-open-all" type="button">
              ${htmlMsg("discovery.024")} <span class="tnum">${feat.total}</span> ${htmlMsg("discovery.025")}
            </button>
          </div>

          ${companions.length
              ? `<div class="disc-feat-comps-wrap">
                   <div class="disc-comps-label">${htmlMsg("discovery.021")}</div>
                   <div class="disc-feat-comps" style="--comp-cols:${Math.min(3, companions.length)}">
                     ${companions
                       .map((t, idx) => {
                         const cue = comparisonCue(lead, t);
                         return `
                       <article class="disc-comp-item">
                         <button
                           class="disc-sleeve disc-comp-sleeve ${trackStateClass(t.id)}"
                           type="button"
                           data-feat-play="${idx + 1}"
                           data-track-id="${t.id}"
                           data-preview-id="${t.id}"
                           aria-label="${htmlMsg("selection.014", esc(t.title))}"
                         >
                           <img src="${esc(t.cover_url)}" alt="${esc(t.title)}" loading="lazy" />
                           ${playBadgeHtml(t.id)}
                         </button>
                         <div class="disc-sleeve-cap">
                           ${cue ? `<span class="disc-comp-cue" title="${esc(cue)}">${esc(cue)}</span>` : ""}
                           <button class="disc-track-title ${trackStateClass(t.id)}" type="button" data-inspect-id="${t.id}" data-track-title-id="${t.id}" title="${esc(t.title)}">${esc(t.title)}</button>
                           <button class="disc-track-artist" type="button" data-artist-name="${esc(t.artist)}" title="${esc(t.artist)}">${esc(t.artist)}</button>
                         </div>
                       </article>
                     `;
                       })
                       .join("")}
                   </div>
                 </div>`
              : ""}
        </div>
      </div>
    `;

    reveal(band, ".disc-feat-lead", {
      from: { translate: `${direction * 24}px 4px`, rotate: `${direction * 2.5}deg`, opacity: .2 },
      duration: 490,
    });
    reveal(band, ".disc-feat-meta, .disc-feat-title, .disc-feat-cue, .disc-feat-acts", {
      step: 34, limit: 4, duration: 380,
    });
    reveal(band, ".disc-comp-item", {
      from: { translate: `${direction * 22}px 0`, opacity: .1 },
      delay: 90, step: 52, limit: 3, duration: 440,
    });

    band.querySelectorAll("[data-feat-step]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const step = Number(btn.dataset.featStep);
        this.featureIdx = (this.featureIdx + step + features.length) % features.length;
        this._renderFeatureSection(step);
        band.querySelector(`[data-feat-step="${step}"]`)?.focus({ preventScroll: true });
      });
    });

    band.querySelector("#disc-feat-play-all")?.addEventListener("click", () => {
      player.play(tracks[0], { queue: tracks, forcePreview: false, startAtStart: false });
    });

    band.querySelector("#disc-feat-open-all")?.addEventListener("click", () => {
      this.cb.onOpenQuery?.(feat.query);
    });

    band.querySelectorAll("[data-feat-play]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const t = tracks[Number(btn.dataset.featPlay)];
        if (t) player.play(t, { queue: tracks });
      });
    });
    this._bindCommonTrackLinks(band);
  }

  /* ==================== LAYER 2: CASUAL SHELF ==================== */
  _renderShelfCards(shelf, offset = 0) {
    return (shelf || []).slice(offset)
      .map(
        (t, idx) => `
      <article class="disc-shelf-item">
        <button
          class="disc-sleeve disc-shelf-sleeve ${trackStateClass(t.id)}"
          type="button"
          data-shelf-play="${idx + offset}"
          data-track-id="${t.id}"
          data-preview-id="${t.id}"
          aria-label="${htmlMsg("selection.014", esc(t.title))}"
        >
          <img src="${esc(t.cover_url)}" alt="${esc(t.title)}" loading="lazy" />
          ${playBadgeHtml(t.id)}
        </button>
        <div class="disc-sleeve-cap">
          <button class="disc-track-title ${trackStateClass(t.id)}" type="button" data-inspect-id="${t.id}" data-track-title-id="${t.id}" title="${esc(t.title)}">${esc(t.title)}</button>
          <button class="disc-track-artist" type="button" data-artist-name="${esc(t.artist)}" title="${esc(t.artist)}">${esc(t.artist)}</button>
        </div>
      </article>
    `
      )
      .join("");
  }

  _bindShelfEvents(grid) {
    const shelf = this.data?.shelf || [];
    grid.querySelectorAll("[data-shelf-play]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const t = shelf[Number(btn.dataset.shelfPlay)];
        if (!t) return;
        if (player.current?.id === t.id) player.toggle();
        else player.play(t, { queue: shelf });
      });
    });
    this._bindCommonTrackLinks(grid);
  }

  /* ==================== LAYER 3: COLLECTION GLANCE ==================== */
  _renderInsightSection() {
    const band = this.root.querySelector("#disc-insight-band");
    const insights = this.data?.insights || [];
    if (!band || !insights.length) return;

    const ins = insights[this.insightIdx] || insights[0];
    const hasPairs = Array.isArray(ins.pairs) && ins.pairs.length > 0;
    const tracks = ins.tracks || [];
    const legend = ins.map?.legend || [];

    band.innerHTML = `
      <div class="disc-sec-head">
        <h2 class="disc-sec-title">${htmlMsg("discovery.030")}</h2>
        ${insights.length > 1
            ? `<div class="disc-pager">
                 <span class="disc-pager-num tnum">${pad(this.insightIdx + 1)} / ${pad(insights.length)}</span>
                 <button class="disc-pager-btn" data-ins-step="-1" type="button" aria-label="${htmlMsg("discovery.026")}">←</button>
                 <button class="disc-pager-btn" data-ins-step="1" type="button" aria-label="${htmlMsg("discovery.027")}">→</button>
               </div>`
            : ""}
      </div>

      <div class="disc-insight-grid">
        <div class="disc-insight-visual">
          <div class="disc-mini-map-frame">
            <canvas class="disc-mini-map" id="disc-mini-map" aria-label="${htmlMsg("discovery.029")}"></canvas>
            <span class="disc-mini-hover hidden" aria-hidden="true"></span>
            <div class="disc-mini-tip hidden" id="disc-mini-tip"></div>
          </div>
          <div class="disc-map-foot">
            <div class="disc-map-legend">
              ${legend
                .map(
                  (item) => `
                <span class="disc-leg-item">
                  <i style="background:${esc(item.color)}"></i>
                  <span>${esc(item.label)}</span>
                </span>
              `
                )
                .join("")}
            </div>
            <button class="disc-link-btn sm" id="disc-ins-open-map" type="button">${htmlMsg("discovery.031")}</button>
          </div>
        </div>

        <div class="disc-insight-body">
          <span class="disc-sec-kicker">${esc(ins.eyebrow || trText("discovery.028"))}</span>
          <h3 class="disc-insight-title">${esc(ins.title)}</h3>
          <p class="disc-insight-summary">${esc(ins.summary)}</p>

          ${hasPairs
              ? `<div class="disc-ins-pairs">
                   ${ins.pairs
                     .map(
                       (pair, idx) => `
                     <div class="disc-ins-pair">
                       <div class="disc-ins-pair-row">
                         <div class="disc-ins-mini" data-ins-track-id="${pair.track_a.id}">
                           <button class="disc-mini-cover ${trackStateClass(pair.track_a.id)}" type="button" data-pair-play="${idx}:a" data-track-id="${pair.track_a.id}" data-preview-id="${pair.track_a.id}" aria-label="${htmlMsg("selection.014", esc(pair.track_a.title))}">
                             <img src="${esc(pair.track_a.cover_url)}" alt="" loading="lazy" />
                             ${playBadgeHtml(pair.track_a.id)}
                           </button>
                           <div class="disc-ins-mini-meta">
                             <button class="disc-track-title ${trackStateClass(pair.track_a.id)}" type="button" data-inspect-id="${pair.track_a.id}" data-track-title-id="${pair.track_a.id}">${esc(pair.track_a.title)}</button>
                             <button class="disc-track-artist" type="button" data-artist-name="${esc(pair.track_a.artist)}">${esc(pair.track_a.artist)}</button>
                           </div>
                         </div>
                         <span class="disc-pair-sep" aria-hidden="true">×</span>
                         <div class="disc-ins-mini" data-ins-track-id="${pair.track_b.id}">
                           <button class="disc-mini-cover ${trackStateClass(pair.track_b.id)}" type="button" data-pair-play="${idx}:b" data-track-id="${pair.track_b.id}" data-preview-id="${pair.track_b.id}" aria-label="${htmlMsg("selection.014", esc(pair.track_b.title))}">
                             <img src="${esc(pair.track_b.cover_url)}" alt="" loading="lazy" />
                             ${playBadgeHtml(pair.track_b.id)}
                           </button>
                           <div class="disc-ins-mini-meta">
                             <button class="disc-track-title ${trackStateClass(pair.track_b.id)}" type="button" data-inspect-id="${pair.track_b.id}" data-track-title-id="${pair.track_b.id}">${esc(pair.track_b.title)}</button>
                             <button class="disc-track-artist" type="button" data-artist-name="${esc(pair.track_b.artist)}">${esc(pair.track_b.artist)}</button>
                           </div>
                         </div>
                       </div>
                       ${pair.cue ? `<div class="disc-ins-pair-cue">${esc(pair.cue)}</div>` : ""}
                     </div>
                   `
                     )
                     .join("")}
                 </div>`
              : `<div class="disc-ins-tracks">
                   ${tracks
                     .map(
                       (t, idx) => `
                     <div class="disc-ins-row" data-ins-track-id="${t.id}">
                       <span class="disc-ins-idx mono" aria-hidden="true">${idx + 1}</span>
                       <button class="disc-mini-cover ${trackStateClass(t.id)}" type="button" data-ins-play="${idx}" data-track-id="${t.id}" data-preview-id="${t.id}" aria-label="${htmlMsg("selection.014", esc(t.title))}">
                         <img src="${esc(t.cover_url)}" alt="" loading="lazy" />
                         ${playBadgeHtml(t.id)}
                       </button>
                       <div class="disc-ins-row-meta">
                         <button class="disc-track-title ${trackStateClass(t.id)}" type="button" data-inspect-id="${t.id}" data-track-title-id="${t.id}">${esc(t.title)}</button>
                         <button class="disc-track-artist" type="button" data-artist-name="${esc(t.artist)}">${esc(t.artist)}</button>
                       </div>
                       ${t.insight_note ? `<span class="disc-ins-note">${esc(t.insight_note)}</span>` : ""}
                     </div>
                   `
                     )
                     .join("")}
                 </div>`}

          <div class="disc-insight-acts">
            ${ins.action
                ? `<button class="disc-link-btn" id="disc-ins-primary-act" type="button">${esc(ins.action.label)} →</button>`
                : ""}
            <button class="disc-subtle-btn" id="disc-ins-showcase" type="button">${htmlMsg("discovery.032")}</button>
          </div>
        </div>
      </div>
    `;

    band.querySelectorAll("[data-ins-step]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const step = Number(btn.dataset.insStep);
        this.insightIdx = (this.insightIdx + step + insights.length) % insights.length;
        this._renderInsightSection();
        reveal(band, ".disc-insight-visual, .disc-insight-body", { step: 60, limit: 2 });
        band.querySelector(`[data-ins-step="${step}"]`)?.focus({ preventScroll: true });
      });
    });

    band.querySelectorAll("[data-ins-play]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const t = tracks[Number(btn.dataset.insPlay)];
        if (t) player.play(t, { queue: tracks });
      });
    });

    band.querySelectorAll("[data-pair-play]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const [idxStr, side] = btn.dataset.pairPlay.split(":");
        const pair = ins.pairs[Number(idxStr)];
        if (!pair) return;
        const queue = [pair.track_a, pair.track_b];
        player.play(side === "b" ? pair.track_b : pair.track_a, { queue });
      });
    });

    band.querySelector("#disc-ins-open-map")?.addEventListener("click", () => {
      const act = ins.action || {};
      this.cb.onOpenMap?.({
        colorMode: act.color_mode || "cluster",
        filterGroup: act.filter_group || null,
        focusId: act.focus_id || null,
      });
    });

    band.querySelector("#disc-ins-primary-act")?.addEventListener("click", () => {
      const act = ins.action;
      if (!act) return;
      if (act.kind === "query" && act.query) {
        this.cb.onOpenQuery?.(act.query);
      } else if (act.kind === "map") {
        this.cb.onOpenMap?.({
          colorMode: act.color_mode || "cluster",
          filterGroup: act.filter_group || null,
          focusId: act.focus_id || null,
        });
      } else if (act.kind === "showcase") {
        this.cb.onOpenShowcase?.();
      }
    });

    band.querySelector("#disc-ins-showcase")?.addEventListener("click", () => this.cb.onOpenShowcase?.());
    this._bindCommonTrackLinks(band);

    band.querySelectorAll("[data-ins-track-id]").forEach((row) => {
      const tid = Number(row.dataset.insTrackId);
      row.addEventListener("mouseenter", () => {
        const hit = this.miniMapHitById.get(tid);
        if (hit) this._highlight?.(hit, { fromRow: true });
      });
      row.addEventListener("mouseleave", () => {
        if (this.miniMapHover?.p?.id === tid) this._highlight?.(null);
      });
    });

    this.miniMapCanvas = band.querySelector("#disc-mini-map");
    this.miniMapTooltip = band.querySelector("#disc-mini-tip");
    this.miniMapHover = null;
    this.miniMapHits = [];
    this.miniMapHitById = new Map();
    this.miniMapSize = null;
    this._bindMiniMapInteractions();

    this._ro?.disconnect();
    if (this.miniMapCanvas && typeof ResizeObserver !== "undefined") {
      this._ro = new ResizeObserver(() => this._drawMiniMap());
      this._ro.observe(this.miniMapCanvas.parentElement);
    } else this._drawMiniMap();
  }

  _bindMiniMapInteractions() {
    const canvas = this.miniMapCanvas;
    if (!canvas) return;
    const dot = canvas.parentElement.querySelector(".disc-mini-hover");
    const tip = this.miniMapTooltip;
    // Stars and hit positions stay fixed while the pointer moves. Only the
    // highlighted point and its label need to move, even on a large library.
    this._highlight = (hit, { fromRow = false } = {}) => {
      if (hit === this.miniMapHover) return;
      this.miniMapHover = hit;
      canvas.style.cursor = hit ? "pointer" : "";
      dot.classList.toggle("hidden", !hit);
      tip.classList.toggle("hidden", !hit);
      const band = this.root.querySelector("#disc-insight-band");
      if (band) {
        const hitId = hit?.p?.id;
        band.querySelectorAll("[data-ins-track-id]").forEach((el) => {
          el.classList.toggle("is-map-hover", !fromRow && Boolean(hitId) && Number(el.dataset.insTrackId) === hitId);
        });
      }
      if (!hit || !this.miniMapSize) return;
      dot.style.left = tip.style.left = `${hit.x}px`;
      dot.style.top = `${hit.y}px`;
      dot.style.backgroundColor = hit.color || this.miniMapSize.accent;
      dot.classList.toggle("is-pin", !!hit.color);
      tip.textContent = `${hit.p.title} · ${hit.p.artist}`;
      tip.style.top = `${hit.y > 40 ? hit.y - 34 : hit.y + 14}px`;
      // Clamp relative to the label's own width without reading offsetWidth
      // immediately after changing its text (a forced layout).
      tip.style.transform = `translateX(clamp(${8 - hit.x}px, -50%, calc(${this.miniMapSize.w - hit.x - 8}px - 100%)))`;
    };
    canvas.addEventListener("mousemove", (e) => {
      const mx = e.offsetX;
      const my = e.offsetY;
      let hit = null;
      let bestD2 = 12 * 12;
      for (const item of this.miniMapHits) {
        const d2 = (item.x - mx) ** 2 + (item.y - my) ** 2;
        if (d2 < bestD2) {
          bestD2 = d2;
          hit = item;
        }
      }
      this._highlight(hit);
    });
    canvas.addEventListener("mouseleave", () => this._highlight(null));
    canvas.addEventListener("click", () => {
      if (!this.miniMapHover) return;
      this.cb.onInspect?.(this.miniMapHover.p.id);
    });
  }

  _drawMiniMap() {
    const canvas = this.miniMapCanvas;
    const pts = this.galaxy?.points;
    const insights = this.data?.insights || [];
    const ins = insights[this.insightIdx];
    if (!canvas || !pts?.length || !ins) return;
    if (!this.root.classList.contains("active")) {
      this._highlight(null);
      return;
    }

    const frame = canvas.parentElement;
    const w = frame.clientWidth;
    const h = frame.clientHeight;
    if (!w || !h) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const ct = getCanvasTheme();
    const prev = this.miniMapSize;
    if (prev && prev.w === w && prev.h === h && prev.dpr === dpr && prev.dark === ct.dark) return;
    this._highlight(null);
    this.miniMapSize = { w, h, dpr, dark: ct.dark, accent: ct.accent };
    frame.style.setProperty("--point-ring", ct.bg);
    canvas.width = Math.max(1, Math.round(w * dpr));
    canvas.height = Math.max(1, Math.round(h * dpr));

    const ctx = canvas.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    ctx.fillStyle = ct.bg;
    ctx.fillRect(0, 0, w, h);

    // Coordinate bounds across all galaxy points
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (const p of pts) {
      if (p.x < minX) minX = p.x;
      if (p.x > maxX) maxX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.y > maxY) maxY = p.y;
    }
    const spanX = Math.max(0.01, maxX - minX);
    const spanY = Math.max(0.01, maxY - minY);
    const padPx = 28;
    const scale = Math.min((w - padPx * 2) / spanX, (h - padPx * 2) / spanY);
    const ox = (w - spanX * scale) / 2 - minX * scale;
    const oy = (h - spanY * scale) / 2 - minY * scale;
    const toScreen = (p) => [p.x * scale + ox, p.y * scale + oy];

    const mapSpec = ins.map || {};
    const hiSet = new Set(mapSpec.highlight_ids || []);
    const secSet = new Set(mapSpec.secondary_ids || []);
    const pinSet = new Set(mapSpec.pin_ids || []);
    const scopeIds = this.playlist ? new Set(this.playlist.track_ids) : null;
    const mode = mapSpec.mode || "highlight";

    const posById = new Map();
    const hits = [];

    // Pass 1: Quiet background stars (full collection silhouette)
    ctx.fillStyle = ct.dark ? "rgba(255, 255, 255, 0.16)" : "rgba(25, 26, 28, 0.15)";
    for (const p of pts) {
      const [sx, sy] = toScreen(p);
      posById.set(p.id, [sx, sy]);
      if (hiSet.has(p.id) || secSet.has(p.id) || pinSet.has(p.id)) continue;
      const inScope = !scopeIds || scopeIds.has(p.id);
      ctx.globalAlpha = inScope ? 1 : 0.35;
      ctx.beginPath();
      ctx.arc(sx, sy, 1.9, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.globalAlpha = 1;

    // Pass 2: Secondary highlighted set (e.g. second language or core reference)
    if (secSet.size) {
      const secColor = mode === "dual" ? "#d4844a" : (ct.dark ? "#6d8ee6" : "#355bc0");
      ctx.fillStyle = adaptPigment(secColor);
      ctx.globalAlpha = mode === "outliers" ? 0.55 : 0.72;
      for (const p of pts) {
        if (!secSet.has(p.id) || pinSet.has(p.id)) continue;
        const [sx, sy] = posById.get(p.id);
        ctx.beginPath();
        ctx.arc(sx, sy, mode === "outliers" ? 2.6 : 2.7, 0, Math.PI * 2);
        ctx.fill();
        hits.push({ x: sx, y: sy, p });
      }
      ctx.globalAlpha = 1;
    }

    const markerColor = (p, secondary = false) => {
      if (mode === "family") return adaptPigment(CLUSTER_PALETTE[p.c % CLUSTER_PALETTE.length] || ct.accent);
      if (mode === "dual") return adaptPigment(secondary ? "#d4844a" : "#4c7fd1");
      if (mode === "outliers") return adaptPigment("#d44c47");
      return ct.accent;
    };

    // Pass 3: Primary highlighted set
    for (const p of pts) {
      if (!hiSet.has(p.id) || pinSet.has(p.id)) continue;
      const [sx, sy] = posById.get(p.id);
      ctx.fillStyle = markerColor(p);
      ctx.globalAlpha = mode === "family" ? 0.72 : 0.82;
      ctx.beginPath();
      ctx.arc(sx, sy, mode === "outliers" ? 3.2 : 2.7, 0, Math.PI * 2);
      ctx.fill();
      hits.push({ x: sx, y: sy, p });
    }
    ctx.globalAlpha = 1;

    // Pass 4: Whisper connection curves for cross-language pairs
    if (mode === "dual" && Array.isArray(ins.pairs) && ins.pairs.length) {
      ctx.save();
      ctx.strokeStyle = ct.dark ? "rgba(255, 255, 255, 0.34)" : "rgba(25, 26, 28, 0.28)";
      ctx.lineWidth = 1.1;
      ctx.setLineDash([3, 3]);
      for (const pair of ins.pairs) {
        const a = posById.get(pair.track_a.id);
        const b = posById.get(pair.track_b.id);
        if (!a || !b) continue;
        ctx.beginPath();
        ctx.moveTo(a[0], a[1]);
        ctx.lineTo(b[0], b[1]);
        ctx.stroke();
      }
      ctx.restore();
    }

    // Pass 5: Featured pinned tracks (prominent crisp ringed markers with index badges)
    const listedIndex = new Map();
    if (Array.isArray(ins.tracks) && !(Array.isArray(ins.pairs) && ins.pairs.length)) {
      ins.tracks.forEach((t, idx) => listedIndex.set(t.id, idx + 1));
    }
    for (const p of pts) {
      if (!pinSet.has(p.id)) continue;
      const [sx, sy] = posById.get(p.id);
      const col = markerColor(p, secSet.has(p.id));
      const badgeNum = listedIndex.get(p.id);
      const radius = badgeNum ? 7.5 : 5.4;
      ctx.beginPath();
      ctx.arc(sx, sy, radius, 0, Math.PI * 2);
      ctx.fillStyle = col;
      ctx.fill();
      ctx.lineWidth = 2;
      ctx.strokeStyle = ct.bg;
      ctx.stroke();
      if (badgeNum) {
        ctx.fillStyle = "#ffffff";
        ctx.font = '700 9.5px "Encore Mono", ui-monospace, monospace';
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(String(badgeNum), sx, sy + 0.5);
      }
      hits.unshift({ x: sx, y: sy, p, color: col });
    }

    this.miniMapHits = hits;
    this.miniMapHitById = new Map();
    for (const item of hits) {
      if (!this.miniMapHitById.has(item.p.id)) this.miniMapHitById.set(item.p.id, item);
    }
  }

  /* ==================== SHARED HELPERS ==================== */
  _bindCommonTrackLinks(container) {
    container.querySelectorAll("[data-inspect-id]").forEach((btn) => {
      btn.addEventListener("click", () => {
        this.cb.onInspect?.(Number(btn.dataset.inspectId));
      });
    });
    container.querySelectorAll("[data-artist-name]").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        this.cb.onArtist?.(btn.dataset.artistName);
      });
    });
  }

  _syncPlaybackStates() {
    if (!this.root) return;
    const curId = player.current?.id ?? null;
    const isPlaying = player.isMainPlaying();
    this.root.querySelectorAll("[data-track-id]").forEach((el) => {
      const tid = Number(el.dataset.trackId);
      const isCur = curId !== null && tid === curId;
      el.classList.toggle("is-current", isCur);
      el.classList.toggle("is-playing", isCur && isPlaying);
      if (el.hasAttribute("data-local-play")) {
        el.innerHTML = isCur && isPlaying ? PAUSE_SVG + trText("discovery.033") : PLAY_SVG + (isCur ? trText("discovery.034") : trText("discovery.035"));
      }
      const ic = el.querySelector(".disc-play-ic");
      if (ic) ic.innerHTML = isCur && isPlaying ? PAUSE_SVG : PLAY_SVG;
    });
    this.root.querySelectorAll("[data-track-title-id]").forEach((el) => {
      const tid = Number(el.dataset.trackTitleId);
      const isCur = curId !== null && tid === curId;
      el.classList.toggle("is-current", isCur);
    });
  }
}
