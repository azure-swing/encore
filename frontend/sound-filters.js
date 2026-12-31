import { trText, htmlMsg, onLanguage, getLanguage } from "./i18n.js";
import { FacetCounts } from "./facet-counts.js";
import { favoriteIds, refreshFavorites } from "./favorites.js";
import { api, esc, toast } from "./utils.js";

const percent = n => Number.isFinite(n) ? `${(n * 100).toFixed(1)}%` : "—";
const decimal = n => Number.isFinite(n) ? n.toFixed(3) : "—";
const involvesDecision = c => ["tag", "score", "choice"].includes(c.type);
const isVector = c => c.type === "reference";
const matchesText = (value, query) => {
  const text = value.toLowerCase();
  return query.toLowerCase().trim().split(/\s+/).every(word => text.includes(word));
};

const CATALOG_TYPES = new Set(["tag", "score", "choice", "bpm", "cluster"]);
let CHOICE_ORDER;
onLanguage(() => { CHOICE_ORDER = [trText("library.060"), trText("sound-filters.001"), trText("sound-filters.002"), trText("sound-filters.003"), trText("sound-filters.004"), trText("sound-filters.005"), trText("library.020")]; });
let SCORE_ORDER;
onLanguage(() => { SCORE_ORDER = [trText("sound-filters.006"), trText("sound-filters.007"), trText("sound-filters.008")]; });
let TAG_ORDER;
onLanguage(() => { TAG_ORDER = [trText("sound-filters.009"), trText("sound-filters.010"), trText("sound-filters.011"), trText("sound-filters.012"), trText("sound-filters.013"), trText("sound-filters.014"), trText("sound-filters.015"), trText("sound-filters.016"), trText("sound-filters.017"), trText("sound-filters.018"), trText("sound-filters.019"), trText("sound-filters.020")]; });
let ORDER_BY_SECTION;
onLanguage(() => { ORDER_BY_SECTION = { choice: CHOICE_ORDER, score: SCORE_ORDER, tag: TAG_ORDER }; });
const sectionOf = item => (item.type === "choice" || item.type === "bpm" || item.type === "cluster") ? "choice" : item.type;
const slotKeyOf = item => item.type === "bpm" ? "bpm" : item.type === "cluster" ? "cluster" : item.type === "choice" ? `choice:${item.choice_id}` : `${item.type}:${item.id}`;
const groupKeyOf = item => `${sectionOf(item)}::${item.category}`;
const ruleHintOf = type => ({
  choice: trText("sound-filters.021"),
  cluster: trText("sound-filters.021"),
  bpm: trText("sound-filters.022"),
  score: trText("sound-filters.023"),
  tag: "≥ 50%",
}[type] || "");
const sortCategories = (sectionKey, a, b) => {
  const order = ORDER_BY_SECTION[sectionKey] || [];
  const ia = order.indexOf(a), ib = order.indexOf(b);
  if (ia !== -1 && ib !== -1) return ia - ib;
  if (ia !== -1) return -1;
  if (ib !== -1) return 1;
  return a.localeCompare(b, getLanguage());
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
  groups.forEach(g => g.items.sort((a, b) => b.count - a.count || a.label.localeCompare(b.label, getLanguage())));
  const secRank = k => (k === "choice" ? 0 : k === "score" ? 1 : 2);
  groups.sort((a, b) => secRank(a.section) - secRank(b.section) || sortCategories(a.section, a.category, b.category));
  return groups;
};
const entryCustomSummary = entry => {
  if (!entry) return "";
  const parts = [];
  if (entry.type === "tag" && entry.negate) parts.push(trText("sound-filters.024"));
  if (entry.type === "tag" && entry.cutoff !== .5) parts.push(`${entry.negate ? "<" : "≥"} ${Math.round(entry.cutoff * 100)}%`);
  if (entry.type === "score" && (entry.min !== 3 || entry.max !== 5)) parts.push(trText("sound-filters.025", entry.min, entry.max));
  if (entry.type === "bpm" && (entry.min !== 0 || entry.max !== 999)) parts.push(`${entry.min}–${entry.max} BPM`);
  if (entry.confidence > 0) parts.push(trText("sound-filters.026", entry.confidence));
  return parts.join(" · ");
};

