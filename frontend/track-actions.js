import { trText, htmlMsg } from "./i18n.js";
import { api, esc, toast } from "./utils.js";
import { bindRowFavorites, favoriteButton, favoriteIds, toggleFavorite } from "./favorites.js";
import { player } from "./player.js";
import { audition } from "./audition.js";

// Resolve a recycled virtual row at the time of the gesture. Never retain its index.
const attributes = ["song-id", "track-id", "preview-id", "inspect-id", "sleeve-id", "audition", "roam-id", "sc-play-track"];
const targets = attributes.map(key => `[data-${key}]`).join(",");
const input = "input, textarea, select, [contenteditable=true]";
const paths = {
  play: "M6 4v16l13-8z", preview: "M3 15v-3a9 9 0 0 1 18 0v3M3 12h4v8H5a2 2 0 0 1-2-2zM21 12h-4v8h2a2 2 0 0 0 2-2z",
  next: "M5 5v14l11-7zM19 5v14", queue: "M3 5h15M3 11h11M3 17h7M17 14v8m-4-4h8",
  pick: "M3 7h18l-2 14H5zM8 9V6a4 4 0 0 1 8 0v3", list: "M4 5h10M4 10h7M4 15h4M19 16V6l3 1M19 16a4 3 0 1 1-8 0 4 3 0 1 1 8 0",
  remove: "M5 12h14", fav: "M12 20 4 12C-2 5 7 0 12 7 17 0 26 5 20 12z",
  roam: "M9 12a3 3 0 1 0 6 0 3 3 0 1 0-6 0M3 5a2 2 0 1 0 4 0 2 2 0 1 0-4 0M17 19a2 2 0 1 0 4 0 2 2 0 1 0-4 0M6.5 6.5 10 10m4 4 3.5 3.5",
  similar: "M3 10v4M7 6v12M12 3v18M17 8v8M21 10v4",
  bridge: "M3 16h18M6 20V5m12 15V5M2 12l4-5q6 10 12 0l4 5",
  map: "M4 12a8 8 0 1 0 16 0 8 8 0 1 0-16 0M12 1v5m0 12v5M1 12h5m12 0h5M11 12h2",
  inspect: "M3 4h18v16H3zM14 4v16M7 9h3m-3 4h2", reveal: "M3 5h7l2 3h9v11H3z",
};

export const playOverlay = `<span class="lib-play-ov">
  <svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor" aria-hidden="true">
    <path d="M7 4v16l13-8z"/><path d="M6 5h4v14H6zM14 5h4v14h-4z"/>
  </svg></span>`;

// Refresh just the previous and current rows, including newly mounted virtual rows.
function syncPlayback(root) {
  const current = player.current?.id;
  const selector = `:is(.lib-row, .lib-tile, .q-row):is(.is-current, [data-track-id="${current}"])`;
  root.querySelectorAll(selector).forEach(row => {
    const active = Number(row.dataset.trackId) === current;
    row.classList.toggle("is-current", active);
    row.classList.toggle("is-playing", active && !player.audio.paused);
    if (active) row.setAttribute("aria-current", "true");
    else row.removeAttribute("aria-current");
  });
}

export function bindSongRows(root) {
  bindRowFavorites(root);
  syncPlayback(root);
}

export function rowActions(t, selection, find = false) {
  return `<button type="button" class="${find ? "q-roam" : "lib-text-act"}" data-roam-id="${t.id}"
      aria-label="${htmlMsg("library.051", esc(t.title))}" title="${htmlMsg("library.052")}">
      <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><path d="${paths.roam}"/></svg>
    </button>
    ${selection.button(t)}${favoriteButton(t.id)}
    <button type="button" data-song-menu class="song-more" aria-haspopup="menu"
      title="${htmlMsg("track.actions")}" aria-label="${htmlMsg("track.actions")} · ${esc(t.title)}">
      <svg viewBox="0 0 20 20" width="18" height="18" fill="currentColor" aria-hidden="true">
        <circle cx="4" cy="10" r="1.5"/><circle cx="10" cy="10" r="1.5"/><circle cx="16" cy="10" r="1.5"/>
      </svg>
    </button>`;
}

export class TrackActions {
  constructor(app) {
    this.app = app;
    player.onChange(() => syncPlayback(document));
    document.addEventListener("contextmenu", e => this.open(e));
    document.addEventListener("keydown", e => {
      if (e.key === "ContextMenu" || (e.shiftKey && e.key === "F10")) this.open(e, true);
    }, true);
    document.addEventListener("click", e => {
      if (e.target.closest("[data-song-menu]")) this.open(e, true);
    });
    window.addEventListener("resize", () => this.menu?.hidePopover());
    window.addEventListener("popstate", () => this.menu?.hidePopover());
  }

