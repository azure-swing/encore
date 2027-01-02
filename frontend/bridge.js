import { trText, htmlMsg } from "./i18n.js";
import { api, downloadExport, esc, toast } from "./utils.js";
import { loading } from "./motion.js";
import { audition } from "./audition.js";
import { connection, listeningCue, routePoints } from "./listening.js";
import { player } from "./player.js";
import { drawBridge, fitArtwork } from "./press-art.js";
import { adaptPigment, getCanvasTheme } from "./theme.js";

export class BridgeView {
  constructor(rootEl, { openSpotlight, onRoam, onMap, onClearPlaylist, selection }) {
    this.root = rootEl;
    this.openSpotlight = openSpotlight;
    this.onRoam = onRoam;
    this.onMap = onMap;
    this.onClearPlaylist = onClearPlaylist;
    this.src = null;
    this.dst = null;
    this.alt = 0;
    this.result = null;
    this.avoidSameArtist = true;
    this.activePlaylist = null;
    this.selection = selection;
    this.request = 0;
    this.hop = 0;
    this.releaseArtwork = null;
    player.onAmbientChange(() => {
      if (this.result && this.root.classList.contains("active")) this._syncPlaying();
    });
    this.root.addEventListener("click", e => this._activate(e.target.closest("button")));
    this.root.addEventListener("keydown", e => {
      if (!this.result || !["ArrowLeft", "ArrowRight"].includes(e.key) || e.altKey || e.metaKey || e.ctrlKey) return;
      e.preventDefault();
      const step = e.key === "ArrowLeft" ? -1 : 1;
      this._choose(this.hop + step);
      this.root.querySelector(`[data-point="${this.hop + 1}"]`)?.focus({ preventScroll: true });
    });
    player.onChange((cur, playing) => {
      if (!this.result || !this.root.classList.contains("active")) return;
      if (playing && cur && player.queue === this.result.steps && cur.id !== this.followId) {
        const index = this.result.steps.findIndex(t => t.id === cur.id);
        if (index >= 0) this._choose(Math.max(0, index - 1));
      }
      this._syncPlaying();
    });
  }

  setPlaylistScope(pl) {
    if (this.activePlaylist === pl) return;
    this.activePlaylist = pl;
    this.request++;
    this.src = null;
    this.dst = null;
    this.result = null;
    this.alt = 0;
  }

  _plQuery() {
    return this.activePlaylist ? `?playlist_id=${encodeURIComponent(this.activePlaylist.id)}` : "";
  }

  async ensureReady(presetSrc = null, random = false) {
    if (!random && !presetSrc && this.src && this.dst && this.result) {
      this.render();
      return;
    }
    if (presetSrc) this.src = presetSrc;
    this.alt = 0;
    if (random || !this.src || !this.dst || this.src.id === this.dst.id) {
      const request = ++this.request;
      this._loading();
      try {
        const pair = await api(`/api/bridge/random-pair${this._plQuery()}`);
        if (request !== this.request) return;
        this.src = presetSrc || pair.src;
        this.dst = pair.dst.id === this.src.id ? pair.src : pair.dst;
      } catch {
        if (request === this.request) this.render(trText("bridge.001"));
        return;
      }
    }
    await this.compute();
  }

  _loading() {
    if (this.root.classList.contains("active")) audition.stop(false);
    this.result = null;
    this.render();
  }

  async compute() {
    const request = ++this.request;
    this._loading();
    if (!this.src || !this.dst || this.src.id === this.dst.id) {
      this.render(trText("bridge.002"));
      return;
    }
    try {
      const query = new URLSearchParams({
        src: this.src.id, dst: this.dst.id, avoid_same_artist: this.avoidSameArtist, alt: this.alt,
      });
      if (this.activePlaylist) query.set("playlist_id", this.activePlaylist.id);
      const result = await api(`/api/bridge?${query}`);
      if (request !== this.request) return;
      this.result = result;
      this.src = result.src;
      this.dst = result.dst;
      this.hop = 0;
      this.render();
    } catch {
      if (request === this.request) this.render(trText("bridge.003"));
    }
  }

  _endpoint(key, label, t) {
    return `<button id="pick-${key}" type="button" title="${htmlMsg("bridge.005", label, t ? ` · ${esc(t.title)} / ${esc(t.artist)}` : "")}">
      <span>${label}</span><strong>${esc(t?.title || trText("bridge.004"))}</strong>
      <svg viewBox="0 0 20 20" width="14" height="14" stroke="currentColor" stroke-width="1.5" fill="none"><path d="m5 8 5 5 5-5"/></svg>
    </button>`;
  }