function accepts(c, id) {
  if (c.type === "favorite") return favoriteIds.has(id);
  const row = c.data.get(id);
  if (!row) return false;
  const [, value, confidence] = row;
  if (c.confidence > 0 && (confidence == null || confidence < c.confidence / 100)) return false;
  if (c.type === "tag") return c.negate ? value < c.cutoff : value >= c.cutoff;
  if (c.type === "choice") return value === c.value;
  if (isVector(c)) return c.threshold == null || value >= c.threshold;
  return value >= c.min && value <= c.max;
}

function matchesRules(t, entries) {
  return entries.every(c => c.type === "cluster"
    ? (t.has_tags || t.has_embedding) && t.c === Number(c.cluster_id)
    : accepts(c, t.id));
}

function condition(raw, rows) {
  const c = { ...raw, data: new Map() };
  for (const row of rows) c.data.set(row[0], row);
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
    if (c.min === 0 && c.max === 999) return trText("sound-filters.027");
    return (c.min === 0 ? `≤ ${c.max}` : c.max === 999 ? `≥ ${c.min}` : `${c.min}–${c.max}`) + " BPM";
  }
  const prefix = c.type === "reference" ? trText("sound-filters.028") : c.type === "cluster" ? trText("sound-filters.029") : "";
  const label = prefix + c.label;
  if (isVector(c)) return label + (c.threshold == null ? "" : " ≥ " + decimal(c.threshold));
  const confidence = c.confidence ? trText("sound-filters.030", c.confidence) : "";
  if (c.type === "tag") {
    const cut = c.cutoff === .5 ? "" : trText("sound-filters.031", c.negate ? "<" : "≥", percent(c.cutoff));
    return (c.negate && !cut ? trText("sound-filters.032") : "") + label + cut + confidence;
  }
  const range = c.type === "score" ? trText("sound-filters.033", c.min, c.max) : "";
  return label + range + confidence;
}

function valueLabel(c, row) {
  if (c.type === "tag") return trText("sound-filters.034", percent(c.negate ? 1 - row[1] : row[1]));
  if (c.type === "score") return `${row[1].toFixed(2)} / 5`;
  if (c.type === "bpm") return `${Math.round(row[1])} BPM`;
  if (isVector(c)) return decimal(row[1]);
  return "";
}

function evidenceText(c, row) {
  const parts = [c.negate ? trText("sound-filters.032") + c.label : c.label];
  if (c.type === "tag") parts.push(trText("sound-filters.035", percent(row[1])));
  else if (valueLabel(c, row)) parts.push(valueLabel(c, row));
  if (involvesDecision(c)) parts.push(trText("sound-filters.036", percent(row[2])));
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
    const row = c.data.get(t.id);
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
  const label = vector ? trText("sound-filters.037") : trText("sound-filters.038");
  const selection = vector ? c.threshold ?? min : c.confidence / 100;
  const tip = vector ? trText("sound-filters.039") :
    trText("sound-filters.040");
  return `<label class="sf-slider" title="${tip}">
    <span>${label}</span>
    <span class="sf-plot">
      <span class="sf-bins" aria-hidden="true">${bars}</span>
      <input type="range" data-metric="${vector ? "threshold" : "confidence"}" aria-label="${htmlMsg("sound-filters.041", esc(c.label), label)}"
        min="${vector ? min : 0}" max="${vector ? max : 100}" step="${vector ? .001 : 1}"
        value="${vector ? selection : c.confidence}">
    </span>
    <output class="mono">${thresholdText(c)}</output>
  </label>`;
}

function thresholdText(c) {
  if (isVector(c)) return c.threshold == null ? trText("sound-filters.042") : `≥ ${decimal(c.threshold)}`;
  return c.confidence ? `≥ ${c.confidence}%` : trText("sound-filters.042");
}