  open(e, anchored = false) {
    if (e.defaultPrevented || e.target.closest(input)) return;
    const el = e.target.closest(targets);
    if (!el) return;
    const id = Number(attributes.map(key => el.getAttribute("data-" + key)).find(Boolean));
    const app = this.app;
    const t = app.trackById.get(id);
    if (!t) return;
    e.preventDefault();
    e.stopPropagation();
    this.menu?.hidePopover();
    const parent = el.closest("dialog[open], :popover-open");
    const anchor = e.target.closest("button, [tabindex]") || el;
    const r = anchor.getBoundingClientRect();
    const x = anchored ? r.left : e.clientX;
    const y = anchored ? r.bottom : e.clientY;
    const menu = this.menu = document.createElement("div");
    menu.popover = "auto";
    menu.className = "track-menu";
    menu.setAttribute("role", "menu");
    menu.setAttribute("aria-label", trText("track.actions"));
    menu.setAttribute("data-no-preview", "");
    const groups = [
      [["play", "spotlight.003"], ["preview", audition.track?.id === id ? "queue.stop" : "find.preview"],
        ["next", "queue.next"], ["queue", "queue.add"]],
      [["pick", app.selection.has(id) ? "selection.007" : "selection.008"], ["list", "track.playlist"],
        ["fav", favoriteIds.has(id) ? "favorites.001" : "index.028"]],
      [["roam", "index.010"], ["bridge", "track.bridge"], ["map", "track.map"]],
      [["inspect", "track.browse"], ["reveal", "track.reveal"]],
    ];
    const active = app.activePlaylist;
    if (active?.source === "local" && active.track_ids.includes(id)) groups[1].push(["remove", "track.remove"]);
    if (t.has_embedding && app.meta.stats.embedded_count > 1) groups[2].unshift(["similar", "track.similar"]);
    menu.innerHTML = `<header><img src="/api/cover/${id}?size=96" alt=""><div><b>${esc(t.title)}</b><small>${esc(t.artist)}</small></div></header>` +
      groups.map(group => group.map(([key, label]) => `<button type="button" role="menuitem" data-action="${key}" tabindex="-1">
        <svg width="17" height="17" viewBox="0 0 24 24" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" fill="none" aria-hidden="true"><path d="${paths[key]}"/></svg>
        ${htmlMsg(label)}</button>`).join("")).join('<hr role="separator">');
    const buttons = Array.from(menu.querySelectorAll("button"));
    menu.onkeydown = event => {
      event.stopPropagation();
      const idx = buttons.indexOf(document.activeElement);
      const n = buttons.length;
      const to = { ArrowUp: (idx + n - 1) % n, ArrowDown: (idx + 1) % n, Home: 0, End: n - 1 }[event.key];
      if (to != null) {
        event.preventDefault();
        buttons[to].focus();
      } else if (event.key === "Escape" || event.key === "Tab") {
        event.preventDefault();
        menu.hidePopover();
        anchor.focus({ preventScroll: true });
      }
    };
    menu.onbeforetoggle = event => {
      if (event.newState === "closed") {
        if (this.menu === menu) this.menu = null;
        queueMicrotask(() => menu.remove());
      }
    };
    menu.onclick = event => {
      event.stopPropagation();
      const key = event.target.closest("button")?.dataset.action;
      if (!key) return;
      menu.hidePopover();
      const navigate = ["roam", "bridge", "map", "inspect", "similar"].includes(key);
      if (navigate || key === "play" || key === "preview") {
        // The preview strip is inside the focus player, but inert behind other modal dialogs.
        const focus = parent?.closest("#focus-player[open]");
        if (parent?.matches(":popover-open")) parent.hidePopover();
        else if (parent?.matches("dialog[open]") && parent !== focus) parent.close();
        if (navigate) focus?.close();
      }
      this.run(key, t, active).catch(err => toast(err.message));
    };
    (parent || document.body).append(menu);
    menu.showPopover();
    menu.style.left = Math.max(8, Math.min(x, innerWidth - menu.offsetWidth - 8)) + "px";
    menu.style.top = Math.max(8, Math.min(y, innerHeight - menu.offsetHeight - 8)) + "px";
    buttons[0].focus({ preventScroll: true });
  }

  async run(key, t, playlist) {
    const app = this.app;
    switch (key) {
      case "play": return player.playFull(t);
      case "preview": return audition.toggle(t);
      case "next": case "queue": return player.enqueue(t, key === "next");
      case "pick": return app.selection.toggle(t);
      case "fav": return toggleFavorite(t.id);
      case "list": return this.playlists(t);
      case "remove": return this.change(t, playlist, false);
      case "roam": return app.jumpToRoam(t.id);
      case "similar": return app.jumpToQueryObject({ conditions: [
        { type: "reference", id: String(t.id), label: t.title, track: t },
      ] });
      case "map": return app.jumpToMap(t.id);
      case "bridge": return app.jumpToBridge(t);
      case "inspect": return app.inspectTrack(t.id);
      case "reveal": return api(`/api/reveal/${t.id}?revision=${app.meta.revision}`,
        { method: "POST", headers: { "X-Encore-Dialog": "reveal" } });
    }
  }

