import { trText, htmlMsg } from "./i18n.js";
import { drawMoodScatter } from "./charts.js";
import { audition } from "./audition.js";
import { loading, reveal } from "./motion.js";
import { api, esc, toast } from "./utils.js";
import { player } from "./player.js";
import { onThemeChange } from "./theme.js";

export class PortraitView {
  constructor(rootEl, { onRoam, onJumpToQuery, onSwitchAlmanac }) {
    this.root = rootEl;
    this.onRoam = onRoam;
    this.onJumpToQuery = onJumpToQuery;
    this.onSwitchAlmanac = onSwitchAlmanac;
    this.data = null;
    this.quiz = null;
    this.quizAnswered = null;
    this.request = 0;
    this.resize = new ResizeObserver(() => {
      if (this.root.classList.contains("active")) this._drawEVScatter();
    });
    onThemeChange(() => {
      if (this.data && this.root.classList.contains("active")) this._drawEVScatter();
    });
  }

  async ensureLoaded() {
    const request = ++this.request;
    if (!this.data) this.root.innerHTML = loading(trText("portrait.001"));
    try {
      const [data, quiz] = await Promise.all([
        this.data || api("/api/portrait"),
        this.quiz || api("/api/quiz/scene").catch(() => null),
      ]);
      if (request !== this.request) return;
      if (this.quiz !== quiz) this.quizAnswered = null;
      this.data = data;
      this.quiz = quiz;
      this.render();
      reveal(this.root, ".section-head");
      reveal(this.root, "#ev-scatter", { from: { opacity: .1, clipPath: "inset(0 46%)" }, duration: 540 });
      reveal(this.root, ".bar-fill", { from: { scale: "0 1" }, step: 32, limit: 8 });
      reveal(this.root, ".hist-bar", { from: { scale: "1 0" }, step: 20, delay: 110, limit: 20 });
    } catch (err) {
      if (request !== this.request) return;
      this.root.innerHTML = `<div class="empty-folio" role="alert"><p>${esc(err.message)}</p><button class="btn sm">${htmlMsg("settings.007")}</button></div>`;
      this.root.querySelector("button").onclick = () => this.ensureLoaded();
    }
  }

  async nextQuiz() {
    const request = ++this.request;
    try {
      const quiz = await api("/api/quiz/scene");
      if (request !== this.request || !this.root.classList.contains("active")) return;
      if (audition.track?.id === this.quiz?.track?.id) audition.stop();
      this.quiz = quiz;
      this.quizAnswered = null;
      this.render();
      reveal(this.root, ".quiz-opt", { step: 38, limit: 4 });
      this.root.querySelector("#quiz-next-btn")?.focus({ preventScroll: true });
    } catch (err) {
      toast(err.message);
    }
  }

