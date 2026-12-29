import { api, esc, fmtTime, toast } from "./utils.js";
import { player } from "./player.js";

const percent = n => Number.isFinite(n) ? `${(n * 100).toFixed(1)}%` : "—";
const decimal = n => Number.isFinite(n) ? n.toFixed(3) : "—";
const involvesDecision = c => ["tag", "score", "choice"].includes(c.type);
const isVector = c => c.type === "reference" || c.type === "embedding";
const matchesText = (value, query) => {
  const text = value.toLowerCase();
  return query.toLowerCase().trim().split(/\s+/).every(word => text.includes(word));
};

function metric(c, id) {
  return c.data.get(id);
}

function accepts(c, id) {
  const row = metric(c, id);
  if (!row) return false;
  const [, value, confidence] = row;
  if (c.confidence > 0 && (confidence == null || confidence < c.confidence / 100)) return false;
  if (c.type === "tag") return c.negate ? value < c.cutoff : value >= c.cutoff;
  if (c.type === "choice") return value === c.value;
  if (isVector(c)) return c.threshold == null || value >= c.threshold;
  return value >= c.min && value <= c.max;
}

function condition(raw, rows) {
  const c = { ...raw, data: new Map(rows.map(row => [row[0], row])) };
  c.confidence = raw.confidence ?? 0;
  c.hasConfidence = involvesDecision(c) && rows.some(row => row[2] != null);
  if (c.type === "tag") {
    // Deep links from features and track profiles carry their original probability cut.
    c.cutoff = raw.cutoff ?? (raw.negate ? .35 : raw.mode === "strong" ? .65 : raw.mode === "loose" ? .48 : .5);
  } else if (c.type === "score" || c.type === "bpm") {
    c.min = raw.min ?? 0;
    c.max = raw.max ?? (c.type === "bpm" ? 999 : 5);
  }
  return c;
}

function shortLabel(c) {
  if (isVector(c)) return `${c.label}${c.threshold == null ? "" : " ≥ " + decimal(c.threshold)}`;
  const label = c.negate ? "排除 " + c.label : c.label;
  const range = ["score", "bpm"].includes(c.type) ? ` ${c.min}–${c.max}` : "";
  return label + range + (c.confidence ? ` · ≥ ${c.confidence}%` : "");
}

function valueLabel(c, row) {
  if (c.type === "score") return `${row[1].toFixed(2)} / 5`;
  if (c.type === "bpm") return `${Math.round(row[1])} BPM`;
  if (isVector(c)) return decimal(row[1]);
  return "";
}

function evidenceText(c, row) {
  const parts = [c.negate ? "排除 " + c.label : c.label];
  if (c.type === "tag") parts.push(`成立概率 ${percent(row[1])}`);
  else if (valueLabel(c, row)) parts.push(valueLabel(c, row));
  if (involvesDecision(c)) parts.push(`置信度 ${percent(row[2])}`);
  return parts.join(" · ");
}

// Distribution of the values that can actually be selected. Only the slider thumb
// uses this domain. Comparisons and labels always use the original cosine.
function slider(c, tracks) {
  const vector = isVector(c);
  const values = [];
  let low = 1, high = -1;
  for (const t of tracks) {
    const row = metric(c, t.id);
    if (!row || (!vector && !accepts({ ...c, confidence: 0 }, t.id))) continue;
    const value = row[vector ? 1 : 2];
    if (value == null) continue;
    values.push(value);
    low = Math.min(low, value);
    high = Math.max(high, value);
  }
  const min = vector && values.length ? Math.floor(low * 1000) / 1000 : 0;
  const max = vector && values.length ? Math.max(min + .001, Math.ceil(high * 1000) / 1000) : 1;
  const bins = new Array(36).fill(0);
  for (const v of values) bins[Math.min(35, Math.floor(36 * (v - min) / (max - min)))]++;
  const peak = Math.max(1, ...bins);
  const label = vector ? "相似度" : "置信度";
  const selection = vector ? c.threshold ?? min : c.confidence / 100;
  const tip = vector ? "Embedding 余弦相似度，越接近 1 越相似。分布来自当前范围内的实际曲目。" :
    "Decision 对这项判断的把握程度。提高门槛会去除低置信度和缺少置信度的曲目。";
  return `<label class="sf-slider" title="${tip}">
    <span>${label}</span>
    <span class="sf-plot" style="--cut:${100 * (selection - min) / (max - min)}%">
      <span class="sf-bins" aria-hidden="true">${bins.map(n => `<i style="height:${n ? Math.max(9, Math.sqrt(n / peak) * 100) : 0}%"></i>`).join("")}</span>
      <input type="range" data-metric="${vector ? "threshold" : "confidence"}" aria-label="${esc(c.label)}最低${label}"
        min="${vector ? min : 0}" max="${vector ? max : 100}" step="${vector ? .001 : 1}"
        value="${vector ? selection : c.confidence}">
    </span>
    <output class="mono">${thresholdText(c)}</output>
  </label>`;
}

