import { trText, htmlMsg } from "./i18n.js";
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
    title: trText("selection.001"), subtitle: trText("selection.002", records.length),
    personaTitle: trText("selection.004", records.length, avgBpm ? trText("selection.003", avgBpm) : ""),
    personaLine: rareSignatures.length >= 2
      ? trText("selection.startPair", rareSignatures[0].name, rareSignatures[1].name)
      : rareSignatures.length === 1
        ? trText("selection.005", rareSignatures[0].name)
        : trText("selection.006"),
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
      <span>${htmlMsg("index.014")}</span><b class="mono" data-selection-count>${this.items.length}</b></button>`;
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
    const label = picked ? trText("selection.007") : trText("selection.008");
    return `<button class="pick-song${text ? " with-label" : ""}" type="button" data-pick="${id}" data-no-preview
      title="${label}" aria-label="${label}" aria-pressed="${picked}">
      <svg viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 10h12M10 4v12"/><path d="M4 10l4 4 8-9"/></svg>
      ${text ? `<span>${picked ? trText("selection.009") : trText("selection.008")}</span>` : ""}</button>`;
  }

  toggle(track) {
    if (!track) return;
    const remove = this.has(track.id);
    this.items = remove ? this.items.filter(t => t.id !== track.id) : [...this.items, this.sources.get(track.id) || pickFields(track)];
    this._save(remove ? trText("selection.010") : trText("selection.011", this.items.length));
  }

  _save(message) {
    try {
      localStorage.setItem(this.key, JSON.stringify(this.items));
      this.memoryOnly = false;
    } catch {
      this.memoryOnly = true;
      message = trText("selection.012");
    }
    this.sync();
    if (!this.dialog.open) toast(message);
  }

  sync() {
    const ids = new Set(this.items.map(t => t.id));
    this.sidebar?.classList.toggle("is-empty", !ids.size);
    document.querySelectorAll("[data-selection-count]").forEach(el => el.textContent = ids.size);
    document.querySelectorAll("[data-pick]").forEach(btn => {
      const active = ids.has(Number(btn.dataset.pick));
      btn.setAttribute("aria-pressed", active);
      btn.title = active ? trText("selection.007") : trText("selection.008");
      btn.setAttribute("aria-label", btn.title);
      const label = btn.querySelector("span");
      if (label) label.textContent = active ? trText("selection.009") : trText("selection.008");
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
        <div><h2 class="crate-drawer-title" id="selection-title">${htmlMsg("index.014")}</h2>
        <p class="crate-drawer-sub tnum" role="status">${htmlMsg("selection.023", list.length, min ? trText("selection.013", min) : "")}</p></div>
        <button class="icon-btn" data-close aria-label="${htmlMsg("selection.022")}" autofocus>×</button>
      </div>
      <div class="crate-drawer-list">
        ${list.map((t, i) => `<div class="crate-bag-item" data-song-id="${t.id}">
          <button class="selection-play" data-play="${i}" title="${htmlMsg("selection.014", esc(t.title))}">
            <img class="crate-bag-cover" src="${esc(t.cover_url)}" alt="" loading="lazy">
            <span class="crate-bag-meta"><span class="crate-bag-title">${esc(t.title)}</span>
              <span class="crate-bag-artist">${esc(t.artist)}</span></span>
          </button>
          <button type="button" class="crate-bag-del" data-remove="${i}" aria-label="${htmlMsg("selection.015", esc(t.title))}">×</button>
        </div>`).join("") || `<div class="crate-drawer-empty">${htmlMsg("selection.016")}<p>${htmlMsg("selection.017")}</p></div>`}
      </div>
      ${list.length ? `<div class="crate-drawer-foot">
        <button class="btn primary sm" data-play="0">${htmlMsg("selection.019")}</button>
        <button class="btn ghost sm" data-save-playlist>${htmlMsg("selection.savePlaylist")}</button>
        ${list.length >= 2 ? `<button class="btn ghost sm" data-compare>${htmlMsg("selection.018")}</button>` : ""}
        <button class="btn ghost sm" data-card>${htmlMsg("selection.020")}</button>
        <button class="btn ghost sm" data-export="m3u">M3U</button>
        <button class="btn ghost sm" data-export="csv">CSV</button>
        <button class="crate-bag-clear" data-clear>${htmlMsg("selection.021")}</button>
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
      this.player.play(list[Number(btn.dataset.play)], { queue: list, forcePreview: false, origin: { view: "selection" } });
    } else if (btn.hasAttribute("data-save-playlist")) {
      this.dialog.close();
      this.onSavePlaylist?.(list.slice());
    } else if (btn.hasAttribute("data-compare")) {
      this.dialog.close();
      this.compare.open(list[0], list[1], list);
    } else if (btn.hasAttribute("data-remove")) {
      const index = Number(btn.dataset.remove);
      this.toggle(list[index]);
      (this.dialog.querySelector(`[data-remove="${Math.min(index, this.items.length - 1)}"]`) || this.dialog.querySelector("[data-close]")).focus();
    } else if (btn.hasAttribute("data-clear")) {
      if (!confirm(trText("selection.024", list.length))) return;
      this.items = [];
      this._save(trText("selection.025"));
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