  render() {
    this.resize.disconnect();
    const d = this.data;
    const q = this.quiz;
    if (!d || !d.stats || d.stats.tagged_count === 0) {
      this.root.innerHTML = `
        <div class="container">
          <div class="section-head"><h2 class="section-title">${htmlMsg("portrait.002")}</h2></div>
          <div class="settings-card" style="text-align:center;padding:38px 24px;">
            <div style="font-size:15px;font-weight:500;margin-bottom:8px;">${htmlMsg("portrait.003")}</div>
            <div class="dim" style="font-size:13px;">${htmlMsg("portrait.004")}</div>
          </div>
        </div>
      `;
      return;
    }
    const maxLang = Math.max(1, ...d.languages.map((x) => x.count));
    const maxBpm = Math.max(1, ...d.bpm_hist.map((x) => x.count));

    this.root.innerHTML = `
      <div class="container">
        <div class="section-head">
          <div style="display:flex;align-items:center;gap:14px;flex-wrap:wrap;">
            <h1 class="portrait-title"><i lang="en">Portrait</i> ${htmlMsg("portrait.014")}</h1>
            <div class="lib-seg">
              <button class="lib-seg-btn" id="pt-goto-almanac" type="button">${htmlMsg("portrait.015")}</button>
            </div>
          </div>
          <div class="portrait-stats tnum">
            <span><strong>${d.stats.tagged_count}</strong> ${htmlMsg("portrait.016")}</span>
            <span><strong>${d.stats.artist_count}</strong> ${htmlMsg("portrait.017")}</span>
            <span><strong>${d.stats.cluster_count}</strong> ${htmlMsg("portrait.018")}</span>
          </div>
        </div>

        <!-- Distributions -->
        <div class="portrait-charts-grid">
          <div class="chart-card">
            <h3 style="font-size:16px;margin:0 0 12px;font-weight:500;">${htmlMsg("portrait.019")}</h3>
            <div class="portrait-plot">
              <canvas id="ev-scatter" aria-label="${htmlMsg("portrait.013")}"></canvas>
              <i hidden></i>
            </div>
            <div id="ev-caption" class="dim">${htmlMsg("portrait.020")}</div>
          </div>

          <div class="chart-card">
            <h3 style="font-size:18px;margin:4px 0 8px;font-weight:500;">${htmlMsg("portrait.021")}</h3>
            <div class="bar-chart">
              ${d.languages
                .slice(0, 6)
                .map(
                  (l) => `
                <div class="bar-row">
                  <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--text-muted)">${esc(l.label)}</span>
                  <div class="bar-track"><div class="bar-fill" style="width:${(l.count / maxLang) * 100}%"></div></div>
                  <span class="tnum muted" style="text-align:right">${l.count}</span>
                </div>
              `
                )
                .join("")}
            </div>

            <h3 style="font-size:16px;margin:22px 0 4px;font-weight:500;">${htmlMsg("portrait.022")}</h3>
            <div class="bpm-hist">
              ${d.bpm_hist
                .map(
                  (b) => `
                <div class="hist-col" title="${htmlMsg("portrait.005", b.min, b.max, b.count)}">
                  <div class="hist-bar" style="height:${(b.count / maxBpm) * 100}%"></div>
                  ${b.min % 20 === 0 ? `<span class="hist-lbl">${b.label}</span>` : ""}
                </div>
              `
                )
                .join("")}
            </div>
          </div>
        </div>

        <!-- Extremes -->
        <div class="section-head sub-head" style="margin-top:6px;">
          <div>
            <h3 class="section-title">${htmlMsg("portrait.023")}</h3>
          </div>
        </div>
        <div class="extremes-grid">
          ${d.extremes
            .map(
              (item) => `
            <div class="extreme-card">
              <div class="extreme-top">
                <span style="font-weight:500;font-size:13.5px;">${esc(item.label)}</span>
                <span class="extreme-badge" style="background:color-mix(in srgb, ${item.color} 14%, transparent);color:color-mix(in srgb, ${item.color} calc(100% - var(--pigment-mix)), var(--ink) var(--pigment-mix));">${esc(item.badge)}</span>
              </div>
              <div class="dim" style="font-size:11.5px;margin-top:-6px;">${esc(item.desc)}</div>
              <div class="mini-song" data-song-id="${item.track.id}" data-play-id="${item.track.id}" style="cursor:pointer;">
                <div class="mini-cover"><img src="${esc(item.track.cover_url)}" alt="" loading="lazy"/><div class="play-ov">▶</div></div>
                <div class="mini-info">
                  <div class="mini-title">${esc(item.track.title)}</div>
                  <div class="mini-artist">${esc(item.track.artist)}</div>
                </div>
                <button class="ghost-sm-btn" data-roam-id="${item.track.id}">${htmlMsg("index.010")}</button>
              </div>
            </div>
          `
            )
            .join("")}
        </div>

        <!-- Signature Instruments -->
        <div class="chart-card">
          <h3 style="font-size:18px;margin:4px 0 12px;font-weight:500;">${htmlMsg("portrait.024")}</h3>
          <div style="display:flex;flex-wrap:wrap;gap:8px;">
            ${d.signature_instruments
              .map(
                (inst) => `
              <button class="chip clickable" data-inst-id="${esc(inst.id)}" data-inst-lbl="${esc(inst.name)}" style="padding:6px 12px;font-size:12.5px;">
                <span>${esc(inst.name)}</span>
                <span class="dim tnum">${inst.count}</span>
              </button>
            `
              )
              .join("")}
          </div>
        </div>

        <!-- Mini Game: Guess the Scene -->
        ${q && q.track
            ? `<div class="quiz-card">
          <div>
            <h3 style="font-size:18px;margin:0 0 14px;font-weight:500;">${htmlMsg("portrait.010")}</h3>
            <div style="display:flex;align-items:center;gap:14px;">
              <button class="mini-cover" id="quiz-play-btn" data-audition="${q.track.id}" aria-pressed="false" title="${htmlMsg("portrait.009")}" aria-label="${htmlMsg("inspector.007", esc(q.track.title))}">
                <img src="${esc(q.track.cover_url)}" alt=""/>
                <span class="play-ov"><i class="sample-glyph"></i></span>
              </button>
              <div style="min-width:0;flex:1;">
                <div style="font-weight:500;font-size:15.5px;">${esc(q.track.title)}</div>
                <div class="muted" style="font-size:12.5px;">${esc(q.track.artist)}</div>
                <div style="margin-top:6px;display:flex;gap:8px;">
                  <button class="ghost-sm-btn" id="quiz-next-btn">${htmlMsg("portrait.011")}</button>
                  <button class="ghost-sm-btn" id="quiz-roam-btn">${htmlMsg("portrait.012")}</button>
                </div>
              </div>
            </div>
          </div>
          <div>
            <div class="quiz-options">
              ${q.options
                .map((opt) => {
                  let cls = "";
                  if (this.quizAnswered !== null) {
                    if (opt.is_correct) cls = "correct";
                    else if (opt.id === this.quizAnswered) cls = "wrong";
                  }
                  return `
                  <button class="quiz-opt ${cls}" data-opt-id="${esc(opt.id)}" ${this.quizAnswered !== null ? "disabled" : ""}>
                    <div style="font-weight:500;">${esc(opt.name)}</div>
                    ${this.quizAnswered !== null ? `<div class="tnum" style="font-size:11px;opacity:0.75;margin-top:3px;">${opt.score.toFixed(1)} / 5</div>` : ""}
                  </button>
                `;
                })
                .join("")}
            </div>
            ${this.quizAnswered !== null
                ? `<div class="muted" style="font-size:12.5px;margin-top:10px;">
                    ${htmlMsg(
                      "portrait.008",
                      esc(this.quizAnswered === q.answer_id ? trText("portrait.006") : trText("portrait.007")),
                      `<strong style="color:var(--accent)">${esc(q.answer_name)}</strong>`
                    )}
                  </div>`
                : ""}
          </div>
        </div>`
            : ""}

      </div>
    `;

