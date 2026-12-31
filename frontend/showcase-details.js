import { trText, htmlMsg } from "./i18n.js";
/** Detailed charts and secondary listening actions, rendered one chapter at a time. */
import { esc } from "./utils.js";
import { chartContext, drawMoodScatter, renderMoodAxes } from "./charts.js";
import { adaptPigment, getCanvasTheme } from "./theme.js";
import { collectionSummary } from "./showcase-score.js";

export class ChapterDetails {
  constructor(root, data) {
    this.root = root;
    this.data = data;
    this.tracks = new Map();
  }

  _regTrack(track) {
    if (track?.id) this.tracks.set(Number(track.id), track);
  }

  _vinylThumbHtml(track, { size = "md", badge = "", ctxLabel = "" } = {}) {
    if (!track) return "";
    this._regTrack(track);
    return `
      <button type="button"
        class="sc-vinyl-box size-${size}"
        data-sc-vinyl-id="${track.id}"
        data-sc-play-track="${track.id}"
        data-sc-ctx="${esc(ctxLabel)}"
        aria-label="${htmlMsg("inspector.007", esc(track.title))}"
      >
        <span class="sc-vinyl-jacket">
          <img src="${esc(track.cover_url)}" alt="${esc(track.title)}" loading="lazy" />
          ${badge ? `<span class="sc-vinyl-badge">${esc(badge)}</span>` : ""}
          <span class="sc-vinyl-play-ic" aria-hidden="true">
            <svg class="sc-ic-play" viewBox="0 0 24 24" width="13" height="13" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>
            <svg class="sc-ic-pause" viewBox="0 0 24 24" width="13" height="13" fill="currentColor"><path d="M6 5h4v14H6zm8 0h4v14h-4z"/></svg>
          </span>
        </span>
      </button>
    `;
  }

  render(chapter) {
    this.tracks.clear();
    this.root.innerHTML = chapter.card ? this._encore(chapter.card) : this._body(chapter.id);
    this.root.scrollTop = 0;
    this.drawCharts();
  }

