import { htmlMsg, onLanguage, trText } from "./i18n.js";
import { esc, fmtTime } from "./utils.js";
import { player } from "./player.js";
import { audition } from "./audition.js";

const pageSize = 80;
const byId = id => document.getElementById(id);

export class QueuePanel {
  constructor(app) {
    this.app = app;
    this.panel = byId("play-queue");
    this.list = byId("queue-list");
    this.trigger = byId("player-queue-btn");
    this.now = byId("queue-current");
    this.preview = byId("preview-strip");
    this.panel.addEventListener("toggle", e => {
      const open = e.newState === "open";
      this.trigger.classList.toggle("active", open);
      if (open) this.revealCurrent();
      else {
        this.lastQueue = this.lastTrack = null;
        this.list.replaceChildren();
      }
    });
    this.panel.addEventListener("keydown", e => e.stopPropagation());
    this.now.onclick = () => this.revealCurrent();
    byId("queue-clear").onclick = () => player.clearQueue();
    this.list.onclick = event => this.action(event);
    this.bindDrag();

    byId("preview-stop").onclick = () => audition.stop();
    byId("preview-play").onclick = () => player.playFull(audition.track);
    player.onAmbientChange(() => this.showPreview());
    player.previewAudio.addEventListener("timeupdate", () => this.updateClock());
    player.onChange(() => {
      if (!this.panel.matches(":popover-open")) return;
      if (this.lastTrack !== player.current || (this.lastQueue === player.queue && this.lastIndex !== player.queueIdx)) {
        this.revealCurrent();
      } else if (this.lastQueue !== player.queue) this.render();
      else this.syncNow();
    });
    onLanguage(() => {
      if (this.panel.matches(":popover-open")) this.render();
      this.showPreview();
    });
  }

  showPreview() {
    const t = audition.track;
    this.preview.hidden = !t;
    if (!t) return;
    this.preview.dataset.songId = t.id;
    this.preview.querySelector("img").src = t.cover_url || `/api/cover/${t.id}`;
    this.preview.querySelector("strong").textContent = [t.title, t.artist].filter(Boolean).join(" · ");
    this.updateClock();
  }

  updateClock() {
    if (!audition.track) return;
    const sec = audition.start == null ? 0 : Math.max(0, Math.min(12, player.previewAudio.currentTime - audition.start));
    this.preview.querySelector("time").textContent = fmtTime(sec) + " / 0:12";
    this.preview.style.setProperty("--elapsed", sec / 12 * 100 + "%");
  }

  origin() {
    const { view, playlist, artist } = player.queueOrigin || {};
    const scope = this.app.sidebarPlaylists?.find(p => p.id === playlist)?.name;
    const custom = { selection: trText("index.014"), recent: trText("index.047"), search: trText("index.005") };
    const tab = Array.from(document.querySelectorAll(".side-tab")).find(el => el.dataset.view === view);
    const label = artist || custom[view] || tab?.getAttribute("aria-label");
    return [scope, label].filter(Boolean).join(" / ");
  }

  revealCurrent() {
    this.from = Math.max(0, player.queueIdx - Math.floor(pageSize / 2));
    this.to = this.from + pageSize;
    this.render();
    this.list.querySelector("[aria-current]")?.scrollIntoView({ block: "center" });
  }

  syncNow() {
    const { current } = player;
    this.now.hidden = !current;
    this.now.textContent = current ? `${trText(player.isMainPlaying() ? "queue.now" : "discovery.033")} · ${current.title}` : "";
  }

