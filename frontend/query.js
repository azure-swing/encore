import { trText, htmlMsg, getLanguage } from "./i18n.js";
import { loading, reveal } from "./motion.js";
import { onFavoritesChange } from "./favorites.js";
import { bindSongRows, playOverlay, rowActions } from "./track-actions.js";
import { sampleCovers } from "./cover-tint.js";
import { inPlaylist } from "./library-results.js";
import { audition } from "./audition.js";
import { SoundFilters, conditionLabel } from "./sound-filters.js";
import { api, esc, toast } from "./utils.js";
import { player } from "./player.js";

function fileToResizedDataUrl(file, maxEdge = 1280) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error(trText("query.001")));
    reader.onload = () => {
      const dataUrl = String(reader.result || "");
      const img = new Image();
      img.onerror = () => resolve(dataUrl);
      img.onload = () => {
        const w = img.naturalWidth || img.width;
        const h = img.naturalHeight || img.height;
        if (!w || !h || (w <= maxEdge && h <= maxEdge && file.size <= 1.2 * 1024 * 1024)) {
          resolve(dataUrl);
          return;
        }
        const scale = Math.min(1, maxEdge / Math.max(w, h));
        const cw = Math.max(1, Math.round(w * scale));
        const ch = Math.max(1, Math.round(h * scale));
        const canvas = document.createElement("canvas");
        canvas.width = cw;
        canvas.height = ch;
        const ctx = canvas.getContext("2d");
        ctx.drawImage(img, 0, 0, cw, ch);
        resolve(canvas.toDataURL("image/jpeg", 0.86));
      };
      img.src = dataUrl;
    };
    reader.readAsDataURL(file);
  });
}

export class QueryView {
  constructor(rootEl, { onRoam, onInspect, onArtist, onAlbum, onReturnLibrary, onSaveRules, onClearPlaylist, selection, getCovers, getTracks, getMeta }) {
    this.onSaveRules = onSaveRules;
    this.onClearPlaylist = onClearPlaylist;
    this.root = rootEl;
    this.onRoam = onRoam;
    this.getCovers = getCovers;
    this.onReturnLibrary = onReturnLibrary;
    this.resultScroll = 0;
    this.editing = -1;
    this.source = null;
    this.mode = "facets";
    this.getTracks = getTracks;
    this.sort = "default";
    this.text = "";
    this.limit = 50;
    this.sound = new SoundFilters({
      getMeta, getPlaylist: () => this.activePlaylist, getTracks: () => this.scope(),
      getResultIds: () => this.source?.ids,
      onChange: live => {
        this.cursor = this.resultScroll = 0;
        if (live) {
          this._syncChips();
          this.updateResults();
        }
        else {
          this.editing = -1;
          this.sort = "default";
          this.limit = 50;
          if (this.mode === "facets") this._refreshRules();
        }
      },
    });

    // Multimodal embedding query state
    this.embedText = "";
    this.calibrateImage = true;
    this.localOnly = false;
    try { this.localOnly = localStorage.getItem("encore.localOnly") === "1"; } catch {}
    this.embedImageUrl = null;
    this.embedLimit = 30;
    this.embedLoading = false;
    this.embedError = "";
    this.embedRes = null; // { mode, model, prompt_tokens, total, items }

    this.selection = selection;
    this.onInspect = onInspect;
    this.onArtist = onArtist;
    this.onAlbum = onAlbum;
    this.embedRequest = 0;
    this.dismissed = new Set();
    this.cursor = 0;
    this.imageRequest = 0;
    window.addEventListener("keydown", e => this._onKey(e));
    this.activePlaylist = null;
    // Leave the user's manual fold preference intact while the inspector is docked.
    this.resize = new ResizeObserver(([entry]) => {
      if (!entry.contentRect.width) return;
      const compact = entry.contentRect.width < 940;
      if (compact !== this.compact) {
        this.compact = compact;
        this.peekTags = false;
        this.syncBrowser?.();
      }
    });
    this.resize.observe(this.root);
    onFavoritesChange(() => {
      if (this.mode === "facets" && this.root.classList.contains("active") &&
          this.sound.entries.some(c => c.type === "favorite")) this.updateResults();
    });
  }

  setPlaylistScope(pl) {
    if (pl === this.activePlaylist) return;
    const editing = pl && pl.id === this.activePlaylist?.id && !this.source && this.mode === "facets";
    this.activePlaylist = pl;
    if (editing) {
      this.sound.catalog = null;
      this.sound.counts = null;
      if (this.root.classList.contains("active")) this.render();
      return;
    }
    this.resetIndex();
  }

