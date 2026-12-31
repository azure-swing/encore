import { api, esc, toast } from "./utils.js";
import { player } from "./player.js";
import { favoriteIds, onFavoritesChange } from "./favorites.js";
import { reveal } from "./motion.js";

const endpoint = "/api/user/history";
const day = 86400000;
const measured = t => t.has_tags || t.has_embedding;
const known = s => s && !/未知|其他|未标|不适用|unknown/i.test(s);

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
  if (oldest) offer("久别重逢", "距离上次播放这首收藏，已经过了 " +
    Math.floor((now - oldest.last_played) / day) + " 天。", byId.get(oldest.track_id));
  const anchors = [...recent].sort((a,b) => b.plays - a.plays).slice(0, 20);
  const families = new Set();
  for (const item of anchors) {
    const a = byId.get(item.track_id);
    if (!measured(a)) continue;
    families.add(a.c);
    for (const id of a.nn || []) {
      const b = byId.get(id);
      if (!b || heard.has(id) || !((a.has_embedding && b.has_embedding) || (a.has_tags && b.has_tags))) continue;
      if (item.plays > 1) offer("熟悉的陌生人", `你听过 ${item.plays} 次《${a.title}》。这首听感相近的歌还没有播放记录。`, b, a);
      if (known(a.lang) && known(b.lang) && a.lang !== b.lang) {
        offer("意外的邻居", `从《${a.title}》的${a.lang}到${b.lang}，听听跨越语言的相似之处。`, b, a);
      }
      if (known(a.era) && known(b.era) && a.era !== b.era) {
        offer("跨越年代", `和《${a.title}》在声音空间相邻，年代听感却从${a.era}走到了${b.era}。`, b, a);
      }
    }
  }
  if (families.size && recent.length >= 3) {
    const other = tracks.find(t => measured(t) && !heard.has(t.id) && !families.has(t.c));
    if (other) offer("另一面的我", "换个声音家族，听听常听曲目之外的作品。", other);
  }
  const unseen = tracks.filter(t => !heard.has(t.id));
  if (unseen.length && !ideas.size) offer("翻到下一张", "这首歌还没有本地播放记录。", unseen[Math.floor(now / day) % unseen.length]);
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
    } catch { toast("本次播放记录未能保存"); }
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
      if (!confirm("清空全部本地播放次数和最近播放时间？收藏、备注与音乐文件会保留。")) return;
      clear.disabled = true;
      try {
        await api(endpoint, { method: "DELETE" });
        this.revision++;
        this.items = [];
        this.reset();
        this.paint();
        toast("已清空播放记录");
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
    box.innerHTML = `<div class="disc-sec-head"><h2 class="disc-sec-title">重新发现</h2>
      ${options.length > 1 ? '<button class="disc-subtle-btn" data-next>换个主题 →</button>' : ""}</div>
      <div class="rediscover-body">
        <button class="rediscover-art" aria-label="播放${esc(song.title)}"><img src="/api/cover/${song.id}" loading="lazy" alt=""></button>
        <div><span class="disc-sec-kicker">${title}</span>
        <h3><button class="inline-link" data-detail>${esc(song.title)}</button> <small>${esc(song.artist)}</small></h3>
        <p>${esc(cue)}</p>
        <button class="inline-link" data-listen>播放这首 ↗</button>
        ${reference ? '<button class="inline-link" data-compare>对比两首 ↗</button>' : ""}</div>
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
    dialog.setAttribute("aria-label", "最近播放");
    const rows = this.items.filter(r => this.app.trackById.has(r.track_id));
    const queue = rows.map(r => this.app.trackById.get(r.track_id));
    let limit = 40;
    const date = new Intl.DateTimeFormat("zh-CN", { dateStyle:"short", timeStyle:"short" });
    dialog.innerHTML = `<header><h2>最近播放</h2><button class="icon-btn" aria-label="关闭">×</button></header>
      <p>全库 · ${rows.length} 首 · 按最近一次播放排列${this.enabled ? "" : " · 记录已暂停"}</p>
      <div class="recent-items"></div><button class="inline-link" data-more>显示更多</button>`;
    const list = dialog.querySelector(".recent-items");
    const more = dialog.querySelector("[data-more]");
    const render = () => {
      list.innerHTML = rows.slice(0,limit).map((r,i) => `<button data-index="${i}">
        <img loading="lazy" src="/api/cover/${r.track_id}?size=96" alt="">
        <span><strong>${esc(queue[i].title)}</strong><small>${esc(queue[i].artist)}</small></span>
        <small>${r.plays} 次</small><time>${date.format(r.last_played)}</time></button>`).join("");
      more.hidden = rows.length <= limit;
    };
    more.onclick = () => { limit += 40; render(); list.children[limit - 40]?.focus(); };
    list.onclick = e => {
      const btn = e.target.closest("[data-index]");
      if (!btn) return;
      dialog.close();
      player.play(queue[Number(btn.dataset.index)], { queue });
    };
    dialog.querySelector("header button").onclick = () => dialog.close();
    dialog.onclose = () => dialog.remove();
    document.body.append(dialog);
    render();
    dialog.showModal();
  }
}
