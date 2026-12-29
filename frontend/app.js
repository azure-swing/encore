import { api, applyCoverAmbient, bindLibrary, esc, hasCoverAmbient, setAmbientColor, toast } from "./utils.js";
import { applyTheme, initTheme } from "./theme.js";
import { ACCENT_HEX } from "./palette.js";
import { player } from "./player.js";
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
import { RightInspector } from "./inspector.js";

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
    this.detailTrail = [];
    this.homeRequest = 0;
    this.spotlightCallback = null;
    this.spotlightItems = [];
    this.hoverTimer = null;
  }

  async init() {
    initTheme();
    document.querySelectorAll("[data-theme-opt]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const next = applyTheme(btn.dataset.themeOpt);
        toast(next === "light" ? "已切换至浅色外观" : "已切换至深色外观");
      });
    });

    await this._loadData();
    bindLibrary(this.meta.library_id);

    this.selection = new Selection({
      player, tracks: this.trackById,
      libraryId: this.meta.library_id, legacy: this.meta.default_library,
      getMiniPoints: () => this.crateView.payload?.summary?.mini_points,
    });
    const related = id => (this.trackById.get(id)?.nn || [])
        .filter(n => !this.activePlaylist || this.activePlaylist.track_ids.includes(n))
        .map(n => this.trackById.get(n)).filter(Boolean);
    this.rightInspector = new RightInspector(document.getElementById("right-inspector"), {
      onInspected: id => this.libraryView?.markInspected(id),
      selection: this.selection,
      related,
      onRoam: (id) => this.jumpToRoam(id),
      onBridge: (track) => this.jumpToBridge(track),
      onArtist: (name) => this.jumpToArtist(name),
      onAlbum: (alb, art) => this.jumpToAlbum(alb, art),
      onJumpToQuery: (cond) => this.jumpToQuery(cond),
    });

    this.discoveryView = new DiscoveryView(document.getElementById("view-home"), {
      getMeta: () => this.meta,
      onOpenLibrary: () => this.switchView("library"),
      getTrack: (id) => this.trackById.get(id) || null,
      onArtist: (name) => this.jumpToArtist(name),
      onInspect: (id) => this.rightInspector.loadTrack(id, { autoOpen: true }),
      onOpenQuery: (queryObj) => this.jumpToQueryObject(queryObj),
      onOpenMap: (preset) => this.jumpToMapPreset(preset),
      onOpenShowcase: () => this.switchView("showcase"),
      onOpenManage: () => this.switchView("manage"),
      onOpenSettings: () => this.switchView("settings"),
      onClearPlaylist: () => {
        this._setActivePlaylist(null);
        if (this.libraryView?.playlistFilter) this.libraryView.clearPlaylistFilter();
      },
      onShuffleShelf: () => this._shuffleHomeShelf(),
    });

    this.libraryView = new LibraryView(document.getElementById("view-library"), {
      selection: this.selection,
      meta: this.meta,
      galaxy: this.galaxy,
      onRoam: (id) => this.jumpToRoam(id),
      onBridge: (track) => this.jumpToBridge(track),
      onArtist: (name) => this.jumpToArtist(name),
      onAlbum: (alb, art) => this.jumpToAlbum(alb, art),
      onInspect: (id) => this.rightInspector.loadTrack(id, { autoOpen: true }),
      onPlaylistFilterChange: (pid) => this._setActivePlaylist(this.sidebarPlaylists.find(pl => String(pl.id) === pid)),
      onOpenManage: () => this.switchView("manage"),
      onOpenSettings: () => this.switchView("settings"),
    });

    this.roamView = new RoamView(document.getElementById("view-roam"), {
      onPick: () => this.openSpotlight(track => this.jumpToRoam(track.id), "选择漫游的中心曲目…"),
      selection: this.selection,
      meta: this.meta,
      onJumpToQuery: (cond) => this.jumpToQuery(cond),
      onJumpToBridge: (track) => this.jumpToBridge(track),
      onJumpToMap: (id) => this.jumpToMap(id),
      onMapTrail: steps => this.showRoute(steps),
      onArtist: (name) => this.jumpToArtist(name),
      onAlbum: (alb, art) => this.jumpToAlbum(alb, art),
      onRandomRoam: () => this.randomRoam(),
    });
    this.bridgeView = new BridgeView(document.getElementById("view-bridge"), {
      selection: this.selection,
      onMap: steps => this.showRoute(steps),
      openSpotlight: (cb, placeholder) => this.openSpotlight(cb, placeholder),
      onRoam: (id) => this.jumpToRoam(id),
    });
    this.mapView = new MapView(document.getElementById("view-map"), {
      onRoam: (id) => this.jumpToRoam(id),
    });
    this.mapView.data = this.galaxy;
    for (const p of this.galaxy.points) this.mapView.idMap.set(p.id, p);
    this.mapView.renderShell();

    this.portraitView = new PortraitView(document.getElementById("view-portrait"), {
      onRoam: (id) => this.jumpToRoam(id),
      onJumpToQuery: (cond) => this.jumpToQuery(cond),
      onSwitchAlmanac: () => this.switchView("showcase"),
    });
    this.crateView = new CrateView(document.getElementById("view-crate"), {
      selection: this.selection,
      onRoam: (id) => this.jumpToRoam(id),
      onBridge: (track) => this.jumpToBridge(track),
      onArtist: (name) => this.jumpToArtist(name),
      onAlbum: (alb, art) => this.jumpToAlbum(alb, art),
      onJumpToQuery: (cond) => this.jumpToQuery(cond),
      onOpenManage: () => this.switchView("manage"),
      onOpenSettings: () => this.switchView("settings"),
      onOpenShowcase: () => this.switchView("showcase"),
    });
    this.showcaseView = new ShowcaseView(document.getElementById("view-showcase"), {
      onScope: (id) => this._setActivePlaylist(this.sidebarPlaylists.find(pl => pl.id === id) || null),
      onRoam: (id) => this.jumpToRoam(id),
      onBridge: (src, dst) => {
        if (src && dst) {
          this.bridgeView.src = src;
          this.bridgeView.dst = dst;
          this.bridgeView.alt = 0;
          this.switchView("bridge", { targeted: true });
          this.bridgeView.compute();
        } else if (src) {
          this.jumpToBridge(src);
        }
      },
      onArtist: (name) => this.jumpToArtist(name),
      onJumpToQuery: (cond) => this.jumpToQuery(cond),
      onOpenCrate: () => this.switchView("crate"),
      onOpenPortrait: () => this.switchView("portrait"),
      onOpenManage: () => this.switchView("manage"),
      onOpenSettings: () => this.switchView("settings"),
    });
    this.queryView = new QueryView(document.getElementById("view-query"), {
      getMeta: () => this.meta,
      getTracks: () => [...this.trackById.values()],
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
      onInspect: id => this.rightInspector.loadTrack(id, { autoOpen: true }),
      onRoam: (id) => this.jumpToRoam(id),
    });
    this.artistView = new ArtistView(document.getElementById("view-artist"), {
      related,
      selection: this.selection,
      onBack: () => this._backFromDetail(),
      onRoam: (id) => this.jumpToRoam(id),
      onArtist: (name) => this.jumpToArtist(name),
      onAlbum: (alb, art) => this.jumpToAlbum(alb, art),
      onJumpToQuery: (cond) => this.jumpToQuery(cond),
      onInspect: (id) => this.rightInspector.loadTrack(id, { autoOpen: true }),
    });
    this.manageView = new ManageView(document.getElementById("view-manage"), {
      getMeta: () => this.meta,
      onReloadLibrary: async () => {
        await this._loadData();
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
        this.mapView.data = this.galaxy;
        this.mapView.idMap = new Map(this.galaxy.points.map((p) => [p.id, p]));
        this.mapView.layouts = {};
        this.mapView.curPos = null;
        this.mapView.curPos3D = null;
        this.mapView.selected = this.mapView.hovered = null;
        this.mapView._updateCard();
        this.mapView.setRoute([]);
        if (this.currentView === "home") this.renderHome();
        if (this.currentView === "library") this.libraryView.render(document.getElementById("app-main").scrollTop);
        if (this.currentView === "map") this.mapView.ensureLoaded();
      },
      onOpenSettings: () => this.switchView("settings"),
      onPlaylistsChanged: (items) => {
        this.sidebarPlaylists = Array.isArray(items) ? items : [];
        this.libraryView.playlists = this.sidebarPlaylists;
        if (this.activePlaylist && !this.sidebarPlaylists.some((x) => x.id === this.activePlaylist.id)) {
          this._setActivePlaylist(null);
        }
        this._renderSidebarPlaylists();
        this.crateView?.invalidate?.();
        this.showcaseView?.invalidate?.();
      },
      onOpenPlaylistLibrary: (pl) => {
        this._setActivePlaylist(pl);
        this.switchView("library");
        this.libraryView.openWithPlaylist(pl);
      },
      onOpenPlaylistMap: (pl) => {
        this._setActivePlaylist(pl);
        this.switchView("map");
      },
    });
    this.settingsView = new SettingsView(document.getElementById("view-settings"));

    player.onRoamClick = (id) => this.jumpToRoam(id);
    player.onEmptyPlay = () => {
      const list = this.libraryView?._filteredRows?.() || [...this.trackById.values()];
      if (list.length === 0) return;
      const pick = list[Math.floor(Math.random() * list.length)];
      player.play(pick, { queue: list });
      toast(`开始播放：${pick.title}`);
    };
    player.onDetailClick = (forceOpen = null) => {
      if (forceOpen === true) {
        if (player.current) this.rightInspector.loadTrack(player.current.id, { autoOpen: true });
      } else {
        this.rightInspector.toggle();
        if (this.rightInspector.isOpen && player.current) {
          this.rightInspector.loadTrack(player.current.id);
        }
      }
    };
    player.onArtistClick = (artist) => this.jumpToArtist(artist);
    player.onChange((cur) => {
      if (cur && this.rightInspector.isOpen && player.isMainPlaying() && this.currentView !== "roam" && this.currentView !== "crate" && this.currentView !== "showcase") {
        this.rightInspector.loadTrack(cur.id);
      }
    });

    this._bindGlobal();
    this._bindHoverPreview();
    this.sidebarPlaylists = [];
    this.activeSidebarPlaylistId = "";
    this.activePlaylist = null;
    document.getElementById("sidebar-pl-add-btn")?.addEventListener("click", () => {
      this.switchView("manage");
      setTimeout(() => this.manageView.focusPlaylistInput?.(), 80);
    });
    this.renderHome();
    if (new URLSearchParams(location.search).get("view") === "explore") {
      this.switchView("showcase", { targeted: true });
      this.showcaseView.ensureLoaded(false, true);
    }
    await this._loadSidebarPlaylists();
    if (this.meta.task_active) this.manageView.ensureLoaded();
  }

  async _loadSidebarPlaylists() {
    try {
      const res = await api("/api/playlists");
      this.sidebarPlaylists = Array.isArray(res?.items) ? res.items : [];
      this.libraryView.playlists = this.sidebarPlaylists;
    } catch {
      this.sidebarPlaylists = [];
    }
    this._renderSidebarPlaylists();
  }

  _setActivePlaylist(pl) {
    const next = pl && Array.isArray(pl.track_ids) && pl.track_ids.length > 0 ? pl : null;
    const prevId = this.activePlaylist?.id || null;
    this.activePlaylist = next;
    this._syncSidebarPlaylistActive(next ? String(next.id) : "");
    this.roamView?.setPlaylistScope?.(next);
    this.bridgeView?.setPlaylistScope?.(next);
    this.queryView?.setPlaylistScope?.(next);
    this.mapView?.setPlaylistFilter?.(next);
    this.crateView?.setPlaylistScope?.(next);
    this.showcaseView?.setPlaylistScope?.(next);
    if (prevId !== (next?.id || null)) {
      this.scrollPositions.delete("library");
      this.scrollPositions.delete("query");
      this.scrollPositions.delete("home");
      this._refreshHomeForScope();
    }
  }

  async _fetchHomePayload({ seed = null } = {}) {
    const effectiveSeed = seed || this._homeSeed;
    const query = new URLSearchParams({ shelf_count: "10" });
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
    try {
      const payload = await this._fetchHomePayload();
      if (request !== this.homeRequest) return;
      this.homeData = payload;
      this.scrollPositions.delete("home");
      // A scope change in the almanac should not build a hidden page of covers.
      if (this.currentView === "home") this.renderHome();
    } catch {
      if (request === this.homeRequest) toast("暂时无法载入首页发现内容");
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
      if (request === this.homeRequest) toast("暂时无法刷新随手翻翻");
    }
  }

  _syncSidebarPlaylistActive(pid = "") {
    this.activeSidebarPlaylistId = pid ? String(pid) : "";
    document.querySelectorAll(".sidebar-pl-item").forEach((el) => {
      el.classList.toggle("active", Boolean(this.activeSidebarPlaylistId) && el.dataset.plId === this.activeSidebarPlaylistId);
    });
    if (this.currentView === "library") {
      const libTab = document.querySelector('.side-tab[data-view="library"]');
      if (libTab) libTab.classList.toggle("active", !this.activeSidebarPlaylistId);
    }
  }

  _renderSidebarPlaylists() {
    const listEl = document.getElementById("sidebar-pl-list");
    if (!listEl) return;
    const items = this.sidebarPlaylists || [];
    if (items.length === 0) {
      listEl.innerHTML = `<button class="sidebar-pl-empty" id="sidebar-pl-empty-btn" type="button">导入外部歌单…</button>`;
      listEl.querySelector("#sidebar-pl-empty-btn")?.addEventListener("click", () => {
        this.switchView("manage");
        setTimeout(() => this.manageView.focusPlaylistInput?.(), 80);
      });
      return;
    }
    listEl.innerHTML = items
      .map(
        (pl) => `
      <button class="sidebar-pl-item ${String(pl.id) === this.activeSidebarPlaylistId ? "active" : ""}" data-pl-id="${pl.id}" type="button" title="${esc(pl.name)}（匹配 ${pl.matched_count}/${pl.total_count}）">
        ${pl.cover_url ? `<img class="sidebar-pl-cover" src="${esc(pl.cover_url)}" alt="" loading="lazy" referrerpolicy="no-referrer" />` : `<span class="sidebar-pl-cover sidebar-pl-ph">♪</span>`}
        <span class="sidebar-pl-name">${esc(pl.name)}</span>
        <span class="sidebar-pl-cnt tnum">${pl.matched_count}</span>
      </button>`
      )
      .join("");
    listEl.querySelectorAll(".sidebar-pl-item").forEach((btn) => {
      btn.addEventListener("click", () => {
        const pl = items.find((x) => x.id === Number(btn.dataset.plId));
        if (!pl) return;
        this._setActivePlaylist(pl);
        this.switchView("library");
        this.libraryView.openWithPlaylist(pl);
      });
    });
  }

  async _loadData() {
    this._homeSeed = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    this._queryCoversCache.clear();
    const homeQuery = new URLSearchParams({ shelf_count: "10", seed: this._homeSeed });
    if (this.activePlaylist) homeQuery.set("playlist_id", this.activePlaylist.id);
    const [meta, galaxy, homeRes] = await Promise.all([
      api("/api/meta"),
      api("/api/galaxy"),
      api(`/api/home?${homeQuery}`).catch(() => null),
    ]);
    this.homeRequest++;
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

    this.homeData = homeRes || localShelf(this.trackById, this.activePlaylist);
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
    const openAllLibrary = () => {
      this._setActivePlaylist(null);
      this.switchView("library");
      if (this.libraryView.playlistFilter) {
        this.libraryView.clearPlaylistFilter();
      }
    };
    document.getElementById("brand-btn").addEventListener("click", () => this.switchView("home"));
    const collapse = document.getElementById("collapse-sidebar");
    const updateRail = (compact) => {
      document.body.classList.toggle("rail-only", compact);
      collapse.setAttribute("aria-expanded", String(!compact));
      collapse.title = compact ? "展开侧栏" : "收起侧栏";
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
        if (btn.dataset.view === "library") openAllLibrary();
        else this.switchView(btn.dataset.view);
      });
    });

    // Global Search Mode (null callback = play immediately or inspect/roam)
    document.getElementById("spotlight-btn").addEventListener("click", () => {
      this.openSpotlight(null, "搜索歌名、艺人、专辑或情绪…");
    });
    document.getElementById("random-roam-btn").addEventListener("click", (e) => {
      e.currentTarget.blur();
      this.randomRoam();
    });

    const modal = document.getElementById("spotlight-modal");
    const input = document.getElementById("spotlight-input");
    const closeBtn = document.getElementById("spotlight-close");
    closeBtn.addEventListener("click", () => this.closeSpotlight());
    modal.addEventListener("click", (e) => {
      if (e.target === modal) this.closeSpotlight();
    });

    let searchTimer = null;
    input.addEventListener("input", () => {
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => this._runSpotlight(input.value), 110);
    });
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.isComposing && this.spotlightItems.length > 0) {
        e.preventDefault();
        const first = this.spotlightItems[0];
        this.closeSpotlight();
        if (this.spotlightCallback) {
          this.spotlightCallback(first);
        } else {
          player.play(first, { queue: this.spotlightItems });
        }
      }
    });

    window.addEventListener("keydown", (e) => {
      if (e.defaultPrevented || e.isComposing || document.querySelector("dialog[open], .crate-card-modal")) return;
      if (audition.track && e.key === " " && !e.target.closest("input, textarea, select, button, summary")) {
        e.preventDefault();
        audition.stop();
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        this.openSpotlight(null, "搜索歌名、艺人、专辑或情绪…");
      } else if (e.key === "Escape") {
        if (!modal.classList.contains("hidden")) this.closeSpotlight();
        else if (this.rightInspector.isOpen) this.rightInspector.setOpen(false);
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
        const track = this.trackById.get(id);
        if (track) {
          player.startHoverPreview(track, el);
        }
      }, 2000);
    });
    document.addEventListener("mouseout", (e) => {
      if (!activeTarget) return;
      if (!e.relatedTarget || !activeTarget.contains(e.relatedTarget)) {
        cancel();
      }
    });
    document.addEventListener("mousedown", () => cancel());
    document.addEventListener("dblclick", () => cancel());
    window.addEventListener("blur", () => cancel());
  }

  switchView(name, { targeted = false } = {}) {
    const prev = this.currentView;
    const main = document.getElementById("app-main");
    if (prev !== name) audition.stop(false);
    if (prev !== name && ["home", "library", "query"].includes(prev)) this.scrollPositions.set(prev, main.scrollTop);
    if (prev === "showcase" && name !== "showcase") this.showcaseView?.onLeave?.();
    if (prev === "crate" && name !== "crate") this.crateView?.onLeave?.();
    this.libraryView?._hidePopover?.();
    this.currentView = name;

    // Portrait & Showcase share the unified "声音年鉴" sidebar navigation slot
    const navKey = name === "portrait" ? "showcase" : name;
    document.querySelectorAll(".side-tab").forEach((b) => {
      if (b.dataset.view === "library" && name === "library" && this.activeSidebarPlaylistId) {
        b.classList.remove("active");
      } else {
        b.classList.toggle("active", b.dataset.view === navKey);
      }
    });
    document.querySelectorAll(".view").forEach((v) => v.classList.toggle("active", v.id === `view-${name}`));

    // Yield global right inspector on full-stage views
    if (prev !== name && !["library", "home"].includes(name) && this.rightInspector?.isOpen) {
      this.rightInspector.setOpen(false);
    }
    const restore = prev === name || targeted ? 0 : this.scrollPositions.get(name) || 0;
    main.scrollTop = restore;
    if (targeted) return;

    if (name === "library") {
      this.libraryView.ensureLoaded(restore);
      if (!hasCoverAmbient()) setAmbientColor(ACCENT_HEX);
    } else if (name === "roam" && (!this.roamView.data || (this.activePlaylist && !this.activePlaylist.track_ids.includes(this.roamView.data.center.id)))) {
      if (this.activePlaylist && this.activePlaylist.track_ids?.length) {
        const curOk = player.current?.id && this.activePlaylist.track_ids.includes(player.current.id);
        const ids = this.activePlaylist.track_ids;
        this.loadRoam(curOk ? player.current.id : ids[Math.floor(Math.random() * ids.length)]);
      } else if (player.current?.id || this.quickPicks.length) {
        this.loadRoam(player.current?.id || this.quickPicks[0].id);
      } else {
        this.roamView.renderEmptyState(this.quickPicks.slice(0, 6), () => this.randomRoam(), () => {
          this.openSpotlight((track) => this.jumpToRoam(track.id), "挑选一首歌开始漫游…");
        });
      }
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
      this.manageView.ensureLoaded();
    } else if (name === "settings") {
      this.settingsView.ensureLoaded();
    } else if (name === "home") {
      if (!hasCoverAmbient()) setAmbientColor(ACCENT_HEX);
      if (this.discoveryView.data !== this.homeData) this.renderHome();
      requestAnimationFrame(() => this.discoveryView?._drawMiniMap?.());
    }
  }

  async jumpToRoam(trackId, lens = null) {
    this.switchView("roam", { targeted: true });
    return this.loadRoam(trackId, lens);
  }

  async loadRoam(trackId, lens = null) {
    const view = this.roamView;
    if (!view.data) view.render();
    try {
      await view.load(trackId, { lens });
    } catch {
      if (!view.data) view.renderEmptyState(this.quickPicks.slice(0, 6), () => this.randomRoam(), () => {
        this.openSpotlight(track => this.jumpToRoam(track.id), "挑选一首歌开始漫游…");
      });
      toast("暂时无法载入这首歌的关联");
    }
  }

  jumpToArtist(name) {
    if (name) return this._openDetail({ mode: "artist", name });
  }

  jumpToAlbum(name, artistHint = "") {
    if (name) return this._openDetail({ mode: "album", name, artistHint });
  }

  _openDetail(route) {
    const scroll = document.getElementById("app-main").scrollTop;
    if (this.currentView !== "artist") {
      this.detailTrail = [{ view: this.currentView, scroll }];
    } else if (this.artistView.route) {
      const prev = this.artistView.route;
      if (prev.mode === route.mode && prev.name === route.name && prev.artistHint === route.artistHint) return;
      this.detailTrail.push({ route: { ...prev, scroll } });
    }
    this.switchView("artist");
    this.rightInspector.setOpen(false);
    return this.artistView.load(route);
  }

  _backFromDetail() {
    const previous = this.detailTrail.pop();
    this.rightInspector.setOpen(false);
    if (previous?.route) return this.artistView.load(previous.route);
    const view = previous?.view || "library";
    this.switchView(view);
    if (previous) document.getElementById("app-main").scrollTop = previous.scroll;
  }

  async randomRoam(clusterId = null) {
    const parts = [];
    if (clusterId !== null) parts.push(`cluster_id=${clusterId}`);
    if (this.activePlaylist) parts.push(`playlist_id=${encodeURIComponent(this.activePlaylist.id)}`);
    const q = parts.length ? `?${parts.join("&")}` : "";
    try {
      const res = await api(`/api/random${q}`);
      await this.jumpToRoam(res.track.id);
    } catch {
      toast("曲库为空，请先扫描音乐目录");
    }
  }

  async jumpToBridge(track) {
    this.switchView("bridge", { targeted: true });
    await this.bridgeView.ensureReady(track);
  }

  async jumpToMap(trackId) {
    this.switchView("map", { targeted: true });
    await this.mapView.ensureLoaded(trackId);
  }

  async jumpToMapPreset(preset = {}) {
    this.switchView("map", { targeted: true });
    await this.mapView.openWithPreset(preset);
  }

  showRoute(steps) {
    this.switchView("map", { targeted: true });
    this.mapView.ensureLoaded().then(() => this.mapView.setRoute(steps));
  }

  async jumpToQuery(cond) {
    this.switchView("query", { targeted: true });
    await this.queryView.openWithCondition(cond, true);
  }

  async jumpToQueryObject(queryObj) {
    this.switchView("query", { targeted: true });
    await this.queryView.openWithQuery(queryObj);
  }

  async openSpotlight(callback = null, placeholder = "搜索歌名、艺人、专辑或情绪…") {
    this.spotlightCallback = callback;
    const modal = document.getElementById("spotlight-modal");
    const input = document.getElementById("spotlight-input");
    const foot = document.getElementById("spotlight-foot");
    input.placeholder = placeholder;
    input.value = "";
    if (foot) {
      foot.innerHTML = callback
        ? `<span>点击或按 Enter 选择该曲目</span><span>Esc 取消</span>`
        : `<span>点击曲目立即播放 · Enter 播放首项</span><span>右侧可查看详情或开启漫游</span>`;
    }
    modal.classList.remove("hidden");
    input.focus();
    await this._runSpotlight("");
  }

  closeSpotlight() {
    document.getElementById("spotlight-modal").classList.add("hidden");
  }

  async _runSpotlight(q) {
    const box = document.getElementById("spotlight-results");
    let res;
    try {
      res = await api(`/api/search?q=${encodeURIComponent(q)}&limit=18`);
    } catch (err) {
      this.spotlightItems = [];
      box.innerHTML = `<div class="dim" style="padding:22px;text-align:center;">${esc(err.message || "搜索暂时不可用")}</div>`;
      return;
    }
    this.spotlightItems = res.items || [];
    const isPicker = Boolean(this.spotlightCallback);
    box.innerHTML = this.spotlightItems.length
      ? this.spotlightItems
          .map(
            (t, idx) => `
          <div class="sp-item" data-sp-idx="${idx}">
            <button class="sp-item-hit" type="button" data-sp-hit="${idx}">
              <img src="${esc(t.cover_url)}" alt="" loading="lazy"/>
              <div class="sp-item-main">
                <div class="sp-item-title">${esc(t.title)}</div>
                <div class="sp-item-sub">${esc(t.artist)}${t.bpm ? ` · ${Math.round(t.bpm)} BPM` : ""} · <span style="color:color-mix(in srgb, ${t.cluster_color} calc(100% - var(--pigment-mix)), var(--ink) var(--pigment-mix))">${esc(t.cluster_name)}</span></div>
              </div>
            </button>
            <div class="sp-item-acts">
              ${
                isPicker
                  ? `<button class="sp-act-btn primary" type="button" data-sp-hit="${idx}">选择</button>`
                  : `
                    <button class="sp-act-btn" type="button" data-sp-detail="${idx}" title="打开右侧歌曲详情">详情</button>
                    <button class="sp-act-btn" type="button" data-sp-roam="${idx}" title="从这首歌开始漫游">漫游</button>
                  `
              }
            </div>
          </div>
        `
          )
          .join("")
      : `<div class="dim" style="padding:22px;text-align:center;">没有找到匹配的歌曲</div>`;

    box.querySelectorAll("[data-sp-hit]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const track = this.spotlightItems[Number(btn.dataset.spHit)];
        if (!track) return;
        this.closeSpotlight();
        if (this.spotlightCallback) {
          this.spotlightCallback(track);
        } else {
          player.play(track, { queue: this.spotlightItems });
        }
      });
    });
    box.querySelectorAll("[data-sp-detail]").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        const track = this.spotlightItems[Number(btn.dataset.spDetail)];
        if (!track) return;
        this.closeSpotlight();
        if (this.currentView === "roam" || this.currentView === "crate" || this.currentView === "showcase") {
          this.switchView("library");
        }
        this.rightInspector.loadTrack(track.id, { autoOpen: true });
      });
    });
    box.querySelectorAll("[data-sp-roam]").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        const track = this.spotlightItems[Number(btn.dataset.spRoam)];
        if (!track) return;
        this.closeSpotlight();
        this.jumpToRoam(track.id);
      });
    });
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
      <h2 class="empty-folio-title">暂时无法打开曲库</h2>
      <p class="empty-folio-desc">${esc(err.message)}</p>
      <button class="btn primary" type="button">重新连接</button>
    </div>`;
    home.querySelector("button").onclick = () => location.reload();
  });
});