function thresholdText(c) {
  if (isVector(c)) return c.threshold == null ? "不限" : `≥ ${decimal(c.threshold)}`;
  return c.confidence ? `≥ ${c.confidence}%` : "不限";
}

function editor(c, i, tracks) {
  const vector = isVector(c);
  const score = c.type === "score";
  const range = score || c.type === "bpm";
  const tag = c.type === "tag";
  const input = (field, name) => `<input type="number" class="mono" data-bound="${field}" value="${c[field]}"
    min="0" max="${score ? 5 : 999}" step="any" aria-label="${esc(c.label)}${name}">`;
  const title = vector ? "Embedding" : involvesDecision(c) ? "Decision" : "";
  const category = c.track?.artist || c.category || (c.type === "embedding" ? "图文查询" : "");
  return `<div class="sf-rule${vector ? " sf-reference" : ""}" data-rule="${i}">
    <div class="sf-caption">
      ${c.track ? `<img src="${esc(c.track.cover_url)}" width="38" height="38" alt="">` : ""}
      <span><strong title="${esc(c.label)}">${esc(c.label)}</strong><small>${esc([title, category].filter(Boolean).join(" · "))}</small></span>
    </div>
    ${tag ? `<div class="sf-polarity"><button type="button" data-invert aria-pressed="${!!c.negate}" title="切换包含或排除">${c.negate ? "排除" : "包含"} ⇄</button>
      ${c.cutoff !== .5 ? `<small>成立概率 ${c.negate ? "&lt;" : "≥"} ${Math.round(c.cutoff * 100)}%</small>` : ""}</div>` : ""}
    ${range ? `<div class="sf-range">${input("min","下限")}<span>–</span>${input("max","上限")}<small>${score ? "分" : "BPM"}</small></div>` : ""}
    ${vector || c.hasConfidence ? slider(c, tracks) : involvesDecision(c) ? '<span class="sf-no-conf">未留存置信度</span>' : ""}
    <button class="sf-remove" type="button" data-remove aria-label="移除${esc(c.label)}" title="移除条件">×</button>
  </div>`;
}

export class SoundFilters {
  constructor({ getTracks, getMeta, getPlaylist, onChange }) {
    this.getTracks = getTracks;
    this.getMeta = getMeta;
    this.getPlaylist = getPlaylist;
    this.onChange = onChange;
    this.entries = [];
    this.generation = 0;
  }

  get vector() { return this.entries.find(isVector); }
  get decisions() { return this.entries.filter(involvesDecision); }
  get size() { return this.entries.length; }
  get canCompare() { return this.getTracks().some(t => t.has_embedding); }

  reset() {
    this.generation++;
    this.entries = [];
    this.catalog = null;
    this.dialog?.close();
  }

