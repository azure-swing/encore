import { favoriteIds, refreshFavorites } from "./favorites.js";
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

const CATALOG_TYPES = new Set(["tag", "score", "choice", "bpm", "cluster"]);
const CHOICE_ORDER = ["声音家族", "演唱语言", "年代听感", "声场形态", "节拍律动", "主导调性", "速度"];
const SCORE_ORDER = ["情绪轴", "基础声学", "场景"];
const TAG_ORDER = ["主要流派", "氛围", "唱法质感", "乐器音色", "制作结构", "流行摇滚", "电子", "爵士放克", "古典实验", "民谣乡村", "金属硬核", "世界律动"];
const ORDER_BY_SECTION = { choice: CHOICE_ORDER, score: SCORE_ORDER, tag: TAG_ORDER };
const sectionOf = item => (item.type === "choice" || item.type === "bpm" || item.type === "cluster") ? "choice" : item.type;
const slotKeyOf = item => item.type === "bpm" ? "bpm" : item.type === "cluster" ? "cluster" : item.type === "choice" ? `choice:${item.choice_id}` : `${item.type}:${item.id}`;
const groupKeyOf = item => `${sectionOf(item)}::${item.category}`;
const ruleHintOf = type => ({
  choice: "单选",
  cluster: "单选",
  bpm: "应用后调区间",
  score: "3–5 分",
  tag: "≥ 50%",
}[type] || "");
const sortCategories = (sectionKey, a, b) => {
  const order = ORDER_BY_SECTION[sectionKey] || [];
  const ia = order.indexOf(a), ib = order.indexOf(b);
  if (ia !== -1 && ib !== -1) return ia - ib;
  if (ia !== -1) return -1;
  if (ib !== -1) return 1;
  return a.localeCompare(b, "zh-CN");
};
const groupCatalogue = items => {
  const map = new Map();
  for (const item of items) {
    const sec = sectionOf(item);
    const key = groupKeyOf(item);
    if (!map.has(key)) map.set(key, { key, section: sec, category: item.category, type: item.type, items: [] });
    map.get(key).items.push(item);
  }
  const groups = [...map.values()];
  groups.forEach(g => g.items.sort((a, b) => b.count - a.count || a.label.localeCompare(b.label, "zh-CN")));
  const secRank = k => (k === "choice" ? 0 : k === "score" ? 1 : 2);
  groups.sort((a, b) => secRank(a.section) - secRank(b.section) || sortCategories(a.section, a.category, b.category));
  return groups;
};
const entryCustomSummary = entry => {
  if (!entry) return "";
  const parts = [];
  if (entry.type === "tag" && entry.negate) parts.push("排除");
  if (entry.type === "tag" && entry.cutoff !== .5) parts.push(`${entry.negate ? "<" : "≥"} ${Math.round(entry.cutoff * 100)}%`);
  if (entry.type === "score" && (entry.min !== 3 || entry.max !== 5)) parts.push(`${entry.min}–${entry.max} 分`);
  if (entry.type === "bpm" && (entry.min !== 0 || entry.max !== 999)) parts.push(`${entry.min}–${entry.max} BPM`);
  if (entry.confidence > 0) parts.push(`置信度 ≥ ${entry.confidence}%`);
  return parts.join(" · ");
};

function metric(c, id) {
  return c.data.get(id);
}

function accepts(c, id) {
  if (c.type === "favorite") return favoriteIds.has(id);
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
    c.min = raw.min ?? (c.type === "score" && raw.max == null ? 3 : 0);
    c.max = raw.max ?? (c.type === "bpm" ? 999 : 5);
  }
  return c;
}

export function conditionLabel(c) {
  if (c.type === "bpm") {
    if (c.min === 0 && c.max === 999) return "已知速度";
    return (c.min === 0 ? `≤ ${c.max}` : c.max === 999 ? `≥ ${c.min}` : `${c.min}–${c.max}`) + " BPM";
  }
  const prefix = c.type === "reference" ? "参考：" : c.type === "cluster" ? "家族：" : "";
  const label = prefix + c.label;
  if (isVector(c)) return label + (c.threshold == null ? "" : " ≥ " + decimal(c.threshold));
  const confidence = c.confidence ? ` · 置信度 ≥ ${c.confidence}%` : "";
  if (c.type === "tag") {
    const cut = c.cutoff === .5 ? "" : ` 成立概率 ${c.negate ? "<" : "≥"} ${percent(c.cutoff)}`;
    return (c.negate && !cut ? "排除 " : "") + label + cut + confidence;
  }
  const range = c.type === "score" ? ` ${c.min}–${c.max} 分` : "";
  return label + range + confidence;
}