  _body(id) {
    const d = this.data;
    const ov = d.overview;
    const gn = d.genres;
    const mc = d.mood_climate;
    const du = d.duel || {};
    const exs = d.extremes || [];
    const pairs = [d.contrasts?.same_mood_diff_genre, d.contrasts?.same_genre_diff_mood].filter(Boolean);
    const anc = d.center_and_edge?.anchor;
    const out = d.center_and_edge?.outlier;
    const sigs = d.obsessions?.signatures || [];
    const scenes = d.obsessions?.top_scenes || [];

    this._regTrack(ov.bgm_track);
    for (const sig of sigs) for (const tr of sig.samples || []) this._regTrack(tr);
    for (const sc of scenes) this._regTrack(sc.rep_track);
    const maxFam = Math.max(1, ...(gn.top_families || []).map((f) => Number(f.pct || 0)));
    const dom = mc.dominant_quad || {};
    const tb = mc.tempo_bands || {};

    const duelCard = (item, sideCls) => {
      if (!item?.track) return "";
      const tr = item.track;
      return `
        <article class="sc-duel-card ${sideCls}">
          <div class="sc-duel-top">
            <span class="sc-duel-kicker">${esc(item.kicker)}</span>
            <span class="sc-duel-badge tnum">${esc(item.badge)}</span>
          </div>
          <div class="sc-duel-media">
            ${this._vinylThumbHtml(tr, { size: "lg", ctxLabel: item.kicker })}
            <div class="sc-duel-meta">
              <h3 class="sc-duel-title">${esc(tr.title)}</h3>
              <button class="inline-link sc-duel-artist" data-sc-artist="${esc(tr.artist)}" type="button">${esc(tr.artist)}</button>
              <div class="sc-duel-specs tnum">${tr.bpm ? `${Math.round(tr.bpm)} BPM` : ""}${tr.era_zh ? ` · ${esc(tr.era_zh)}` : ""}${tr.language_zh ? ` · ${esc(tr.language_zh)}` : ""}</div>
              <p class="sc-duel-desc">${sideCls === "is-hot" ? trText("showcase-details.001") : trText("showcase-details.002")}</p>
              <div class="sc-card-acts">
                <button class="crate-btn-play" data-sc-play-btn="${tr.id}" data-sc-ctx="${esc(item.kicker)}" data-idle-label="${htmlMsg("audition.002")}" type="button">
                  <span class="sc-play-lbl">${htmlMsg("audition.002")}</span>
                </button>
                <button class="crate-btn-ghost" data-sc-full-play="${tr.id}" type="button">${htmlMsg("showcase.022")}</button>
                <button class="crate-btn-link" data-sc-roam="${tr.id}" type="button">${htmlMsg("showcase-details.003")}</button>
              </div>
            </div>
          </div>
          <div class="sc-duel-axes">${renderMoodAxes(tr.mood_axes || [])}</div>
        </article>
      `;
    };

    const poleBlock = (item, cls) => {
      if (!item?.track) return "";
      const tr = item.track;
      return `
        <article class="sc-pole-card ${cls}">
          <div class="sc-duel-top">
            <span class="sc-duel-kicker">${esc(item.kicker)}</span>
            <span class="sc-duel-badge tnum">${esc(item.badge)}</span>
          </div>
          <div class="sc-pole-row">
            ${this._vinylThumbHtml(tr, { size: "md", ctxLabel: item.kicker })}
            <div class="sc-pole-meta">
              <h3 class="sc-duel-title">${esc(tr.title)}</h3>
              <button class="inline-link sc-duel-artist" data-sc-artist="${esc(tr.artist)}" type="button">${esc(tr.artist)}</button>
              <p class="sc-duel-desc">${cls === "is-anchor" ? trText("showcase-details.004") : trText("showcase-details.005")}</p>
              <div class="sc-card-acts">
                <button class="crate-btn-play" data-sc-play-btn="${tr.id}" data-sc-ctx="${esc(item.kicker)}" data-idle-label="${htmlMsg("audition.002")}" type="button"><span class="sc-play-lbl">${htmlMsg("audition.002")}</span></button>
                <button class="crate-btn-ghost" data-sc-full-play="${tr.id}" type="button">${htmlMsg("showcase.022")}</button>
                <button class="crate-btn-link" data-sc-roam="${tr.id}" type="button">${htmlMsg("showcase-details.003")}</button>
              </div>
            </div>
          </div>
        </article>
      `;
    };

    switch (id) {
      case "overview": return `
        <div class="sc-ch-overview">
          <div class="sc-ov-left">
            <h2 class="sc-hero-title">${esc(ov.persona_title)}</h2>
            <p class="sc-hero-lead">${esc(collectionSummary(d))}</p>
            <div class="sc-kpi-grid tnum">
              <div class="sc-kpi"><div class="sc-kpi-val">${ov.track_count}</div><div class="sc-kpi-lbl">${htmlMsg("crate-card.009")}</div></div>
              <div class="sc-kpi"><div class="sc-kpi-val">${ov.total_hours}h</div><div class="sc-kpi-lbl">${htmlMsg("showcase-details.008")}</div></div>
              <div class="sc-kpi"><div class="sc-kpi-val">${ov.artist_count}</div><div class="sc-kpi-lbl">${htmlMsg("showcase-details.009")}</div></div>
              <div class="sc-kpi"><div class="sc-kpi-val">${ov.family_count}</div><div class="sc-kpi-lbl">${htmlMsg("library.060")}</div></div>
              <div class="sc-kpi"><div class="sc-kpi-val">${ov.language_count}</div><div class="sc-kpi-lbl">${htmlMsg("showcase-details.010")}</div></div>
              <div class="sc-kpi"><div class="sc-kpi-val">${ov.median_bpm || "—"}</div><div class="sc-kpi-lbl">${htmlMsg("showcase-details.011")}</div></div>
            </div>
          </div>
          <div class="sc-ov-right">
            <div class="sc-canvas-frame">
              <canvas id="sc-overview-map" class="sc-map-canvas"></canvas>
              <div class="sc-canvas-caption tnum">
                <span>${htmlMsg("showcase-details.012", ov.dispersion_label, ov.dispersion_pct)}</span>
                ${ov.bgm_track
                    ? `<button class="inline-link" data-sc-play-track="${ov.bgm_track.id}" data-sc-ctx="${htmlMsg("showcase-details.006")}" type="button">${htmlMsg("showcase-details.007", esc(ov.bgm_track.title))}</button>`
                    : ""}
              </div>
            </div>
          </div>
        </div>
      `;
      case "genres": return `
        <div class="sc-ch-head">
          <h2 class="sc-ch-title">${htmlMsg("showcase-details.016", (gn.top_families || []).length)}</h2>
          <p class="sc-ch-sub"><strong>${esc(gn.dispersion_label)}</strong>${htmlMsg("showcase-details.017", gn.dispersion_pct)}</p>
        </div>
        <div class="sc-genres-grid">
          <div class="sc-fam-rank">
            ${(gn.top_families || [])
              .map(
                (f, idx) => `
                <div class="sc-fam-row">
                  <span class="sc-fam-idx tnum">0${idx + 1}</span>
                  ${this._vinylThumbHtml(f.rep_track, { size: "sm", accent: f.color, ctxLabel: trText("showcase-details.013", f.name) })}
                  <div class="sc-fam-main">
                    <div class="sc-fam-top">
                      <span class="sc-fam-name">${esc(f.name)}</span>
                      <span class="sc-fam-stat tnum"><strong>${f.pct}%</strong> ${htmlMsg("showcase-details.014", f.count)}</span>
                    </div>
                    <div class="sc-bar-track"><div class="sc-bar-fill" style="width:${(f.pct / maxFam) * 100}%;background:${f.color}"></div></div>
                    <div class="sc-fam-rep dim">${htmlMsg("showcase-details.015", esc(f.rep_track?.title || ""), esc(f.rep_track?.artist || ""))}</div>
                  </div>
                </div>
              `
              )
              .join("")}
          </div>
          <div class="sc-genres-side">
            <div class="sc-panel">
              <div class="crate-sec-label">${htmlMsg("showcase-details.018")}</div>
              <div class="sc-genre-chips">
                ${(gn.top_genres || [])
                  .map(
                    (g) => `<button class="sc-genre-chip" type="button" data-sc-tag="${esc(g.id)}" data-sc-tag-lbl="${esc(g.name)}"><span>${esc(g.name)}</span><span class="tnum dim">${g.count}</span></button>`
                  )
                  .join("")}
              </div>
            </div>
            <div class="sc-panel">
              <div class="crate-sec-label">${htmlMsg("showcase-details.019")}</div>
              <div class="sc-mini-bars">
                ${(gn.languages || [])
                  .slice(0, 5)
                  .map(
                    (l) => `
                    <div class="sc-mini-bar-row">
                      <span class="sc-mb-lbl">${esc(l.label)}</span>
                      <div class="sc-bar-track"><div class="sc-bar-fill" style="width:${l.pct}%;background:var(--accent)"></div></div>
                      <span class="sc-mb-val tnum">${l.pct}%</span>
                    </div>
                  `
                  )
                  .join("")}
              </div>
            </div>
            <div class="sc-panel">
              <div class="crate-sec-label">${htmlMsg("showcase-details.020")}</div>
              <div class="sc-era-pills">
                ${(gn.eras || [])
                  .slice(0, 5)
                  .map((e) => `<span class="sc-era-pill">${esc(e.label)} <strong class="tnum">${e.pct}%</strong></span>`)
                  .join("")}
              </div>
            </div>
          </div>
        </div>
      `;
      case "climate": return `
        <div class="sc-ch-head">
          <h2 class="sc-ch-title">${htmlMsg("showcase-details.023")}<span style="color:${dom.color || "var(--accent)"}">${esc(dom.key || "")}</span>${htmlMsg("showcase-details.024", dom.pct || 0)}</h2>
          <p class="sc-ch-sub">${htmlMsg("showcase-details.025")}</p>
        </div>
        <div class="sc-climate-grid">
          <div class="sc-panel sc-climate-left">
            <div class="crate-sec-label">${htmlMsg("showcase-details.026")}</div>
            <canvas id="sc-ev-canvas" class="sc-ev-canvas"></canvas>
            <div class="sc-quad-grid">
              ${(mc.quadrants || [])
                .map(
                  (q) => `
                  <div class="sc-quad-card" style="--qcol:${q.color}">
                    <div class="sc-quad-top"><span class="sc-quad-dot"></span><span>${esc(q.key)}</span></div>
                    <div class="sc-quad-pct tnum">${q.pct}%</div>
                    <div class="sc-quad-cnt tnum dim">${htmlMsg("library.026", q.count)}</div>
                  </div>
                `
                )
                .join("")}
            </div>
          </div>
          <div class="sc-climate-right">
            <div class="sc-panel">
              <div class="crate-sec-label">${htmlMsg("showcase-details.027")}</div>
              <div class="sc-axes-lg">${renderMoodAxes(mc.avg_axes || [])}</div>
              <div class="sc-axes-meta">
                ${(mc.avg_axes || [])
                  .map((a) => `<span class="tnum">${esc(a.left)} ${a.left_pct}% · ${esc(a.right)} ${a.right_pct}%</span>`)
                  .join("")}
              </div>
            </div>
            <div class="sc-panel">
              <div class="crate-sec-label">${htmlMsg("showcase-details.028", tb.median_bpm || "—", tb.min_bpm || "—", tb.max_bpm || "—")}</div>
              <div class="sc-tempo-bar">
                <div class="sc-tempo-seg slow" style="width:${tb.slow_pct || 0}%"></div>
                <div class="sc-tempo-seg mid" style="width:${tb.mid_pct || 0}%"></div>
                <div class="sc-tempo-seg fast" style="width:${tb.fast_pct || 0}%"></div>
              </div>
              <div class="sc-tempo-legend tnum">
                <span><i class="dot slow"></i>${htmlMsg("showcase-details.029", tb.slow_pct)}</span>
                <span><i class="dot mid"></i>${htmlMsg("showcase-details.030", tb.mid_pct)}</span>
                <span><i class="dot fast"></i>${htmlMsg("showcase-details.031", tb.fast_pct)}</span>
              </div>
            </div>
            ${dom.rep_track
                ? `<div class="sc-panel sc-dom-rep">
                     ${this._vinylThumbHtml(dom.rep_track, { size: "sm", accent: dom.color, ctxLabel: trText("showcase-details.021", dom.key) })}
                     <div class="sc-dom-meta">
                       <div class="crate-sec-label" style="margin-bottom:3px;">${htmlMsg("showcase-details.022", esc(dom.key))}</div>
                       <div class="sc-ex-title">${esc(dom.rep_track.title)}</div>
                       <div class="dim" style="font-size:12px;">${esc(dom.rep_track.artist)}</div>
                     </div>
                   </div>`
                : ""}
          </div>
        </div>
      `;
      case "duel": return `
        <div class="sc-ch-head">
          <h2 class="sc-ch-title">${htmlMsg("showcase-details.032")}</h2>
          <p class="sc-ch-sub">${htmlMsg("showcase-details.033")}</p>
        </div>
        <div class="sc-duel-grid">
          ${duelCard(du.hottest, "is-hot")}
          ${duelCard(du.darkest, "is-dark")}
        </div>
      `;
      case "extremes": return `
        <div class="sc-ch-head">
          <h2 class="sc-ch-title">${htmlMsg("showcase-details.034", exs.length)}</h2>
          <p class="sc-ch-sub">${htmlMsg("showcase-details.035")}</p>
        </div>
        <div class="sc-extremes-grid">
          ${exs
            .map(
              (ex) => `
              <article class="sc-ex-card" style="--ex-col:${ex.color}">
                <div class="sc-ex-top">
                  <span class="sc-ex-kicker">${esc(ex.kicker)}</span>
                  <span class="sc-ex-badge tnum">${esc(ex.badge)}</span>
                </div>
                <div class="sc-ex-body">
                  ${this._vinylThumbHtml(ex.track, { size: "sm", accent: ex.color, ctxLabel: ex.kicker })}
                  <div class="sc-ex-meta">
                    <div class="sc-ex-title">${esc(ex.track.title)}</div>
                    <button class="inline-link sc-ex-artist" data-sc-artist="${esc(ex.track.artist)}" type="button">${esc(ex.track.artist)}</button>
                    <p class="sc-ex-desc">${esc(ex.desc)}</p>
                  </div>
                </div>
                <div class="sc-ex-foot">
                  <button class="crate-btn-link" data-sc-play-btn="${ex.track.id}" data-sc-ctx="${esc(ex.kicker)}" data-idle-label="${htmlMsg("audition.002")}" type="button"><span class="sc-play-lbl">${htmlMsg("audition.002")}</span></button>
                  <button class="crate-btn-link" data-sc-roam="${ex.track.id}" type="button">${htmlMsg("showcase-details.003")}</button>
                </div>
              </article>
            `
            )
            .join("")}
        </div>
      `;
      case "contrasts": return `
        <div class="sc-ch-head">
          <h2 class="sc-ch-title">${htmlMsg("showcase-details.039")}</h2>
          <p class="sc-ch-sub">${htmlMsg("showcase-details.040")}</p>
        </div>
        <div class="sc-contrast-grid">
          ${pairs.length
              ? pairs
                  .map(
                    (p) => `
                    <article class="sc-contrast-card">
                      <div class="sc-ct-head">
                        <span class="sc-ct-tag">${esc(p.title)}</span>
                        <span class="sc-ct-sub">${esc(p.tagline)}</span>
                      </div>
                      <div class="sc-ct-pair">
                        <div class="sc-ct-side">
                          ${this._vinylThumbHtml(p.track_a, { size: "md", ctxLabel: `${p.title} · A` })}
                          <div class="sc-ct-name">${esc(p.track_a.title)}</div>
                          <div class="sc-ct-art">${esc(p.track_a.artist)}</div>
                        </div>
                        <div class="sc-ct-vs" aria-hidden="true">×</div>
                        <div class="sc-ct-side">
                          ${this._vinylThumbHtml(p.track_b, { size: "md", ctxLabel: `${p.title} · B` })}
                          <div class="sc-ct-name">${esc(p.track_b.title)}</div>
                          <div class="sc-ct-art">${esc(p.track_b.artist)}</div>
                        </div>
                      </div>
                      <p class="sc-ct-summary">${esc(p.explain?.summary || "")}</p>
                      <div class="sc-ct-foot">
                        <span class="dim" style="font-size:11.5px;">${htmlMsg("showcase-details.036")}</span>
                        <button class="crate-btn-link" data-sc-bridge-a="${p.track_a.id}" data-sc-bridge-b="${p.track_b.id}" type="button">${htmlMsg("showcase-details.037")}</button>
                      </div>
                    </article>
                  `
                  )
                  .join("")
              : `<div class="sc-panel dim" style="text-align:center;padding:36px;">${htmlMsg("showcase-details.038")}</div>`}
        </div>
      `;
      case "poles": return `
        <div class="sc-ch-head">
          <h2 class="sc-ch-title">${htmlMsg("showcase-details.041")}</h2>
          <p class="sc-ch-sub">${htmlMsg("showcase-details.042")}</p>
        </div>
        <div class="sc-poles-layout">
          <div class="sc-poles-cards">
            ${poleBlock(anc, "is-anchor")}
            ${poleBlock(out, "is-outlier")}
          </div>
          <div class="sc-canvas-frame sc-poles-map-wrap">
            <canvas id="sc-poles-canvas" class="sc-map-canvas"></canvas>
            <div class="sc-canvas-caption">
              <span><i class="sc-leg-dot gold"></i>${htmlMsg("showcase-details.043")}</span>
              <span><i class="sc-leg-dot coral"></i>${htmlMsg("showcase-details.044")}</span>
            </div>
          </div>
        </div>
      `;
      case "obsessions": return `
        <div class="sc-ch-head">
          <h2 class="sc-ch-title">${htmlMsg("showcase-details.052")}</h2>
          <p class="sc-ch-sub">${htmlMsg("showcase-details.053")}</p>
        </div>
        <div class="sc-obs-grid">
          ${sigs
            .map(
              (s) => `
              <article class="sc-obs-card">
                <div class="sc-obs-top">
                  <button class="sc-obs-name" type="button" data-sc-tag="${esc(s.id)}" data-sc-tag-lbl="${esc(s.name)}">${esc(s.name)} ›</button>
                  <span class="sc-obs-cnt tnum">${htmlMsg("showcase-details.047", s.count, s.pct)}</span>
                </div>
                <div class="sc-obs-cat">${esc(s.category)}</div>
                <div class="sc-obs-samples">
                  ${(s.samples || [])
                    .map(
                      (tr) => `
                      <button class="sc-obs-sample" type="button" data-sc-play-track="${tr.id}" data-sc-ctx="${htmlMsg("showcase-details.045", esc(s.name))}" title="${htmlMsg("showcase-details.046", esc(tr.title))}">
                        <img src="${esc(tr.cover_url)}" alt="" loading="lazy" />
                        <span>${esc(tr.title)}</span>
                      </button>
                    `
                    )
                    .join("")}
                </div>
              </article>
            `
            )
            .join("")}
        </div>
        ${scenes.length
            ? `<div class="sc-scenes-strip">
                 <div class="crate-sec-label">${htmlMsg("showcase-details.051")}</div>
                 <div class="sc-scenes-row">
                   ${scenes
                     .map(
                       (sc) => `
                       <div class="sc-scene-card">
                         <button class="sc-scene-play" type="button" data-sc-play-track="${sc.rep_track?.id}" data-sc-ctx="${htmlMsg("showcase-details.048", esc(sc.name))}" title="${htmlMsg("showcase-details.049", esc(sc.rep_track?.title || ""))}">
                           <img src="${esc(sc.rep_track?.cover_url || "")}" alt="" loading="lazy" />
                         </button>
                         <div class="sc-scene-meta">
                           <button class="inline-link sc-scene-name" type="button" data-sc-scene="${esc(sc.id)}" data-sc-scene-lbl="${esc(sc.name)}">${esc(sc.name)}</button>
                           <div class="dim tnum" style="font-size:11px;">${htmlMsg("showcase-details.050", sc.avg_score, sc.strong_count)}</div>
                         </div>
                       </div>
                     `
                     )
                     .join("")}
                 </div>
               </div>`
            : ""}
      `;
      case "finale": return `
        <div class="sc-finale-banner">
          <div class="sc-fin-left">
            <div class="sc-kicker" style="margin-bottom:4px;">${htmlMsg("showcase-details.054")}</div>
            <div class="sc-fin-persona">${esc(ov.persona_title)}</div>
            <div class="sc-fin-sub">${esc(collectionSummary(d))}</div>
          </div>
          <div class="sc-fin-actions">
            <button class="crate-btn-play" id="sc-fin-poster" type="button">${htmlMsg("showcase-details.055")}</button>
            <button class="crate-btn-ghost" id="sc-fin-play-all" type="button">${htmlMsg("showcase-details.056", (d.highlight_tracks || []).length)}</button>
            <button class="crate-btn-ghost" id="sc-fin-m3u" type="button">${htmlMsg("showcase-details.057")}</button>
            <button class="crate-btn-link" id="sc-fin-crate" type="button">${htmlMsg("showcase-details.058")}</button>
          </div>
        </div>
      `;
      default: return "";
    }
  }

