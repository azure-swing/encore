import { trText } from "./i18n.js";
import { captureRules, prepareRules } from "./smart-lists.js";
import { player } from "./player.js";
import { toast } from "./utils.js";

// An id alone may refer to a different song after a library rebuild.
function identity(t) { return [t.id, t.title, t.artist]; }

export class ListeningSession {
  constructor(app) {
    this.app = app;
    this.prefix = "encore.session.v1:" + app.meta.library_id + ":";
    this.enabled = !this.read("off");
  }

  read(key) {
    try { return JSON.parse(localStorage.getItem(this.prefix + key)); }
    catch { return null; }
  }

  write(key, value) {
    try {
      if (value == null) localStorage.removeItem(this.prefix + key);
      else localStorage.setItem(this.prefix + key, JSON.stringify(value));
    } catch {
      if (!this.warned) toast(trText("session.001"));
      this.warned = true;
    }
  }

  setEnabled(on) {
    this.enabled = on;
    this.write("off", !on);
    if (!on) {
      for (const k of ["queue", "cursor", "browse"]) this.write(k, null);
      this.queue = this.browse = null;
    } else this.save();
  }

  match(item) {
    const t = this.app.trackById.get(item?.[0]);
    return t && item[1] === t.title && item[2] === t.artist ? t : null;
  }

  async start() {
    const app = this.app;
    const handleChange = e => {
      if (e.key === this.prefix + "off") {
        this.enabled = !this.read("off");
        this.queue = this.browse = null;
      }
    };
    window.addEventListener("storage", handleChange);
    if (this.enabled && app.trackById.size) {
      const cursor = this.read("cursor");
      const track = this.match(cursor?.song);
      if (track && !player.current) {
        const items = this.read("queue");
        const queue = Array.isArray(items) ? items.map(i => this.match(i)).filter(Boolean) : [];
        if (!queue.includes(track)) queue.unshift(track);
        player.restore(track, queue, Number.isFinite(cursor.seconds) ? Math.max(0, cursor.seconds) : 0, {
          index: cursor.index, origin: cursor.origin, priority: cursor.priority,
        });
        this.queue = queue;
      }
      const state = this.read("browse");
      if (state?.rules && !app.smart.request && !location.search) {
        const request = ++app.smart.request;
        try {
          const apply = await prepareRules(app, state.rules);
          if (request === app.smart.request && this.enabled) {
            apply();
            this.browse = state;
            app.smart.active = app.smart.items.find(i => i.id === state.smart)?.id;
            let pos = state.position;
            const song = this.match(state.anchor);
            if (pos && typeof pos === "object") {
              const index = song ? app.libraryView._filteredRows().findIndex(t => t.id === song.id) : -1;
              pos = { index: index < 0 ? Math.max(0, Number(pos.index) || 0) : index, delta: Number(pos.delta) || 0 };
            }
            app.scrollPositions.set("library", pos || 0);
            if (state.open) app.switchView("library");
          }
        } catch { toast(trText("session.002")); }
      }
    }
    player.onChange(() => this.savePlayer());
    player.audio.addEventListener("timeupdate", () => {
      if (performance.now() - (this.lastWrite || 0) >= 5000) this.savePlayer();
    });
    window.addEventListener("pagehide", () => this.save());
    document.addEventListener("visibilitychange", () => { if (document.hidden) this.save(); });
  }

  rememberPosition() {
    const lib = this.app.libraryView;
    if (!this.enabled || !lib.viewport.active) return;
    const position = lib.viewport.position();
    const anchor = lib._filtered[position?.index];
    const rules = captureRules(lib);
    const input = lib.root.querySelector("#lib-search-input");
    if (input) rules.search = input.value;
    this.browse = { position, rules, anchor: anchor && identity(anchor), smart: this.app.smart.active };
  }

  savePlayer() {
    if (!this.enabled || !player.current) return;
    this.lastWrite = performance.now();
    // Only serialize the full queue on replacement, never on progress ticks.
    if (this.queue !== player.queue) {
      this.write("queue", player.queue.map(t => identity(this.app.trackById.get(t.id) || t)));
      this.queue = player.queue;
    }
    this.write("cursor", { song: identity(player.current), seconds: player.pendingSeekSec ?? player.audio.currentTime,
      index: player.queueIdx, origin: player.queueOrigin, priority: player.priorityCount });
  }

  save() {
    if (!this.enabled) return;
    this.savePlayer();
    const open = this.app.currentView === "library";
    if (open) this.rememberPosition();
    if (this.browse && this.browse.rules.playlist === (this.app.activePlaylist?.id ?? null)) {
      this.write("browse", { ...this.browse, open });
    } else if (!open) {
      const rules = captureRules(this.app.libraryView);
      this.write("browse", { rules, open: false, position: 0 });
    }
  }
}