  render() {
    const { current, queue, queueIdx } = player;
    this.lastTrack = current;
    this.lastIndex = queueIdx;
    this.lastQueue = queue;
    const origin = this.origin();
    byId("queue-source").textContent = [origin && trText("queue.source", origin),
      `${queueIdx + 1} / ${queue.length}`].filter(Boolean).join(" · ");
    byId("queue-clear").disabled = queue.length <= 1;
    this.syncNow();
    if (!queue.length) {
      this.list.textContent = trText("queue.empty");
      return;
    }
    this.from = Math.min(this.from || 0, queue.length - 1);
    this.to = Math.max(this.from + pageSize, this.to || 0);
    const more = direction => `<button type="button" class="queue-more" data-more="${direction}">${direction === "up" ? "↑" : "↓"} ${htmlMsg("history.025")}</button>`;
    const y = this.list.scrollTop;
    const rows = queue.slice(this.from, this.to).map((t, offset) => {
      const index = this.from + offset;
      const active = index === queueIdx;
      const play = active ? htmlMsg("index.031") : htmlMsg("selection.014", esc(t.title));
      const control = (action, label, icon, disabled) => `<button class="icon-btn" data-action="${action}" title="${label}"
        aria-label="${label}" ${disabled ? "disabled" : ""}>${icon}</button>`;
      return `<div class="queue-row" data-queue-index="${index}" data-song-id="${t.id}" draggable="true" ${active ? 'aria-current="true"' : ""}>
        <span class="mono">${index + 1}</span>
        <button type="button" class="queue-track" data-action="play" aria-label="${play}" title="${play}">
          <img loading="lazy" draggable="false" src="/api/cover/${t.id}?size=96" alt="">
          <span><strong>${esc(t.title)}</strong><small>${esc(t.artist)}</small></span>
        </button>
        ${control("up", htmlMsg("queue.up"), "↑", !index)}
        ${control("down", htmlMsg("queue.down"), "↓", index === queue.length - 1)}
        ${control("remove", htmlMsg("queue.remove"), "×", active)}
      </div>`;
    });
    this.list.innerHTML = (this.from ? more("up") : "") + rows.join("") + (this.to < queue.length ? more("down") : "");
    this.list.scrollTop = y;
  }

  action(event) {
    const button = event.target.closest("button");
    if (!button) return;
    if (button.dataset.more) {
      const up = button.dataset.more === "up";
      const index = up ? this.from - 1 : this.to;
      if (up) this.from = Math.max(0, this.from - pageSize);
      else this.to += pageSize;
      this.render();
      this.focus(index, "play");
      return;
    }
    const i = Number(button.closest(".queue-row").dataset.queueIndex);
    const action = button.dataset.action;
    if (action === "play") {
      if (i === player.queueIdx) player.toggle();
      else player.playAt(i);
    } else if (action === "remove") {
      player.remove(i);
      this.focus(Math.min(i, player.queue.length - 1), "remove");
    } else {
      const to = i + (action === "up" ? -1 : 1);
      this.from = Math.min(this.from, to);
      this.to = Math.max(this.to, to + 1);
      player.move(i, to);
      this.focus(to, action);
    }
  }

  focus(index, action) {
    const row = this.list.querySelector(`[data-queue-index="${index}"]`);
    (row?.querySelector(`[data-action="${action}"]:enabled`) || row?.querySelector("button"))?.focus();
  }

  bindDrag() {
    let drag = null;
    const clear = () => this.list.querySelector(".drop-target")?.classList.remove("drop-target");
    this.list.ondragstart = event => {
      const row = event.target.closest(".queue-row");
      if (!row) return;
      drag = { index: Number(row.dataset.queueIndex), items: player.queue };
      event.dataTransfer.effectAllowed = "move";
      event.dataTransfer.setData("text/plain", row.querySelector("strong").textContent);
    };
    this.list.ondragover = event => {
      const row = event.target.closest(".queue-row");
      if (!row || drag?.items !== player.queue) return;
      event.preventDefault();
      clear();
      row.classList.add("drop-target");
    };
    this.list.ondrop = event => {
      const row = event.target.closest(".queue-row");
      if (!row || drag?.items !== player.queue) return;
      event.preventDefault();
      player.move(drag.index, Number(row.dataset.queueIndex));
      clear();
      drag = null;
    };
    this.list.ondragend = () => { clear(); drag = null; };
  }
}
