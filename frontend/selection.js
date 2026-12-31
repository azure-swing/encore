import { downloadExport, esc, toast } from "./utils.js";
import { openArchiveCardModal } from "./crate-card.js";

// Keep existing crate selections. Only store display / playback data, never notes or API responses.
const SELECTION_KEY = "encore_crate_bag_v1";

function pickFields(t) {
  const { id, title, artist, album, bpm, duration_sec, preview_start_sec, chorus_start_sec,
    cluster_color, cluster_name, mood_axes, rare_tags, top_tags } = t;
  return { id, title, artist, album, bpm, duration_sec, preview_start_sec, chorus_start_sec,
    cluster_color, cluster_name,
    mood_axes: Array.isArray(mood_axes) ? mood_axes.filter(a => a?.id) : undefined,
    rare_tags: Array.isArray(rare_tags) ? rare_tags : Array.isArray(top_tags) ? top_tags : undefined,
    cover_url: `/api/cover/${id}`, audio_url: `/api/audio/${id}` };
}

function readSelection(raw) {
  try {
    const records = JSON.parse(raw);
    const seen = new Set();
    if (!Array.isArray(records)) return [];
    return records.filter(t => {
      if (!Number.isSafeInteger(t?.id) || t.id <= 0 || seen.has(t.id)) return false;
      seen.add(t.id);
      return true;
    }).map(pickFields);
  } catch {
    return [];
  }
}

function cardData(records, miniPoints) {
  const totalDurationSec = records.reduce((sum, r) => sum + (Number(r.duration_sec) || 0), 0);
  const bpms = records.map(t => t.bpm).filter(n => Number.isFinite(n) && n > 0);
  const avgBpm = bpms.length ? Math.round(bpms.reduce((a, b) => a + b, 0) / bpms.length) : null;
  const axes = new Map(), tags = new Map();
  for (const t of records) {
    for (const a of t.mood_axes || []) {
      const value = axes.get(a.id) || { ...a, sum: 0, count: 0 };
      value.sum += Number(a.value ?? 2.5);
      value.count++;
      axes.set(a.id, value);
    }
    for (const tag of t.rare_tags || []) {
      if (tag.name) tags.set(tag.name, (tags.get(tag.name) || 0) + 1);
    }
  }
  const avgAxes = [...axes.values()].map(a => ({ ...a, value: a.sum / a.count }));
  const rareSignatures = [...tags].sort((a, b) => b[1] - a[1]).slice(0, 4).map(([name]) => ({ name }));
  return {
    records, miniPoints, totalDurationSec, avgBpm, avgAxes, rareSignatures,
    title: "我的选曲", subtitle: `精选 ${records.length} 首`,
    personaTitle: `${records.length} 首歌${avgBpm ? ` · 平均 ${avgBpm} BPM` : ""}`,
    personaLine: rareSignatures.length ? `从「${rareSignatures.slice(0, 2).map(t => t.name).join("」「")}」听起。` : "从自己的曲库里挑出的歌。",
  };
}

export class Selection {
  constructor({ player, tracks, getMiniPoints, libraryId, legacy }) {
    this.player = player;
    this.tracks = tracks;
    this.sources = new Map();
    this.getMiniPoints = getMiniPoints;
    this.key = libraryId ? `${SELECTION_KEY}:${libraryId}` : SELECTION_KEY;
    this.legacy = legacy;
    this.items = [];
    this.restore();
    const dialog = document.createElement("dialog");
    dialog.id = "selection-drawer";
    dialog.setAttribute("aria-labelledby", "selection-title");
    document.body.append(dialog);
    this.dialog = dialog;
    this.sidebar = document.getElementById("sidebar-selection");
    this.sync();
    dialog.addEventListener("click", event => this._act(event));
    document.addEventListener("click", event => {
      if (event.target.closest("[data-open-selection]")) this.open();
      const pick = event.target.closest("[data-pick]");
      if (pick && !event.defaultPrevented) {
        const id = Number(pick.dataset.pick);
        this.toggle(this.sources.get(id) || this.tracks.get(id));
      }
    });
    window.addEventListener("storage", e => {
      if (e.key !== this.key) return;
      this.items = this.matchTracks(readSelection(e.newValue));
      this.sync();
    });
  }

  matchTracks(items) {
    // Track IDs can be reused in another installation or after rebuilding an index.
    return items.filter(item => {
      const current = this.tracks.get(item.id);
      return current && (!item.title || item.title === current.title) &&
        (!item.artist || item.artist === current.artist);
    });
  }

  restore() {
    try {
      const saved = localStorage.getItem(this.key);
      const previous = saved === null && this.legacy ? localStorage.getItem(SELECTION_KEY) : null;
      this.items = this.matchTracks(readSelection(saved ?? previous));
    } catch { /* Keep this tab's selection if storage is blocked. */ }
  }

  refreshTracks() {
    this.sources.clear();
    if (!this.memoryOnly) this.restore();
    this.sync();
  }

  has(id) {
    return this.items.some(t => t.id === id);
  }

  trigger(id) {
    return `<button type="button" id="${id}" class="selection-trigger" data-open-selection aria-haspopup="dialog" aria-controls="selection-drawer">
      <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><path d="M3 6h13M3 11h13M3 16h7m8-3v8m-4-4h8"/></svg>
      <span>选曲篮</span><b class="mono" data-selection-count>${this.items.length}</b></button>`;
  }

