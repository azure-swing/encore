import { trText, htmlMsg } from "./i18n.js";
import { api, esc } from "./utils.js";
import { player } from "./player.js";

// Ctrl+K searches the entire library. A picker (bridge or roam) stays inside
// its playlist. Filtering after the server's result limit would miss matches.
export class Spotlight {
  constructor({ onDetail, onRoam }) {
    this.onDetail = onDetail;
    this.onRoam = onRoam;
    this.dialog = document.getElementById("spotlight-modal");
    this.input = document.getElementById("spotlight-input");
    this.box = document.getElementById("spotlight-results");
    this.status = document.getElementById("spotlight-status");
    this.serial = 0;
    this.input.addEventListener("input", e => this._schedule(e.isComposing));
    this.input.addEventListener("compositionend", () => this._schedule());
    this.input.addEventListener("keydown", e => this._navigate(e));
    this.dialog.querySelector("#spotlight-close").onclick = () => this.dialog.close();
    this.dialog.addEventListener("click", e => {
      if (e.target !== this.dialog) return;
      const b = this.dialog.getBoundingClientRect();
      if (e.clientX < b.left || e.clientX > b.right || e.clientY < b.top || e.clientY > b.bottom) this.dialog.close();
    });
    this.dialog.addEventListener("close", () => {
      if (this.dialog.open) return;
      clearTimeout(this.timer);
      this.serial++;
      this.items = [];
      this.choose = null;
      this.box.replaceChildren();
    });
    this.box.addEventListener("click", e => {
      const row = e.target.closest("[data-sp-idx]");
      if (row) this._activate(Number(row.dataset.spIdx), e.target.closest("button")?.dataset.action);
    });
    this.box.addEventListener("focusin", e => {
      const row = e.target.closest("[data-sp-idx]");
      if (row) this._highlight(Number(row.dataset.spIdx));
    });
  }

  open(choose, placeholder, playlist) {
    this.choose = choose;
    this.playlist = choose ? playlist : null;
    this.input.placeholder = placeholder;
    this.input.setAttribute("aria-label", placeholder);
    this.input.value = "";
    const scope = this.playlist?.name || trText("spotlight.001");
    this.dialog.querySelector("#spotlight-foot").innerHTML = `
      <span title="${esc(scope)}">${esc(scope)}</span>
      <span>${htmlMsg("spotlight.004", choose ? trText("spotlight.002") : trText("spotlight.003"))}</span>`;
    this.box.replaceChildren();
    this.dialog.showModal();
    this.input.focus();
    this._schedule(false, true);
  }

  _schedule(composing = false, immediate = false) {
    // Invalidate old results on input, before debounce or IME composition ends.
    clearTimeout(this.timer);
    const serial = ++this.serial;
    this.items = [];
    this.enterWhenReady = false;
    this.input.removeAttribute("aria-activedescendant");
    this.box.inert = true;
    this.box.setAttribute("aria-busy", "true");
    this.status.hidden = true;
    if (composing) return;
    if (immediate) this._search(serial);
    else this.timer = setTimeout(() => this._search(serial), 100);
  }

  async _search(serial) {
    const params = new URLSearchParams({ q: this.input.value.trim(), limit: "18" });
    if (this.playlist) params.set("playlist_id", this.playlist.id);
    let items = [], notice = trText("spotlight.005");
    try {
      items = (await api(`/api/search?${params}`)).items || [];
    } catch (err) {
      notice = err.message || trText("spotlight.006");
    }
    if (serial !== this.serial || !this.dialog.open) return;
    this.items = items;
    this.box.inert = false;
    this.box.setAttribute("aria-busy", "false");
    this.status.textContent = items.length ? "" : notice;
    this.status.hidden = Boolean(items.length);
    this.box.innerHTML = items.map((t, i) => `
      <div class="sp-item" role="row" id="sp-result-${i}" data-song-id="${t.id}" data-sp-idx="${i}">
        <div class="sp-track" role="gridcell">
          <button class="sp-item-hit" type="button" data-sp-hit="${i}">
            <img src="${esc(t.cover_url)}" alt="" loading="lazy"/>
            <span class="sp-item-main">
              <span class="sp-item-title">${esc(t.title)}</span>
              <span class="sp-item-sub">${esc(t.artist)}${t.bpm ? ` · ${Math.round(t.bpm)} BPM` : ""}
                ${t.cluster_name && (t.has_tags || t.has_embedding) ? ` · <span style="--family:${esc(t.cluster_color)}">${esc(t.cluster_name)}</span>` : ""}
              </span>
            </span>
          </button>
        </div>
        <div class="sp-item-acts" role="gridcell">
          ${this.choose ? `<span class="sp-select">${htmlMsg("spotlight.002")}</span>` : `
            <button class="sp-act-btn" type="button" data-action="detail" title="${htmlMsg("spotlight.007")}">${htmlMsg("spotlight.009")}</button>
            <button class="sp-act-btn" type="button" data-action="roam" title="${htmlMsg("spotlight.008")}">${htmlMsg("index.010")}</button>`}
        </div>
      </div>
    `).join("");
    this.box.scrollTop = 0;
    if (items.length) this._highlight(0);
    if (this.enterWhenReady) this._activate(0);
  }

  _navigate(e) {
    if (e.isComposing || e.altKey || e.ctrlKey || e.metaKey) return;
    if (e.key === "Enter") {
      e.preventDefault();
      if (this.box.inert) this.enterWhenReady = true;
      else this._activate(this.index);
    } else if (["ArrowUp", "ArrowDown"].includes(e.key) && this.items.length) {
      e.preventDefault();
      const n = this.items.length;
      this._highlight((this.index + (e.key === "ArrowUp" ? -1 : 1) + n) % n);
    }
  }

  _highlight(index) {
    this.box.querySelector('[aria-selected="true"]')?.setAttribute("aria-selected", "false");
    const row = this.box.children[index];
    this.index = index;
    row.setAttribute("aria-selected", "true");
    this.input.setAttribute("aria-activedescendant", row.id);
    row.scrollIntoView({ block: "nearest" });
  }

  _activate(index, action) {
    const track = this.items[index];
    if (!track || !this.dialog.open) return;
    this.dialog.close();
    if (action === "detail") this.onDetail(track);
    else if (action === "roam") this.onRoam(track);
    else if (this.choose) this.choose(track);
    else player.play(track, { queue: this.items, origin: { view: "search" } });
  }
}