function editor(c, i, tracks) {
  const vector = isVector(c);
  const score = c.type === "score";
  const range = score || c.type === "bpm";
  const tag = c.type === "tag";
  const input = (field, name) => `<input type="number" class="mono" data-bound="${field}" value="${esc(c[field])}"
    min="0" max="${score ? 5 : 999}" step="any" aria-label="${esc(c.label)}${name}">`;
  const title = vector ? "Embedding" : involvesDecision(c) ? "Decision" : "";
  const category = c.track?.artist || c.category || "";
  return `<div class="sf-rule${vector ? " sf-reference" : ""}" data-rule="${i}">
    <div class="sf-caption">
      ${c.track ? `<img src="${esc(c.track.cover_url)}" width="38" height="38" alt="">` : ""}
      <span><strong title="${esc(c.label)}">${esc(c.label)}</strong><small>${esc([title, category].filter(Boolean).join(" · "))}</small></span>
    </div>
    ${tag ? `<div class="sf-polarity"><button type="button" data-invert aria-pressed="${!!c.negate}" title="${htmlMsg("sound-filters.045")}">${c.negate ? trText("sound-filters.024") : trText("sound-filters.043")} ⇄</button>
      ${c.cutoff !== .5 ? `<small>${htmlMsg("sound-filters.044", c.negate ? "&lt;" : "≥", Math.round(c.cutoff * 100))}</small>` : ""}</div>` : ""}
    ${range ? `<div class="sf-range">${input("min",trText("sound-filters.046"))}<span>–</span>${input("max",trText("sound-filters.047"))}<small>${score ? trText("sound-filters.048") : "BPM"}</small></div>` : ""}
    ${vector ? slider(c, tracks) : c.hasConfidence ? `<details class="sf-advanced" ${c.confidence ? "open" : ""}>
      <summary>${htmlMsg("sound-filters.049")}</summary>${slider(c, tracks)}
    </details>` : ""}
    <button class="sf-remove" type="button" data-remove aria-label="${htmlMsg("library.071", esc(c.label))}" title="${htmlMsg("sound-filters.050")}">×</button>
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

  reset() {
    this.generation++;
    this.entries = [];
    this.tagScroll = 0;
    this.catalog = null;
    this.browseOptions = [];
    this.counts = null;
    this.redrawTags = null;
    this.category = "";
    this.tagQuery = "";
    this.collapsed = false;
    this.pickerHideZero = this.pickerHideZero ?? true;
    this.browseHideZero = this.browseHideZero ?? false;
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
      if (result.revision !== this.getMeta().revision) throw new Error(trText("sound-filters.051"));
      rows = result.rows;
    }
    return condition({ ...raw, label: raw.type === "bpm" ? trText("library.020") : raw.label || raw.id }, rows);
  }

  async replace(conditions) {
    const request = ++this.generation;
    let labels = null;
    if (conditions.some(c => ["choice", "tag", "score"].includes(c.type))) {
      try {
        const items = this.getPlaylist ? await this.catalogue() : (await api("/api/facets/catalog")).items || [];
        labels = new Map(items.map(item => [`${item.type}:${item.id}`, item]));
      } catch {
        labels = null;
      }
    }
    const localized = conditions.map(c => {
      const hit = labels?.get(`${c.type}:${c.id}`);
      return hit ? { ...c, label: hit.label, category: hit.category } : c;
    });
    const resolved = await Promise.all(localized.map(c => this._resolve(c)));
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

  filter(tracks, sort = "default") {
    if (!this.size) return tracks;
    const matches = tracks.filter(t => matchesRules(t, this.entries));
    const vector = this.vector;
    const ranked = this.ranked;
    if (vector && sort === "default") {
      matches.sort((a, b) => vector.data.get(b.id)[1] - vector.data.get(a.id)[1]);
    } else if (ranked.length && (sort === "default" || sort === "match")) {
      // Equal weights on a common 0–1 scale. Confidence only filters candidates.
      const scores = new Map();
      for (const t of matches) {
        let score = 0;
        for (const c of ranked) {
          const value = c.data.get(t.id)[1];
          score += c.type === "score" ? value / 5 : c.negate ? 1 - value : value;
        }
        scores.set(t.id, score / ranked.length);
      }
      matches.sort((a, b) => scores.get(b.id) - scores.get(a.id));
    }
    return matches;
  }

  summary(t) {
    return this.entries.map(c => {
      if (c.type === "cluster" || c.type === "favorite") return `<span title="${esc(c.label)}">${esc(c.label)}</span>`;
      const row = c.data.get(t.id);
      if (!row) return "";
      const name = isVector(c) ? trText("sound-filters.037") : (c.negate ? trText("sound-filters.032") : "") + c.label;
      const value = valueLabel(c, row);
      return `<span title="${esc(evidenceText(c, row))}">${esc(name)} ${esc(value)}${c.confidence ? trText("sound-filters.052", percent(row[2])) : ""}</span>`;
    }).join("");
  }

  requestScope() {
    const scope = { playlist_id: this.getPlaylist()?.id ?? null };
    const ids = this.getResultIds?.();
    if (ids) {
      const meta = this.getMeta();
      if (!meta.result_scope) throw new Error(trText("sound-filters.053"));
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
      const params = new URLSearchParams();
      if (this.getResultIds) params.set("include_matches", "true");
      if (playlist && !scope.track_ids) params.set("playlist_id", playlist.id);
      const request = api("/api/facets/catalog?" + params, scope.track_ids
        ? { method: "POST", body: JSON.stringify(scope) } : {});
      const pending = request.then(data => {
        if (data.revision !== this.getMeta().revision) throw new Error(trText("sound-filters.051"));
        if (this.catalog === pending) this.counts = data.track_ids ? new FacetCounts(data.track_ids, data.items) : null;
        return data.items.sort((a,b) => a.category.localeCompare(b.category, getLanguage()) || b.count - a.count);
      });
      this.catalog = pending;
      pending.catch(() => { if (this.catalog === pending) this.catalog = null; });
    }
    return this.catalog;
  }

  syncTags(root, base, results) {
    if (root?.hidden || !this.redrawTags) return;
    this.counts?.update(this.browseOptions, base, results, this.entries, matchesRules);
    this.redrawTags();
  }

  async browseTags(root, onEmpty, onReady) {
    root.innerHTML = `<small role="status">${htmlMsg("sound-filters.054")}</small> <button class="btn sm" hidden>${htmlMsg("manage.037")}</button>`;
    const status = root.querySelector("[role=status]");
    try {
      const options = await this.catalogue();
      if (!root.isConnected) return;
      this.browseOptions = options;
      if (!options.length) {
        status.textContent = trText("sound-filters.055");
        onEmpty?.();
        return;
      }
      const categories = [...new Set(options.map(t => t.category))];
      const single = new Set(options.filter(t => t.type === "choice").map(t => t.category));
      root.innerHTML = `<div class="tag-nav">
        <select class="lib-select" aria-label="${htmlMsg("sound-filters.056")}"><option value="">${htmlMsg("sound-filters.059")}</option>
          ${categories.map(name => `<option>${esc(name)}</option>`).join("")}</select>
        <input type="search" aria-label="${htmlMsg("sound-filters.057")}" placeholder="${htmlMsg("sound-filters.058")}" value="${esc(this.tagQuery)}">
        <div class="tag-nav-meta">
          <small role="status"></small>
          <button type="button" class="tag-zero-toggle" data-toggle-zero hidden></button>
        </div>
      </div><div class="tag-groups"></div>`;
      const select = root.querySelector("select"), input = root.querySelector("input");
      const groups = root.querySelector(".tag-groups"), info = root.querySelector("small");
      const zeroBtn = root.querySelector("[data-toggle-zero]");
      select.value = this.category || "";
      const draw = (preserve = false) => {
        const oldTop = preserve ? groups.scrollTop : 0;
        const focus = groups.contains(document.activeElement) ? document.activeElement.dataset.tag : null;
        this.category = select.value;
        this.tagQuery = input.value;
        const matched = [];
        options.forEach((t, i) => {
          if (this.category && this.category !== t.category) return;
          if (!matchesText([t.label, t.category, t.en, t.id, t.aliases].join(" "), this.tagQuery)) return;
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
          ? trText("sound-filters.060", visible.length)
          : trText(this.counts ? "find.remaining" : "sound-filters.061", visible.length);
        if (zeroCount > 0 && !fallbackZero) {
          zeroBtn.hidden = false;
          zeroBtn.textContent = this.browseHideZero ? trText("sound-filters.062", zeroCount) : trText("sound-filters.063");
        } else {
          zeroBtn.hidden = true;
        }
        groups.innerHTML = [...sections].map(([name,buttons]) =>
          `<section><h3>${esc(name)}${single.has(name) ? `<small>${htmlMsg("find.single")}</small>` : ""}</h3><div>${buttons.join("")}</div></section>`).join("") ||
          trText("sound-filters.064");
        groups.scrollTop = oldTop;
        if (focus != null) groups.querySelector(`[data-tag="${focus}"]`)?.focus({ preventScroll: true });
      };
      this.redrawTags = () => {
        if (!root.isConnected) return;
        if (this.browseHideZero) return draw(true);
        const selected = new Set(this.entries.map(c => c.type + ":" + c.id));
        for (const btn of groups.querySelectorAll("[data-tag]")) {
          const item = options[btn.dataset.tag];
          const active = String(selected.has(item.type + ":" + item.id));
          if (btn.getAttribute("aria-pressed") !== active) btn.setAttribute("aria-pressed", active);
          btn.classList.toggle("is-zero", !item.count);
          if (btn.lastElementChild.textContent !== String(item.count)) btn.lastElementChild.textContent = item.count;
        }
        zeroBtn.hidden = !groups.querySelector(".is-zero");
        if (!zeroBtn.hidden) zeroBtn.textContent = trText("sound-filters.063");
      };
      input.oninput = e => { if (!e.isComposing) draw(); };
      input.oncompositionend = () => { if (input.value !== this.tagQuery) draw(); };
      select.onchange = () => draw();
      zeroBtn.onclick = () => { this.browseHideZero = !this.browseHideZero; draw(); };
      groups.onscroll = () => { if (groups.isConnected) this.tagScroll = groups.scrollTop; };
      groups.onclick = async event => {
        const button = event.target.closest("[data-tag]");
        if (!button || groups.hasAttribute("aria-busy")) return;
        if (event.detail > 0) button.blur();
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
      onReady?.();
    } catch (err) {
      status.textContent = err.message;
      root.querySelector("button").hidden = false;
      root.querySelector("button").onclick = () => this.browseTags(root, onEmpty, onReady);
    }
  }

  mountRules(root, only = null) {
    const tracks = this.getTracks();
    root.innerHTML = this.entries.map((c, i) => only == null || only === i ? editor(c, i, tracks) : "").join("");
    root.querySelectorAll("[data-rule]").forEach(el => {
      const i = Number(el.dataset.rule);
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
        e.currentTarget.textContent = c.negate ? trText("sound-filters.065") : trText("sound-filters.066");
        el.querySelector(".sf-polarity small")?.remove();
        update();
      });
      for (const input of el.querySelectorAll("[data-bound]")) input.onchange = () => {
        const value = input.valueAsNumber;
        const field = input.dataset.bound;
        if (!input.checkValidity() || !Number.isFinite(value) || (field === "min" ? value > c.max : value < c.min)) {
          input.value = c[field];
          return toast(trText("sound-filters.067"));
        }
        c[field] = value;
        update();
      };
      const range = el.querySelector("[data-metric]");
      if (range) {
        range.oninput = () => {
          c[range.dataset.metric] = isVector(c) && range.value === range.min ? null : range.valueAsNumber;
          el.querySelector("output").textContent = thresholdText(c);
          this.onChange(true);
        };
      }
    });
  }

  async pickConditions() {
    this.dialog?.close();
    const scopeName = this.getPlaylist?.() ? trText("sound-filters.068") : trText("sound-filters.069");
    const dialog = this.dialog = document.createElement("dialog");
    dialog.className = "sf-dialog sf-picker";
    dialog.setAttribute("aria-label", trText("sound-filters.070"));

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
            <strong>${htmlMsg("sound-filters.070")}</strong>
            <small class="sfp-meta" data-meta>${htmlMsg("sound-filters.076")}</small>
          </div>
          <button type="button" class="sf-remove" data-close aria-label="${htmlMsg("history.023")}">×</button>
        </div>
        <div class="sfp-search-wrap">
          <svg viewBox="0 0 20 20" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><circle cx="9" cy="9" r="5.5"/><path d="m13.5 13.5 3.5 3.5"/></svg>
          <input type="search" autocomplete="off" data-search aria-label="${htmlMsg("sound-filters.071")}" placeholder="${htmlMsg("sound-filters.072")}">
          <button type="button" class="sfp-search-clear" data-search-clear hidden aria-label="${htmlMsg("sound-filters.073")}">×</button>
        </div>
      </header>
      <div class="sfp-body" data-body>
        <nav class="sfp-rail" data-rail aria-label="${htmlMsg("sound-filters.074")}"></nav>
        <div class="sfp-main" data-main>
          <p class="sfp-state" role="status">${htmlMsg("sound-filters.077")}</p>
        </div>
      </div>
      <div class="sfp-dock">
        <div class="sfp-picked" data-picked hidden aria-label="${htmlMsg("sound-filters.075")}"></div>
        <footer class="sfp-foot">
          <div class="sfp-foot-left">
            <span class="sfp-status" data-status role="status"></span>
            <button type="button" class="sfp-link" data-revert hidden>${htmlMsg("sound-filters.078")}</button>
            <button type="button" class="sfp-link" data-clear hidden>${htmlMsg("selection.021")}</button>
          </div>
          <div class="sfp-foot-right">
            <button type="button" class="btn ghost sm" data-cancel>${htmlMsg("sound-filters.079")}</button>
            <button type="button" class="btn sm sfp-apply" data-apply>${htmlMsg("sound-filters.080")}</button>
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
      pickedBar.innerHTML = `<span class="sfp-picked-label">${htmlMsg("sound-filters.081")}</span>` + [...draft.entries()].map(([slot, val]) => {
        const item = val.kind === "existing"
          ? (optionByKey.get(`${val.entry.type}:${val.entry.id}`) || {
            type: val.entry.type, id: val.entry.id, label: val.entry.label, category: val.entry.category || "",
          })
          : val.raw;
        const customNote = val.kind === "existing" ? entryCustomSummary(val.entry) : "";
        const prefix = val.kind === "existing" && val.entry.type === "tag" && val.entry.negate ? trText("sound-filters.032") : "";
        const tip = [item.category, customNote ? trText("sound-filters.082", customNote) : ruleHintOf(item.type)].filter(Boolean).join(" · ");
        return `<button type="button" class="sfp-chip${prefix ? " is-neg" : ""}" data-unselect="${esc(slot)}" title="${esc(tip)}" aria-label="${htmlMsg("sound-filters.083", esc(item.label))}">
          <span>${esc(prefix + item.label)}</span>${customNote && !prefix ? `<em class="sfp-chip-note">${esc(customNote)}</em>` : ""}<i aria-hidden="true">×</i>
        </button>`;
      }).join("");
    };

    const updateFooter = () => {
      const { added, removed, changed } = getDiff();
      const count = draft.size;
      const parts = [count ? trText("sound-filters.084", count) : trText("sound-filters.085")];
      if (changed) {
        const diffBits = [];
        if (added) diffBits.push(`+${added}`);
        if (removed) diffBits.push(`-${removed}`);
        parts.push(diffBits.join(" / "));
      }
      statusEl.textContent = parts.join(" · ");
      revertBtn.hidden = !changed || busy;
      clearBtn.hidden = count === 0 || busy;
      applyBtn.textContent = count > 0 ? trText("sound-filters.086", count) : trText("sound-filters.080");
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
      if (customNote) tipParts.push(trText("sound-filters.087", customNote));
      if (item.type === "score" || item.type === "bpm") {
        const sub = item.type === "bpm" ? trText("sound-filters.088") : (customNote || item.en || "");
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
      const langGroup = choiceGroups.find(g => g.category === trText("sound-filters.001")) || choiceGroups[0];
      if (langGroup) {
        const items = nonZero(langGroup.items).slice(0, 8);
        if (items.length) sections.push({ title: langGroup.category, hint: trText("sound-filters.021"), type: "choice", items });
      }
      const eraGroup = choiceGroups.find(g => g.category === trText("sound-filters.002"));
      if (eraGroup) {
        const items = nonZero(eraGroup.items).slice(0, 8);
        if (items.length) sections.push({ title: eraGroup.category, hint: trText("sound-filters.021"), type: "choice", items });
      }
      const scoreItems = nonZero(allGroups.filter(g => g.section === "score").flatMap(g => g.items))
        .sort((a, b) => b.count - a.count)
        .slice(0, 6);
      if (scoreItems.length) sections.push({ title: trText("sound-filters.089"), hint: trText("sound-filters.023"), type: "score", items: scoreItems });

      const tagItems = nonZero(allGroups.filter(g => g.section === "tag").flatMap(g => g.items))
        .sort((a, b) => b.count - a.count)
        .slice(0, 14);
      if (tagItems.length) sections.push({ title: trText("sound-filters.090"), hint: "≥ 50%", type: "tag", items: tagItems });

      const bpmItem = options.find(i => i.type === "bpm" && (i.count > 0 || isSelectedItem(i)));
      if (bpmItem) sections.push({ title: trText("library.020"), hint: trText("sound-filters.022"), type: "bpm", items: [bpmItem] });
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
            <span>${htmlMsg("sound-filters.094")}</span>
          </button>
          ${hasChoice ? `<button type="button" class="sfp-rail-btn" data-scope="choice" aria-pressed="${activeScope === "choice"}">
            <span>${htmlMsg("sound-filters.091")}</span>${badge("choice")}
          </button>` : ""}
          ${hasScore ? `<button type="button" class="sfp-rail-btn" data-scope="score" aria-pressed="${activeScope === "score"}">
            <span>${htmlMsg("sound-filters.092")}</span>${badge("score")}
          </button>` : ""}
        </div>
        ${tagGroups.length ? `<div class="sfp-rail-sec">
          <div class="sfp-rail-title">${htmlMsg("sound-filters.093")}</div>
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
        footNote = `<p class="sfp-zero-bar">${htmlMsg("sound-filters.095", scopeName)}</p>`;
        return footNote + html;
      }
      if (hiddenZeroCount > 0) {
        footNote = `<div class="sfp-zero-bar">${htmlMsg("sound-filters.096", hiddenZeroCount)} <button type="button" data-toggle-zero>${htmlMsg("sound-filters.097")}</button></div>`;
      } else if (showZero && activeScope !== "featured") {
        const hasAnyZero = sections.some(s => s.items.some(i => i.count === 0));
        if (hasAnyZero) {
          footNote = `<div class="sfp-zero-bar">${htmlMsg("sound-filters.098")} <button type="button" data-toggle-zero>${htmlMsg("sound-filters.099")}</button></div>`;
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
        metaEl.textContent = trText("sound-filters.100");
        rail.innerHTML = "";
        main.innerHTML = `<div class="sfp-empty"><strong>${htmlMsg("sound-filters.101")}</strong><p>${htmlMsg("sound-filters.102")}</p></div>`;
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
          metaEl.textContent = trText("sound-filters.103", totalShown);
          main.innerHTML = renderSectionsHtml(nonZeroSections, hiddenZero);
        } else if (matched.length > 0) {
          const zeroSections = matched.map(g => ({ title: g.category, hint: ruleHintOf(g.type), type: g.type, items: g.items }));
          const totalZero = zeroSections.reduce((s, g) => s + g.items.length, 0);
          metaEl.textContent = trText("sound-filters.104", totalZero);
          main.innerHTML = renderSectionsHtml(zeroSections, 0, true);
        } else {
          metaEl.textContent = trText("sound-filters.105");
          main.innerHTML = `<div class="sfp-empty"><strong>${htmlMsg("sound-filters.106", esc(q))}</strong><p>${htmlMsg("sound-filters.107")}</p>
            <button type="button" class="btn sm" data-search-clear>${htmlMsg("sound-filters.073")}</button></div>`;
        }
      } else {
        const activeCount = options.filter(i => i.count > 0).length;
        metaEl.textContent = trText("sound-filters.108", scopeName, activeCount);
        renderRail();

        if (activeScope === "featured") {
          const featured = buildFeaturedSections();
          main.innerHTML = featured.length
            ? renderSectionsHtml(featured, 0)
            : `<div class="sfp-empty"><strong>${htmlMsg("sound-filters.109", scopeName)}</strong><p>${htmlMsg("sound-filters.110")}</p></div>`;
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
            main.innerHTML = `<div class="sfp-empty"><strong>${htmlMsg("sound-filters.112")}</strong><p>${htmlMsg("sound-filters.113", scopeName, hiddenZero)}</p>
              ${hiddenZero ? `<button type="button" class="btn sm" data-toggle-zero>${htmlMsg("sound-filters.111", hiddenZero)}</button>` : ""}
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
      main.innerHTML = `<p class="sfp-state" role="status">${htmlMsg("sound-filters.077")}</p>`;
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
          canonical_name: c.canonical_name || c.name,
          category: trText("library.060"),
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
        metaEl.textContent = trText("sound-filters.114");
        main.innerHTML = `<div class="sfp-empty"><strong>${htmlMsg("sound-filters.115")}</strong><p>${esc(err.message)}</p>
          <button type="button" class="btn sm" data-retry>${htmlMsg("manage.037")}</button></div>`;
        main.querySelector("[data-retry]")?.addEventListener("click", loadCatalog);
      }
    };

    const applyDraft = async () => {
      if (busy) return;
      const { changed } = getDiff();
      if (!changed) { dialog.close(); return; }
      busy = true;
      updateFooter();
      statusEl.textContent = trText("sound-filters.116");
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
        statusEl.textContent = trText("sound-filters.117", err.message);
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
