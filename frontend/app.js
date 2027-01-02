import { trText, htmlMsg, initLanguage, setLanguage } from "./i18n.js";
import { api, applyCoverAmbient, bindLibrary, esc, hasCoverAmbient, setAmbientColor, toast } from "./utils.js";
import { needsTracks, showCollectionPrompt } from "./onboarding.js";
import { loading, takeCover, cancelTransfer, landCover } from "./motion.js";
import { favoriteIds, onFavoritesChange, refreshFavorites } from "./favorites.js";
import { applyTheme, initTheme } from "./theme.js";
import { ACCENT_HEX, quadIdOf, quadLabelOf } from "./palette.js";
import { player } from "./player.js";
import { QueuePanel } from "./queue-panel.js";
import { FocusPlayer } from "./focus-player.js";
import { TrackActions } from "./track-actions.js";
import { localShelf, DiscoveryView } from "./discovery.js";
import { LibraryView } from "./library.js";
import { RoamView } from "./roam.js";
import { BridgeView } from "./bridge.js";
import { MapView } from "./map.js";
import { PortraitView } from "./portrait.js";
import { CrateView } from "./crate.js";
import { ShowcaseView } from "./showcase.js";
import { sampleCovers } from "./cover-tint.js";
import { QueryView } from "./query.js";
import { ArtistView } from "./artist.js";
import { ManageView } from "./manage.js";
import { SettingsView } from "./settings.js";
import { audition } from "./audition.js";
import { Selection } from "./selection.js";
import { Spotlight } from "./spotlight.js";
import { RightInspector } from "./inspector.js";
import { SmartLists, captureRules, prepareRules } from "./smart-lists.js";
import { ListeningSession } from "./session.js";
import { Compare } from "./compare.js";
import { PageHistory } from "./navigation.js";
import { ListeningHistory } from "./history.js";