  _route() {
    const r = this.result, points = routePoints(r.steps), n = points.length;
    return `<div class="bridge-graph">
      <div class="route-scroll">
        <div class="route-plane" style="--points:${n}">
          <canvas class="bridge-field" aria-hidden="true"></canvas>
          <svg class="bridge-spine" viewBox="0 0 1000 100" preserveAspectRatio="none" aria-hidden="true">
            ${r.hops.map((_, i) => `<path data-edge="${i}" pathLength="1" d="${connection(points[i], points[i + 1])}"/>`).join("")}
            <path class="route-current" pathLength="1"/>
          </svg>
          ${r.steps.map((t, i) => `<button class="route-node" type="button" data-song-id="${t.id}" data-point="${i}" ${points[i].bpm ? "data-beat" : ""}
            style="left:${points[i].u * 100}%;top:${points[i].y}%;--lean:${i % 2 ? 5 : -5}deg;--delay:${Math.min(i, 9) * 42}ms;--beat:${points[i].bpm ? Math.round(60000 / points[i].bpm) : 0}ms"
            title="${esc(t.title)} · ${esc(t.artist)}" aria-label="${htmlMsg("bridge.006", i+1, esc(t.title))}">
            <span class="route-cover"><img src="${esc(t.cover_url)}" alt=""><i></i></span>
            <span class="route-tempo mono">${points[i].bpm ? Math.round(points[i].bpm) : "—"}</span>
          </button>`).join("")}
        </div>
      </div>
      <div class="route-foot">
        <span class="route-key"><i></i> ${points.some(p => p.bpm) ? trText("bridge.007") : trText("bridge.008")}</span>
        <div class="route-stepper">
          <button id="hop-back" aria-label="${htmlMsg("bridge.009")}">←</button>
          <span id="route-marker" class="mono"></span>
          <button id="hop-next" aria-label="${htmlMsg("bridge.010")}">→</button>
        </div>
        <span class="route-hint">${htmlMsg("bridge.011", n, Math.round(r.direct_similarity * 100))}</span>
      </div>
    </div>
    <section class="bridge-detail" aria-live="polite"></section>`;
  }

  render(message = "") {
    const r = this.result;
    this.releaseArtwork?.();
    this.releaseArtwork = null;
    this.root.innerHTML = `<div class="bridge-page">
      <header class="bridge-head">
        <h1><i lang="en" aria-hidden="true">Bridge</i><span>${htmlMsg("index.011")}</span></h1>
        <div class="bridge-actions">
          <button id="bridge-random-btn"><svg viewBox="0 0 24 24"><path d="M3 5h2c5 0 8 14 13 14h3m-3-3 3 3-3 3M3 19h2c2 0 3-2 5-5m4-5c1-2 2-4 5-4h2m-3-3 3 3-3 3"/></svg>${htmlMsg("bridge.020")}</button>
          <button id="bridge-alt-btn" ${r && r.steps.length > 2 ? "" : "disabled"}><svg viewBox="0 0 24 24"><path d="M4 4v6h6M4 10a8 8 0 1 1 1 7"/></svg>${htmlMsg("bridge.021")}</button>
          <button id="bridge-play-btn" ${r ? "" : "disabled"}>${htmlMsg("bridge.022")}</button>
        </div>
      </header>
      ${this.activePlaylist ? `<div class="q-scope q-scope-bar">
        <span>${htmlMsg("bridge.012", esc(this.activePlaylist.name))}</span>
        <button class="inline-link" id="bridge-pl-clear" type="button">${htmlMsg("discovery.011")}</button>
      </div>` : ""}
      <div class="bridge-picker">
        ${this._endpoint("src", trText("bridge.013"), this.src)}
        <button id="bridge-swap" title="${htmlMsg("bridge.019")}" aria-label="${htmlMsg("bridge.019")}">⇄</button>
        ${this._endpoint("dst", trText("bridge.014"), this.dst)}
        <button id="bridge-artist-toggle" aria-pressed="${this.avoidSameArtist}">${htmlMsg("bridge.023")}</button>
      </div>
      ${r ? this._route() : message ? `<p class="bridge-empty" role="status">${esc(message)}</p>`
        : loading(trText("bridge.015"), "bridge")}
      ${r ? `<footer class="bridge-tools">
        <button id="bridge-map">${htmlMsg("bridge.016")}</button>
        <button id="bridge-export-png">${htmlMsg("bridge.017")}</button>
        <button id="bridge-export-m3u">${htmlMsg("bridge.018")}</button>
      </footer>` : ""}
    </div>`;
    if (r) {
      const points = routePoints(r.steps);
      this.releaseArtwork = fitArtwork(this.root.querySelector(".bridge-field"),
        (ctx, w, h) => drawBridge(ctx, w, h, points, r.src.id * 31 + r.dst.id));
      const index = player.queue === r.steps ? r.steps.findIndex(t => t.id === player.current?.id) : -1;
      this._choose(index > 0 && player.isMainPlaying() ? index - 1 : this.hop, true);
      this._syncPlaying();
    }
  }

