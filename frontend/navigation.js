import { trText } from "./i18n.js";
import { toast } from "./utils.js";

const pick = (obj, keys) => Object.fromEntries(keys.map(key => [key, obj[key]]));
const entries = sound => sound.entries.map(c => ({ ...c })); // Answer maps are immutable.
const main = () => document.getElementById("app-main");

function captureView(app) {
  const view = app.currentView;
  const lib = app.libraryView, query = app.queryView;
  switch (view) {
    case "home":
      return { featureIdx: app.discoveryView.featureIdx, insightIdx: app.discoveryView.insightIdx };
    case "library":
      return {
        position: lib.viewport.position(), smart: app.smart.active,
        rules: entries(lib.sound), spices: [...lib.spiceFilter],
        fields: pick(lib, ["search", "sort", "filterMode", "quadFilter", "brushRect", "coverMode",
          "coverSize", "compact", "heroCollapsed", "compassFloating", "rulesOpen"]),
      };
    case "query":
      return {
        fields: pick(query, ["mode", "source", "text", "sort", "limit", "cursor", "editing",
          "embedText", "embedImageUrl", "embedRes", "embedError", "embedLimit", "calibrateImage"]),
        tags: pick(query.sound, ["category", "tagQuery", "tagScroll", "collapsed", "browseHideZero"]),
        top: query.root.querySelector(".find-list")?.scrollTop ?? query.resultScroll,
        rules: entries(query.sound), skipped: [...query.dismissed],
      };
    case "artist": return { ...app.artistView.route };
    case "roam":
      if (!app.roamView.data) return null;
      return { ...pick(app.roamView, ["data", "lens", "excludeSameArtist", "selectedNbIdx", "inspectorTab"]),
        trail: [...app.roamView.trail] };
    case "bridge": return pick(app.bridgeView, ["src", "dst", "alt", "result", "hop", "avoidSameArtist"]);
    case "map": return app.mapView.navigationState();
    case "crate": return app.crateView.navigationState();
    default: return null;
  }
}

function capture(app) {
  const inspector = app.rightInspector;
  const pl = app.activePlaylist;
  return {
    view: app.currentView, page: captureView(app), scroll: main().scrollTop,
    playlist: pl?.id ?? null, playlistTracks: pl?.track_ids,
    inspector: inspector.isOpen && inspector.currentId ? {
      id: inspector.currentId, scroll: inspector.body.scrollTop,
      expanded: inspector.body.querySelector(".acoustic-fold")?.open, trail: [...inspector.trail],
    } : null,
  };
}

// Only an opaque key goes into browser history. No user content or file paths
// are serialized. A reload, language change or library refresh retires old keys.
export class PageHistory {
  constructor(app) {
    this.app = app;
    this.prev = document.getElementById("nav-back");
    this.next = document.getElementById("nav-forward");
    this.prev.onclick = () => this.back();
    this.next.onclick = () => { if (!this.next.disabled) history.forward(); };
    this.version = 0;
    history.scrollRestoration = "manual";
    this.reset();
    window.addEventListener("popstate", e => this.revisit(e.state?.encorePage));
  }

  newKey() {
    return crypto.randomUUID?.() ?? `${Date.now()}-${this.version}`;
  }

  reset() {
    this.version++;
    this.pending = null;
    this.steps = [{ key: this.newKey() }];
    this.index = 0;
    history.replaceState({ encorePage: this.steps[0].key }, "");
    this.sync();
  }

  get previousView() { return this.steps[this.index - 1]?.snapshot?.view; }

  back() {
    if (!this.index) return false;
    history.back();
    return true;
  }

  // A playlist or smart list changes several views synchronously before navigation.
  mark() {
    this.pending ??= capture(this.app);
    queueMicrotask(() => { this.pending = null; });
  }