    this._drawEVScatter();
    this.resize.observe(this.root.querySelector("#ev-scatter"));
    this._bindEvents();
    audition.sync();
  }

  _drawEVScatter() {
    const canvas = this.root.querySelector("#ev-scatter");
    if (!canvas || !this.data) return;
    const rect = canvas.getBoundingClientRect();
    const w = Math.max(200, rect.width);
    const h = 260;
    const { mapX, mapY } = drawMoodScatter(canvas, this.data.ev_points, w, h);

    const caption = this.root.querySelector("#ev-caption");
    const marker = canvas.nextElementSibling;
    const pick = e => {
      const r = canvas.getBoundingClientRect();
      const mx = e.clientX - r.left;
      const my = e.clientY - r.top;
      let best = null, bd2 = 12 * 12;
      for (const p of this.data.ev_points) {
        const dx = mapX(p.v) - mx, dy = mapY(p.e) - my;
        if (dx * dx + dy * dy < bd2) { bd2 = dx * dx + dy * dy; best = p; }
      }
      return best;
    };
    const update = p => {
      marker.hidden = !p;
      caption.textContent = p ? `${p.title} · ${p.artist}` : trText("portrait.020");
      if (p) marker.style.transform = `translate(${mapX(p.v)}px,${mapY(p.e)}px)`;
    };
    canvas.onpointermove = e => update(pick(e));
    canvas.onpointerleave = () => update(null);
    canvas.onclick = e => {
      const p = pick(e);
      if (p) audition.toggle({ ...p, cover_url: `/api/cover/${p.id}`, audio_url: `/api/audio/${p.id}` });
    };
  }

  _bindEvents() {
    this.root.querySelector("#pt-goto-almanac")?.addEventListener("click", () => this.onSwitchAlmanac?.());
    this.root.querySelector("#quiz-play-btn")?.addEventListener("click", () => {
      if (this.quiz) audition.toggle(this.quiz.track);
    });
    this.root.querySelector("#quiz-next-btn")?.addEventListener("click", () => this.nextQuiz());
    this.root.querySelector("#quiz-roam-btn")?.addEventListener("click", () => {
      if (this.quiz) this.onRoam(this.quiz.track.id);
    });
    this.root.querySelectorAll(".quiz-opt").forEach((btn) => {
      btn.addEventListener("click", () => {
        this.quizAnswered = btn.dataset.optId;
        this.render();
        reveal(this.root, ".quiz-opt.correct", { from: { scale: ".96" }, duration: 260 });
        this.root.querySelector("#quiz-next-btn")?.focus({ preventScroll: true });
      });
    });

    this.root.querySelectorAll("[data-roam-id]").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        this.onRoam(Number(btn.dataset.roamId));
      });
    });
    this.root.querySelectorAll("[data-play-id]").forEach((row) => {
      row.addEventListener("click", () => {
        const id = Number(row.dataset.playId);
        const item = this.data.extremes.find((x) => x.track.id === id);
        if (item) player.play(item.track);
      });
    });
    this.root.querySelectorAll("[data-inst-id]").forEach((el) => {
      el.addEventListener("click", () => {
        this.onJumpToQuery({ type: "tag", id: el.dataset.instId, label: el.dataset.instLbl, mode: "loose" });
      });
    });
  }
}