  resetIndex(render = true) {
    this.imageRequest++;
    this.clearMatch();
    this.source = null;
    this.sound.reset();
    this.resultScroll = 0;
    this.editing = -1;
    this.peekTags = false;
    this.limit = 50;
    this.sort = "default";
    this.text = "";
    if (render && this.root.classList.contains("active")) this.render();
  }

  // A snapshot keeps the user's order, including alternate sorts and ties.
  // Switching tabs is local. Neither tab needs to re-run the library filters.
  openLibraryResults(ids) {
    this.resetIndex(false);
    const available = new Map(this.scope().map(t => [t.id, t]));
    const tracks = ids.map(id => available.get(id)).filter(Boolean);
    this.source = { tracks, ids: tracks.map(t => t.id) };
    this.sound.collapsed = true;
    this.mode = "facets";
    this.render(true);
  }

  scope() {
    return this.source?.tracks ?? inPlaylist(this.getTracks(), this.activePlaylist);
  }

  async openWithQuery(query) {
    this.mode = "facets";
    this.resetIndex(false);
    this.text = query?.text || "";
    this.root.innerHTML = loading(trText("query.002"));
    try {
      if (await this.sound.replace(query?.conditions || [])) this.render(true);
    } catch (err) { this.render(); toast(err.message); }
  }

  ensureLoaded() { this.render(true); }

  _syncChips() {
    const chips = this.root.querySelector("#find-chips");
    if (!chips) return;
    const left = chips.scrollLeft;
    chips.innerHTML = this.sound.entries.map((c, i) => {
      const label = esc(conditionLabel(c));
      return `<div class="find-chip">
        <button type="button" data-edit="${i}" aria-expanded="${i === this.editing}" aria-controls="query-sound"
          title="${htmlMsg("find.edit", label)}">${label}</button>
        <button type="button" data-drop="${i}" aria-label="${htmlMsg("library.071", label)}">×</button>
      </div>`;
    }).join("");
    chips.scrollLeft = left;
    chips.hidden = !this.sound.size;
  }

  _refreshRules() {
    const rules = this.root.querySelector("#query-sound");
    if (!rules) return;
    this.root.querySelector("[data-reset]").hidden = !this.sound.size;
    this._syncChips();
    rules.hidden = !this.sound.entries[this.editing];
    if (rules.hidden) rules.replaceChildren();
    else this.sound.mountRules(rules, this.editing);
    this.updateResults();
  }

  updateResults() {
    const box = this.root.querySelector("#find-results");
    if (!box) return;
    const base = this._candidates();
    const list = this.sound.filter(base, this.sort);
    this.sound.syncTags(this.root.querySelector("#query-tags"), base, list);
    this.cursor = Math.max(0, Math.min(this.cursor, list.length - 1));
    const filtered = this.text.trim() || this.sound.size || this.dismissed.size;
    this.root.querySelector("[data-save-rules]").hidden = !filtered || !!this.source || !!this.sound.vector || !!this.dismissed.size;
    this.root.querySelector("#find-count").textContent = trText("query.004", filtered ? trText("query.003") : "", list.length.toLocaleString(getLanguage()));
    const byVector = this.sound.vector && this.sort === "default";
    const ranked = this.sound.ranked;
    const order = byVector ? trText("query.005") : !ranked.length ? trText("query.006") :
      ranked.length === 1 && ranked[0].type === "score" ? trText("query.007") : trText("query.008");
    box.innerHTML = `<div class="sf-count">
      ${list.length ? order : ""}
      ${this.sound.vector && ranked.length ? `<button class="inline-link" id="switch-rank">${byVector ? trText("query.009") : trText("query.005")}</button>` : ""}
      ${this._resultsTools(list)}
    </div><div class="find-list">${this._renderResultRows(list.slice(0,this.limit),false)}
    ${list.length > this.limit ? `<button class="btn sm" id="more-hits">${htmlMsg("history.025")}</button>` : ""}</div>`;
    const scroller = box.querySelector(".find-list");
    scroller.scrollTop = this.resultScroll;
    scroller.onscroll = () => {
      if (scroller.isConnected && this.root.classList.contains("active")) this.resultScroll = scroller.scrollTop;
    };
    box.querySelector("#more-hits")?.addEventListener("click", () => { this.limit += 50; this.updateResults(); });
    box.querySelector("#switch-rank")?.addEventListener("click", () => {
      this.sort = this.sort === "default" ? "match" : "default";
      this.cursor = this.resultScroll = 0;
      this.updateResults();
    });
    this._bindRows(box,list);
  }