function shuffled(list) {
  const arr = [...(list || [])];
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

class App {
  constructor() {
    this.meta = null;
    this.galaxy = null;
    this.trackById = new Map();
    this.homeData = null;
    this.quickPicks = [];
    this._homeSeed = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    this._shuffledGalaxyPoints = [];
    this._queryCoversCache = new Map();
    this.currentView = "home";
    this.scrollPositions = new Map();
    this.homeRequest = 0;
    this.hoverTimer = null;
  }

  async init() {
    await initLanguage();
    initTheme();
    document.querySelectorAll("[data-theme-opt]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const next = applyTheme(btn.dataset.themeOpt);
        toast(next === "light" ? trText("app.001") : trText("app.002"));
      });
    });

    document.getElementById("view-home").innerHTML = loading(trText("app.003"), "record");
    await this._loadData();
    bindLibrary(this.meta.library_id);
    refreshFavorites().catch(() => {});

    this.selection = new Selection({
      player, tracks: this.trackById,
      libraryId: this.meta.library_id, legacy: this.meta.default_library,
      getMiniPoints: () => this.crateView.payload?.summary?.mini_points,
    });
    const related = id => (this.trackById.get(id)?.nn || [])
        .filter(n => !this.activePlaylist || this.activePlaylist.track_ids.includes(n))
        .map(n => this.trackById.get(n)).filter(Boolean);
    const onRoam = (id) => this.jumpToRoam(id);
    const onBridge = (track) => this.jumpToBridge(track);
    const onArtist = (name) => this.jumpToArtist(name);
    const onAlbum = (alb, art) => this.jumpToAlbum(alb, art);
    const onJumpToQuery = cond => this.jumpToQueryObject({ conditions: cond ? [cond] : [] });
    const onInspect = (id) => this.rightInspector.loadTrack(id, { autoOpen: true });
    const onOpenManage = () => this.switchView("manage");
    const onOpenSettings = (opts) => this.switchView("settings", opts);
    const onOpenShowcase = () => this.switchView("showcase");
    const onClearPlaylist = () => {
      const roamCenterId = this.currentView === "roam" ? this.roamView.data?.center?.id : null;
      const bridgeSrc = this.currentView === "bridge" ? this.bridgeView.src : null;
      const bridgeDst = this.currentView === "bridge" ? this.bridgeView.dst : null;
      this._setActivePlaylist(null);
      if (this.currentView === "roam") {
        if (roamCenterId) this.loadRoam(roamCenterId);
        else this.switchView("roam", { revisiting: true });
      } else if (this.currentView === "bridge") {
        if (bridgeSrc && bridgeDst && bridgeSrc.id !== bridgeDst.id) {
          this.bridgeView.src = bridgeSrc;
          this.bridgeView.dst = bridgeDst;
          this.bridgeView.compute();
        } else {
          this.bridgeView.ensureReady(bridgeSrc);
        }
      }
    };
    const onScope = (id) => this._setActivePlaylist(this.sidebarPlaylists.find(pl => pl.id === id) || null);

    this.rightInspector = new RightInspector(document.getElementById("right-inspector"), {
      onInspected: id => this.libraryView?.markInspected(id),
      getPlaylist: () => this.activePlaylist,
      getMeta: () => this.meta,
      pitchCache: () => this.libraryView.pitchLines,
      selection: this.selection,
      related,
      onRoam, onBridge, onArtist, onAlbum, onJumpToQuery,
    });

    this.history = new ListeningHistory(this);
    this.discoveryView = new DiscoveryView(document.getElementById("view-home"), {
      onRediscover: () => this.history.paint(),
      getMeta: () => this.meta,
      onOpenLibrary: () => this.switchView("library"),
      getTrack: (id) => this.trackById.get(id) || null,
      onArtist, onInspect,
      onOpenQuery: (queryObj) => this.jumpToQueryObject(queryObj),
      onOpenMap: (preset) => this.jumpToMapPreset(preset),
      onOpenShowcase, onOpenManage, onOpenSettings, onClearPlaylist,
      onShuffleShelf: () => this._shuffleHomeShelf(),
    });

    this.libraryView = new LibraryView(document.getElementById("view-library"), {
      selection: this.selection,
      meta: this.meta,
      galaxy: this.galaxy,
      onRoam, onArtist, onAlbum, onInspect,
      getPlaylist: () => this.activePlaylist,
      onClearPlaylist,
      onRefine: ids => {
        if (!this.switchView("query", { targeted: true })) return;
        this.queryView.openLibraryResults(ids);
      },
      onOpenManage,
      onAddMusic: () => this.switchView("home"),
    });

    this.roamView = new RoamView(document.getElementById("view-roam"), {
      onPick: () => this.openSpotlight(track => this.jumpToRoam(track.id), trText("app.004")),
      selection: this.selection,
      meta: this.meta,
      onClearPlaylist,
      onJumpToQuery,
      onJumpToBridge: onBridge,
      onJumpToMap: (id) => this.jumpToMap(id),
      onMapTrail: steps => this.showRoute(steps),
      onArtist, onAlbum,
      onRandomRoam: () => this.randomRoam(),
      onStep: () => this.navigation?.visit("roam", true),
    });
    this.bridgeView = new BridgeView(document.getElementById("view-bridge"), {
      selection: this.selection,
      onClearPlaylist,
      onMap: steps => this.showRoute(steps),
      openSpotlight: (cb, placeholder) => this.openSpotlight(cb, placeholder),
      onRoam,
    });
    this.mapView = new MapView(document.getElementById("view-map"), {
      onClearPlaylist, onRoam,
    });
    this.mapView.setGalaxy(this.galaxy);

    this.portraitView = new PortraitView(document.getElementById("view-portrait"), {
      onRoam, onJumpToQuery,
      onSwitchAlmanac: () => this.switchView("showcase"),
    });
    this.crateView = new CrateView(document.getElementById("view-crate"), {
      selection: this.selection,
      onScope, onRoam, onBridge, onArtist, onAlbum, onJumpToQuery, onOpenManage, onOpenSettings, onOpenShowcase,
    });
    this.showcaseView = new ShowcaseView(document.getElementById("view-showcase"), {
      onScope, onRoam,
      onBridge: (src, dst) => this.connectTracks(src, dst),
      onArtist, onJumpToQuery,
      onOpenCrate: () => this.switchView("crate"),
      onOpenPortrait: () => this.switchView("portrait"),
      onOpenManage, onOpenSettings,
    });
    this.queryView = new QueryView(document.getElementById("view-query"), {
      getMeta: () => this.meta,
      getTracks: () => this.libraryView.rows,
      onSaveRules: () => this.smart.saveQuery(this.queryView),
      onReturnLibrary: () => {
        if (this.navigation?.previousView === "library" && this.navigation.back()) return;
        this.switchView("library");
        this.libraryView.root.querySelector("#lib-refine")?.focus({ preventScroll: true });
      },
      getCovers: () => {
        if (this.activePlaylist) {
          const pid = String(this.activePlaylist.id);
          if (!this._queryCoversCache.has(pid)) {
            this._queryCoversCache.set(pid, shuffled(this.activePlaylist.track_ids));
          }
          return sampleCovers(this._queryCoversCache.get(pid), 17, (id) => this.trackById.get(id));
        }
        return sampleCovers(this._shuffledGalaxyPoints, 17, (p) => this.trackById.get(p.id));
      },
      selection: this.selection,
      onClearPlaylist,
      onInspect, onRoam, onArtist, onAlbum,
    });
    this.artistView = new ArtistView(document.getElementById("view-artist"), {
      related,
      selection: this.selection,
      onBack: () => { if (!this.navigation?.back()) this.switchView("library"); },
      onRoam, onArtist, onAlbum, onJumpToQuery, onInspect,
    });
    this.manageView = new ManageView(document.getElementById("view-manage"), {
      getMeta: () => this.meta,
      onOpenLibrary: () => this._openPlaylist(null),
      onReloadLibrary: async () => {
        await this._loadData();
        this.navigation?.reset();
        const rules = captureRules(this.libraryView);
        this.history.load();
        this.selection.refreshTracks();
        this.roamView.meta = this.meta;
        if (this.currentView !== "roam") this.roamView.data = null;
        this.libraryView.meta = this.meta;
        this.libraryView.galaxy = this.galaxy;
        this.libraryView.clusterMap = new Map(this.meta.clusters.map((c) => [c.id, c]));
        this.libraryView.sound.reset();
        this.queryView.resetIndex();
        this.libraryView._prepareRows();
        this.portraitView.data = null;
        this.portraitView.quiz = null;
        this.crateView.invalidate();
        this.showcaseView.invalidate();
        this.mapView.setGalaxy(this.galaxy);
        if (rules.entries.length) {
          const request = ++this.smart.request;
          const generation = this.libraryView.sound.generation;
          try {
            const apply = await prepareRules(this, rules);
            if (request === this.smart.request && generation === this.libraryView.sound.generation) apply();
          } catch {
            this.smart.active = null;
            toast(trText("app.005"));
          }
        }
        if (document.getElementById("view-empty").classList.contains("active")) {
          this.switchView(this.currentView);
          return;
        }
        if (this.currentView === "home") this.renderHome();
        if (this.currentView === "library") this.libraryView.render(document.getElementById("app-main").scrollTop);
        if (this.currentView === "map") this.mapView.ensureLoaded();
      },
      onOpenSettings,
      onPlaylistsChanged: items => this.applyPlaylists(items),
      onOpenPlaylistLibrary: (pl) => {
        this._openPlaylist(pl);
      },
      onOpenPlaylistMap: (pl) => {
        this.navigation?.mark();
        this._setActivePlaylist(pl);
        this.switchView("map");
      },
    });
    this.session = new ListeningSession(this);
    this.settingsView = new SettingsView(document.getElementById("view-settings"), this.session, this.history, {
      onLanguageChange: (pref) => this.switchLanguage(pref),
    });

    this.queuePanel = new QueuePanel(this);
    this.focusPlayer = new FocusPlayer(this);
    this.trackActions = new TrackActions(this);
    this.selection.onSavePlaylist = (tracks) => this.trackActions.playlists(tracks);
    player.getQueueOrigin = () => ({
      view: this.currentView, playlist: this.activePlaylist?.id,
      artist: this.currentView === "artist" ? this.artistView.route?.name : undefined,
    });
    player.onRoamClick = onRoam;
    player.onEmptyPlay = () => {
      const list = this.libraryView?._filteredRows?.() || [...this.trackById.values()];
      if (list.length === 0) return;
      const pick = list[Math.floor(Math.random() * list.length)];
      player.play(pick, { queue: list });
      toast(trText("app.006", pick.title));
    };
    player.onDetailClick = (forceOpen = null) => {
      if (forceOpen === true) {
        if (player.current) this.inspectTrack(player.current.id);
      } else {
        this.rightInspector.toggle();
        if (this.rightInspector.isOpen && player.current) {
          this.rightInspector.loadTrack(player.current.id);
        }
      }
    };
    player.onArtistClick = onArtist;
    let lastPlayingId = player.current?.id;
    player.onChange(cur => {
      if (!cur || !player.isMainPlaying() || cur.id === lastPlayingId) return;
      const inspector = this.rightInspector;
      const following = inspector.currentId === lastPlayingId;
      lastPlayingId = cur.id;
      if (following && inspector.isOpen && !inspector.panel.contains(document.activeElement) &&
          !["roam", "crate", "showcase"].includes(this.currentView)) inspector.loadTrack(cur.id);
    });

    this._bindGlobal();
    this._bindHoverPreview();
    this.sidebarPlaylists = [];
    this.activePlaylist = null;
    document.getElementById("sidebar-pl-add-btn").onclick = () => this.trackActions.playlists();
    this.smart = this.libraryView.smart = new SmartLists(this);
    this.selection.compare = new Compare(this);
    this.renderHome();
    if (new URLSearchParams(location.search).get("view") === "explore") {
      if (this.switchView("showcase", { targeted: true })) this.showcaseView.ensureLoaded(false, true);
    }
    await Promise.all([this.refreshPlaylists(), this.smart.load(), this.history.load()]);
    await this.session.start();
    this.navigation = new PageHistory(this);
    if (this.meta.task_active) this.manageView.ensureLoaded();
  }

  async refreshPlaylists() {
    try {
      const res = await api("/api/playlists");
      this.manageView.playlists = res.items;
      this.applyPlaylists(res.items);
      if (this.currentView === "manage") this.manageView.render();
    } catch (err) {
      toast(err.message);
    }
  }

  applyPlaylists(items) {
    this.sidebarPlaylists = Array.isArray(items) ? items : [];
    const previous = this.activePlaylist;
    if (previous) this._setActivePlaylist(this.sidebarPlaylists.find(pl => pl.id === previous.id));
    this._renderSidebarPlaylists();
    if (this.currentView !== "crate") this.crateView.invalidate();
    if (this.currentView !== "showcase") this.showcaseView.invalidate();
    if (previous !== this.activePlaylist) {
      if (this.currentView === "library") this.libraryView.render(this.libraryView.viewport.position());
      if (["roam", "bridge", "crate", "map", "showcase"].includes(this.currentView)) {
        if (this.currentView === "showcase") this.showcaseView.invalidate();
        this.switchView(this.currentView, { revisiting: true });
      }
    }
  }

  inspectTrack(id) {
    if (["roam", "crate", "showcase"].includes(this.currentView)) this.switchView("library");
    this.rightInspector.loadTrack(id, { autoOpen: true });
  }

  _openPlaylist(pl) {
    this.navigation?.mark();
    if (this.smart.active || pl?.id !== this.activePlaylist?.id) this.libraryView.resetFilters();
    this.smart.active = null;
    this._setActivePlaylist(pl);
    this.libraryView.filterMode = "all";
    this.switchView("library");
  }

  _setActivePlaylist(pl) {
    const next = Array.isArray(pl?.track_ids) ? pl : null;
    const prev = this.activePlaylist;
    if (prev === next || (prev && next && prev.id === next.id && prev.name === next.name &&
        prev.track_ids.length === next.track_ids.length && prev.track_ids.every((id, i) => next.track_ids[i] === id))) return;
    this.activePlaylist = next;
    if (this.smart) this.smart.active = null;
    const inspector = this.rightInspector;
    if (inspector?.isOpen && inspector.currentId) {
      if (next && !next.track_ids.includes(inspector.currentId)) inspector.setOpen(false);
      else inspector.loadTrack(inspector.currentId);
    }
    this._queryCoversCache.clear();
    this.syncNavigation();
    this.roamView?.setPlaylistScope?.(next);
    this.bridgeView?.setPlaylistScope?.(next);
    this.queryView?.setPlaylistScope?.(next);
    this.mapView?.setPlaylistFilter?.(next);
    this.crateView?.setPlaylistScope?.(next);
    this.showcaseView?.setPlaylistScope?.(next);
    this.scrollPositions.delete("library");
    this.scrollPositions.delete("query");
    this.scrollPositions.delete("home");
    this._refreshHomeForScope();
  }

  async _fetchHomePayload({ seed = null } = {}) {
    const effectiveSeed = seed || this._homeSeed;
    const query = new URLSearchParams({ shelf_count: "12" });
    if (effectiveSeed) query.set("seed", String(effectiveSeed));
    if (this.activePlaylist) query.set("playlist_id", String(this.activePlaylist.id));
    try {
      return await api(`/api/home?${query}`);
    } catch {
      return localShelf(this.trackById, this.activePlaylist);
    }
  }

  async _refreshHomeForScope() {
    const request = ++this.homeRequest;
    // Invalidate the old shelf immediately. A fast return to Home should
    // never offer playback or a shuffle from the previous playlist.
    this.homeData = null;
    if (this.currentView === "home") this.renderHome();
    try {
      const payload = await this._fetchHomePayload();
      if (request !== this.homeRequest) return;
      this.homeData = payload;
      this.scrollPositions.delete("home");
      // A scope change in the almanac should not build a hidden page of covers.
      if (this.currentView === "home") this.renderHome();
    } catch {
      if (request === this.homeRequest) toast(trText("app.007"));
    }
  }

  async _shuffleHomeShelf() {
    const request = ++this.homeRequest;
    try {
      const payload = await this._fetchHomePayload({ seed: `${Date.now()}_${Math.random()}` });
      if (request !== this.homeRequest) return;
      if (this.homeData) {
        this.homeData.shelf = payload.shelf || [];
        this.discoveryView?.updateShelf(this.homeData.shelf);
      } else {
        this.homeData = payload;
        this.renderHome();
      }
    } catch {
      if (request === this.homeRequest) toast(trText("app.008"));
    }
  }

  syncNavigation() {
    const inLibrary = this.currentView === "library";
    const scope = this.activePlaylist;
    const scoped = scope || this.smart?.active;
    const favorites = inLibrary && !scoped && this.libraryView.filterMode === "fav";
    const view = this.currentView === "portrait" ? "showcase" : this.currentView;
    const highlight = (button, active) => {
      button.classList.toggle("active", active);
      if (active) button.setAttribute("aria-current", "page");
      else button.removeAttribute("aria-current");
    };
    highlight(document.getElementById("sidebar-favorites"), favorites);
    document.querySelectorAll(".side-tab").forEach(btn => {
      highlight(btn, view === btn.dataset.view && !(inLibrary && (scoped || favorites)));
    });
    document.querySelectorAll("#sidebar-pl-list [data-pl-id]").forEach(btn => {
      const included = Number(btn.dataset.plId) === scope?.id;
      highlight(btn, included && inLibrary && !this.smart?.active);
      btn.setAttribute("aria-pressed", String(included));
    });
  }

  _renderSidebarPlaylists() {
    const listEl = document.getElementById("sidebar-pl-list");
    if (!listEl) return;
    const items = this.sidebarPlaylists || [];
    if (items.length === 0) {
      listEl.innerHTML = `<button class="sidebar-pl-empty" id="sidebar-pl-empty-btn" type="button">${htmlMsg("index.048")}</button>`;
      listEl.querySelector("#sidebar-pl-empty-btn")?.addEventListener("click", () => {
        this.switchView("manage", { focusImport: true });
      });
      return;
    }
    listEl.innerHTML = items
      .map(
        (pl) => `
      <button class="sidebar-pl-item" data-pl-id="${pl.id}" type="button" title="${pl.source === "local" ? esc(pl.name) + " · " + htmlMsg("track.local") : htmlMsg("app.009", esc(pl.name), pl.matched_count, pl.total_count)}">
        ${pl.cover_url ? `<img class="sidebar-pl-cover" src="${esc(pl.cover_url)}" alt="" loading="lazy" referrerpolicy="no-referrer" />` : `<span class="sidebar-pl-cover sidebar-pl-ph">♪</span>`}
        <span class="sidebar-pl-name">${esc(pl.name)}</span>
        <span class="sidebar-pl-cnt tnum">${pl.matched_count}</span>
      </button>`
      )
      .join("");
    this.syncNavigation();
    listEl.querySelectorAll(".sidebar-pl-item").forEach((btn) => {
      btn.addEventListener("click", () => {
        const pl = items.find((x) => x.id === Number(btn.dataset.plId));
        if (!pl) return;
        this._openPlaylist(pl);
      });
    });
  }

  async switchLanguage(pref) {
    const quadId = quadIdOf(this.libraryView?.quadFilter);
    const rules = this.libraryView ? captureRules(this.libraryView) : null;
    const changed = await setLanguage(pref);
    if (!changed) {
      if (this.currentView === "settings") this.settingsView.render();
      return;
    }
    this.navigation?.reset();
    player.refreshLanguage();
    this._renderSidebarPlaylists();
    this.smart?.render();
    this.selection?.sync();
    if (this.selection?.dialog?.open) this.selection.render();

    await this._loadData();
    this.roamView.meta = this.meta;
    this.roamView.data = null;
    this.bridgeView.result = null;
    this.libraryView.meta = this.meta;
    this.libraryView.galaxy = this.galaxy;
    this.libraryView.clusterMap = new Map(this.meta.clusters.map((c) => [c.id, c]));
    this.libraryView.sound.reset();
    this.queryView.resetIndex(false);
    this.libraryView._prepareRows();
    this.libraryView.quadFilter = quadLabelOf(quadId);
    this.portraitView.data = null;
    this.portraitView.quiz = null;
    this.crateView.invalidate();
    this.showcaseView.invalidate();
    this.mapView.resetLocale();
    this.mapView.setGalaxy(this.galaxy);
    if (rules?.entries?.length) {
      const request = ++this.smart.request;
      const generation = this.libraryView.sound.generation;
      try {
        const apply = await prepareRules(this, rules);
        if (request === this.smart.request && generation === this.libraryView.sound.generation) apply();
      } catch {
        this.smart.active = null;
      }
    }
    if (this.rightInspector?.currentId) {
      const id = this.rightInspector.currentId;
      this.rightInspector.profile = null;
      if (this.rightInspector.isOpen) this.rightInspector.loadTrack(id, { autoOpen: false });
    }
    this.history?.paint();
    if (this.currentView === "settings") await this.settingsView.ensureLoaded();
    else if (this.currentView === "home") this.renderHome();
    else if (this.currentView === "library") this.libraryView.render(this.libraryView.viewport.position());
    else if (this.currentView === "manage") await this.manageView.ensureLoaded();
    else if (this.currentView === "map") await this.mapView.ensureLoaded();
  }

  async _loadData() {
    const homeRequest = this.homeRequest;
    this._homeSeed = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    this._queryCoversCache.clear();
    const homeQuery = new URLSearchParams({ shelf_count: "12", seed: this._homeSeed });
    if (this.activePlaylist) homeQuery.set("playlist_id", this.activePlaylist.id);
    const [meta, galaxy, homeRes] = await Promise.all([
      api("/api/meta"),
      api("/api/galaxy"),
      api(`/api/home?${homeQuery}`).catch(() => null),
    ]);
    this.meta = meta;
    this.galaxy = galaxy;
    this._shuffledGalaxyPoints = shuffled(galaxy.points);
    this.trackById.clear();
    for (const p of galaxy.points) {
      this.trackById.set(p.id, {
        ...p,
        cover_url: `/api/cover/${p.id}`,
        audio_url: `/api/audio/${p.id}`,
      });
    }

    // A playlist change during a background index reload owns its own request.
    if (this.homeRequest === homeRequest) {
      this.homeRequest++;
      this.homeData = homeRes || localShelf(this.trackById, this.activePlaylist);
    }
    const userAlert = document.querySelector("#user-db-alert");
    userAlert.hidden = !meta.user_error;
    userAlert.title = meta.user_error || "";
    if (meta.index_error || meta.user_error) toast(meta.index_error || meta.user_error);

    const picks = [];
    const seen = new Set();
    for (const c of shuffled(this.meta.clusters)) {
      const candidates = (c.rep_ids || []).filter((id) => !seen.has(id) && this.trackById.has(id));
      const rid = candidates.length ? candidates[Math.floor(Math.random() * candidates.length)] : null;
      if (rid) {
        seen.add(rid);
        picks.push({ ...this.trackById.get(rid), cluster_name: c.name, cluster_color: c.color });
      }
      if (picks.length >= 12) break;
    }
    this.quickPicks = picks.length ? picks : shuffled([...this.trackById.values()]).slice(0, 6);
    const seedCover =
      this.homeData?.features?.[0]?.tracks?.[0]?.cover_url ||
      this.homeData?.shelf?.[0]?.cover_url ||
      this.quickPicks[0]?.cover_url;
    if (seedCover && !hasCoverAmbient()) {
      applyCoverAmbient(seedCover);
    }
  }

  _bindGlobal() {
    const openLibrary = (mode = "all") => {
      const lib = this.libraryView;
      if (this.smart.active || this.activePlaylist || lib.filterMode !== mode) {
        this.navigation?.mark();
        this.smart.active = null;
        this._setActivePlaylist(null);
        lib.resetFilters();
        lib.filterMode = mode;
        this.scrollPositions.delete("library");
      }
      this.switchView("library");
    };
    const syncFavorites = () => {
      const count = document.getElementById("sidebar-favorite-count");
      count.hidden = !favoriteIds.size;
      count.textContent = favoriteIds.size;
    };
    onFavoritesChange(syncFavorites);
    syncFavorites();
    document.getElementById("sidebar-favorites").onclick = () => openLibrary("fav");
    document.getElementById("brand-btn").addEventListener("click", () => this.switchView("home"));
    const collapse = document.getElementById("collapse-sidebar");
    const updateRail = (compact) => {
      document.body.classList.toggle("rail-only", compact);
      collapse.setAttribute("aria-expanded", String(!compact));
      collapse.title = compact ? trText("app.010") : trText("index.004");
      collapse.setAttribute("aria-label", collapse.title);
    };
    try { updateRail(localStorage.getItem("encore.rail") === "1"); } catch {}
    collapse.onclick = () => {
      const compact = !document.body.classList.contains("rail-only");
      updateRail(compact);
      try { localStorage.setItem("encore.rail", compact ? "1" : "0"); } catch {}
    };
    if (!/Mac|iPhone|iPad/.test(navigator.platform)) document.querySelector("#spotlight-btn kbd").textContent = "Ctrl K";
    document.querySelectorAll(".side-tab").forEach((btn) => {
      btn.title = btn.getAttribute("aria-label");
      btn.addEventListener("click", () => {
        if (btn.dataset.view === "library") openLibrary();
        else this.switchView(btn.dataset.view);
      });
    });

    // Global Search Mode (null callback = play immediately or inspect/roam)
    document.getElementById("spotlight-btn").addEventListener("click", () => {
      this.openSpotlight(null, trText("app.011"));
    });
    document.getElementById("random-roam-btn").addEventListener("click", (e) => {
      e.currentTarget.blur();
      this.randomRoam();
    });

    this.spotlight = new Spotlight({
      onDetail: track => this.inspectTrack(track.id),
      onRoam: track => this.jumpToRoam(track.id),
    });

    window.addEventListener("keydown", (e) => {
      if (e.defaultPrevented || e.isComposing || document.querySelector("dialog[open]")) return;
      if (audition.track && e.key === " " && !e.target.closest("input, textarea, select, button, summary")) {
        e.preventDefault();
        audition.stop();
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        this.openSpotlight(null, trText("app.011"));
      } else if (e.key === "Escape") {
        if (this.rightInspector.isOpen) this.rightInspector.setOpen(false);
      } else if (e.key === " " && !["INPUT", "TEXTAREA", "SELECT", "BUTTON", "SUMMARY"].includes(document.activeElement?.tagName) && this.currentView !== "query") {
        e.preventDefault();
        if (this.currentView === "crate") {
          this.crateView.toggleCurrentPlayback();
        } else if (this.currentView === "showcase") {
          this.showcaseView.togglePlayback();
        } else {
          player.toggle();
        }
      }
    });
  }

  // Optional 2-second hover preview (controlled by Settings)
  _bindHoverPreview() {
    let activeTarget = null;
    const cancel = () => {
      if (!activeTarget) return;
      clearTimeout(this.hoverTimer);
      this.hoverTimer = null;
      activeTarget = null;
      player.stopHoverPreview({ fade: true });
    };

    document.addEventListener("mouseover", (e) => {
      if (e.target.closest("[data-no-preview]")) {
        cancel();
        return;
      }
      if (!player.hoverPreview || player.isMainPlaying() || player.isAmbientPlaying()) return;
      const el = e.target.closest("[data-preview-id]");
      if (!el || el === activeTarget) return;
      cancel();
      activeTarget = el;
      const id = Number(el.dataset.previewId);
      if (!id) return;
      this.hoverTimer = setTimeout(() => {
        if (!player.hoverPreview || player.isMainPlaying() || player.isAmbientPlaying() || activeTarget !== el) return;
        if (!el.isConnected || !el.matches(":hover") || !el.getClientRects().length) return cancel();
        const track = this.trackById.get(id);
        if (track) {
          player.startHoverPreview(track, el.closest(".lib-row, .lib-tile, .q-row, .ri-neighbor") || el);
        }
      }, 2000);
    });
    document.addEventListener("mouseout", (e) => {
      if (!activeTarget) return;
      if (!e.relatedTarget || !activeTarget.contains(e.relatedTarget)) {
        cancel();
      }
    });
    // Filtering and virtual scrolling can retire a cover without a mouseout.
    document.addEventListener("scroll", e => {
      if (activeTarget && (!activeTarget.isConnected || e.target.contains(activeTarget))) cancel();
    }, { capture: true, passive: true });
    document.addEventListener("mousedown", cancel, true);
    document.addEventListener("keydown", cancel, true);
    window.addEventListener("blur", cancel);
    this.cancelHover = cancel;
  }

  switchView(name, { targeted = false, focusImport = false, focusProxy = false, revisiting = false } = {}) {
    if (!revisiting) this.navigation?.visit(name, targeted);
    cancelTransfer();
    this.smart.request++;
    const prev = this.currentView;
    if (prev === "library" && name !== prev) this.session.rememberPosition();
    const main = document.getElementById("app-main");
    this.cancelHover?.();
    if (prev !== name) audition.stop(false);
    if (prev !== name && ["home", "library", "query"].includes(prev)) {
      this.scrollPositions.set(prev, prev === "library" ? this.libraryView.viewport.position() : main.scrollTop);
    }
    if (prev === "showcase" && name !== "showcase") this.showcaseView?.onLeave?.();
    if (prev === "crate" && name !== "crate") this.crateView?.onLeave?.();
    this.libraryView?._hidePopover?.();
    this.currentView = name;
    this.smart.sync();

    const count = this.activePlaylist
      ? this.activePlaylist.track_ids.filter(id => this.trackById.has(id)).length : this.trackById.size;
    const empty = needsTracks(name, count);
    const section = empty ? "view-empty" : "view-" + name;
    document.querySelectorAll(".view").forEach(v => v.classList.toggle("active", v.id === section));

    // Yield global right inspector on full-stage views
    if (prev !== name && !["library", "home"].includes(name) && this.rightInspector?.isOpen) {
      this.rightInspector.setOpen(false);
    }
    const restore = prev === name || targeted ? 0 : this.scrollPositions.get(name) || 0;
    if (typeof restore === "number") main.scrollTop = restore;
    if (empty) {
      const expand = !needsTracks(name, this.trackById.size);
      showCollectionPrompt(document.getElementById(section), name, this.activePlaylist, expand, () => {
        this._setActivePlaylist(null);
        this.switchView(expand ? name : this.trackById.size ? "settings" : "home");
      }, () => this.switchView("manage"));
      return false;
    }
    if (targeted) return true;

    if (name === "library") {
      this.libraryView.ensureLoaded(restore);
      if (!hasCoverAmbient()) setAmbientColor(ACCENT_HEX);
    } else if (name === "roam" && (!this.roamView.data || (this.activePlaylist && !this.activePlaylist.track_ids.includes(this.roamView.data.center.id)))) {
      if (this.activePlaylist && this.activePlaylist.track_ids?.length) {
        const ids = this.activePlaylist.track_ids.filter(id => this.trackById.has(id));
        const curOk = ids.includes(player.current?.id);
        this.loadRoam(curOk ? player.current.id : ids[Math.floor(Math.random() * ids.length)]);
      } else if (player.current?.id || this.quickPicks.length) {
        this.loadRoam(player.current?.id || this.quickPicks[0].id);
      } else {
        this.roamView.renderEmptyState(this.quickPicks.slice(0, 6), () => this.randomRoam(), () => {
          this.openSpotlight((track) => this.jumpToRoam(track.id), trText("app.012"));
        });
      }
    } else if (name === "roam" && prev !== name) {
      this.roamView.arrive();
    } else if (name === "bridge") {
      this.bridgeView.ensureReady();
    } else if (name === "map") {
      this.mapView.ensureLoaded().then(() => {
        if (this.activePlaylist && this.mapView.playlistFilter?.id !== this.activePlaylist.id) {
          this.mapView.setPlaylistFilter(this.activePlaylist);
        }
      });
    } else if (name === "portrait") {
      this.portraitView.ensureLoaded();
    } else if (name === "crate") {
      this.crateView.ensureLoaded();
    } else if (name === "showcase") {
      this.showcaseView.ensureLoaded();
    } else if (name === "query") {
      if (prev !== "query" && this.galaxy?.points) {
        this._shuffledGalaxyPoints = shuffled(this.galaxy.points);
        this._queryCoversCache.clear();
      }
      this.queryView.ensureLoaded();
    } else if (name === "manage") {
      this.manageView.ensureLoaded({ focusImport });
    } else if (name === "settings") {
      this.settingsView.ensureLoaded({ focusProxy });
    } else if (name === "home") {
      if (!hasCoverAmbient()) setAmbientColor(ACCENT_HEX);
      if (!this.homeData || this.discoveryView.data !== this.homeData) this.renderHome();
      else if (prev !== name && !restore) this.discoveryView.arrive();
      requestAnimationFrame(() => this.discoveryView?._drawMiniMap?.());
    }
  }

  async jumpToRoam(trackId, lens = null) {
    const source = this.rightInspector.isOpen && this.rightInspector.currentId === trackId
      ? takeCover(this.rightInspector.body.querySelector(".ri-cover-wrap img")) : null;
    if (!this.switchView("roam", { targeted: true })) return;
    await this.loadRoam(trackId, lens);
    if (source && this.currentView === "roam" && this.roamView.data?.center.id === trackId) {
      const disc = this.roamView.root.querySelector(".center-disc");
      if (!disc) return;
      const box = disc.parentElement.getBoundingClientRect();
      const w = disc.offsetWidth * .59;
      landCover(source, { left: box.left + (box.width - w) / 2, top: box.top + (disc.offsetHeight - w) / 2, width: w, height: w }, true);
    }
  }

  async loadRoam(trackId, lens = null) {
    const view = this.roamView;
    if (!view.data) view.render();
    try {
      await view.load(trackId, { lens, fromNavigation: true });
    } catch {
      if (!view.data) view.renderEmptyState(this.quickPicks.slice(0, 6), () => this.randomRoam(), () => {
        this.openSpotlight(track => this.jumpToRoam(track.id), trText("app.012"));
      });
      toast(trText("app.013"));
    }
  }

  jumpToArtist(name) {
    if (name) return this._openDetail({ mode: "artist", name });
  }

  jumpToAlbum(name, artistHint = "") {
    if (name) return this._openDetail({ mode: "album", name, artistHint });
  }

  _openDetail(route) {
    const prev = this.currentView === "artist" && this.artistView.route;
    if (prev && prev.mode === route.mode && prev.name === route.name && prev.artistHint === route.artistHint) return;
    const source = this.currentView === "crate" && route.mode === "album" &&
      takeCover(document.querySelector(".crate-sleeve.is-active .crate-jacket img"));
    this.switchView("artist", { targeted: true });
    this.rightInspector.setOpen(false);
    return this.artistView.load(route, source);
  }

  async randomRoam(clusterId = null) {
    if (!this.trackById.size || (this.activePlaylist && !this.activePlaylist.track_ids.some(id => this.trackById.has(id)))) {
      this.switchView("roam");
      return;
    }
    const parts = [];
    if (clusterId !== null) parts.push(`cluster_id=${clusterId}`);
    if (this.activePlaylist) parts.push(`playlist_id=${encodeURIComponent(this.activePlaylist.id)}`);
    const q = parts.length ? `?${parts.join("&")}` : "";
    try {
      const res = await api(`/api/random${q}`);
      await this.jumpToRoam(res.track.id);
    } catch {
      toast(trText("app.014"));
    }
  }

  connectTracks(src, dst) {
    if (!src) return;
    if (!dst) return this.jumpToBridge(src);
    if (!this.switchView("bridge", { targeted: true })) return;
    Object.assign(this.bridgeView, { src, dst, alt: 0 });
    this.bridgeView.compute();
  }

  async jumpToBridge(track) {
    if (!this.switchView("bridge", { targeted: true })) return;
    await this.bridgeView.ensureReady(track);
  }

  async jumpToMap(trackId) {
    const source = this.currentView === "roam" && this.roamView.data?.center.id === trackId &&
      takeCover(this.roamView.root.querySelector(".orbit-label"), true);
    if (!this.switchView("map", { targeted: true })) return;
    await this.mapView.ensureLoaded(trackId, source);
  }

  async jumpToMapPreset(preset = {}) {
    if (!this.switchView("map", { targeted: true })) return;
    await this.mapView.openWithPreset(preset);
  }

  showRoute(steps) {
    if (!this.switchView("map", { targeted: true })) return;
    this.mapView.ensureLoaded().then(() => this.mapView.setRoute(steps));
  }

  async jumpToQueryObject(queryObj) {
    if (!this.switchView("query", { targeted: true })) return;
    await this.queryView.openWithQuery(queryObj);
  }

  openSpotlight(callback = null, placeholder = trText("app.011")) {
    this.spotlight.open(callback, placeholder, this.activePlaylist);
  }

  renderHome() {
    if (!this.discoveryView) return;
    if (!this.trackById.size) {
      this.discoveryView.renderEmpty();
      return;
    }
    this.discoveryView.setData(this.homeData, {
      galaxy: this.galaxy,
      playlist: this.activePlaylist,
    });
  }
}

window.addEventListener("DOMContentLoaded", () => {
  const app = new App();
  app.init().catch((err) => {
    console.error(err);
    const home = document.getElementById("view-home");
    home.innerHTML = `<div class="empty-folio" role="alert">
      <h2 class="empty-folio-title">${htmlMsg("app.015")}</h2>
      <p class="empty-folio-desc">${esc(err.message)}</p>
      <button class="btn primary" type="button">${htmlMsg("app.016")}</button>
    </div>`;
    home.querySelector("button").onclick = () => location.reload();
  });
});