  async _resolve(raw) {
    let rows;
    if (raw.type === "favorite") {
      rows = (await api("/api/user/favorites")).items.map(t => [t.id, 1]);
    } else if (raw.type === "cluster") {
      rows = this.getTracks().filter(t => t.c === Number(raw.cluster_id)).map(t => [t.id, 1]);
    } else {
      const params = new URLSearchParams({ kind: raw.type, key: raw.choice_id || raw.id });
      const result = await api(`/api/facets/values?${params}`, { timeout: 90000 });
      if (result.revision !== this.getMeta().revision) throw new Error("曲库已更新，请刷新后再筛选");
      rows = result.rows;
    }
    return condition({ ...raw, label: raw.label || raw.id }, rows);
  }

  async replace(conditions) {
    const request = ++this.generation;
    const resolved = await Promise.all(conditions.map(c => this._resolve(c)));
    if (request !== this.generation) return false;
    this.entries = resolved;
    return true;
  }

  async add(raw) {
    const request = ++this.generation;
    const c = await this._resolve(raw);
    if (request !== this.generation) return;
    this.entries = this.entries.filter(x => !(
      (isVector(c) && isVector(x)) || (x.type === c.type &&
        (x.id === c.id || c.type === "bpm" || (c.choice_id && c.choice_id === x.choice_id)))
    ));
    if (isVector(c)) this.entries.unshift(c);
    else this.entries.push(c);
    this.onChange();
  }

  reference(t) {
    return this.add({ type: "reference", id: String(t.id), label: t.title, track: t });
  }

  setEmbedding(result) {
    this.generation++;
    this.entries = this.entries.filter(c => c.type !== "embedding");
    if (result && result.mode !== "local") {
      const label = { text: "文字匹配", image: "图片匹配", multimodal: "图文匹配" }[result.mode];
      this.entries.unshift(condition({ type: "embedding", id: "embedding", label },
        result.items.map(t => [t.id, t.similarity, null])));
    }
  }

  filter(tracks, sort = "default") {
    if (!this.size) return tracks;
    const matches = tracks.filter(t => this.entries.every(c => accepts(c, t.id)));
    const vector = this.vector;
    const decisions = this.decisions;
    if (vector && sort === "default") {
      matches.sort((a, b) => metric(vector, b.id)[1] - metric(vector, a.id)[1]);
    } else if (decisions.length && (sort === "default" || sort === "confidence")) {
      // Rank by the least certain required decision. This is not a joint probability.
      const scores = new Map(matches.map(t => [t.id, Math.min(...decisions.map(c => metric(c, t.id)[2] ?? -1))]));
      matches.sort((a, b) => scores.get(b.id) - scores.get(a.id));
    }
    return matches;
  }

  summary(t) {
    return this.entries.map(c => {
      const row = c.data.get(t.id);
      if (!row) return "";
      const name = isVector(c) ? "相似度" : (c.negate ? "排除 " : "") + c.label;
      const value = valueLabel(c, row);
      return `<span title="${esc(evidenceText(c, row))}">${esc(name)} ${esc(value)}${involvesDecision(c) ? ` 置信度 ${percent(row[2])}` : ""}</span>`;
    }).join("");
  }

  mount(root) {
    const tracks = this.getTracks();
    root.innerHTML = `<div class="sf-tools">
      <button type="button" class="btn sm" data-reference ${this.canCompare ? "" : "disabled"}>${this.vector ? "更换参考曲" : "以歌找歌"} · Embedding</button>
      <button type="button" class="btn sm" data-condition>＋ 添加条件 · Decision</button>
      ${this.size ? '<button type="button" class="btn ghost sm" data-reset>重置听感</button>' : ""}
      <small role="status"></small>
    </div>${this.entries.map((c,i) => editor(c,i,tracks)).join("")}`;
    root.querySelector("[data-reference]").onclick = () => this.pick(true);
    root.querySelector("[data-condition]").onclick = () => this.pick(false);
    root.querySelector("[data-reset]")?.addEventListener("click", () => { this.reset(); this.onChange(); });
    root.querySelectorAll("[data-rule]").forEach((el,i) => {
      const c = this.entries[i];
      el.querySelector("[data-remove]").onclick = () => { this.entries.splice(i,1); this.onChange(); };
      el.querySelector("[data-invert]")?.addEventListener("click", () => {
        c.negate = !c.negate;
        c.cutoff = .5;
        this.onChange();
      });
      for (const input of el.querySelectorAll("[data-bound]")) input.onchange = () => {
        const value = input.valueAsNumber;
        const field = input.dataset.bound;
        if (!input.checkValidity() || !Number.isFinite(value) || (field === "min" ? value > c.max : value < c.min)) {
          input.value = c[field];
          return toast("请检查上下限");
        }
        c[field] = value;
        this.onChange();
      };
      const range = el.querySelector("[data-metric]");
      if (range) {
        range.oninput = () => {
          c[range.dataset.metric] = isVector(c) && range.value === range.min ? null : range.valueAsNumber;
          el.querySelector("output").textContent = thresholdText(c);
          range.parentElement.style.setProperty("--cut", 100 * (range.valueAsNumber - Number(range.min)) / (range.max - range.min) + "%");
          this.onChange(true);
        };
      }
    });
  }

