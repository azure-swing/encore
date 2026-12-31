import { trText, htmlMsg } from "./i18n.js";
import { loading, reveal, takeCover, landCover } from "./motion.js";
import { bindImportant, bindNote, noteEditor } from "./track-notes.js";
import { bindFavorite } from "./favorites.js";
import { api, applyCoverAmbient, esc } from "./utils.js";
import { player } from "./player.js";
import { audition } from "./audition.js";
import { renderMoodAxes, renderMoodTags, renderRadar10, renderSpecStrip, renderTopScenesBlock } from "./charts.js";

export class RightInspector {
  constructor(panelEl, { onInspected, selection, related, onRoam, onBridge, onArtist, onAlbum, onJumpToQuery }) {
    this.panel = panelEl;
    this.selection = selection;
    this.onInspected = onInspected;
    this.related = related;
    this.panel.inert = true;
    this.request = 0;
    this.body = panelEl.querySelector("#right-inspector-body");
    this.closeBtn = panelEl.querySelector("#right-inspector-close");
    this.backBtn = panelEl.querySelector("#ri-back");
    this.trail = [];
    this.backBtn.onclick = () => {
      const previous = this.trail.pop();
      if (previous) this.loadTrack(previous.id, { restore: previous });
    };
    this.onRoam = onRoam;
    this.onBridge = onBridge;
    this.onArtist = onArtist;
    this.onAlbum = onAlbum;
    this.onJumpToQuery = onJumpToQuery;

    this.isOpen = false;
    this.currentId = null;
    this.profile = null;

    this.closeBtn?.addEventListener("click", () => this.setOpen(false));
  }

  setOpen(open) {
    if (!open && this.body.querySelector('[data-audition][aria-pressed="true"]')) audition.stop();
    this.isOpen = Boolean(open);
    this.onInspected?.(this.isOpen ? this.currentId : null);
    this.panel.inert = !this.isOpen;
    document.body.classList.toggle("inspector-open", this.isOpen);
    document.getElementById("player-detail-btn")?.classList.toggle("active", this.isOpen);
  }

  toggle() {
    this.setOpen(!this.isOpen);
  }

  async restoreNavigation(state) {
    this.trail = [...state.trail];
    this.profile = null;
    await this.loadTrack(state.id, { autoOpen: true, restore: state });
  }

  async loadTrack(trackId, { autoOpen = false, via, restore } = {}) {
    if (!trackId) return;
    const source = autoOpen && takeCover(document.querySelector(
      `.view.active [data-track-id="${Number(trackId)}"] :is(.lib-cover,.lib-tile-art) img`));
    if (autoOpen) this.setOpen(true);
    if (this.currentId === trackId && this.profile) return;
    if (via && this.profile) {
      this.trail.push({
        id: this.currentId, title: this.profile.title, scroll: this.body.scrollTop,
        expanded: this.body.querySelector(".acoustic-fold")?.open, via,
      });
      if (this.trail.length > 24) this.trail.shift();
    } else if (!restore) this.trail = [];
    const previous = this.trail.at(-1);
    this.backBtn.hidden = !previous;
    this.backBtn.textContent = previous ? `← ${previous.title}` : "";
    this.backBtn.title = previous ? trText("inspector.001", previous.title) : "";
    if (this.body.querySelector('[data-audition][aria-pressed="true"]')) audition.stop();
    const request = ++this.request;
    this.currentId = trackId;
    if (this.isOpen) this.onInspected?.(trackId);
    this.profile = null;
    this.body.scrollTop = 0;
    this.body.innerHTML = loading(trText("inspector.002"), "record");
    try {
      const profile = await api(`/api/track/${trackId}`);
      if (request !== this.request) return;
      this.profile = profile;
      this.render();
      if (restore) {
        const fold = this.body.querySelector(".acoustic-fold");
        if (fold) fold.open = Boolean(restore.expanded);
        this.body.scrollTop = restore.scroll;
        if (this.isOpen) this.body.querySelector(`[data-ri-track="${restore.via}"]`)?.focus({ preventScroll: true });
      } else if (this.isOpen) {
        if (via) this.backBtn.focus({ preventScroll: true });
        const cover = this.body.querySelector(".ri-cover-wrap");
        const rect = cover.getBoundingClientRect();
        const slide = this.panel.getBoundingClientRect().right - innerWidth;
        landCover(source, { left: rect.left - slide, top: rect.top, width: rect.width, height: rect.height });
        reveal(this.body, ".ri-cover-wrap", { from: { scale: ".93", rotate: "-3deg", opacity: .35 }, duration: 300 });
        reveal(this.body, ".ri-info", { from: { translate: "10px 0", opacity: .25 }, duration: 260 });
      }
    } catch {
      if (request === this.request) this.body.innerHTML = `<div class="dim ri-status">${htmlMsg("inspector.003")}</div>`;
    }
  }