  _song(t, index, side) {
    return `<div class="bridge-song" data-song-id="${t.id}">
      <button data-play-idx="${index}" title="${htmlMsg("inspector.015")}" aria-label="${htmlMsg("selection.014", esc(t.title))}">
        <img alt="" src="${esc(t.cover_url)}">
      </button>
      <div><strong>${esc(t.title)}</strong><span>${esc(t.artist)}</span>
        <div class="bridge-song-actions">
          <button data-sample="${index}" data-audition="${t.id}" title="${htmlMsg("bridge.024")}">
            <i class="sample-glyph"></i> ${side} <span data-audition-label>${htmlMsg("audition.002")}</span>
          </button>
          <button data-roam-id="${t.id}">${htmlMsg("index.010")}</button>
          ${this.selection.button(t)}
        </div>
      </div>
    </div>`;
  }

  _choose(index, force = false) {
    const r = this.result;
    if (!r || !r.hops[index] || (!force && index === this.hop)) return;
    if (!force) audition.stop();
    this.hop = index;
    const ex = r.hops[index].explain, { common, cue, change } = listeningCue(ex);
    this.root.querySelectorAll("[data-point]").forEach((btn, i) => {
      btn.setAttribute("aria-pressed", i === index || i === index + 1);
      btn.dataset.side = i === index ? "A" : i === index + 1 ? "B" : "";
    });
    this.root.querySelectorAll("[data-edge]").forEach((el, i) => el.classList.toggle("active", i === index));
    const edge = this.root.querySelector("[data-edge].active");
    this.root.querySelector(".route-current").setAttribute("d", edge.getAttribute("d"));
    const scroll = this.root.querySelector(".route-scroll");
    if (scroll.scrollWidth > scroll.clientWidth) {
      scroll.scrollLeft = scroll.scrollWidth * (index + 1) / r.steps.length - scroll.clientWidth / 2;
    }
    this.root.querySelector("#hop-back").disabled = index === 0;
    this.root.querySelector("#hop-next").disabled = index === r.hops.length - 1;
    this.root.querySelector("#route-marker").textContent = trText("bridge.025", String(index + 1).padStart(2, "0"), String(r.hops.length).padStart(2, "0"));
    this.root.querySelector(".bridge-detail").innerHTML = `
      ${this._song(r.steps[index], index, "A")}
      <div class="bridge-listen">
        <div class="bridge-common"><span></span><h2>${esc(common)}</h2><span></span></div>
        ${change ? `<div class="bridge-measure">${esc(change.label)}　<b class="mono">${change.a.toFixed(1)} → ${change.b.toFixed(1)}</b></div>` : ""}
        <details class="bridge-reason">
          <summary>${htmlMsg("bridge.026")}</summary>
          <p>${esc(cue)}</p>
          ${cue !== ex.summary && ex.summary ? `<p>${esc(ex.summary)}</p>` : ""}
        </details>
      </div>
      ${this._song(r.steps[index + 1], index + 1, "B")}`;
    audition.sync();
  }

  _syncPlaying() {
    const index = this.result.steps.findIndex(t => t.id === player.current?.id);
    const inQueue = player.queue === this.result.steps && index >= 0;
    this.followId = inQueue ? player.current.id : null;
    this.root.querySelectorAll("[data-point]").forEach((btn, i) => {
      const playing = i === index && player.isMainPlaying();
      btn.classList.toggle("is-playing", playing || player.isAmbientPlaying(this.result.steps[i].id));
    });
    const playButton = this.root.querySelector("#bridge-play-btn");
    playButton.classList.toggle("is-playing", inQueue && player.isMainPlaying());
    playButton.textContent = inQueue
      ? (player.isMainPlaying() ? trText("bridge.027") : trText("bridge.028")) : trText("bridge.022");
  }