  button(track, text = false) {
    const id = track.id;
    const previous = this.sources.get(id);
    const next = pickFields(track);
    if (previous) {
      for (const key of Object.keys(next)) next[key] ??= previous[key];
    }
    this.sources.set(id, next);
    const picked = this.has(id);
    const label = picked ? "移出选曲篮" : "加入选曲篮";
    return `<button class="pick-song${text ? " with-label" : ""}" type="button" data-pick="${id}" data-no-preview
      title="${label}" aria-label="${label}" aria-pressed="${picked}">
      <svg viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 10h12M10 4v12"/><path d="M4 10l4 4 8-9"/></svg>
      ${text ? `<span>${picked ? "已选入" : "加入选曲篮"}</span>` : ""}</button>`;
  }

  toggle(track) {
    if (!track) return;
    const remove = this.has(track.id);
    this.items = remove ? this.items.filter(t => t.id !== track.id) : [...this.items, this.sources.get(track.id) || pickFields(track)];
    this._save(remove ? "已移出选曲篮" : `已加入选曲篮 · ${this.items.length} 首`);
  }

  _save(message) {
    try {
      localStorage.setItem(this.key, JSON.stringify(this.items));
      this.memoryOnly = false;
    } catch {
      this.memoryOnly = true;
      message = "浏览器存储不可用，本次选曲仅在当前页面保留";
    }
    this.sync();
    if (!this.dialog.open) toast(message);
  }

  sync() {
    const ids = new Set(this.items.map(t => t.id));
    if (this.sidebar) this.sidebar.hidden = !ids.size;
    document.querySelectorAll("[data-selection-count]").forEach(el => el.textContent = ids.size);
    document.querySelectorAll("[data-pick]").forEach(btn => {
      const active = ids.has(Number(btn.dataset.pick));
      btn.setAttribute("aria-pressed", active);
      btn.title = active ? "移出选曲篮" : "加入选曲篮";
      btn.setAttribute("aria-label", btn.title);
      const label = btn.querySelector("span");
      if (label) label.textContent = active ? "已选入" : "加入选曲篮";
    });
    if (this.dialog.open) this._render();
  }

  open() {
    this._render();
    this.dialog.showModal();
  }

  _render() {
    const list = this.items;
    const min = Math.round(list.reduce((sum, t) => sum + (Number(t.duration_sec) || 0), 0) / 60);
    const scroll = this.dialog.querySelector(".crate-drawer-list")?.scrollTop || 0;
    this.dialog.innerHTML = `<div class="selection-content">
      <div class="crate-drawer-head">
        <div><h2 class="crate-drawer-title" id="selection-title">选曲篮</h2>
        <p class="crate-drawer-sub tnum" role="status">${list.length} 首${min ? ` · 约 ${min} 分钟` : ""} · 此浏览器保存</p></div>
        <button class="icon-btn" data-close aria-label="关闭选曲篮" autofocus>×</button>
      </div>
      <div class="crate-drawer-list">
        ${list.map((t, i) => `<div class="crate-bag-item">
          <button class="selection-play" data-play="${i}" title="播放《${esc(t.title)}》">
            <img class="crate-bag-cover" src="${esc(t.cover_url)}" alt="" loading="lazy">
            <span class="crate-bag-meta"><span class="crate-bag-title">${esc(t.title)}</span>
              <span class="crate-bag-artist">${esc(t.artist)}</span></span>
          </button>
          <button type="button" class="crate-bag-del" data-remove="${i}" aria-label="移出《${esc(t.title)}》">×</button>
        </div>`).join("") || `<div class="crate-drawer-empty">还没选歌<p>在找歌、唱片架或曲目档案里点 ＋，就能把歌放到这里。</p></div>`}
      </div>
      ${list.length ? `<div class="crate-drawer-foot">
        <button class="btn primary sm" data-play="0">全部播放</button>
        ${list.length >= 2 ? '<button class="btn ghost sm" data-compare>双曲对比</button>' : ""}
        <button class="btn ghost sm" data-card>档案卡</button>
        <button class="btn ghost sm" data-export="m3u">M3U</button>
        <button class="btn ghost sm" data-export="csv">CSV</button>
        <button class="crate-bag-clear" data-clear>清空</button>
      </div>` : ""}
    </div>`;
    this.dialog.querySelector(".crate-drawer-list").scrollTop = scroll;
  }

  _act(event) {
    const btn = event.target.closest("button");
    if (event.target === this.dialog || btn?.hasAttribute("data-close")) return this.dialog.close();
    if (!btn) return;
    const list = this.items;
    if (btn.hasAttribute("data-play")) {
      this.dialog.close();
      this.player.play(list[Number(btn.dataset.play)], { queue: list, forcePreview: false });
    } else if (btn.hasAttribute("data-compare")) {
      this.dialog.close();
      this.compare.open(list[0], list[1], list);
    } else if (btn.hasAttribute("data-remove")) {
      const index = Number(btn.dataset.remove);
      this.toggle(list[index]);
      (this.dialog.querySelector(`[data-remove="${Math.min(index, this.items.length - 1)}"]`) || this.dialog.querySelector("[data-close]")).focus();
    } else if (btn.hasAttribute("data-clear")) {
      if (!confirm(`清空选曲篮里的 ${list.length} 首歌？本地音乐文件会保留。`)) return;
      this.items = [];
      this._save("选曲篮已清空");
      this.dialog.querySelector("[data-close]").focus();
    } else if (btn.dataset.export) {
      const format = btn.dataset.export;
      downloadExport(`/api/export/${format}`, list.map(t => t.id), "encore_selection", format === "m3u" ? "m3u8" : "csv");
    } else if (btn.hasAttribute("data-card")) {
      this.dialog.close();
      openArchiveCardModal(cardData(list, this.getMiniPoints() || []));
    }
  }
}