  _encore(card) {
    if (card.kind === "contrast_pair") {
      this._regTrack(card.track_a);
      this._regTrack(card.track_b);
      return `
        <div class="sc-ch-head">
          <div class="sc-kicker">${esc(card.kicker)}</div>
          <h3 class="sc-deep-title">${esc(card.title)}</h3>
          <p class="sc-ch-sub">${esc(card.subtitle)}</p>
        </div>
        <div class="sc-contrast-card sc-deep-wide">
          <div class="sc-ct-pair">
            <div class="sc-ct-side">
              ${this._vinylThumbHtml(card.track_a, { size: "md", ctxLabel: card.kicker })}
              <div class="sc-ct-name">${esc(card.track_a.title)}</div>
              <div class="sc-ct-art">${esc(card.track_a.artist)}</div>
            </div>
            <div class="sc-ct-vs" aria-hidden="true">×</div>
            <div class="sc-ct-side">
              ${this._vinylThumbHtml(card.track_b, { size: "md", ctxLabel: card.kicker })}
              <div class="sc-ct-name">${esc(card.track_b.title)}</div>
              <div class="sc-ct-art">${esc(card.track_b.artist)}</div>
            </div>
          </div>
          <p class="sc-ct-summary">${esc(card.summary || "")}</p>
          <div class="sc-ct-foot">
            <span class="dim" style="font-size:11.5px;">${htmlMsg("showcase-details.036")}</span>
            <button class="crate-btn-link" data-sc-bridge-a="${card.track_a.id}" data-sc-bridge-b="${card.track_b.id}" type="button">${htmlMsg("showcase-details.059")}</button>
          </div>
        </div>
      `;
    } else if (card.kind === "gem_spotlight") {
      const tr = card.track;
      this._regTrack(tr);
      (card.companions || []).forEach((c) => this._regTrack(c.track));
      return `
        <div class="sc-ch-head">
          <div class="sc-kicker">${esc(card.kicker)}</div>
          <h3 class="sc-deep-title">${esc(tr.title)}</h3>
          <p class="sc-ch-sub">${esc(card.subtitle)}</p>
        </div>
        <div class="sc-deep-gem">
          <div class="sc-duel-media">
            ${this._vinylThumbHtml(tr, { size: "lg", ctxLabel: card.kicker })}
            <div class="sc-duel-meta">
              <p class="sc-duel-desc" style="margin-top:0;">${esc(tr.liner_note || "")}</p>
              <div class="sc-duel-axes" style="margin-top:14px;">${renderMoodAxes(tr.mood_axes || [])}</div>
              <div class="sc-card-acts">
                <button class="crate-btn-play" data-sc-play-btn="${tr.id}" data-sc-ctx="${esc(card.kicker)}" data-idle-label="${htmlMsg("audition.002")}" type="button"><span class="sc-play-lbl">${htmlMsg("audition.002")}</span></button>
                <button class="crate-btn-ghost" data-sc-full-play="${tr.id}" type="button">${htmlMsg("showcase.022")}</button>
                <button class="crate-btn-link" data-sc-roam="${tr.id}" type="button">${htmlMsg("showcase-details.003")}</button>
              </div>
            </div>
          </div>
          ${card.companions?.length
              ? `<div class="sc-deep-comps">
                   <div class="crate-sec-label">${htmlMsg("showcase-details.061")}</div>
                   <div class="sc-deep-comp-row">
                     ${card.companions
                       .map(
                         (c) => `
                         <button class="sc-obs-sample" type="button" data-sc-play-track="${c.track.id}" data-sc-ctx="${htmlMsg("showcase-details.060", esc(c.reason))}" title="${htmlMsg("inspector.007", esc(c.track.title))}">
                           <img src="${esc(c.track.cover_url)}" alt="" loading="lazy" />
                           <span>${esc(c.track.title)} · <em class="dim">${esc(c.reason)}</em></span>
                         </button>
                       `
                       )
                       .join("")}
                   </div>
                 </div>`
              : ""}
        </div>
      `;
    } else if (card.kind === "mini_bridge" && card.bridge) {
      const br = card.bridge;
      (br.steps || []).forEach((s) => this._regTrack(s));
      return `
        <div class="sc-ch-head">
          <div class="sc-kicker">${esc(card.kicker)}</div>
          <h3 class="sc-deep-title">${esc(card.title)}</h3>
          <p class="sc-ch-sub">${esc(card.subtitle)}</p>
        </div>
        <div class="sc-bridge-rail">
          ${br.steps
            .map((st, sIdx) => {
              const edge = br.edges?.[sIdx];
              return `
                <div class="sc-bridge-stop">
                  ${this._vinylThumbHtml(st, { size: "sm", badge: sIdx === 0 ? trText("bridge.013") : sIdx === br.steps.length - 1 ? trText("bridge.014") : trText("showcase-details.062", sIdx + 1), ctxLabel: card.kicker })}
                  <div class="sc-bs-title">${esc(st.title)}</div>
                  <div class="sc-bs-art">${esc(st.artist)}</div>
                </div>
                ${edge
                    ? `<div class="sc-bridge-link">
                         <span class="sc-bl-line"></span>
                         <span class="sc-bl-reason">${esc(edge.short_reason || trText("showcase-details.063"))}</span>
                       </div>`
                    : ""}
              `;
            })
            .join("")}
        </div>
      `;
    }
    return "";
  }

