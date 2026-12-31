import { api, esc, fmtTime, toast } from "./utils.js";
import { renderRadar10 } from "./charts.js";
import { drawPitchLine } from "./pitch-line.js";
import { audition } from "./audition.js";
import { loading, reveal } from "./motion.js";

const sides = ["A", "B"];
const tags = t => [...t.genres, ...t.instruments, ...t.vocals, ...t.production];
const names = list => list.slice(0, 6).map(t => esc(t.name)).join(" · ") || "—";

function analysis(pair, points, spectra) {
  const [a, b] = pair;
  const common = a.base_scores.filter(s => b.base_scores.some(o => o.id === s.id));
  const other = common.map(s => b.base_scores.find(o => o.id === s.id));
  const radar = renderRadar10(common, other);
  const row = (key, values) => `<div class="ab-row"><span>${values[0]}</span><small>${key}</small><span>${values[1]}</span></div>`;
  const numbers = values => values.map(v => Number.isFinite(v) ? v.toFixed(2) : "—");
  const groups = pair.map(tags);
  const has = (i, item) => groups[i].some(t => t.id === item.id);
  const shared = groups[0].filter(t => has(1, t));
  const traces = pair.map((t, i) => spectra.has(t.id) ?
    `<svg viewBox="0 0 100 30" preserveAspectRatio="none" data-pitch="/api/spectrum/${t.id}">
      <path data-layer="detail" fill="none" stroke="var(--ab-${i})" stroke-width="1.6" vector-effect="non-scaling-stroke"/>
    </svg>` : "");
  return `<div class="ab-data">
    ${radar ? `<figure>${radar}<figcaption>共同测量的 ${common.length} 项声学特征</figcaption></figure>` : ""}
    <div class="ab-table">
      ${row("艺人", pair.map(t => esc(t.artist)))}
      ${row("专辑", pair.map(t => esc(t.album || "—")))}
      ${row("时长", pair.map(t => t.duration_sec ? fmtTime(t.duration_sec) : "—"))}
      ${row("BPM", pair.map(t => t.bpm ? Math.round(t.bpm) : "—"))}
      ${[["能量", t => t.energy],["明朗", t => t.mood_axes?.[0] ?? t.valence],["温暖", t => t.mood_axes?.[2]]]
        .map(([label, get]) => points.some(t => Number.isFinite(get(t))) ? row(label + " / 5", numbers(points.map(get))) : "").join("")}
      ${shared.length ? `<div class="ab-shared"><small>共同标签</small>${names(shared)}</div>` : ""}
      ${groups.some(g => g.length) ? row("各自特征", groups.map((g,i) => names(g.filter(t => !has(1-i,t))))) : ""}
    </div>
  </div>
  ${traces.some(Boolean) ? `<figure class="ab-traces"><figcaption>相对音高走势 · 按整曲进度对齐${traces.every(Boolean) ? "" : " · 仅 " + sides[traces[0] ? 0 : 1] + " 有数据"}</figcaption>
    <div>${traces.join("")}</div></figure>` : ""}
  ${!radar && !groups.some(g => g.length) ? '<p class="ab-note">听感分析不足，仍可切换试听两首歌。</p>' : ""}`;
}

export class Compare {
  constructor(app) { this.app = app; }

  pick(track) {
    this.app.spotlight.open(second => {
      if (track.id === second.id) return toast("请选另一首歌进行对比");
      this.open(track, second);
    }, "选一首与《" + track.title + "》对比…", null);
  }

  open(first, second, basket = []) {
    audition.stop(false);
    const dialog = document.createElement("dialog");
    dialog.className = "ab-dialog";
    dialog.setAttribute("aria-label", "双曲对比");
    dialog.innerHTML = `<header><h2><i>Duet</i> 双曲对比</h2>
      <button type="button" class="icon-btn" data-close aria-label="关闭对比">×</button></header>
      <div class="ab-body"></div>`;
    document.body.append(dialog);
    const body = dialog.querySelector(".ab-body");
    dialog.querySelector("[data-close]").onclick = () => dialog.close();
    dialog.onclose = () => { audition.stop(false); dialog.remove(); };
    dialog.showModal();
    let pair = [first, second];
    let request = 0;
    const render = async () => {
      const current = ++request;
      audition.stop(false);
      body.innerHTML = loading("读取两首歌的档案…", "record");
      try {
        const results = await Promise.all(pair.map(t => api("/api/track/" + t.id)));
        if (request !== current || !dialog.open) return;
        pair = results;
        const points = pair.map(t => this.app.trackById.get(t.id) || {});
        const outside = this.app.activePlaylist && pair.some(t => !this.app.activePlaylist.track_ids.includes(t.id));
        body.innerHTML = `<div class="ab-pair">${pair.map((t, i) => `
          <article><img src="/api/cover/${t.id}" alt="">
            <div><h3 title="${esc(t.title)}">${esc(t.title)}</h3>
              <p>${esc(t.artist)}</p>
              <button class="btn sm" data-side="${i}" data-audition="${t.id}"><b>${sides[i]}</b> <span data-audition-label>试听</span></button>
              <small>${t.chorus_start_sec ? "副歌前 2 秒起" : "从头开始"}</small>
            </div>
          </article>`).join("")}</div>
          ${basket.length > 2 ? `<div class="ab-choices">${pair.map((t, i) =>
            `<select aria-label="曲目 ${sides[i]}" data-select="${i}">${basket.map(s =>
              `<option value="${s.id}" ${s.id === t.id ? "selected" : ""} ${s.id === pair[1-i].id ? "disabled" : ""}>${sides[i]} · ${esc(s.title)} / ${esc(s.artist)}</option>`).join("")}</select>`).join("")}</div>` : ""}
          ${analysis(pair, points, new Set(this.app.meta.spectrum_ids))}
          <footer><span>按 A / B 切换试听 · 每次约 12 秒</span>
            <button class="btn sm ghost" data-route>${outside ? "在全库中" : ""}寻找两首之间的桥梁 ↗</button></footer>`;
        body.querySelectorAll("[data-side]").forEach(btn => btn.onclick = () => audition.toggle(pair[Number(btn.dataset.side)]));
        body.querySelectorAll("select").forEach(el => el.onchange = () => {
          pair[Number(el.dataset.select)] = basket.find(t => t.id === Number(el.value));
          render();
        });
        body.querySelectorAll("svg[data-pitch]").forEach(el => drawPitchLine(el, this.app.libraryView.pitchLines));
        body.querySelector("[data-route]").onclick = () => {
          dialog.close();
          if (outside) this.app._setActivePlaylist(null);
          this.app.connectTracks(...pair);
        };
        reveal(body, ".ab-pair article", { step: 55, limit: 2 });
      } catch (err) {
        if (!dialog.open || request !== current) return;
        body.innerHTML = `<p role="alert">${esc(err.message)} <button class="inline-link">重试</button></p>`;
        body.querySelector("button").onclick = render;
      }
    };
    dialog.onkeydown = e => {
      if (e.target.matches("select") || e.metaKey || e.altKey || e.ctrlKey || e.repeat || e.isComposing) return;
      const i = sides.indexOf(e.key.toUpperCase());
      if (i >= 0) { e.preventDefault(); body.querySelector(`[data-side="${i}"]`)?.click(); }
    };
    render();
  }
}
