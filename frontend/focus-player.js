import { htmlMsg, trText } from "./i18n.js";
import { api, applyCoverAmbient, esc, fmtTime } from "./utils.js";
import { bindFavorite } from "./favorites.js";
import { renderMoodTags } from "./charts.js";
import { listeningSummary, paintPitch, pitchFigure } from "./profile-ui.js";
import { player } from "./player.js";
import { audition } from "./audition.js";

const byId = id => document.getElementById(id);

// A second presentation of the same transport. Opening it never invokes play().
export class FocusPlayer {
  constructor(app) {
    this.app = app;
    this.panel = byId("focus-player");
    this.seek = byId("focus-seek");
    this.request = 0;
    this.queue = byId("play-queue");
    this.preview = byId("preview-strip");
    this.toast = byId("toast");
    byId("player-cover-wrap").onclick = () => this.open();
    byId("focus-close").onclick = () => this.panel.close();
    byId("focus-prev").onclick = () => player.prev();
    byId("focus-toggle").onclick = () => player.toggle();
    byId("focus-next").onclick = () => player.next();
    byId("focus-restart").onclick = () => {
      player.seekTo(0);
      if (player.audio.paused) player.toggle();
    };
    byId("focus-chorus").onclick = () => player.jumpToChorus();
    byId("focus-mode").onclick = () => { player.cyclePlayMode(); this.sync(); };
    byId("focus-artist").onclick = () => {
      this.panel.close();
      app.jumpToArtist(player.current.artist);
    };
    byId("focus-album").onclick = () => {
      this.panel.close();
      app.jumpToAlbum(this.album, player.current.artist);
    };
    byId("focus-title").onclick = byId("focus-profile").onclick = () => {
      this.panel.close();
      app.inspectTrack(player.current.id);
    };
    this.seek.oninput = () => {
      player.seekTo(this.seek.valueAsNumber);
      this.clock();
    };
    this.panel.addEventListener("keydown", event => {
      event.stopPropagation();
      if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.isComposing) return;
      if (event.key === " " && !event.target.closest("button")) {
        event.preventDefault();
        player.toggle();
      } else if (["ArrowLeft", "ArrowRight"].includes(event.key) && !event.target.matches("input")) {
        event.preventDefault();
        player.seekRelative(event.key === "ArrowLeft" ? -5 : 5);
      }
    });
    this.panel.addEventListener("close", () => {
      if (this.panel.open) return;
      this.request++;
      this.track = null;
      // Restore the same controls and their listeners to the ordinary player.
      if (this.queue.matches(":popover-open")) this.queue.hidePopover();
      this.panel.before(this.queue, this.preview);
      document.body.append(this.toast);
    });
    window.addEventListener("popstate", () => { if (this.panel.open) this.panel.close(); });
    player.onChange(() => { if (this.panel.open) this.sync(); });
    for (const event of ["loadedmetadata", "timeupdate", "durationchange"]) {
      player.audio.addEventListener(event, () => { if (this.panel.open) this.clock(); });
    }
  }

  open() {
    if (!player.current || this.panel.open) return;
    audition.stop(false);
    player.stopHoverPreview({ fade: false, includeAmbient: true });
    // Outside a native modal, a popover and the preview controls would be inert.
    this.panel.append(this.queue, this.preview, this.toast);
    this.sync();
    this.panel.showModal();
    this.panel.scrollTop = 0;
  }

  sync() {
    const t = player.current;
    if (!t) return this.panel.close();
    const playing = player.isMainPlaying();
    this.panel.classList.toggle("is-playing", playing);
    byId("focus-toggle").setAttribute("aria-pressed", playing);
    byId("focus-state").textContent = trText(playing ? "queue.now" : "discovery.033");
    const source = this.app.queuePanel.origin();
    byId("focus-source").textContent = [source && trText("queue.source", source),
      player.queue.length > 1 && `${player.queueIdx + 1} / ${player.queue.length}`].filter(Boolean).join("   ·   ");
    const next = player.queue[(player.queueIdx + 1) % player.queue.length];
    const predictable = player.autoNext && (player.playMode === "order" || player.priorityCount);
    byId("focus-next-label").textContent = predictable && next && player.queue.length > 1
      ? trText("focus.next", next.title) : trText("queue.title");
    byId("focus-queue").title = byId("focus-next-label").textContent;
    const mode = byId("focus-mode");
    if (mode.dataset.mode !== player.playMode) {
      const glyph = { shuffle: player.iconModeShuffle, repeat_one: player.iconModeOne }[player.playMode] || player.iconModeOrder;
      const copy = glyph.cloneNode(true);
      copy.removeAttribute("id");
      copy.removeAttribute("style");
      mode.replaceChildren(copy);
      mode.dataset.mode = player.playMode;
    }
    mode.title = player.modeBtn.title;
    mode.setAttribute("aria-label", mode.title);
    this.clock();
    if (this.track === t) return;
    this.track = t;
    const url = t.cover_url || `/api/cover/${t.id}`;
    this.panel.querySelectorAll(".focus-art img").forEach(img => img.src = url);
    this.panel.querySelectorAll(".focus-art, .focus-song").forEach(el => el.dataset.songId = t.id);
    applyCoverAmbient(url, this.panel);
    byId("focus-title").textContent = t.title;
    byId("focus-title").title = t.title + " · " + trText("track.browse");
    byId("focus-artist").textContent = t.artist || "";
    byId("focus-artist").hidden = !t.artist;
    byId("focus-bpm").textContent = t.bpm ? `${Math.round(t.bpm)} BPM` : "";
    bindFavorite(byId("focus-fav"), t.id);
    byId("focus-pick").innerHTML = this.app.selection.button(t);
    this.setAlbum(t.album);
    this.loadCues(t);
  }

  setAlbum(album) {
    this.album = album;
    byId("focus-album").hidden = !album;
    byId("focus-album").textContent = album || "";
  }

  async loadCues(t) {
    const request = ++this.request;
    const cues = byId("focus-cues");
    const hasPitch = this.app.meta.spectrum_ids?.includes(t.id);
    cues.innerHTML = hasPitch ? pitchFigure(t.id) : "";
    paintPitch(cues, this.app.libraryView.pitchLines);
    try {
      const p = await api(`/api/track/${t.id}`);
      if (request !== this.request) return;
      this.setAlbum(p.album);
      const story = listeningSummary(p);
      const mood = renderMoodTags(p.mood_tags);
      const heading = story || mood ? `<h2>${htmlMsg("focus.hear")}</h2>` : "";
      cues.insertAdjacentHTML("afterbegin", heading + (story ? `<p>${esc(story)}</p>` : "") + mood);
    } catch {
      // Local audio and all transport controls still work without a profile.
    }
  }

  clock() {
    const t = player.current;
    const duration = Number.isFinite(player.audio.duration) ? player.audio.duration : t?.duration_sec || 0;
    const position = player.pendingSeekSec ?? player.audio.currentTime;
    byId("focus-time").textContent = fmtTime(position);
    byId("focus-duration").textContent = fmtTime(duration);
    this.seek.disabled = !duration;
    this.seek.max = duration;
    this.seek.value = position;
    this.seek.setAttribute("aria-valuetext", fmtTime(position) + " / " + fmtTime(duration));
    this.seek.style.setProperty("--elapsed", (duration ? 100 * position / duration : 0) + "%");
    const marker = byId("focus-chorus");
    marker.hidden = player.chorusMarker.classList.contains("hidden");
    if (!marker.hidden) {
      marker.style.left = player.chorusMarker.style.left;
      marker.title = player.chorusMarker.title;
    }
  }
}