function valueLabel(c, row) {
  if (c.type === "tag") return `符合度 ${percent(c.negate ? 1 - row[1] : row[1])}`;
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
function distribution(c, tracks) {
  const vector = isVector(c);
  const rule = { ...c, confidence: 0 };
  const values = [];
  let low = 1, high = -1;
  for (const t of tracks) {
    const row = metric(c, t.id);
    if (!row || (!vector && !accepts(rule, t.id))) continue;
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
  return { min, max, bars: bins.map(n => `<i style="height:${n ? Math.max(9, Math.sqrt(n / peak) * 100) : 0}%"></i>`).join("") };
}

function slider(c, tracks) {
  const vector = isVector(c);
  const { min, max, bars } = distribution(c, tracks);
  const label = vector ? "相似度" : "置信度";
  const selection = vector ? c.threshold ?? min : c.confidence / 100;
  const tip = vector ? "Embedding 余弦相似度，越接近 1 越相似。分布来自当前范围内的实际曲目。" :
    "Decision 对这项判断的把握程度。提高门槛会去除低置信度和缺少置信度的曲目。";
  return `<label class="sf-slider" title="${tip}">
    <span>${label}</span>
    <span class="sf-plot" style="--cut:${100 * (selection - min) / (max - min)}%">
      <span class="sf-bins" aria-hidden="true">${bars}</span>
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
  const input = (field, name) => `<input type="number" class="mono" data-bound="${field}" value="${esc(c[field])}"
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
    ${vector ? slider(c, tracks) : c.hasConfidence ? `<details class="sf-advanced" ${c.confidence ? "open" : ""}>
      <summary>高级筛选</summary>${slider(c, tracks)}
    </details>` : ""}
    <button class="sf-remove" type="button" data-remove aria-label="移除${esc(c.label)}" title="移除条件">×</button>
  </div>`;
}

export class SoundFilters {
  constructor({ getTracks, getMeta, getPlaylist, getResultIds, onChange }) {
    this.getTracks = getTracks;
    this.getMeta = getMeta;
    this.getPlaylist = getPlaylist;
    this.getResultIds = getResultIds;
    this.onChange = onChange;
    this.generation = 0;
    this.reset();
  }

  get vector() { return this.entries.find(isVector); }
  get ranked() { return this.entries.filter(c => c.type === "score" || c.type === "tag"); }
  get size() { return this.entries.length; }
  get canCompare() { return this.getTracks().some(t => t.has_embedding); }

  reset() {
    this.generation++;
    this.entries = [];
    this.tagScroll = 0;
    this.catalog = null;
    this.browseOptions = [];
    this.category = "";
    this.tagQuery = "";
    this.collapsed = false;
    this.pickerHideZero = this.pickerHideZero ?? true;
    this.browseHideZero = this.browseHideZero ?? true;
    this.dialog?.close();
  }

  clearRules() {
    this.generation++;
    this.entries = [];
    this.onChange();
  }

  async _resolve(raw) {
    let rows;
    if (raw.type === "favorite") {
      await refreshFavorites();
      rows = [];
    } else if (raw.type === "cluster") {
      // Cluster membership is a property of each row. It must follow scope changes.
      rows = [];
    } else {
      const params = new URLSearchParams({ kind: raw.type, key: raw.choice_id || raw.id });
      const result = await api(`/api/facets/values?${params}`, { timeout: 90000 });
      if (result.revision !== this.getMeta().revision) throw new Error("曲库已更新，请刷新后再筛选");
      rows = result.rows;
    }
    return condition({ ...raw, label: raw.type === "bpm" ? "速度" : raw.label || raw.id }, rows);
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
        (x.id === c.id || c.type === "bpm" || c.type === "cluster" || (c.choice_id && c.choice_id === x.choice_id)))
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
    const matches = tracks.filter(t => this.entries.every(c =>
      c.type === "cluster" ? (t.has_tags || t.has_embedding) && t.c === Number(c.cluster_id) : accepts(c, t.id)));
    const vector = this.vector;
    const ranked = this.ranked;
    if (vector && sort === "default") {
      matches.sort((a, b) => metric(vector, b.id)[1] - metric(vector, a.id)[1]);
    } else if (ranked.length && (sort === "default" || sort === "match")) {
      // Equal weights on a common 0–1 scale. Confidence only filters candidates.
      const scores = new Map(matches.map(t => [t.id, ranked.reduce((sum, c) => {
        const value = metric(c, t.id)[1];
        return sum + (c.type === "score" ? value / 5 : c.negate ? 1 - value : value);
      }, 0) / ranked.length]));
      matches.sort((a, b) => scores.get(b.id) - scores.get(a.id));
    }
    return matches;
  }

  summary(t) {
    return this.entries.map(c => {
      if (c.type === "cluster" || c.type === "favorite") return `<span title="${esc(c.label)}">${esc(c.label)}</span>`;
      const row = c.data.get(t.id);
      if (!row) return "";
      const name = isVector(c) ? "相似度" : (c.negate ? "排除 " : "") + c.label;
      const value = valueLabel(c, row);
      return `<span title="${esc(evidenceText(c, row))}">${esc(name)} ${esc(value)}${c.confidence ? ` 置信度 ${percent(row[2])}` : ""}</span>`;
    }).join("");
  }

  requestScope() {
    const scope = { playlist_id: this.getPlaylist()?.id ?? null };
    const ids = this.getResultIds?.();
    if (ids) {
      const meta = this.getMeta();
      if (!meta.result_scope) throw new Error("请重新启动 Encore 并刷新页面，以便只在当前结果里找歌");
      scope.track_ids = ids;
      scope.revision = meta.revision;
    }
    return scope;
  }

  async catalogue() {
    const playlist = this.getPlaylist();
    if (!this.catalog || playlist !== this.catalogPlaylist) {
      this.catalogPlaylist = playlist;
      const scope = this.requestScope();
      const request = scope.track_ids
        ? api("/api/facets/catalog", { method: "POST", body: JSON.stringify(scope) })
        : api("/api/facets/catalog" + (playlist ? "?playlist_id=" + playlist.id : ""));
      const pending = request.then(data => {
        if (data.revision !== this.getMeta().revision) throw new Error("曲库已更新，请刷新后再筛选");
        return data.items.sort((a,b) => a.category.localeCompare(b.category, "zh-CN") || b.count - a.count);
      });
      this.catalog = pending;
      pending.catch(() => { if (this.catalog === pending) this.catalog = null; });
    }
    return this.catalog;
  }

  syncTags(root) {
    const chosen = new Set(this.entries.map(c => `${c.type}:${c.id}`));
    for (const button of root.querySelectorAll("[data-tag]")) {
      const t = this.browseOptions[button.dataset.tag];
      const selected = String(chosen.has(`${t.type}:${t.id}`));
      if (button.getAttribute("aria-pressed") !== selected) button.setAttribute("aria-pressed", selected);
    }
  }

  async browseTags(root, onEmpty) {
    root.innerHTML = '<small role="status">正在读取标签…</small> <button class="btn sm" hidden>重试</button>';
    const status = root.querySelector("[role=status]");
    try {
      const options = await this.catalogue();
      if (!root.isConnected) return;
      this.browseOptions = options;
      if (!options.length) {
        status.textContent = "当前范围还没有标签或速度数据，可以直接搜索歌名、艺人或专辑。";
        onEmpty?.();
        return;
      }
      const categories = [...new Set(options.map(t => t.category))];
      root.innerHTML = `<div class="tag-nav">
        <select class="lib-select" aria-label="标签分类"><option value="">全部分类</option>
          ${categories.map(name => `<option>${esc(name)}</option>`).join("")}</select>
        <input type="search" aria-label="过滤标签" placeholder="过滤下方标签或分类…" value="${esc(this.tagQuery)}">
        <div class="tag-nav-meta">
          <small role="status"></small>
          <button type="button" class="tag-zero-toggle" data-toggle-zero hidden></button>
        </div>
      </div><div class="tag-groups"></div>`;
      const select = root.querySelector("select"), input = root.querySelector("input");
      const groups = root.querySelector(".tag-groups"), info = root.querySelector("small");
      const zeroBtn = root.querySelector("[data-toggle-zero]");
      select.value = this.category || "";
      const draw = () => {
        this.category = select.value;
        this.tagQuery = input.value;
        const matched = [];
        options.forEach((t, i) => {
          if (this.category && this.category !== t.category) return;
          if (!matchesText(`${t.label} ${t.category} ${t.en || ""} ${t.id}`, this.tagQuery)) return;
          const active = this.entries.some(c => c.type === t.type && c.id === t.id);
          matched.push({ t, i, active });
        });
        const nonZero = matched.filter(x => x.t.count > 0 || x.active);
        const zeroCount = matched.length - nonZero.length;
        const fallbackZero = this.browseHideZero && nonZero.length === 0 && zeroCount > 0;
        const visible = (!this.browseHideZero || fallbackZero) ? matched : nonZero;

        const sections = new Map();
        for (const { t, i, active } of visible) {
          if (!sections.has(t.category)) sections.set(t.category, []);
          const zeroCls = t.count === 0 ? ' class="is-zero"' : "";
          sections.get(t.category).push(`<button type="button"${zeroCls} data-tag="${i}" aria-pressed="${active}" title="${esc(t.en || t.label)}">${esc(t.label)} <span>${t.count}</span></button>`);
        }
        info.textContent = fallbackZero
          ? `${visible.length} 项 · 当前范围均为 0 首`
          : `${visible.length} 项 · 数字为默认匹配曲目数`;
        if (zeroCount > 0 && !fallbackZero) {
          zeroBtn.hidden = false;
          zeroBtn.textContent = this.browseHideZero ? `显示 0 首项 (+${zeroCount})` : "隐藏 0 首项";
        } else {
          zeroBtn.hidden = true;
        }
        groups.innerHTML = [...sections].map(([name,buttons]) =>
          `<section><h3>${esc(name)}</h3><div>${buttons.join("")}</div></section>`).join("") ||
          "没有符合的标签，试试全部分类或清空关键词。";
        groups.scrollTop = 0;
      };
      input.oninput = e => { if (!e.isComposing) draw(); };
      input.oncompositionend = () => { if (input.value !== this.tagQuery) draw(); };
      select.onchange = draw;
      zeroBtn.onclick = () => { this.browseHideZero = !this.browseHideZero; draw(); };
      groups.onscroll = () => { if (groups.isConnected) this.tagScroll = groups.scrollTop; };
      groups.onclick = async event => {
        const button = event.target.closest("[data-tag]");
        if (!button || groups.hasAttribute("aria-busy")) return;
        const t = options[button.dataset.tag];
        if (button.getAttribute("aria-pressed") === "true") {
          this.entries = this.entries.filter(c => c.type !== t.type || c.id !== t.id);
          this.onChange();
          return;
        }
        groups.setAttribute("aria-busy", "true");
        button.setAttribute("aria-busy", "true");
        try { await this.add(t); }
        catch (err) { toast(err.message); }
        finally {
          groups.removeAttribute("aria-busy");
          button.removeAttribute("aria-busy");
        }
      };
      draw();
      groups.scrollTop = this.tagScroll || 0;
    } catch (err) {
      status.textContent = err.message;
      root.querySelector("button").hidden = false;
      root.querySelector("button").onclick = () => this.browseTags(root, onEmpty);
    }
  }

  mountRules(root) {
    const tracks = this.getTracks();
    root.innerHTML = this.entries.map((c, i) => editor(c, i, tracks)).join("");
    root.querySelectorAll("[data-rule]").forEach((el,i) => {
      const c = this.entries[i];
      el.querySelector("[data-remove]").onclick = () => { this.entries.splice(i,1); this.onChange(); };
      const update = () => {
        const histogram = el.querySelector(".sf-bins");
        if (histogram) histogram.innerHTML = distribution(c, tracks).bars;
        this.onChange(true);
      };
      el.querySelector("[data-invert]")?.addEventListener("click", e => {
        c.negate = !c.negate;
        c.cutoff = .5;
        e.currentTarget.setAttribute("aria-pressed", String(c.negate));
        e.currentTarget.textContent = c.negate ? "排除 ⇄" : "包含 ⇄";
        el.querySelector(".sf-polarity small")?.remove();
        update();
      });
      for (const input of el.querySelectorAll("[data-bound]")) input.onchange = () => {
        const value = input.valueAsNumber;
        const field = input.dataset.bound;
        if (!input.checkValidity() || !Number.isFinite(value) || (field === "min" ? value > c.max : value < c.min)) {
          input.value = c[field];
          return toast("请检查上下限");
        }
        c[field] = value;
        update();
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
    if (!reference) return this.pickConditions();
    const dialog = this.dialog = document.createElement("dialog");
    dialog.className = "sf-dialog";
    const label = "选择参考曲目";
    dialog.setAttribute("aria-label", label);
    dialog.innerHTML = `<header><strong>${label}</strong><button type="button" class="sf-remove" aria-label="关闭">×</button></header>
      <input type="search" autocomplete="off" aria-label="搜索" autofocus placeholder="输入歌名、艺人或专辑">
      <div class="sf-list">正在读取曲库…</div><small role="status"></small>`;
    document.body.appendChild(dialog);
    dialog.onclose = () => dialog.remove();
    dialog.querySelector("button").onclick = () => dialog.close();
    dialog.showModal();
    const input = dialog.querySelector("input"), list = dialog.querySelector(".sf-list");
    const status = dialog.querySelector("[role=status]");
    let options;
    try {
      options = this.getTracks().filter(t => t.has_embedding);
      options.sort((a,b) => Number(b.id === player.current?.id) - Number(a.id === player.current?.id));
    } catch (err) {
      list.textContent = err.message;
      return;
    }
    const draw = () => {
      const filtered = options.filter(t => matchesText(`${t.title} ${t.artist} ${t.album}`, input.value));
      list.innerHTML = filtered.map((t,i) => `<button type="button" data-idx="${i}">
        <img src="${esc(t.cover_url)}" loading="lazy" width="32" height="32" alt="">
        <span>${esc(t.title)}<small>${esc(t.artist)}</small></span>
        <small>${fmtTime(t.duration_sec)}</small></button>`).join("") ||
        (options.length ? "没有匹配项" : "当前范围没有可用的分析数据");
      list.scrollTop = 0;
      list.onclick = async event => {
        const button = event.target.closest("[data-idx]");
        if (!button || input.disabled) return;
        input.disabled = true;
        const t = filtered[Number(button.dataset.idx)];
        status.textContent = "正在读取本地数据…";
        try {
          await this.reference(t);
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

  async pickConditions() {
    this.dialog?.close();
    const scopeName = this.getPlaylist?.() ? "当前歌单" : "当前曲库";
    const dialog = this.dialog = document.createElement("dialog");
    dialog.className = "sf-dialog sf-picker";
    dialog.setAttribute("aria-label", "添加筛选条件");

    const keptOthers = this.entries.filter(e => !CATALOG_TYPES.has(e.type));
    const initialList = this.entries.filter(e => CATALOG_TYPES.has(e.type));
    const makeInitialDraft = () => new Map(initialList.map(e => [slotKeyOf(e), { kind: "existing", entry: e }]));
    let draft = makeInitialDraft();

    let activeScope = "featured"; // featured | choice | score | `tag::${category}`
    let searchQuery = "";
    let showZero = !(this.pickerHideZero ?? true);
    let options = [];
    let allGroups = [];
    let maxScoreCount = 1;
    let busy = false;
    let optionByKey = new Map();

    dialog.innerHTML = `
      <header class="sfp-head">
        <div class="sfp-title-row">
          <div class="sfp-title">
            <strong>添加筛选条件</strong>
            <small class="sfp-meta" data-meta>读取中…</small>
          </div>
          <button type="button" class="sf-remove" data-close aria-label="关闭">×</button>
        </div>
        <div class="sfp-search-wrap">
          <svg viewBox="0 0 20 20" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><circle cx="9" cy="9" r="5.5"/><path d="m13.5 13.5 3.5 3.5"/></svg>
          <input type="search" autocomplete="off" data-search aria-label="搜索条件" placeholder="搜索标签、评分、属性或英文名">
          <button type="button" class="sfp-search-clear" data-search-clear hidden aria-label="清空搜索">×</button>
        </div>
      </header>
      <div class="sfp-body" data-body>
        <nav class="sfp-rail" data-rail aria-label="条件分类"></nav>
        <div class="sfp-main" data-main>
          <p class="sfp-state" role="status">正在读取可用条件…</p>
        </div>
      </div>
      <div class="sfp-dock">
        <div class="sfp-picked" data-picked hidden aria-label="已选条件"></div>
        <footer class="sfp-foot">
          <div class="sfp-foot-left">
            <span class="sfp-status" data-status role="status"></span>
            <button type="button" class="sfp-link" data-revert hidden>还原</button>
            <button type="button" class="sfp-link" data-clear hidden>清空</button>
          </div>
          <div class="sfp-foot-right">
            <button type="button" class="btn ghost sm" data-cancel>取消</button>
            <button type="button" class="btn sm sfp-apply" data-apply>应用</button>
          </div>
        </footer>
      </div>
    `;

    document.body.appendChild(dialog);
    let pointerDownOnBackdrop = false;
    dialog.addEventListener("cancel", e => { if (busy) e.preventDefault(); });
    dialog.addEventListener("pointerdown", e => { pointerDownOnBackdrop = e.target === dialog; });
    dialog.addEventListener("click", e => {
      if (pointerDownOnBackdrop && e.target === dialog && !busy) dialog.close();
      pointerDownOnBackdrop = false;
    });
    dialog.onclose = () => {
      if (this.dialog === dialog) this.dialog = null;
      dialog.remove();
    };
    dialog.showModal();

    const metaEl = dialog.querySelector("[data-meta]");
    const searchInput = dialog.querySelector("[data-search]");
    const searchClearBtn = dialog.querySelector("[data-search-clear]");
    const bodyEl = dialog.querySelector("[data-body]");
    const pickedBar = dialog.querySelector("[data-picked]");
    const rail = dialog.querySelector("[data-rail]");
    const main = dialog.querySelector("[data-main]");
    const statusEl = dialog.querySelector("[data-status]");
    const revertBtn = dialog.querySelector("[data-revert]");
    const clearBtn = dialog.querySelector("[data-clear]");
    const applyBtn = dialog.querySelector("[data-apply]");
    const cancelBtn = dialog.querySelector("[data-cancel]");
    const closeBtn = dialog.querySelector("[data-close]");

    const itemIdOfDraft = slot => {
      const val = draft.get(slot);
      if (!val) return null;
      return val.kind === "existing" ? val.entry.id : val.raw.id;
    };
    const isSelectedItem = item => itemIdOfDraft(slotKeyOf(item)) === item.id;

    const getDiff = () => {
      let added = 0, removed = 0;
      const initMap = new Map(initialList.map(e => [slotKeyOf(e), e.id]));
      for (const [slot, val] of draft) {
        const curId = val.kind === "existing" ? val.entry.id : val.raw.id;
        if (initMap.get(slot) !== curId) added++;
      }
      for (const [slot, oldId] of initMap) {
        if (itemIdOfDraft(slot) !== oldId) removed++;
      }
      return { added, removed, changed: added > 0 || removed > 0 };
    };

    const selectedCountForScope = scope => {
      let n = 0;
      for (const val of draft.values()) {
        const item = val.kind === "existing"
          ? (optionByKey.get(`${val.entry.type}:${val.entry.id}`) || val.entry)
          : val.raw;
        const sec = sectionOf(item);
        if (scope === "choice" && sec === "choice") n++;
        else if (scope === "score" && sec === "score") n++;
        else if (scope === groupKeyOf(item)) n++;
      }
      return n;
    };

    const renderPickedBar = () => {
      if (!draft.size) {
        pickedBar.hidden = true;
        pickedBar.innerHTML = "";
        return;
      }
      pickedBar.hidden = false;
      pickedBar.innerHTML = `<span class="sfp-picked-label">已选</span>` + [...draft.entries()].map(([slot, val]) => {
        const item = val.kind === "existing"
          ? (optionByKey.get(`${val.entry.type}:${val.entry.id}`) || {
            type: val.entry.type, id: val.entry.id, label: val.entry.label, category: val.entry.category || "",
          })
          : val.raw;
        const customNote = val.kind === "existing" ? entryCustomSummary(val.entry) : "";
        const prefix = val.kind === "existing" && val.entry.type === "tag" && val.entry.negate ? "排除 " : "";
        const tip = [item.category, customNote ? `保留：${customNote}` : ruleHintOf(item.type)].filter(Boolean).join(" · ");
        return `<button type="button" class="sfp-chip${prefix ? " is-neg" : ""}" data-unselect="${esc(slot)}" title="${esc(tip)}" aria-label="移除 ${esc(item.label)}">
          <span>${esc(prefix + item.label)}</span>${customNote && !prefix ? `<em class="sfp-chip-note">${esc(customNote)}</em>` : ""}<i aria-hidden="true">×</i>
        </button>`;
      }).join("");
    };

    const updateFooter = () => {
      const { added, removed, changed } = getDiff();
      const count = draft.size;
      const parts = [count ? `已选 ${count} 项` : "点选条件后应用"];
      if (changed) {
        const diffBits = [];
        if (added) diffBits.push(`+${added}`);
        if (removed) diffBits.push(`-${removed}`);
        parts.push(diffBits.join(" / "));
      }
      statusEl.textContent = parts.join(" · ");
      revertBtn.hidden = !changed || busy;
      clearBtn.hidden = count === 0 || busy;
      applyBtn.textContent = count > 0 ? `应用 (${count})` : "应用";
      applyBtn.disabled = busy;
      cancelBtn.disabled = busy;
      closeBtn.disabled = busy;
      searchInput.disabled = busy;
    };

    const renderOptionItem = item => {
      const selected = isSelectedItem(item);
      const slot = slotKeyOf(item);
      const draftVal = draft.get(slot);
      const customNote = selected && draftVal?.kind === "existing" ? entryCustomSummary(draftVal.entry) : "";
      const zeroClass = item.count === 0 && !selected ? " is-zero" : "";
      const tipParts = [item.en || "", ruleHintOf(item.type)].filter(Boolean);
      if (customNote) tipParts.push(`当前设置：${customNote}`);
      if (item.type === "score" || item.type === "bpm") {
        const sub = item.type === "bpm" ? "可在筛选条调区间" : (customNote || item.en || "");
        const barPct = item.type === "score" && maxScoreCount > 0 ? Math.round((item.count / maxScoreCount) * 100) : 0;
        return `<button type="button" class="sfp-row${item.type === "bpm" ? " is-wide" : ""}${zeroClass}" style="--bar:${barPct}%" data-opt="${esc(item.id)}" data-type="${item.type}" aria-pressed="${selected}" title="${esc(tipParts.join(" · "))}">
          <span class="sfp-row-name">${selected ? '<i class="sfp-check" aria-hidden="true">✓</i>' : ""}<strong>${esc(item.label)}</strong>${sub ? `<small>${esc(sub)}</small>` : ""}</span>
          <span class="sfp-count mono">${item.count}</span>
        </button>`;
      }
      return `<button type="button" class="sfp-pill${zeroClass}" data-opt="${esc(item.id)}" data-type="${item.type}" aria-pressed="${selected}" title="${esc(tipParts.join(" · "))}">
        ${selected ? '<i class="sfp-check" aria-hidden="true">✓</i>' : item.color ? `<i class="sfp-dot" style="background:${esc(item.color)}" aria-hidden="true"></i>` : ""}<span>${esc(item.label)}</span><small class="mono">${item.count}</small>
      </button>`;
    };

    const buildFeaturedSections = () => {
      const sections = [];
      const nonZero = list => list.filter(i => i.count > 0 || isSelectedItem(i));
      const choiceGroups = allGroups.filter(g => g.section === "choice" && g.type === "choice");
      const langGroup = choiceGroups.find(g => g.category === "演唱语言") || choiceGroups[0];
      if (langGroup) {
        const items = nonZero(langGroup.items).slice(0, 8);
        if (items.length) sections.push({ title: langGroup.category, hint: "单选", type: "choice", items });
      }
      const eraGroup = choiceGroups.find(g => g.category === "年代听感");
      if (eraGroup) {
        const items = nonZero(eraGroup.items).slice(0, 8);
        if (items.length) sections.push({ title: eraGroup.category, hint: "单选", type: "choice", items });
      }
      const scoreItems = nonZero(allGroups.filter(g => g.section === "score").flatMap(g => g.items))
        .sort((a, b) => b.count - a.count)
        .slice(0, 6);
      if (scoreItems.length) sections.push({ title: "常用评分", hint: "3–5 分", type: "score", items: scoreItems });

      const tagItems = nonZero(allGroups.filter(g => g.section === "tag").flatMap(g => g.items))
        .sort((a, b) => b.count - a.count)
        .slice(0, 14);
      if (tagItems.length) sections.push({ title: "高频标签", hint: "≥ 50%", type: "tag", items: tagItems });

      const bpmItem = options.find(i => i.type === "bpm" && (i.count > 0 || isSelectedItem(i)));
      if (bpmItem) sections.push({ title: "速度", hint: "应用后调区间", type: "bpm", items: [bpmItem] });
      return sections;
    };

    const renderRail = () => {
      const hasChoice = allGroups.some(g => g.section === "choice");
      const hasScore = allGroups.some(g => g.section === "score");
      const tagGroups = allGroups.filter(g => g.section === "tag");
      const badge = scope => {
        const n = selectedCountForScope(scope);
        return n > 0 ? `<em class="sfp-rail-badge mono">${n}</em>` : "";
      };

      rail.innerHTML = `
        <div class="sfp-rail-sec">
          <button type="button" class="sfp-rail-btn" data-scope="featured" aria-pressed="${activeScope === "featured"}">
            <span>常用</span>
          </button>
          ${hasChoice ? `<button type="button" class="sfp-rail-btn" data-scope="choice" aria-pressed="${activeScope === "choice"}">
            <span>基础属性</span>${badge("choice")}
          </button>` : ""}
          ${hasScore ? `<button type="button" class="sfp-rail-btn" data-scope="score" aria-pressed="${activeScope === "score"}">
            <span>评分量表</span>${badge("score")}
          </button>` : ""}
        </div>
        ${tagGroups.length ? `<div class="sfp-rail-sec">
          <div class="sfp-rail-title">听感标签</div>
          ${tagGroups.map(g => {
            const active = activeScope === g.key;
            const hasActiveTracks = g.items.some(i => i.count > 0 || isSelectedItem(i));
            return `<button type="button" class="sfp-rail-btn${hasActiveTracks ? "" : " is-dim"}" data-scope="${esc(g.key)}" aria-pressed="${active}">
              <span>${esc(g.category)}</span>${badge(g.key)}
            </button>`;
          }).join("")}
        </div>` : ""}
      `;
    };

    const renderSectionsHtml = (sections, hiddenZeroCount, forceZeroNote = false) => {
      const html = sections.map(sec => {
        const isRow = sec.type === "score" || sec.type === "bpm";
        return `<section class="sfp-group">
          <div class="sfp-group-head">
            <h3>${esc(sec.title)}</h3>
            ${sec.hint ? `<span>${esc(sec.hint)}</span>` : ""}
          </div>
          <div class="${isRow ? "sfp-rows" : "sfp-pills"}">
            ${sec.items.map(item => renderOptionItem(item)).join("")}
          </div>
        </section>`;
      }).join("");
      let footNote = "";
      if (forceZeroNote) {
        footNote = `<p class="sfp-zero-bar">以下匹配项在${scopeName}为 0 首</p>`;
        return footNote + html;
      }
      if (hiddenZeroCount > 0) {
        footNote = `<div class="sfp-zero-bar">已隐藏 ${hiddenZeroCount} 项 0 首条件 · <button type="button" data-toggle-zero>显示全部</button></div>`;
      } else if (showZero && activeScope !== "featured") {
        const hasAnyZero = sections.some(s => s.items.some(i => i.count === 0));
        if (hasAnyZero) {
          footNote = `<div class="sfp-zero-bar">已包含 0 首条件 · <button type="button" data-toggle-zero>隐藏 0 首</button></div>`;
        }
      }
      return html + footNote;
    };

    const renderContent = (resetScroll = false) => {
      const q = searchQuery.trim();
      const searching = q.length > 0;
      searchClearBtn.hidden = !searching;
      bodyEl.classList.toggle("is-searching", searching);

      if (!options.length) {
        metaEl.textContent = "无可用数据";
        rail.innerHTML = "";
        main.innerHTML = `<div class="sfp-empty"><strong>没有可用的筛选条件</strong><p>当前范围还没有标签、评分或速度数据。</p></div>`;
        renderPickedBar();
        updateFooter();
        return;
      }

      if (searching) {
        const matched = allGroups
          .map(g => ({
            ...g,
            items: g.items.filter(i => matchesText(`${i.label} ${i.category} ${i.en || ""} ${i.id}`, q)),
          }))
          .filter(g => g.items.length > 0);
        const nonZeroSections = [];
        let hiddenZero = 0;
        for (const g of matched) {
          const kept = showZero ? g.items : g.items.filter(i => i.count > 0 || isSelectedItem(i));
          hiddenZero += g.items.length - kept.length;
          if (kept.length) nonZeroSections.push({ title: g.category, hint: ruleHintOf(g.type), type: g.type, items: kept });
        }
        const totalShown = nonZeroSections.reduce((s, g) => s + g.items.length, 0);
        if (totalShown > 0) {
          metaEl.textContent = `找到 ${totalShown} 项`;
          main.innerHTML = renderSectionsHtml(nonZeroSections, hiddenZero);
        } else if (matched.length > 0) {
          const zeroSections = matched.map(g => ({ title: g.category, hint: ruleHintOf(g.type), type: g.type, items: g.items }));
          const totalZero = zeroSections.reduce((s, g) => s + g.items.length, 0);
          metaEl.textContent = `找到 ${totalZero} 项（0 首）`;
          main.innerHTML = renderSectionsHtml(zeroSections, 0, true);
        } else {
          metaEl.textContent = "0 项匹配";
          main.innerHTML = `<div class="sfp-empty"><strong>没有匹配「${esc(q)}」的条件</strong><p>试试换个中文名、英文名或分类关键词。</p>
            <button type="button" class="btn sm" data-search-clear>清空搜索</button></div>`;
        }
      } else {
        const activeCount = options.filter(i => i.count > 0).length;
        metaEl.textContent = `${scopeName} ${activeCount} 项有匹配`;
        renderRail();

        if (activeScope === "featured") {
          const featured = buildFeaturedSections();
          main.innerHTML = featured.length
            ? renderSectionsHtml(featured, 0)
            : `<div class="sfp-empty"><strong>${scopeName}暂无常用条件</strong><p>可从左侧切换分类查看全部条件。</p></div>`;
        } else {
          const targetGroups = activeScope === "choice" || activeScope === "score"
            ? allGroups.filter(g => g.section === activeScope)
            : allGroups.filter(g => g.key === activeScope);
          let hiddenZero = 0;
          const sections = [];
          for (const g of targetGroups) {
            const kept = showZero ? g.items : g.items.filter(i => i.count > 0 || isSelectedItem(i));
            hiddenZero += g.items.length - kept.length;
            if (kept.length) sections.push({ title: g.category, hint: ruleHintOf(g.type), type: g.type, items: kept });
          }
          if (sections.length) {
            main.innerHTML = renderSectionsHtml(sections, hiddenZero);
          } else {
            main.innerHTML = `<div class="sfp-empty"><strong>当前分类下没有匹配的条件</strong><p>${scopeName}中有 ${hiddenZero} 项匹配为 0 首。</p>
              ${hiddenZero ? `<button type="button" class="btn sm" data-toggle-zero>显示全部 ${hiddenZero} 项</button>` : ""}
            </div>`;
          }
        }
      }

      if (resetScroll) main.scrollTop = 0;
      renderPickedBar();
      updateFooter();
    };

    const toggleItem = item => {
      if (busy || !item) return;
      const slot = slotKeyOf(item);
      if (itemIdOfDraft(slot) === item.id) {
        draft.delete(slot);
      } else {
        const orig = initialList.find(e => slotKeyOf(e) === slot && e.id === item.id);
        draft.set(slot, orig ? { kind: "existing", entry: orig } : { kind: "new", raw: item });
      }
      renderContent(false);
    };

    const loadCatalog = async () => {
      main.innerHTML = `<p class="sfp-state" role="status">正在读取可用条件…</p>`;
      try {
        const fetched = await this.catalogue();
        if (!dialog.isConnected) return;
        const clusters = this.getMeta()?.clusters || [];
        const scopeTracks = this.getTracks();
        const clusterCounts = new Map();
        for (const t of scopeTracks) {
          if (t.c != null && (t.has_tags || t.has_embedding)) clusterCounts.set(t.c, (clusterCounts.get(t.c) || 0) + 1);
        }
        const clusterItems = clusters.filter(c => clusterCounts.has(c.id)).map(c => ({
          type: "cluster",
          id: `cluster:${c.id}`,
          cluster_id: c.id,
          label: c.name,
          category: "声音家族",
          color: c.color,
          count: clusterCounts.get(c.id) || 0,
        }));
        options = [...fetched, ...clusterItems];
        optionByKey = new Map(options.map(item => [`${item.type}:${item.id}`, item]));
        allGroups = groupCatalogue(options);
        maxScoreCount = Math.max(1, ...options.filter(i => i.type === "score").map(i => i.count));
        renderContent(true);
        searchInput.focus();
      } catch (err) {
        if (!dialog.isConnected) return;
        metaEl.textContent = "读取失败";
        main.innerHTML = `<div class="sfp-empty"><strong>读取条件失败</strong><p>${esc(err.message)}</p>
          <button type="button" class="btn sm" data-retry>重试</button></div>`;
        main.querySelector("[data-retry]")?.addEventListener("click", loadCatalog);
      }
    };

    const applyDraft = async () => {
      if (busy) return;
      const { changed } = getDiff();
      if (!changed) { dialog.close(); return; }
      busy = true;
      updateFooter();
      statusEl.textContent = "正在应用…";
      const request = ++this.generation;
      try {
        const kept = [];
        const pending = [];
        for (const val of draft.values()) {
          if (val.kind === "existing") kept.push(val.entry);
          else pending.push(val.raw);
        }
        const resolved = await Promise.all(pending.map(raw => this._resolve(raw)));
        if (request !== this.generation || !dialog.isConnected) return;
        const addedBpm = pending.some(raw => raw.type === "bpm");
        this.entries = [...keptOthers, ...kept, ...resolved];
        dialog.close();
        this.onChange(false, { applied: true, addedBpm });
      } catch (err) {
        busy = false;
        updateFooter();
        statusEl.textContent = `应用失败：${err.message}`;
        applyBtn.focus();
      }
    };

    const clearSearch = () => {
      searchQuery = "";
      searchInput.value = "";
      renderContent(true);
      searchInput.focus();
    };

    closeBtn.onclick = cancelBtn.onclick = () => { if (!busy) dialog.close(); };
    applyBtn.onclick = applyDraft;
    revertBtn.onclick = () => { draft = makeInitialDraft(); renderContent(false); };
    clearBtn.onclick = () => { draft.clear(); renderContent(false); };
    searchClearBtn.onclick = clearSearch;

    pickedBar.onclick = e => {
      if (busy) return;
      const btn = e.target.closest("[data-unselect]");
      if (!btn) return;
      draft.delete(btn.dataset.unselect);
      renderContent(false);
    };

    searchInput.oninput = e => {
      if (e.isComposing || searchQuery === searchInput.value) return;
      searchQuery = searchInput.value;
      renderContent(true);
    };
    searchInput.oncompositionend = () => searchInput.oninput({ isComposing: false });

    rail.onclick = e => {
      const btn = e.target.closest("[data-scope]");
      if (!btn || busy) return;
      activeScope = btn.dataset.scope;
      renderContent(true);
      rail.querySelector(`[data-scope="${CSS.escape(activeScope)}"]`)?.focus({ preventScroll: true });
    };

    main.onclick = e => {
      if (busy) return;
      if (e.target.closest("[data-toggle-zero]")) {
        showZero = !showZero;
        this.pickerHideZero = !showZero;
        renderContent(false);
        return;
      }
      if (e.target.closest("[data-search-clear]")) {
        clearSearch();
        return;
      }
      const optBtn = e.target.closest("[data-opt]");
      if (optBtn) {
        const item = optionByKey.get(`${optBtn.dataset.type}:${optBtn.dataset.opt}`);
        toggleItem(item);
        const nextBtn = [...main.querySelectorAll("[data-opt]")].find(b => b.dataset.type === optBtn.dataset.type && b.dataset.opt === optBtn.dataset.opt);
        nextBtn?.focus({ preventScroll: true });
      }
    };

    dialog.addEventListener("keydown", e => {
      if (e.isComposing) return;
      if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
        e.preventDefault();
        applyDraft();
        return;
      }
      if (e.key === "/" && document.activeElement !== searchInput) {
        e.preventDefault();
        searchInput.focus();
        searchInput.select();
        return;
      }
      if (e.key === "ArrowDown" && document.activeElement === searchInput) {
        const first = main.querySelector("[data-opt], [data-unselect]");
        if (first) { e.preventDefault(); first.focus(); }
      }
    });

    main.addEventListener("keydown", e => {
      if (!["ArrowDown", "ArrowUp", "ArrowRight", "ArrowLeft"].includes(e.key)) return;
      const btns = [...main.querySelectorAll("[data-opt], [data-unselect]")];
      const idx = btns.indexOf(document.activeElement);
      if (idx === -1) return;
      e.preventDefault();
      if (e.key === "ArrowRight" || e.key === "ArrowDown") {
        btns[Math.min(btns.length - 1, idx + 1)]?.focus();
      } else {
        if (idx === 0) searchInput.focus();
        else btns[idx - 1]?.focus();
      }
    });

    updateFooter();
    loadCatalog();
  }
}