  async runEmbed() {
    const text = this.embedText.trim();
    if (!text && !this.embedImageUrl) {
      toast(trText("query.010"));
      return;
    }
    if (this.embedLoading) return;
    if (this.localOnly && !text) return toast(trText("query.011"));
    const request = ++this.embedRequest;
    this.embedLoading = true;
    this.embedRes = null;
    this.embedError = "";
    this.dismissed.clear();
    this.render();
    try {
      const result = await api("/api/query/embed", {
        method: "POST",
        body: JSON.stringify({
          text,
          local_only: this.localOnly,
          image_data_url: this.localOnly ? null : this.embedImageUrl || null,
          calibrate_image: this.calibrateImage,
          limit: this.embedLimit,
          ...this.sound.requestScope(),
        }),
      });
      if (request !== this.embedRequest) return;
      if (this.source) {
        const allowed = new Set(this.source.ids);
        result.items = result.items.filter(t => allowed.has(t.id));
      }
      this.embedRes = result;
      this.cursor = 0;
    } catch (err) {
      if (request !== this.embedRequest) return;
      this.embedError = err.message || trText("query.012");
    } finally {
      if (request === this.embedRequest) {
        this.embedLoading = false;
        if (this.mode === "embed") {
          this.render();
          if (this.root.classList.contains("active") && this.embedRes) {
            this._showMatches();
            const first = this.root.querySelector(".query-results > :first-child");
            first?.scrollIntoView({ block: "nearest" });
          }
        }
      }
    }
  }

  async _acceptImageFile(file) {
    if (this.localOnly) return toast(trText("query.013"));
    if (!file || !file.type.startsWith("image/")) {
      toast(trText("query.014"));
      return;
    }
    const request = ++this.imageRequest;
    try {
      const dataUrl = await fileToResizedDataUrl(file, 1280);
      if (request !== this.imageRequest) return;
      this.clearMatch();
      this.embedImageUrl = dataUrl;
      if (this.mode === "embed") this.render();
    } catch (err) {
      toast(trText("query.015", err.message));
    }
  }

  clearMatch() {
    this.embedRequest++;
    this.embedLoading = false;
    this.embedRes = null;
    this.embedError = "";
    this.dismissed.clear();
    this.cursor = 0;
  }

  _visibleItems() {
    if (this.mode === "embed") return (this.embedRes?.items || []).filter(t => !this.dismissed.has(t.id));
    return this.sound.filter(this._candidates(), this.sort);
  }

  _candidates() {
    const words = this.text.trim().toLowerCase().split(/\s+/);
    return this.scope().filter(t => !this.dismissed.has(t.id) && words.every(w => t.searchText.includes(w)));
  }

  _onKey(e) {
    if (!this.root.classList.contains("active")) return;
    if (e.key === "Escape" && this.compact && this.peekTags && this.syncBrowser) {
      this.peekTags = false;
      this.syncBrowser();
      e.stopImmediatePropagation();
      return;
    }
    if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || e.isComposing) return;
    if (document.querySelector("dialog[open]")) return;
    if (["INPUT", "TEXTAREA", "SELECT"].includes(document.activeElement?.tagName)) return;
    if (document.activeElement?.closest("#right-inspector, .tag-browser, #query-sound")) return;
    if (document.activeElement?.isContentEditable) return;
    if (e.key === " " && document.activeElement?.matches("button, summary, a")) return;
    if (!["ArrowDown", "ArrowUp", "ArrowRight", " ", "n", "N", "y", "Y"].includes(e.key)) return;
    if (e.repeat && ["y", "n", " "].includes(e.key.toLowerCase())) return;
    if (e.key === " " && audition.track) return;
    const list = this._visibleItems();
    if (list.length === 0) return;