  async pick(reference) {
    const dialog = this.dialog = document.createElement("dialog");
    dialog.className = "sf-dialog";
    const label = reference ? "选择参考曲目" : "添加筛选条件";
    dialog.setAttribute("aria-label", label);
    dialog.innerHTML = `<header><strong>${label}</strong><button type="button" class="sf-remove" aria-label="关闭">×</button></header>
      <input type="search" autocomplete="off" aria-label="搜索" autofocus placeholder="${reference ? "输入歌名、艺人或专辑" : "搜索标签、量表、语言或速度"}">
      <div class="sf-list">正在读取曲库…</div><small role="status"></small>`;
    document.body.appendChild(dialog);
    dialog.onclose = () => dialog.remove();
    dialog.querySelector("button").onclick = () => dialog.close();
    dialog.showModal();
    const input = dialog.querySelector("input"), list = dialog.querySelector(".sf-list");
    const status = dialog.querySelector("[role=status]");
    let options;
    try {
      if (reference) {
        options = this.getTracks().filter(t => t.has_embedding);
        options.sort((a,b) => Number(b.id === player.current?.id) - Number(a.id === player.current?.id));
      } else {
        const id = this.getPlaylist()?.id;
        const data = await api("/api/facets/catalog" + (id ? "?playlist_id=" + id : ""));
        options = data.items.sort((a,b) => a.category.localeCompare(b.category, "zh-CN") || b.count - a.count);
      }
    } catch (err) {
      list.textContent = err.message;
      return;
    }
    const draw = () => {
      const filtered = options.filter(t => matchesText(reference ? `${t.title} ${t.artist} ${t.album}` :
        `${t.label} ${t.category} ${t.en || ""} ${t.id}`, input.value));
      list.innerHTML = filtered.map((t,i) => `<button type="button" data-idx="${i}">
        ${reference ? `<img src="${esc(t.cover_url)}" loading="lazy" width="32" height="32" alt="">` : ""}
        <span>${esc(reference ? t.title : t.label)}<small>${esc(reference ? t.artist : t.category + (t.en ? " · " + t.en : ""))}</small></span>
        <small>${reference ? fmtTime(t.duration_sec) : t.count + " 首"}</small></button>`).join("") ||
        (options.length ? "没有匹配项" : "当前范围没有可用的分析数据");
      list.scrollTop = 0;
      list.onclick = async event => {
        const button = event.target.closest("[data-idx]");
        if (!button || input.disabled) return;
        input.disabled = true;
        const t = filtered[Number(button.dataset.idx)];
        status.textContent = "正在读取本地数据…";
        try {
          await (reference ? this.reference(t) : this.add(t));
          dialog.close();
        } catch (err) { input.disabled = false; status.textContent = err.message; }
      };
    };
    input.oninput = draw;
    input.onkeydown = e => {
      if (e.isComposing) return;
      if (e.key === "Enter") list.querySelector("button")?.click();
      if (e.key === "ArrowDown") list.querySelector("button")?.focus();
    };
    list.onkeydown = e => {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        (e.key === "ArrowDown" ? e.target.nextElementSibling : e.target.previousElementSibling || input)?.focus();
      }
    };
    draw();
  }
}
