import { api, esc, toast } from "./utils.js";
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

  async loadTrack(trackId, { autoOpen = false } = {}) {
    if (!trackId) return;
    if (autoOpen) this.setOpen(true);
    if (this.currentId === trackId && this.profile) return;
    if (this.body.querySelector('[data-audition][aria-pressed="true"]')) audition.stop();
    const request = ++this.request;
    this.currentId = trackId;
    if (this.isOpen) this.onInspected?.(trackId);
    this.profile = null;
    this.body.scrollTop = 0;
    this.body.innerHTML = '<div class="dim ri-status">正在读取曲目…</div>';
    try {
      const profile = await api(`/api/track/${trackId}`);
      if (request !== this.request) return;
      this.profile = profile;
      this.render();
    } catch {
      if (request === this.request) this.body.innerHTML = '<div class="dim ri-status">曲目暂时不可用</div>';
    }
  }

  render() {
    const p = this.profile;
    if (!p) {
      this.body.innerHTML = `<div class="dim" style="padding:28px 18px;text-align:center;">选择一首歌查看详情</div>`;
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
        <div class="ri-song">
          <button type="button" class="ri-cover-wrap" id="ri-full" aria-label="播放整首">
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
        <div class="ri-actions">
          <button class="btn primary sm" id="ri-sample" data-audition="${p.id}" title="试听约 12 秒"><span data-audition-label>试听</span></button>
          <button class="btn ghost sm" id="ri-roam-btn">漫游</button>
          ${this.selection.button(p)}
          <button class="icon-btn ${p.user?.favorite ? "active-heart" : ""}" id="ri-fav-btn" title="收藏">
            <svg viewBox="0 0 24 24" width="16" height="16" fill="${p.user?.favorite ? "currentColor" : "none"}" stroke="currentColor" stroke-width="1.8"><path d="M12 21s-7-4.5-9.2-9C1.3 8.5 3.4 5 7 5c2.1 0 3.7 1.1 5 2.7C13.3 6.1 14.9 5 17 5c3.6 0 5.7 3.5 4.2 7-2.2 4.5-9.2 9-9.2 9Z"/></svg>
          </button>
          <button class="icon-btn ${p.user?.important ? "active-star" : ""}" id="ri-imp-btn" title="标记重要">
            <svg viewBox="0 0 24 24" width="16" height="16" fill="${p.user?.important ? "currentColor" : "none"}" stroke="currentColor" stroke-width="1.8"><path d="m12 3 2.8 5.7 6.2.9-4.5 4.4 1.1 6.2L12 17.3 6.4 20.2l1.1-6.2L3 9.6l6.2-.9z"/></svg>
          </button>
        </div>

        <div class="ri-summary">
          <span class="lib-fam-dot" style="background:${esc(p.cluster_color)}"></span>
          ${esc(p.cluster_name)}${p.bpm ? `<span class="mono track-bpm">${Math.round(p.bpm)} BPM</span>` : ""}
        </div>
        ${summary.length ? `<p class="ri-timbre">${esc(summary.join(" · "))}</p>` : ""}
        ${renderMoodTags(p.mood_tags)}
        ${next.length ? `<section class="ri-section">
          <div class="ri-line"><h4 class="profile-block-title">${p.has_tags || p.has_embedding ? "听感相近" : "接着听"}</h4>
          <button class="am-text-btn" id="ri-bridge">找桥梁 ↗</button></div>
          ${next.map((t,i) => `<div class="ri-neighbor">
            <button data-ri-track="${i}" title="查看《${esc(t.title)}》的档案"><img alt="" src="${esc(t.cover_url)}">
            <span><strong>${esc(t.title)}</strong><small>${esc(t.artist)}</small></span></button>
            <button class="icon-btn" data-audition="${t.id}" data-ri-listen="${i}" aria-label="试听《${esc(t.title)}》"><span class="sample-glyph"></span></button>
          </div>`).join("")}
        </section>` : ""}
        ${p.has_tags === false ? `<p class="ri-section dim">${p.has_embedding
          ? "已按音频向量推荐。补充听感标签后，可查看情绪和配器。"
          : "已加入本地曲库。可在曲库管理中按需分析这首歌的听感。"} </p>` :
        `<details class="ri-section acoustic-fold">
          <summary>声音分析与标签</summary>
          ${renderMoodAxes(p.mood_axes)}
          ${renderTopScenesBlock(p.scene_scores)}
          ${renderSpecStrip(p.bpm, p.choices)}
          ${tags.length ? `<h4 class="profile-block-title">风格与乐器</h4>
            <div class="ri-tags">${tagButtons(tags)}</div>` : ""}
          <h4 class="profile-block-title">声学轮廓</h4>
          ${renderRadar10(p.base_scores)}
        </details>`}

        <div class="ri-section" style="margin-bottom:0;">
          <h4 class="profile-block-title">备注</h4>
          <textarea class="note-textarea" id="ri-note-input" placeholder="记一句与这首歌有关的记忆…">${esc(p.user?.note || "")}</textarea>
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
    this.body.querySelectorAll("[data-ri-listen]").forEach(btn => {
      btn.onclick = () => audition.toggle(next[Number(btn.dataset.riListen)]);
    });
    this.body.querySelectorAll("[data-ri-track]").forEach(btn => {
      btn.onclick = () => this.loadTrack(next[Number(btn.dataset.riTrack)]?.id);
    });
    this.body.querySelector("#ri-bridge")?.addEventListener("click", () => this.onBridge(p));
    this.body.querySelector("#ri-roam-btn")?.addEventListener("click", () => this.onRoam(p.id));
    this.body.querySelector("#ri-fav-btn")?.addEventListener("click", async () => {
      const nextFav = !p.user?.favorite;
      try {
        const res = await api(`/api/user/track/${p.id}`, { method: "POST", body: JSON.stringify({ favorite: nextFav }) });
        p.user = res.user;
        toast(nextFav ? "已收藏" : "已取消收藏");
        const btn = this.body.querySelector("#ri-fav-btn");
        if (this.profile === p && btn) {
          btn.classList.toggle("active-heart", nextFav);
          btn.querySelector("svg").setAttribute("fill", nextFav ? "currentColor" : "none");
        }
      } catch (err) {
        toast(err.message || "保存失败");
      }
    });
    this.body.querySelector("#ri-imp-btn")?.addEventListener("click", async () => {
      const nextImp = !p.user?.important;
      try {
        const res = await api(`/api/user/track/${p.id}`, { method: "POST", body: JSON.stringify({ important: nextImp }) });
        p.user = res.user;
        toast(nextImp ? "已标记重要" : "已取消标记");
        const btn = this.body.querySelector("#ri-imp-btn");
        if (this.profile === p && btn) {
          btn.classList.toggle("active-star", nextImp);
          btn.querySelector("svg").setAttribute("fill", nextImp ? "currentColor" : "none");
        }
      } catch (err) {
        toast(err.message || "保存失败");
      }
    });
    this.body.querySelectorAll("[data-ri-tag]").forEach((el) => {
      el.addEventListener("click", () => {
        this.onJumpToQuery({ type: "tag", id: el.dataset.riTag, label: el.dataset.riTagLbl, mode: "loose" });
      });
    });

    const noteEl = this.body.querySelector("#ri-note-input");
    let timer = null;
    noteEl?.addEventListener("input", () => {
      clearTimeout(timer);
      timer = setTimeout(async () => {
        try {
          const res = await api(`/api/user/track/${p.id}`, { method: "POST", body: JSON.stringify({ note: noteEl.value }) });
          p.user = res.user;
          toast("备注已保存");
        } catch (err) {
          toast(err.message || "备注保存失败");
        }
      }, 550);
    });
  }
}