  visit(name, targeted) {
    if (!this.pending && !targeted && this.app.currentView === name) return;
    this.version++;
    this.steps[this.index].snapshot = this.pending || capture(this.app);
    this.pending = null;
    const key = this.newKey();
    this.steps.splice(this.index + 1, Infinity, { key });
    if (this.steps.length > 48) this.steps.shift();
    this.index = this.steps.length - 1;
    history.pushState({ encorePage: key }, "");
    this.sync();
  }

  sync() {
    const prev = this.steps[this.index - 1]?.snapshot;
    const label = prev?.view === "library" && prev.page?.fields.filterMode === "fav" && !prev.playlist && !prev.page.smart
      ? trText("nav.favorites") : prev && document.querySelector(`.side-tab[data-view="${prev.view}"]`)?.getAttribute("aria-label");
    this.prev.disabled = !this.index;
    this.next.disabled = this.index === this.steps.length - 1;
    this.prev.title = label ? trText("nav.return", label) : trText("nav.back");
    this.next.title = trText("nav.forward");
  }

  async revisit(key) {
    const index = this.steps.findIndex(step => step.key === key);
    if (index < 0) return this.reset();
    if (index === this.index) return;
    const app = this.app;
    const state = this.steps[index].snapshot;
    const ticket = ++this.version;
    const stillHere = () => ticket === this.version;
    this.steps[this.index].snapshot = capture(app);
    this.index = index;
    this.sync();
    const { view, page, inspector } = state;
    const pl = state.playlist == null ? null : app.sidebarPlaylists.find(p => p.id === state.playlist);
    // An edited or removed scope must never expose stale songs from an old result set.
    const changed = state.playlist != null && (!pl || pl.track_ids.length !== state.playlistTracks.length ||
      pl.track_ids.some((id, i) => id !== state.playlistTracks[i]));
    try {
      if (changed) {
        app.switchView("manage", { revisiting: true });
        toast(trText("smart-lists.001"));
        return;
      }
      app._setActivePlaylist(pl);
      const custom = page != null;
      const ready = app.switchView(view, { targeted: custom, revisiting: true });
      if (custom && !ready) return;
      app.rightInspector.setOpen(Boolean(inspector));
      if (view === "library") {
        const lib = app.libraryView;
        app.smart.active = app.smart.items.some(i => i.id === page.smart) ? page.smart : null;
        lib.sound.reset();
        lib.sound.entries = page.rules;
        Object.assign(lib, page.fields);
        lib.spiceFilter = new Set(page.spices);
        lib.ensureLoaded(page.position);
        app.smart.sync();
      } else if (view === "query") {
        const q = app.queryView;
        q.resetIndex(false);
        Object.assign(q, page.fields);
        Object.assign(q.sound, page.tags, { entries: page.rules });
        q.resultScroll = page.top;
        q.dismissed = new Set(page.skipped);
        q.render();
      } else if (view === "home") {
        app.homeRequest++;
        if (!app.homeData) {
          const payload = await app._fetchHomePayload();
          if (!stillHere()) return;
          app.homeData = payload;
        }
        Object.assign(app.discoveryView, page);
        if (app.trackById.size) app.discoveryView.setData(app.homeData, {
          galaxy: app.galaxy, playlist: app.activePlaylist, preserveIndices: true,
        });
        else app.renderHome();
      } else if (view === "artist") {
        await app.artistView.load({ ...page, scroll: state.scroll });
      } else if (view === "roam") {
        app.roamView.restoreNavigation(page);
      } else if (view === "bridge") {
        app.bridgeView.request++;
        Object.assign(app.bridgeView, page);
        if (page.result) app.bridgeView.render();
        else await app.bridgeView.ensureReady(page.src);
      } else if (view === "map") {
        await app.mapView.restoreNavigation(page, stillHere);
      } else if (view === "crate") {
        await app.crateView.restoreNavigation(page);
      }
      if (!stillHere()) return;
      if (view !== "library") main().scrollTop = state.scroll;
      if (inspector) await app.rightInspector.restoreNavigation(inspector);
    } catch (error) {
      if (stillHere()) toast(error.message);
    }
  }
}