  drawCharts() {
    const d = this.data;
    if (!d || d.empty) return;
    const ovMap = this.root.querySelector("#sc-overview-map");
    if (ovMap) this._drawStarCanvas(ovMap, d.overview.star_points || [], { highlightAnchor: d.overview.bgm_track });

    const evCv = this.root.querySelector("#sc-ev-canvas");
    if (evCv) this._drawEVCanvas(evCv, d.mood_climate.ev_points || []);

    const polesCv = this.root.querySelector("#sc-poles-canvas");
    if (polesCv) {
      this._drawStarCanvas(polesCv, d.center_and_edge.star_points || [], {
        highlightAnchor: d.center_and_edge.anchor?.track,
        highlightOutlier: d.center_and_edge.outlier?.track,
      });
    }
  }

  _drawStarCanvas(canvas, points, { highlightAnchor = null, highlightOutlier = null } = {}) {
    const rect = canvas.getBoundingClientRect();
    const w = Math.max(240, rect.width || 420);
    const h = Math.max(220, rect.height || 340);
    const ctx = chartContext(canvas, w, h);

    const ct = getCanvasTheme();
    const cx = w / 2;
    const cy = h / 2;
    const rad = Math.min(w, h) * 0.42;

    ctx.strokeStyle = ct.grid;
    ctx.lineWidth = 1;
    for (const r of [0.35, 0.7, 1.0]) {
      ctx.beginPath();
      ctx.arc(cx, cy, rad * r, 0, Math.PI * 2);
      ctx.stroke();
    }
    ctx.beginPath();
    ctx.moveTo(cx - rad, cy);
    ctx.lineTo(cx + rad, cy);
    ctx.moveTo(cx, cy - rad);
    ctx.lineTo(cx, cy + rad);
    ctx.stroke();

    const toXY = (x, y) => [cx + Number(x || 0) * rad * 0.92, cy - Number(y || 0) * rad * 0.92];

    for (const p of points) {
      const [px, py] = toXY(p.x, p.y);
      ctx.fillStyle = adaptPigment(p.c || ct.accent, ct.dark);
      ctx.globalAlpha = highlightOutlier ? 0.36 : 0.78;
      ctx.beginPath();
      ctx.arc(px, py, highlightOutlier ? 2.1 : 2.5, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.globalAlpha = 1;

    if (highlightAnchor && highlightOutlier) {
      const [ax, ay] = toXY(highlightAnchor.x, highlightAnchor.y);
      const [ox, oy] = toXY(highlightOutlier.x, highlightOutlier.y);
      ctx.save();
      ctx.setLineDash([4, 4]);
      ctx.strokeStyle = ct.accentLine;
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.moveTo(ax, ay);
      ctx.lineTo(ox, oy);
      ctx.stroke();
      ctx.restore();
    }

    const drawMarker = (tr, color, label) => {
      if (!tr || typeof tr.x !== "number") return;
      const [mx, my] = toXY(tr.x, tr.y);
      ctx.strokeStyle = color;
      ctx.lineWidth = 1.4;
      ctx.beginPath();
      ctx.arc(mx, my, 9, 0, Math.PI * 2);
      ctx.stroke();
      ctx.fillStyle = color;
      ctx.beginPath();
      ctx.arc(mx, my, 3.6, 0, Math.PI * 2);
      ctx.fill();
      ctx.font = '500 11px "HarmonyOS Sans SC", "PingFang SC", sans-serif';
      ctx.fillStyle = ct.ink;
      ctx.fillText(label, mx + 12, my + 4);
    };

    if (highlightAnchor) drawMarker(highlightAnchor, ct.accent, trText("showcase-details.064"));
    if (highlightOutlier) drawMarker(highlightOutlier, ct.dark ? "#e36464" : "#d14747", trText("showcase-details.065"));
  }

  _drawEVCanvas(canvas, points) {
    const rect = canvas.getBoundingClientRect();
    const w = Math.max(220, rect.width || 380);
    const h = Math.max(180, rect.height || 220);
    drawMoodScatter(canvas, points, w, h, true);
  }
}
