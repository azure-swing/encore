import { trText, htmlMsg, getLanguage } from "./i18n.js";
import { api, esc, toast } from "./utils.js";
import { player } from "./player.js";
import { favoriteIds, onFavoritesChange } from "./favorites.js";
import { reveal } from "./motion.js";

const endpoint = "/api/user/history";
const day = 86400000;
const measured = t => t.has_tags || t.has_embedding;
const known = s => s && !/未知|其他|未标|未標|不适用|不適用|不明|その他|알 수 없음|기타|해당 없음|unknown|other|desconocido|otro|inconnu|autre|unbekannt|sonstiges|неизвестно|другое|n\/a/i.test(s);

// Suggestions stay within the visible scope. An unrecorded song may well have
// been heard elsewhere, so avoid claims about listening before tracking began.
export function rediscover(tracks, history, favorites, now = Date.now()) {
  const byId = new Map(tracks.map(t => [t.id, t]));
  const recent = history.filter(r => byId.has(r.track_id));
  if (!recent.length) return [];
  const heard = new Set(recent.map(r => r.track_id));
  const ideas = new Map();
  const offer = (title, cue, song, reference) => {
    if (!ideas.has(title)) ideas.set(title, { title, cue, song, reference });
  };
  const oldest = recent.findLast(r => favorites.has(r.track_id) && now - r.last_played >= 30 * day);
  if (oldest) offer(trText("history.001"), trText("history.002") +
    Math.floor((now - oldest.last_played) / day) + trText("history.003"), byId.get(oldest.track_id));
  const anchors = [...recent].sort((a,b) => b.plays - a.plays).slice(0, 20);
  const families = new Set();
  for (const item of anchors) {
    const a = byId.get(item.track_id);
    if (!measured(a)) continue;
    families.add(a.c);
    for (const id of a.nn || []) {
      const b = byId.get(id);
      if (!b || heard.has(id) || !((a.has_embedding && b.has_embedding) || (a.has_tags && b.has_tags))) continue;
      if (item.plays > 1) offer(trText("history.004"), trText("history.005", item.plays, a.title), b, a);
      if (known(a.lang) && known(b.lang) && a.lang !== b.lang) {
        offer(trText("history.006"), trText("history.007", a.title, a.lang, b.lang), b, a);
      }
      if (known(a.era) && known(b.era) && a.era !== b.era) {
        offer(trText("history.008"), trText("history.009", a.title, a.era, b.era), b, a);
      }
    }
  }
  if (families.size && recent.length >= 3) {
    const other = tracks.find(t => measured(t) && !heard.has(t.id) && !families.has(t.c));
    if (other) offer(trText("history.010"), trText("history.011"), other);
  }
  const unseen = tracks.filter(t => !heard.has(t.id));
  if (unseen.length && !ideas.size) offer(trText("history.012"), trText("history.013"), unseen[Math.floor(now / day) % unseen.length]);
  return [...ideas.values()];
}

export class ListeningHistory {
  constructor(app) {
    this.app = app;
    this.items = [];
    this.enabled = false;
    this.ready = false;
    this.index = 0;
    this.revision = 0;
    this.button = document.getElementById("sidebar-history");
    this.button.onclick = () => this.open();
    onFavoritesChange(() => this.paint());
    const audio = player.audio;
    const reset = () => { this.seconds = 0; this.logged = false; this.last = null; };
    reset();
    for (const event of ["loadstart", "ended", "emptied"]) audio.addEventListener(event, reset);
    for (const event of ["seeking", "pause", "waiting"]) audio.addEventListener(event, () => this.last = null);
    audio.addEventListener("playing", () => { this.last = audio.currentTime; });
    audio.addEventListener("timeupdate", () => {
      if (!this.enabled || !player.current || this.logged || audio.paused || audio.seeking) return;
      if (this.last != null) this.seconds += Math.max(0, audio.currentTime - this.last);
      this.last = audio.currentTime;
      if (this.seconds >= 10) {
        this.logged = true;
        this.record(player.current.id);
      }
    });
    this.reset = reset;
  }

  async load() {
    const revision = ++this.revision;
    try {
      const state = await api(endpoint);
      if (revision !== this.revision) return;
      this.enabled = state.enabled;
      this.ready = true;
      this.items = state.items;
      this.paint();
    } catch { this.ready = false; }
  }

  async record(id) {
    const revision = this.revision;
    try {
      const { item } = await api(endpoint + "/" + id, { method: "POST" });
      if (revision !== this.revision) return;
      if (!item) return this.load();
      this.items = [item, ...this.items.filter(r => r.track_id !== id)];
      this.paint();
    } catch { toast(trText("history.014")); }
  }