  render() {
    const p = this.profile;
    if (!p) {
      this.body.innerHTML = `<div class="dim" style="padding:28px 18px;text-align:center;">${htmlMsg("inspector.004")}</div>`;
      return;
    }

    const tags = [...p.genres.slice(0, 5), ...p.instruments.slice(0, 7), ...p.vocals.slice(0, 4)];

    const tagButtons = (items) => items.map(t =>
      `<button class="chip clickable" data-ri-tag="${esc(t.id)}" data-ri-tag-lbl="${esc(t.name)}">${esc(t.name)}</button>`
    ).join("");

    const next = this.related(p.id);
    const summary = [p.genres[0], p.instruments[0], p.vocals[0]].filter(Boolean).map(t => t.name);
    this.body.innerHTML = `
      <div class="ri-content">
        <div class="ri-song" data-song-id="${p.id}">
          <button type="button" class="ri-cover-wrap" id="ri-full" aria-label="${htmlMsg("inspector.015")}">
            <img src="${esc(p.cover_url)}" alt="" /><span>▶</span>
          </button>
          <div class="ri-info">
            <div class="ri-title">${esc(p.title)}</div>
            <div class="ri-sub">
              <button class="inline-link" data-ri-artist="${esc(p.artist)}">${esc(p.artist)}</button>
              ${p.album ? `<button class="inline-link" data-ri-album="${esc(p.album)}" data-ri-album-artist="${esc(p.artist)}">${esc(p.album)}</button>` : ""}
            </div>
          </div>
        </div>
        <div class="ri-actions" data-song-id="${p.id}">
          <button class="btn primary sm" id="ri-sample" data-audition="${p.id}" title="${htmlMsg("inspector.016")}"><span data-audition-label>${htmlMsg("audition.002")}</span></button>
          <button class="btn ghost sm" id="ri-roam-btn">${htmlMsg("index.010")}</button>
          ${this.selection.button(p)}
          <button class="icon-btn" id="ri-fav-btn" title="${htmlMsg("index.028")}">
            <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M12 21s-7-4.5-9.2-9C1.3 8.5 3.4 5 7 5c2.1 0 3.7 1.1 5 2.7C13.3 6.1 14.9 5 17 5c3.6 0 5.7 3.5 4.2 7-2.2 4.5-9.2 9-9.2 9Z"/></svg>
          </button>
          <button class="icon-btn ${p.user?.important ? "active-star" : ""}" id="ri-imp-btn" title="${htmlMsg("track-notes.002")}">
            <svg viewBox="0 0 24 24" width="16" height="16" fill="${p.user?.important ? "currentColor" : "none"}" stroke="currentColor" stroke-width="1.8"><path d="m12 3 2.8 5.7 6.2.9-4.5 4.4 1.1 6.2L12 17.3 6.4 20.2l1.1-6.2L3 9.6l6.2-.9z"/></svg>
          </button>
        </div>

        <div class="ri-summary">
          <span class="lib-fam-dot" style="background:${esc(p.cluster_color)}"></span>
          ${esc(p.cluster_name)}${p.bpm ? `<span class="mono track-bpm">${Math.round(p.bpm)} BPM</span>` : ""}
          <button class="inline-link" id="ri-compare">${htmlMsg("inspector.017")}</button>
        </div>
        ${summary.length ? `<p class="ri-timbre">${esc(summary.join(" · "))}</p>` : ""}
        ${renderMoodTags(p.mood_tags)}
        ${next.length ? `<section class="ri-section">
          <div class="ri-line"><h4 class="profile-block-title">${p.has_tags || p.has_embedding ? trText("inspector.005") : trText("inspector.006")}</h4>
          <button class="am-text-btn" id="ri-bridge">${htmlMsg("inspector.008")}</button></div>
          ${next.map((t,i) => `<div class="ri-neighbor" data-song-id="${t.id}">
            <button data-ri-track="${i}" title="${htmlMsg("library.043", esc(t.title))}"><img alt="" src="${esc(t.cover_url)}">
            <span><strong>${esc(t.title)}</strong><small>${esc(t.artist)}</small></span></button>
            <button class="icon-btn" data-audition="${t.id}" data-ri-listen="${i}" aria-label="${htmlMsg("inspector.007", esc(t.title))}"><span class="sample-glyph"></span></button>
          </div>`).join("")}
        </section>` : ""}
        ${p.has_tags === false ? `<p class="ri-section dim">${p.has_embedding
          ? trText("inspector.009")
          : trText("inspector.010")} </p>` :
        `<details class="ri-section acoustic-fold">
          <summary>${htmlMsg("inspector.012")}</summary>
          ${renderMoodAxes(p.mood_axes)}
          ${renderTopScenesBlock(p.scene_scores)}
          ${renderSpecStrip(p.bpm, p.choices)}
          ${tags.length ? `<h4 class="profile-block-title">${htmlMsg("inspector.011")}</h4>
            <div class="ri-tags">${tagButtons(tags)}</div>` : ""}
          <h4 class="profile-block-title">${htmlMsg("inspector.013")}</h4>
          ${renderRadar10(p.base_scores)}
        </details>`}

        <div class="ri-section" style="margin-bottom:0;">
          ${noteEditor("ri-note-input", p, trText("inspector.014"))}
        </div>
      </div>
    `;

    this.body.querySelector("[data-ri-artist]")?.addEventListener("click", (e) => {
      this.onArtist(e.currentTarget.dataset.riArtist);
    });
    this.body.querySelector("[data-ri-album]")?.addEventListener("click", (e) => {
      this.onAlbum(e.currentTarget.dataset.riAlbum, e.currentTarget.dataset.riAlbumArtist || "");
    });
    audition.sync();
    this.body.querySelector("#ri-full").onclick = () => player.play(p, { queue: [p, ...next], forcePreview: false });
    this.body.querySelector("#ri-sample").onclick = () => audition.toggle(p);
    this.body.querySelector("#ri-compare").onclick = () => this.selection.compare.pick(p);
    applyCoverAmbient(p.cover_url, this.panel);
    this.body.querySelectorAll("[data-ri-listen]").forEach(btn => {
      btn.onclick = () => audition.toggle(next[Number(btn.dataset.riListen)]);
    });
    this.body.querySelectorAll("[data-ri-track]").forEach(btn => {
      btn.onclick = () => this.loadTrack(next[Number(btn.dataset.riTrack)]?.id, { via: btn.dataset.riTrack });
    });
    this.body.querySelector("#ri-bridge")?.addEventListener("click", () => this.onBridge(p));
    this.body.querySelector("#ri-roam-btn")?.addEventListener("click", () => this.onRoam(p.id));
    bindFavorite(this.body.querySelector("#ri-fav-btn"), p.id);
    bindImportant(this.body.querySelector("#ri-imp-btn"), p);
    this.body.querySelectorAll("[data-ri-tag]").forEach((el) => {
      el.addEventListener("click", () => {
        this.onJumpToQuery({ type: "tag", id: el.dataset.riTag, label: el.dataset.riTagLbl, mode: "loose" });
      });
    });

    bindNote(this.body, p.id);
  }
}