  _activate(btn) {
    if (!btn || btn.disabled || btn.hasAttribute("data-pick")) return;
    const r = this.result;
    if (btn.id === "bridge-pl-clear") {
      this.onClearPlaylist?.();
      return;
    }
    if (btn.id === "pick-src" || btn.id === "pick-dst") {
      const key = btn.id === "pick-src" ? "src" : "dst";
      this.openSpotlight(track => {
        this[key] = track;
        this.alt = 0;
        this.compute();
      }, key === "src" ? trText("bridge.029") : trText("bridge.030"));
    } else if (btn.id === "bridge-swap") {
      [this.src, this.dst] = [this.dst, this.src];
      this.alt = 0;
      this.compute();
    } else if (btn.id === "bridge-artist-toggle") {
      this.avoidSameArtist = !this.avoidSameArtist;
      this.alt = 0;
      this.compute();
    } else if (btn.id === "bridge-random-btn") {
      this.ensureReady(null, true);
    } else if (r) {
      const d = btn.dataset;
      if ("point" in d) this._choose(Math.max(0, Number(d.point) - 1));
      else if ("playIdx" in d) player.play(r.steps[Number(d.playIdx)], { queue: r.steps, forcePreview: false });
      else if ("sample" in d) audition.toggle(r.steps[Number(d.sample)]);
      else if ("roamId" in d) this.onRoam(Number(d.roamId));
      else if (btn.id === "hop-back") this._choose(this.hop - 1);
      else if (btn.id === "hop-next") this._choose(this.hop + 1);
      else if (btn.id === "bridge-alt-btn") {
        this.alt = (this.alt + 1) % 6;
        this.compute();
      } else if (btn.id === "bridge-play-btn") {
        if (player.queue === r.steps) player.toggle();
        else player.playSequence(r.steps, { forcePreview: false });
      } else if (btn.id === "bridge-map") this.onMap(r.steps);
      else if (btn.id === "bridge-export-png") this._exportShareCard();
      else if (btn.id === "bridge-export-m3u") downloadExport("/api/export/m3u", r.steps.map(t => t.id), "encore_bridge", "m3u8");
    }
  }

  _exportShareCard() {
    if (!this.result) return;
    const r = this.result;
    const w = 920;
    const rowH = 112;
    const h = 160 + r.steps.length * rowH;
    const canvas = document.createElement("canvas");
    canvas.width = w * 2;
    canvas.height = h * 2;
    const ctx = canvas.getContext("2d");
    ctx.scale(2, 2);

    // Clean modern share card matching active light / dark theme
    const ct = getCanvasTheme();
    ctx.fillStyle = ct.bg;
    ctx.fillRect(0, 0, w, h);

    ctx.fillStyle = ct.accent;
    ctx.font = '600 12px "HarmonyOS Sans SC", "PingFang SC", sans-serif';
    ctx.fillText(trText("bridge.031"), 56, 54);

    ctx.fillStyle = ct.ink;
    ctx.font = '700 28px "HarmonyOS Sans SC", "PingFang SC", sans-serif';
    ctx.fillText(`${r.src.title}  →  ${r.dst.title}`, 56, 94, w - 112);

    ctx.fillStyle = ct.inkSoft;
    ctx.font = '14px "HarmonyOS Sans SC", "PingFang SC", sans-serif';
    ctx.fillText(trText("bridge.032", r.hop_count, Math.round(r.direct_similarity * 100)), 56, 124);

    r.steps.forEach((step, idx) => {
      const y = 160 + idx * rowH;
      ctx.fillStyle = ct.surface;
      ctx.beginPath();
      ctx.roundRect(56, y, w - 112, 66, 10);
      ctx.fill();

      ctx.fillStyle = ct.accent;
      ctx.font = '600 17px "HarmonyOS Sans SC", "PingFang SC", sans-serif';
      ctx.fillText(String(idx + 1).padStart(2, "0"), 78, y + 40);

      ctx.fillStyle = ct.ink;
      ctx.font = '600 17px "HarmonyOS Sans SC", "PingFang SC", sans-serif';
      ctx.fillText(step.title, 126, y + 32, 480);

      ctx.fillStyle = ct.inkSoft;
      ctx.font = '13px "HarmonyOS Sans SC", "PingFang SC", sans-serif';
      ctx.fillText(`${step.artist}${step.bpm ? ` · ${Math.round(step.bpm)} BPM` : ""}`, 126, y + 52, 480);

      ctx.fillStyle = adaptPigment(step.cluster_color || ct.accent, ct.dark);
      ctx.font = '12px "HarmonyOS Sans SC", "PingFang SC", sans-serif';
      ctx.textAlign = "right";
      ctx.fillText(step.cluster_name, w - 80, y + 38);
      ctx.textAlign = "left";

      const hop = r.hops[idx];
      if (hop) {
        ctx.strokeStyle = ct.accentLine;
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.moveTo(90, y + 66);
        ctx.lineTo(90, y + rowH);
        ctx.stroke();

        ctx.fillStyle = ct.accent;
        ctx.font = '500 13px "HarmonyOS Sans SC", "PingFang SC", sans-serif';
        ctx.fillText(`↳ ${hop.explain.short_reason}`, 112, y + 94, w - 180);
      }
    });

    const a = document.createElement("a");
    a.href = canvas.toDataURL("image/png");
    a.download = `encore_bridge_${r.src.id}_${r.dst.id}.png`;
    a.click();
    toast(trText("bridge.033"));
  }
}