  bindSettings(root) {
    const check = root.querySelector("#pref-history");
    const clear = root.querySelector("#clear-history");
    const sync = () => {
      check.checked = this.enabled;
      check.disabled = !this.ready;
      clear.disabled = !this.items.length;
    };
    this.syncSettings = () => { if (root.contains(clear)) sync(); };
    sync();
    check.onchange = async () => {
      check.disabled = true;
      try {
        const result = await api(endpoint + "?enabled=" + check.checked, { method: "PUT" });
        this.enabled = result.enabled;
        this.reset();
        this.paint();
      } catch (err) { toast(err.message); }
      sync();
    };
    clear.onclick = async () => {
      if (!confirm(trText("history.015"))) return;
      clear.disabled = true;
      try {
        await api(endpoint, { method: "DELETE" });
        this.revision++;
        this.items = [];
        this.reset();
        this.paint();
        toast(trText("history.016"));
      } catch (err) { toast(err.message); }
      sync();
    };
  }

  paint() {
    this.syncSettings?.();
    this.button.hidden = !this.items.length;
    const box = document.getElementById("rediscover");
    if (!box) return;
    box.hidden = true;
    if (!this.enabled || !this.items.length) return;
    const scope = this.app.activePlaylist;
    const pool = scope ? scope.track_ids.map(id => this.app.trackById.get(id)).filter(Boolean) : [...this.app.trackById.values()];
    const options = rediscover(pool, this.items, favoriteIds);
    if (!options.length) return;
    const { song, reference, title, cue } = options[this.index % options.length];
    box.hidden = false;
    box.innerHTML = `<div class="disc-sec-head"><h2 class="disc-sec-title">${htmlMsg("history.020")}</h2>
      ${options.length > 1 ? `<button class="disc-subtle-btn" data-next>${htmlMsg("history.017")}</button>` : ""}</div>
      <div class="rediscover-body" data-song-id="${song.id}">
        <button class="rediscover-art" aria-label="${htmlMsg("history.019", esc(song.title))}"><img src="/api/cover/${song.id}" loading="lazy" alt=""></button>
        <div><span class="disc-sec-kicker">${title}</span>
        <h3><button class="inline-link" data-detail>${esc(song.title)}</button> <small>${esc(song.artist)}</small></h3>
        <p>${esc(cue)}</p>
        <button class="inline-link" data-listen>${htmlMsg("history.021")}</button>
        ${reference ? `<button class="inline-link" data-compare>${htmlMsg("history.018")}</button>` : ""}</div>
      </div>`;
    box.querySelector("[data-next]")?.addEventListener("click", () => {
      this.index++;
      this.paint();
      reveal(box, ".rediscover-body");
      box.querySelector("[data-next]")?.focus({ preventScroll: true });
    });
    box.querySelector("[data-detail]").onclick = () => this.app.rightInspector.loadTrack(song.id, { autoOpen:true });
    box.querySelector("[data-compare]")?.addEventListener("click", () => this.app.selection.compare.open(reference, song));
    box.querySelectorAll(".rediscover-art,[data-listen]").forEach(b => b.onclick = () => player.play(song, { queue:[song] }));
  }

  open() {
    const dialog = document.createElement("dialog");
    dialog.className = "recent-dialog";
    dialog.setAttribute("aria-label", trText("index.047"));
    const rows = this.items.filter(r => this.app.trackById.has(r.track_id));
    const queue = rows.map(r => this.app.trackById.get(r.track_id));
    let limit = 40;
    const date = new Intl.DateTimeFormat(getLanguage(), { dateStyle:"short", timeStyle:"short" });
    dialog.innerHTML = `<header><h2>${htmlMsg("index.047")}</h2><button class="icon-btn" aria-label="${htmlMsg("history.023")}">×</button></header>
      <p>${htmlMsg("history.024", rows.length, this.enabled ? "" : trText("history.022"))}</p>
      <div class="recent-items"></div><button class="inline-link" data-more>${htmlMsg("history.025")}</button>`;
    const list = dialog.querySelector(".recent-items");
    const more = dialog.querySelector("[data-more]");
    const render = () => {
      list.innerHTML = rows.slice(0,limit).map((r,i) => `<button data-song-id="${r.track_id}" data-index="${i}">
        <img loading="lazy" src="/api/cover/${r.track_id}?size=96" alt="">
        <span><strong>${esc(queue[i].title)}</strong><small>${esc(queue[i].artist)}</small></span>
        <small>${htmlMsg("history.026", r.plays)}</small><time>${date.format(r.last_played)}</time></button>`).join("");
      more.hidden = rows.length <= limit;
    };
    more.onclick = () => { limit += 40; render(); list.children[limit - 40]?.focus(); };
    list.onclick = e => {
      const btn = e.target.closest("[data-index]");
      if (!btn) return;
      dialog.close();
      player.play(queue[Number(btn.dataset.index)], { queue, origin: { view: "recent" } });
    };
    dialog.querySelector("header button").onclick = () => dialog.close();
    dialog.onclose = () => dialog.remove();
    document.body.append(dialog);
    render();
    dialog.showModal();
  }
}