    if (e.key === "ArrowDown") {
      e.preventDefault();
      this.cursor = Math.min(list.length - 1, this.cursor + 1);
      this._updateCursor(true);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      this.cursor = Math.max(0, this.cursor - 1);
      this._updateCursor(true);
    } else if (e.key === " ") {
      e.preventDefault();
      player.play(list[this.cursor], { queue: list });
    } else if (e.key === "ArrowRight") {
      e.preventDefault();
      player.seekRelative(10);
    } else if (e.key.toLowerCase() === "y") {
      e.preventDefault();
      const t = list[this.cursor];
      if (t && !this.selection.has(t.id)) this.selection.toggle(t);
    } else if (e.key.toLowerCase() === "n") {
      e.preventDefault();
      if (audition.track?.id === list[this.cursor].id) audition.stop();
      this.dismissed.add(list[this.cursor].id);
      this.cursor = Math.max(0, Math.min(list.length - 2, this.cursor));
      if (this.mode === "facets") this.updateResults();
      else this.render();
      if (list.length > 1) this._updateCursor(true);
      else this.root.querySelector("#q-restore")?.focus();
    }
  }

  _updateCursor(focus = false) {
    if (this.mode === "facets" && this.cursor >= this.limit) { this.limit += 50; this.updateResults(); }
    this.root.querySelectorAll(".q-row").forEach((el, idx) => {
      el.classList.toggle("cursor", idx === this.cursor);
      if (idx === this.cursor) {
        if (focus) el.focus({ preventScroll: true });
        // A sticky title can obscure a row without taking it outside the scroll box.
        const pane = el.closest(".find-list") || this.root.closest("main");
        const view = pane.getBoundingClientRect();
        const top = Math.max(view.top, this.root.querySelector(".query-toolbar").getBoundingClientRect().bottom);
        const rect = el.getBoundingClientRect();
        if (rect.top < top) pane.scrollTop -= top - rect.top;
        else if (rect.bottom > view.bottom) pane.scrollTop += rect.bottom - view.bottom;
      }
    });
  }

  _resultsTools(list) {
    if (this.dismissed.size) {
      const id = [...this.dismissed].at(-1);
      const items = this.mode === "embed" ? this.embedRes?.items : this.scope();
      const name = items?.find(t => t.id === id)?.title || "";
      return `<span class="q-recovery">
        <button id="q-undo" class="inline-link" title="${htmlMsg("find.undoTitle", esc(name))}">↶ ${htmlMsg("find.undo")}</button>
        <button id="q-restore" class="inline-link">${htmlMsg("find.restore", this.dismissed.size)}</button>
      </span>`;
    }
    return list.length ? `<span class="q-shortcuts"><kbd>↑↓</kbd> ${htmlMsg("query.017")}　<kbd>${htmlMsg("query.018")}</kbd> ${htmlMsg("spotlight.003")}　<kbd>Y</kbd> ${htmlMsg("selection.008")}　<kbd>N</kbd> ${htmlMsg("query.019")}</span>` : "";
  }

  _showMatches() {
    reveal(this.root, ".q-row", { from: { opacity: .35, translate: "0 6px" }, duration: 270, step: 26, delay: 75, limit: 6 });
  }

  _renderResultRows(list, isEmbed) {
    if (!list.length) {
      if (this.dismissed.size) return `<p class="q-empty">${htmlMsg("query.020")}</p>`;
      return `<p class="q-empty">${htmlMsg("query.021")}</p>`;
    }
    return list.map((t, idx) => {
      const bpm = t.bpm ? `${Math.round(t.bpm)} BPM` : "";
      const value = isEmbed
        ? `<div class="q-sim" title="${htmlMsg("query.022")}"><div class="q-sim-track"><span class="q-sim-fill" style="width:${Math.round((t.rel_score || 0) * 100)}%"></span></div>${Number(t.similarity || 0).toFixed(3)}</div>`
        : `<span class="q-tempo mono">${esc(bpm || t.language_zh)}</span>`;
      return `<div class="q-row ${idx === this.cursor ? "cursor" : ""}" tabindex="-1" data-row-idx="${idx}" data-track-id="${t.id}">
        <button type="button" class="q-play" data-play-idx="${idx}" data-preview-id="${t.id}" aria-label="${htmlMsg("library.042", esc(t.title))}">
          <img class="q-cover" src="${esc(t.cover_url)}" loading="lazy" alt="">${playOverlay}
        </button>
        <div class="q-name">
          <button type="button" class="inline-link" data-inspect="${t.id}" title="${htmlMsg("library.043", esc(t.title))}"><strong>${esc(t.title)}</strong></button>
          ${t.artist ? `<button type="button" class="inline-link" data-q-artist="${idx}"><span>${esc(t.artist)}${isEmbed && bpm ? " · " + bpm : ""}</span></button>` : ""}
        </div>
        <div class="q-reasons sf-evidence">${this.mode === "facets" && this.sound.size ? this.sound.summary(t)
          : t.album ? `<button class="inline-link" data-q-album="${idx}" title="${esc(t.album)}">${esc(t.album)}</button>` : ""}</div>
        ${value}
        <div class="q-actions" data-no-preview>
          <button type="button" class="q-listen" data-audition="${t.id}" aria-pressed="${audition.track?.id === t.id}"
            title="${htmlMsg("find.preview")}" aria-label="${htmlMsg("find.preview")}">
            <svg viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M2 12V9a8 8 0 0 1 16 0v3"/><rect x="2" y="10" width="4" height="7" rx="1.5"/><rect x="14" y="10" width="4" height="7" rx="1.5"/></svg>
          </button>
          ${rowActions(t, this.selection, true)}
        </div>
      </div>`;
    }).join("");
  }

  _renderCovers() {
    const covers = this.source ? sampleCovers(this.source.tracks) : this.getCovers();
    if (!covers.length) return "";
    return `<div class="find-fan" role="group" aria-label="${htmlMsg("query.025")}">
      ${covers.map((track, i) => {
        const k = i - (covers.length - 1) / 2;
        const t = k / 8;
        const style = `--fan-offset:${k};--fan-y:${t * t * 40}%;--fan-roll:${t * 29}deg;--fan-rank:${Math.round(20 - Math.abs(k))};--fan-wait:${Math.round(Math.abs(k) * 23)}ms`;
        return `<button type="button" style="${style}" data-inspect="${track.id}" data-preview-id="${track.id}"
          title="${esc(track.title)} · ${esc(track.artist)}" aria-label="${htmlMsg("query.024", esc(track.title), esc(track.artist))}">
          <img src="${esc(track.cover_url)}" alt="" draggable="false" decoding="async">
        </button>`;
      }).join("")}
    </div>`;
  }

  _renderEmbedMain(list) {
    const modeLabel = { local: trText("query.026"), text: trText("query.027"), image: trText("query.028"), multimodal: trText("query.029") };
    return `
      ${this._renderCovers()}
      <label class="embed-prompt" for="embed-text-input">${htmlMsg("query.049")}</label>
      <div class="embed-card" id="embed-drop-zone">
        <div class="embed-inputs ${this.localOnly ? "local-only" : ""}">
          <div class="embed-text-wrap">
            <textarea
              id="embed-text-input" maxlength="4000"
              class="embed-textarea" aria-label="${htmlMsg("query.045")}"
              rows="3"
              placeholder="${this.localOnly ? trText("query.030") : trText("query.031")}"
            >${esc(this.embedText)}</textarea>
          </div>

          <div class="embed-img-slot ${this.embedImageUrl ? "has-img" : ""}" id="embed-img-slot">
            ${this.embedImageUrl
                ? `<img src="${this.embedImageUrl}" alt="${htmlMsg("query.032")}" />
                   <button class="embed-img-rm" id="embed-img-rm" type="button" title="${htmlMsg("query.033")}">×</button>`
                : `<button class="embed-img-pick" id="embed-img-pick" type="button">
                     <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.6"><rect x="3" y="4" width="18" height="16" rx="3"/><circle cx="8.5" cy="9.5" r="1.5"/><path d="m21 15-5-5-11 10"/></svg>
                     <span>${htmlMsg("query.034")}</span>
                   </button>`}
            <input type="file" id="embed-file-input" accept="image/*" hidden />
          </div>
        </div>

        <div class="embed-bar">
          <div class="embed-hint dim">
            <label class="query-local" title="${htmlMsg("query.046")}">
              <input type="checkbox" id="embed-local" ${this.localOnly ? "checked" : ""} ${this.embedLoading ? "disabled" : ""}>
              ${htmlMsg("query.050")}
            </label>
            <label id="embed-calibration" title="${htmlMsg("query.047")}" ${!this.embedImageUrl || this.embedText.trim() ? "hidden" : ""}>
              <input type="checkbox" id="embed-calibrate" ${this.calibrateImage ? "checked" : ""} ${this.embedLoading ? "disabled" : ""}>
              ${htmlMsg("query.051")}
            </label>
          </div>
          <div class="embed-options">
            <select id="embed-limit" aria-label="${htmlMsg("query.048")}" class="lib-select">
              ${[15, 30, 50].map((n) => `<option value="${n}" ${this.embedLimit === n ? "selected" : ""}>${htmlMsg("query.035", n)}</option>`).join("")}
            </select>
            <button class="btn ghost sm" id="embed-clear-btn" ${this.embedText || this.embedImageUrl ? "" : "hidden"} ${this.embedLoading ? "disabled" : ""}>${htmlMsg("selection.021")}</button>
            <button class="btn primary sm" id="embed-run-btn" ${this.embedLoading ? "disabled" : ""}>
              ${this.embedLoading ? trText("query.036") : trText("query.037")}
            </button>
          </div>
        </div>
      </div>

      <p class="query-privacy">${this.localOnly
        ? trText("query.038")
        : trText("query.039")}</p>
      ${this.embedError
          ? `<div class="query-hint-bar" style="border-color:var(--coral);color:var(--coral);">
              <span>${esc(this.embedError)}</span>
            </div>`
          : ""}

      ${this.embedLoading
          ? loading(this.localOnly ? trText("query.040") : trText("query.041"))
          : this.embedRes
            ? `
              <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:10px;gap:12px;flex-wrap:wrap;">
                <div class="muted tnum" style="font-size:13px;">
                  ${htmlMsg("query.043", esc(modeLabel[this.embedRes.mode] || trText("query.042")))} <strong style="color:var(--text)">${list.length}</strong> ${htmlMsg("query.044")}
                </div>
                ${this._resultsTools(list)}
              </div>
              ${this.embedRes.notice ? `<p class="query-local-note" role="status">${esc(this.embedRes.notice)}</p>` : ""}
              <div class="query-results">${this._renderResultRows(list, this.embedRes.mode !== "local")}</div>
            `
            : ""}
    `;
  }

  _renderFacetsMain() {
    return `<div class="find-body">
      <div class="find-search-row">
        <div class="find-keywords-wrap">
          <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.9" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>
          <input class="find-keywords" type="search" id="query-facet-input" value="${esc(this.text)}" placeholder="${htmlMsg("query.052")}" aria-label="${htmlMsg("query.053")}">
        </div>
        <div class="find-search-acts">
          <span id="find-count" class="tnum" role="status"></span>
          <button type="button" class="btn sm" data-condition aria-controls="query-tags"></button>
          <button type="button" class="btn sm ghost" data-reset hidden>${htmlMsg("library.072")}</button>
          <button type="button" class="btn sm ghost" data-save-rules hidden>${htmlMsg("library.074")}</button>
        </div>
      </div>
      <div class="find-chips" id="find-chips" role="group" aria-label="${htmlMsg("find.selected")}" hidden></div>
      <div class="find-workspace">
        <aside class="tag-browser" id="query-tags"></aside>
        <div class="find-matches">
          <div class="find-editor">
            <div class="sf-controls" id="query-sound" hidden></div>
            <button class="inline-link" type="button" data-close-rule aria-label="${htmlMsg("find.close")}">⌃</button>
          </div>
          <div id="find-results"></div>
        </div>
      </div>
    </div>`;
  }

  render(enter = false) {
    const list = this._visibleItems();
    const landing = this.mode === "embed";

    this.root.innerHTML = `
      <div class="container query-page${landing ? " query-landing" : ""}${enter ? " query-arrival" : ""}">
        <header class="query-toolbar">
          <h1 class="section-title"><i lang="en">Find</i> ${htmlMsg("index.013")}</h1>
          <div class="lib-seg" role="group" aria-label="${htmlMsg("query.062")}">
            <button class="lib-seg-btn ${this.mode === "embed" ? "active" : ""}" aria-pressed="${this.mode === "embed"}" data-qmode="embed">${htmlMsg("query.063")}</button>
            <button class="lib-seg-btn ${this.mode === "facets" ? "active" : ""}" aria-pressed="${this.mode === "facets"}" data-qmode="facets">${htmlMsg("query.064")}</button>
          </div>
          ${this.selection.trigger("query-selection")}
        </header>
        ${this.source ? `<div class="q-scope q-library-scope">
          <button class="inline-link" id="q-back-library">${htmlMsg("query.058")}</button>
          <span>${htmlMsg("query.059", this.activePlaylist ? trText("query.054", esc(this.activePlaylist.name)) : trText("query.055"))} <strong class="tnum">${htmlMsg("library.026", this.source.ids.length)}</strong> ${htmlMsg("query.060")}</span>
          <button class="inline-link" id="q-release">${this.activePlaylist ? trText("query.056") : trText("query.057")}</button>
        </div>` : this.activePlaylist ? `<div class="q-scope q-scope-bar">
          <span>${htmlMsg("query.061", esc(this.activePlaylist.name), this.scope().length)}</span>
          <button class="inline-link" id="q-clear-playlist" type="button">${htmlMsg("discovery.011")}</button>
        </div>` : ""}
        <div class="query-layout${landing && (this.embedImageUrl || this.embedLoading || this.embedRes || this.embedError) ? " has-query" : ""}">
          ${this.mode === "embed" ? this._renderEmbedMain(list) : this._renderFacetsMain(list)}
        </div>
      </div>
    `;
    this._bindEvents(list);
    if (enter) {
      reveal(this.root, ".query-toolbar h1", { from: { opacity: .1, translate: "-12px 0" } });
      reveal(this.root, landing ? ".embed-card" : ".find-search-row", { delay: 50, duration: 320 });
      reveal(this.root, ".tag-browser", { from: { opacity: .3, clipPath: "inset(0 0 65% 0)" }, delay: 75 });
      this._showMatches();
    }
  }

  _bindEvents(list) {
    this.root.querySelector("#q-back-library")?.addEventListener("click", () => this.onReturnLibrary());
    this.root.querySelector("#q-clear-playlist")?.addEventListener("click", () => this.onClearPlaylist?.());
    this.root.querySelector("#q-release")?.addEventListener("click", () => {
      this.source = null;
      this.clearMatch();
      this.sound.catalog = null;
      this.limit = 50;
      this.render();
      this.root.querySelector("#query-facet-input, #embed-text-input")?.focus({ preventScroll: true });
    });
    this.root.querySelectorAll("[data-qmode]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const next = btn.dataset.qmode;
        if (next === this.mode) return;
        this.mode = next;
        this.cursor = 0;
        this.dismissed.clear();
        this.root.closest("main").scrollTop = 0;
        this.render(true);
        this.root.querySelector(`[data-qmode="${next}"]`).focus({ preventScroll: true });
      });
    });

    this.syncBrowser = null;
    if (this.mode === "embed") {
      const ta = this.root.querySelector("#embed-text-input");
      const zone = this.root.querySelector("#embed-drop-zone");
      const fileInput = this.root.querySelector("#embed-file-input");

      this.root.querySelector("#embed-local")?.addEventListener("change", e => {
        this.localOnly = e.target.checked;
        try { localStorage.setItem("encore.localOnly", this.localOnly ? "1" : "0"); } catch {}
        if (this.localOnly) {
          this.imageRequest++;
          this.embedImageUrl = null;
        }
        this.clearMatch();
        this.render();
      });
      this.root.querySelector("#embed-calibrate")?.addEventListener("change", (e) => {
        this.calibrateImage = e.target.checked;
      });
      ta?.addEventListener("input", () => {
        this.embedText = ta.value;
        this.root.querySelector("#embed-clear-btn").hidden = !ta.value && !this.embedImageUrl;
        const imageOnly = Boolean(this.embedImageUrl && !ta.value.trim());
        const calEl = this.root.querySelector("#embed-calibration");
        if (calEl) calEl.hidden = !imageOnly;
      });
      ta?.addEventListener("keydown", (e) => {
        if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
          e.preventDefault();
          this.embedText = ta.value;
          this.runEmbed();
        }
      });
      ta?.addEventListener("paste", (e) => {
        const items = e.clipboardData?.items || [];
        for (const it of items) {
          if (it.type && it.type.startsWith("image/")) {
            const f = it.getAsFile();
            if (f) {
              e.preventDefault();
              this._acceptImageFile(f);
              break;
            }
          }
        }
      });

      this.root.querySelector("#embed-img-pick")?.addEventListener("click", () => fileInput?.click());
      fileInput?.addEventListener("change", () => {
        const f = fileInput.files?.[0];
        if (f) this._acceptImageFile(f);
      });
      this.root.querySelector("#embed-img-rm")?.addEventListener("click", () => {
        this.imageRequest++;
        this.clearMatch();
        this.embedImageUrl = null;
        this.render();
      });

      if (zone) {
        zone.addEventListener("dragover", (e) => {
          e.preventDefault();
          zone.classList.add("drag-over");
        });
        zone.addEventListener("dragleave", (e) => {
          if (!zone.contains(e.relatedTarget)) zone.classList.remove("drag-over");
        });
        zone.addEventListener("drop", (e) => {
          e.preventDefault();
          zone.classList.remove("drag-over");
          const f = e.dataTransfer?.files?.[0];
          if (f) this._acceptImageFile(f);
        });
      }

      this.root.querySelector("#embed-limit")?.addEventListener("change", (e) => {
        this.embedLimit = Number(e.target.value) || 30;
      });
      this.root.querySelector("#embed-clear-btn")?.addEventListener("click", () => {
        this.embedText = "";
        this.imageRequest++;
        this.clearMatch();
        this.embedImageUrl = null;
        this.render();
      });
      this.root.querySelector("#embed-run-btn")?.addEventListener("click", () => {
        if (ta) this.embedText = ta.value;
        this.runEmbed();
      });
    } else {
      const panel = this.root.querySelector("#query-tags");
      const toggle = this.root.querySelector("[data-condition]");
      const showCounts = () => {
        const base = this._candidates();
        this.sound.syncTags(panel, base, this.sound.filter(base, this.sort));
      };
      const syncBrowser = () => {
        panel.hidden = this.compact ? !this.peekTags : this.sound.collapsed;
        toggle.setAttribute("aria-expanded", String(!panel.hidden));
        toggle.textContent = panel.hidden ? trText("query.065") : trText("query.066");
        if (!panel.hidden && !panel.hasChildNodes()) this.sound.browseTags(panel, () => {
          toggle.hidden = true;
          panel.hidden = false;
        }, showCounts);
        else if (!panel.hidden) showCounts();
      };
      this.syncBrowser = syncBrowser;
      toggle.onclick = () => {
        if (this.compact) this.peekTags = !this.peekTags;
        else this.sound.collapsed = !this.sound.collapsed;
        syncBrowser();
      };
      const chips = this.root.querySelector("#find-chips");
      const edit = index => {
        this.editing = this.editing === index ? -1 : index;
        this._refreshRules();
        chips.querySelector(`[data-edit="${index}"]`)?.focus({ preventScroll: true });
      };
      chips.onclick = e => {
        const btn = e.target.closest("button");
        if (!btn) return;
        if (btn.hasAttribute("data-edit")) edit(Number(btn.dataset.edit));
        else {
          const index = Number(btn.dataset.drop);
          this.sound.entries.splice(index, 1);
          this.sound.onChange();
          (chips.querySelector(`[data-edit="${Math.min(index, this.sound.size - 1)}"]`) || toggle).focus({ preventScroll: true });
        }
      };
      this.root.querySelector("[data-close-rule]").onclick = () => edit(this.editing);
      this.root.querySelector("#query-sound").onkeydown = e => {
        if (e.key === "Escape") { e.stopPropagation(); edit(this.editing); }
      };
      this.root.querySelector("[data-save-rules]").onclick = this.onSaveRules;
      this.root.querySelector("[data-reset]").onclick = () => {
        this.sound.clearRules();
        toggle.focus({ preventScroll: true });
      };
      syncBrowser();
      const input = this.root.querySelector("#query-facet-input");
      input.oninput = e => {
        if (e.isComposing) return;
        this.text = input.value;
        this.cursor = this.resultScroll = 0;
        this.limit = 50;
        this.updateResults();
      };
      input.oncompositionend = () => {
        if (this.text !== input.value) input.oninput({ isComposing: false });
      };
      this._refreshRules();
      return;
    }
    this._bindRows(this.root, list);
  }

  _bindRows(box,list) {
    bindSongRows(box);
    box.querySelectorAll("[data-play-idx]").forEach((el) => {
      el.addEventListener("click", () => {
        const i = Number(el.dataset.playIdx);
        this.cursor = i;
        this._updateCursor();
        player.play(list[i], { queue: list });
      });
    });
    box.querySelectorAll(".q-row").forEach((row) => {
      row.addEventListener("dblclick", (e) => {
        if (e.target.closest("button:not([data-inspect])")) return;
        const i = Number(row.dataset.rowIdx);
        this.cursor = i;
        this._updateCursor();
        player.play(list[i], { queue: list });
      });
    });
    box.querySelectorAll("[data-q-artist]").forEach(btn => {
      btn.onclick = () => this.onArtist(list[Number(btn.dataset.qArtist)].artist);
    });
    box.querySelectorAll("[data-q-album]").forEach(btn => {
      const t = list[Number(btn.dataset.qAlbum)];
      btn.onclick = () => this.onAlbum(t.album, t.artist);
    });
    box.querySelectorAll("[data-inspect]").forEach(btn => {
      btn.onclick = event => {
        if (event.detail > 1) return;
        const row = btn.closest(".q-row");
        if (row) {
          this.cursor = Number(row.dataset.rowIdx);
          this._updateCursor();
        }
        this.onInspect(Number(btn.dataset.inspect));
      };
    });
    box.querySelectorAll(".q-listen").forEach(btn => {
      btn.onclick = () => {
        this.cursor = Number(btn.closest(".q-row").dataset.rowIdx);
        this._updateCursor();
        audition.toggle(list[this.cursor]);
      };
    });
    const restore = all => {
      const id = [...this.dismissed].at(-1);
      if (all) this.dismissed.clear();
      else this.dismissed.delete(id);
      const i = this._visibleItems().findIndex(t => t.id === id);
      if (i >= 0) this.cursor = i;
      if (this.mode === "facets") this.updateResults();
      else this.render();
      this._updateCursor(true);
    };
    const undo = this.root.querySelector("#q-undo");
    if (undo) undo.onclick = () => restore(false);
    const all = this.root.querySelector("#q-restore");
    if (all) all.onclick = () => restore(true);
    box.querySelectorAll("[data-roam-id]").forEach((el) => {
      el.addEventListener("click", () => {
        this.cursor = Number(el.closest(".q-row").dataset.rowIdx);
        this._updateCursor();
        this.onRoam(Number(el.dataset.roamId));
      });
    });
  }
}