  async change(track, playlist, add) {
    const url = `/api/playlists/${playlist.id}/tracks/${track.id}?revision=${this.app.meta.revision}`;
    const { changed } = await api(url, { method: add ? "POST" : "DELETE" });
    if (add) toast(changed ? trText("track.queued", playlist.name) : trText("track.duplicate"));
    else if (changed) toast(trText("track.removed", playlist.name));
    await this.app.refreshPlaylists();
  }

  async addMany(tracks, playlist) {
    const ids = tracks.map(t => t.id);
    const { added } = await api(`/api/playlists/${playlist.id}/tracks?revision=${this.app.meta.revision}`, {
      method: "POST", body: JSON.stringify({ track_ids: ids }),
    });
    toast(added ? trText("track.addedCount", added, playlist.name) : trText("track.duplicate"));
    await this.app.refreshPlaylists();
  }

  playlists(target = null) {
    const app = this.app;
    const tracks = Array.isArray(target) ? target.filter(Boolean) : target ? [target] : [];
    const single = tracks.length === 1 ? tracks[0] : null;
    const batch = tracks.length > 1;
    const lists = app.sidebarPlaylists.filter(p => p.source === "local");
    const dialog = document.createElement("dialog");
    dialog.className = "local-playlists";
    dialog.setAttribute("aria-labelledby", "local-heading");
    dialog.innerHTML = `<header><h2 id="local-heading">${htmlMsg(tracks.length ? "track.playlist" : "track.new")}</h2>
      <button class="icon-btn" data-close aria-label="${htmlMsg("history.023")}">×</button></header>
      ${tracks.length ? `<p>${single ? `${esc(single.title)} · ${esc(single.artist)}` : htmlMsg("selection.saveHint", tracks.length)}</p>
        <div class="local-list">${lists.map(p => {
          const allIn = tracks.every(t => p.track_ids.includes(t.id));
          return `<button data-list="${p.id}" ${allIn ? "disabled" : ""}><span>${esc(p.name)}</span>
            <small>${allIn ? htmlMsg("track.duplicate") : htmlMsg("library.026", p.matched_count)}</small></button>`;
        }).join("")}</div>` : `<p>${htmlMsg("track.createHint")}</p>`}
      <form><input type="text" maxlength="64" required aria-label="${htmlMsg("track.name")}" placeholder="${htmlMsg("track.name")}" ${!tracks.length || !lists.length ? "autofocus" : ""}>
        <button class="btn primary" type="submit">${htmlMsg("track.new")}</button></form>
      ${tracks.length ? "" : `<button type="button" class="inline-link" data-import>${htmlMsg("index.015")}</button>`}
      <p role="alert" hidden></p>`;
    const field = dialog.querySelector("input");
    const save = async action => {
      if (dialog.hasAttribute("aria-busy")) return;
      dialog.setAttribute("aria-busy", "true");
      try {
        await action();
        dialog.close();
      } catch (err) {
        const error = dialog.querySelector("[role=alert]");
        error.hidden = false;
        error.textContent = err.message;
      } finally {
        dialog.removeAttribute("aria-busy");
      }
    };
    dialog.onclick = e => {
      const btn = e.target.closest("button");
      if (!btn) return;
      if (btn.hasAttribute("data-close")) dialog.close();
      if (btn.hasAttribute("data-import")) {
        dialog.close();
        app.switchView("manage", { focusImport: true });
      }
      if (btn.dataset.list) {
        const pl = lists.find(p => p.id === Number(btn.dataset.list));
        save(() => batch ? this.addMany(tracks, pl) : this.change(single, pl, true));
      }
    };
    dialog.querySelector("form").onsubmit = e => {
      e.preventDefault();
      const name = field.value.trim();
      if (!name) return field.focus();
      save(async () => {
        const payload = batch ? { name, track_ids: tracks.map(t => t.id) } : { name, track_id: single?.id };
        await api(`/api/playlists/local?revision=${app.meta.revision}`, {
          method: "POST", body: JSON.stringify(payload),
        });
        await app.refreshPlaylists();
        toast(batch ? trText("track.savedCount", name, tracks.length) : trText(single ? "track.queued" : "track.created", name));
      });
    };
    dialog.onclose = () => dialog.remove();
    document.body.append(dialog);
    dialog.showModal();
  }
}
