import { trText, htmlMsg, onLanguage } from "./i18n.js";
import { landCover, loading, reveal } from "./motion.js";
import { api, esc, fmtTime, setAmbientColor } from "./utils.js";
import { player } from "./player.js";
import { audition } from "./audition.js";
import { bindSongRows, playOverlay, rowActions } from "./track-actions.js";
import { extractSoftGalleryTint } from "./cover-tint.js";

// One entry point for listening: choose the commonest sound family, then the tempo nearest the mean.
function representative(artist) {
  const family = artist.families?.[0]?.id;
  const candidates = artist.tracks.filter(t => t.cluster_id === family && t.bpm);
  if (!candidates.length || !artist.avg_bpm) return artist.tracks[0];
  return candidates.reduce((a, b) =>
    Math.abs(b.bpm - artist.avg_bpm) < Math.abs(a.bpm - artist.avg_bpm) ? b : a);
}

let back;
onLanguage(() => { back = `<button class="artist-back" type="button" data-detail-back>${htmlMsg("artist.001")}</button>`; });

function albumCards(albums, artist) {
  return `<div class="am-album-row">
    ${albums.map(a => `<button class="am-album-card" data-album-name="${esc(a.name)}" data-album-artist="${esc(artist)}">
      <span class="am-album-art"><img src="${esc(a.cover_url)}" alt="" loading="lazy" /></span>
      <span class="am-album-meta">
        <span class="am-album-title">${esc(a.name)}</span>
        <span class="am-album-artist">${htmlMsg("artist.002", a.count, a.era_zh ? ` · ${esc(a.era_zh)}` : "")}</span>
      </span>
    </button>`).join("")}
  </div>`;
}

export class ArtistView {
  constructor(root, { onBack, onRoam, onArtist, onAlbum, onJumpToQuery, onInspect, related, selection }) {
    this.root = root;
    this.related = related;
    this.selection = selection;
    this.route = null;
    this.data = null;
    this.scroller = root.closest(".app-main");
    root.addEventListener("dblclick", event => {
      if (event.target.closest("button:not(.lib-song-title)")) return;
      event.target.closest(".artist-track-row")?.querySelector("[data-play-index]")?.click();
    });
    root.addEventListener("click", (event) => {
      const button = event.target.closest("button");
      if (!button) return;
      const d = button.dataset;
      const list = this.data?.tracks || [];
      if ("detailBack" in d) onBack();
      else if (d.artistLink) onArtist(d.artistLink);
      else if (d.albumName) onAlbum(d.albumName, d.albumArtist);
      else if (d.inspectId && event.detail < 2) onInspect(Number(d.inspectId));
      else if (d.roamId) onRoam(Number(d.roamId));
      else if (d.tagId) onJumpToQuery({ type: "tag", id: d.tagId, label: d.tagLbl, mode: "loose" });
      else if (d.audition) audition.toggle(list.find(t => t.id === Number(d.audition)));
      else if (d.shelf) this._switchShelf(d.shelf);
      else if (d.playIndex && list.length) player.play(list[Number(d.playIndex)], { queue: list });
      else if (d.playCollection && list.length) {
        const queue = list.slice();
        if (d.playCollection === "shuffle") {
          for (let i = queue.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            [queue[i], queue[j]] = [queue[j], queue[i]];
          }
        }
        player.playCollection(queue);
      } else if ("roamRandom" in d && list.length) {
        onRoam(list[Math.floor(Math.random() * list.length)].id);
      }
    });
  }

  async load(route, source = null) {
    audition.stop(false);
    this.route = route;
    this.data = null;
    const { mode, name, artistHint = "", scroll = 0 } = route;
    const artist = mode === "artist";
    const path = artist ? `/api/artist/${encodeURIComponent(name)}` : `/api/album?${new URLSearchParams({ name, artist: artistHint })}`;
    this.root.innerHTML = `<div class="lib-wrap muted">${back}${loading(artist ? trText("artist.003") : trText("artist.004"), "record")}</div>`;
    try {
      const data = await api(path);
      if (this.route !== route || !this.root.classList.contains("active")) return;
      this.data = data;
      setAmbientColor(data.accent_color || "#2f5be8");
      this._render(artist);
      this.scroller.scrollTop = scroll;
      if (!scroll) {
        reveal(this.root, ".artist-hero-info > *", { step: 38, limit: 5 });
        if (source) landCover(source, this.root.querySelector(".album-hero-cover")?.getBoundingClientRect());
        reveal(this.root, ".album-hero-cover", {
          from: (_, i) => ({
            opacity: .2, rotate: ["5deg", "-12deg", "17deg"][i],
            translate: ["0 6%", "-22% 0", "24% 0"][i],
          }), duration: 590, step: 32, limit: 3,
        });
        reveal(this.root, ".artist-sample", { delay: 170 });
        reveal(this.root, ".artist-track-row", { delay: 110, step: 23, limit: 6 });
      }
      const first = this.root.querySelector(".artist-hero-covers img");
      const tint = await extractSoftGalleryTint(first?.src, data.accent_color);
      if (this.route === route) this.root.querySelector(".artist-page")?.style.setProperty("--hero-accent", tint);
    } catch (error) {
      if (this.route !== route) return;
      this.root.innerHTML = `<div class="lib-wrap muted">${back}<p>${htmlMsg("artist.005", artist ? trText("library.015") : trText("library.016"), esc(name))}</p></div>`;
    }
  }

  _render(artist) {
    const a = this.data;
    const pick = artist ? representative(a) : a.tracks[0];
    const covers = artist ? a.albums.map(alb => alb.cover_url).slice(0, 3) : [a.cover_url];
    if (!covers.length) covers.push(pick.cover_url);
    const names = artist ? [] : [...new Set(a.tracks.map(t => t.artist).filter(Boolean))];
    const artists = names.length === 1 ? names : (a.artists || []);
    const duration = Math.round(a.total_duration_sec / 60);
    const qualities = [...(a.top_moods || []).slice(0, 2), ...(a.top_tags || pick.top_tags || []).slice(0, 2)];
    const moods = [...new Set(qualities.map(t => t.name).filter(Boolean))];
    const mixedTitle = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/u.test(a.name);
    const albums = artist ? a.albums.filter(alb => alb.tracks?.[0]?.album) : [];
    const shelves = [
      ["tracks", trText("library.058"), a.track_count],
      ...(albums.length ? [["albums", trText("artist.006"), albums.length]] : []),
      ["profile", trText("artist.007")],
      ...(a.similar_artists?.length ? [["similar", trText("artist.008"), a.similar_artists.length]] : []),
    ];
    this.root.innerHTML = `
      <div class="artist-page" style="--hero-accent:${esc(a.accent_color)}">
        <div class="artist-poster">
          <img class="artist-bleed" src="${esc(covers[0])}" aria-hidden="true" alt="">
          <div class="artist-top">
          ${back}
          <div class="artist-hero">
            <div class="artist-hero-covers">
              ${covers.map(u => `<img class="album-hero-cover" src="${esc(u)}" alt="" />`).join("")}
            </div>
            <div class="artist-hero-info">
              <div class="eyebrow">${artist ? trText("library.015") : a.track_count > 1 ? trText("library.016") : trText("artist.009")}</div>
              <h1 class="artist-name${a.name.length > 16 ? " long-title" : ""}${mixedTitle ? " mixed-title" : ""}">${esc(a.name)}</h1>
              <div class="artist-meta">
                ${artist ? "" : artists.map(ar => `<button class="inline-link" data-artist-link="${esc(ar)}">${esc(ar)}</button>`).join(" · ") + (artists.length ? "　" : "")}
                ${htmlMsg("artist.017", a.track_count, artist && albums.length ? trText("artist.010", albums.length) : "", duration ? trText("artist.011", duration) : fmtTime(a.total_duration_sec))}
                ${artist && a.avg_bpm ? trText("selection.003", Math.round(a.avg_bpm)) : ""}
              </div>
              <div class="artist-sound">${moods.map(t => esc(t)).join("　")}</div>
              <div class="artist-actions">
                <button class="btn primary" data-play-collection="all"><i class="sample-glyph"></i>${artist ? trText("library.032") : a.track_count > 1 ? trText("artist.012") : trText("artist.013")}</button>
                ${artist && a.track_count > 1 ? `<button class="btn" data-play-collection="shuffle">${htmlMsg("player.001")}</button>` : ""}
                ${artist ? `<button class="btn ghost" data-roam-random>${htmlMsg("index.020")}</button>` : `<button class="btn ghost" data-roam-id="${pick.id}">${htmlMsg("artist.014")}</button>`}
              </div>
            </div>
            <button class="artist-sample" data-audition="${pick.id}" aria-pressed="false" title="${htmlMsg("inspector.007", esc(pick.title))}">
              <img src="${esc(pick.cover_url)}" alt="">
              <span><small><i class="sample-glyph"></i> <span data-audition-label>${htmlMsg("audition.002")}</span> ${htmlMsg("artist.018")}</small><b>${esc(pick.title)}</b></span>
            </button>
          </div>
          </div>
        </div>
        <div class="artist-body">
          ${artist ? `<div class="artist-tabs" role="group" aria-label="${htmlMsg("artist.015")}">
            ${shelves.map(([id,label,n]) => `<button data-shelf="${id}">${label}${n ? ` <small>${n}</small>` : ""}</button>`).join("")}
          </div>` : `<h2 class="am-shelf-title">${htmlMsg("artist.016")}</h2>`}
          <div id="artist-shelf"></div>
          <div id="artist-more"></div>
        </div>
      </div>`;
    this._switchShelf(artist && shelves.some(([id]) => id === this.route.tab) ? this.route.tab : "tracks");
    if (!artist) this._suggestMore(this.route, this.route.artistHint || artists[0]);
  }

  _switchShelf(tab) {
    this.route.tab = tab;
    for (const b of this.root.querySelectorAll("[data-shelf]")) b.setAttribute("aria-pressed", b.dataset.shelf === tab);
    const a = this.data;
    const area = this.root.querySelector("#artist-shelf");
    if (tab === "albums") {
      area.innerHTML = albumCards(a.albums.filter(alb => alb.tracks?.[0]?.album), a.name);
    } else if (tab === "profile") {
      area.innerHTML = `
            <div class="artist-profile-grid">
              <div class="chart-card">
                <h3 style="font-size:16px;margin:4px 0 12px;font-weight:500;">${htmlMsg("artist.020")}</h3>
                <div class="score-bar-list">
                  ${a.top_moods.length
                      ? (() => {
                          const isUnitScale = a.top_moods.every((s) => Number(s.score) <= 1.0);
                          return a.top_moods
                            .map((s) => {
                              const pct = Math.max(0, Math.min(100, isUnitScale ? s.score * 100 : (s.score / 5) * 100));
                              const valStr = isUnitScale ? `${Math.round(s.score * 100)}%` : s.score.toFixed(1);
                              return `
                    <div class="score-bar-row" title="${isUnitScale ? `${s.score.toFixed(2)} / 1.00` : `${s.score.toFixed(1)} / 5.0`}">
                      <span class="score-bar-lbl">${esc(s.name)}</span>
                      <div class="score-bar-track"><div class="score-bar-fill" style="--bar-color:var(--rose);width:${pct.toFixed(1)}%"></div></div>
                      <span class="score-bar-num tnum">${valStr}</span>
                    </div>
                  `;
                            })
                            .join("");
                        })()
                      : `<div class="dim" style="font-size:12.5px;">${htmlMsg("artist.019")}</div>`}
                </div>
              </div>
              <div class="chart-card">
                <h3 style="font-size:16px;margin:4px 0 12px;font-weight:500;">${htmlMsg("artist.021")}</h3>
                <div style="display:flex;flex-wrap:wrap;gap:7px;">
                  ${a.top_tags
                    .map(
                      (t) => `<button class="chip clickable" data-tag-id="${esc(t.id)}" data-tag-lbl="${esc(t.name)}">${esc(t.name)}</button>`
                    )
                    .join("")}
                </div>
              </div>
            </div>
      `;
    } else if (tab === "similar") {
      area.innerHTML = `
              <div class="sim-artists-row">
                ${a.similar_artists
                  .map(
                    (sa) => `
                  <button class="sim-artist-card" data-artist-link="${esc(sa.name)}">
                    <img src="${esc(sa.cover_url)}" alt="${esc(sa.name)}" loading="lazy" />
                    <div class="sim-artist-name">${esc(sa.name)}</div>
                    <div class="dim tnum" style="font-size:11.5px;">${htmlMsg("artist.022", Math.round(sa.similarity * 100), sa.count)}</div>
                  </button>
                `
                  )
                  .join("")}
              </div>
      `;
    } else {
      area.innerHTML = this._tracks(a.tracks, this.route.mode === "artist");
      bindSongRows(area);
    }
  }

  _tracks(list, artist) {
    return list.map((t, idx) => `
      <div class="lib-row artist-track-row" data-track-id="${t.id}">
        <div class="col-song">
          <button class="lib-cover" data-play-index="${idx}" data-preview-id="${t.id}" aria-label="${htmlMsg("library.042", esc(t.title))}">
            <img src="${esc(t.cover_url)}" alt="" loading="lazy">
            ${playOverlay}
          </button>
          <div class="lib-song-meta">
            <button class="lib-song-title" title="${esc(t.title)}" data-inspect-id="${t.id}">${esc(t.title)}</button>
            <div class="lib-song-artist">
              ${artist && t.album
                ? `<button class="inline-link" data-album-name="${esc(t.album)}" data-album-artist="${esc(this.data.name)}">${esc(t.album)}</button>`
                : `<button class="inline-link" data-artist-link="${esc(t.artist)}">${esc(t.artist)}</button>`}
            </div>
          </div>
        </div>
        <div class="col-mood">${esc(t.top_moods?.[0]?.name || "—")}</div>
        <div class="col-family"><span class="lib-family-tag"><span class="lib-fam-name">${esc(t.cluster_name)}</span></span></div>
        <div class="col-bpm tnum">${t.bpm ? Math.round(t.bpm) + " BPM" : fmtTime(t.duration_sec)}</div>
        <div class="col-actions" data-no-preview>${rowActions(t, this.selection)}</div>
      </div>`).join("");
  }

  async _suggestMore(route, artist) {
    const album = this.data;
    let other = [];
    if (artist) {
      try {
        const a = await api(`/api/artist/${encodeURIComponent(artist)}`);
        other = a.albums.filter(alb => alb.name !== album.name && alb.tracks?.[0]?.album).slice(0, 6);
      } catch { /* A compilation may have no matching artist page. */ }
    }
    if (route !== this.route) return;
    const area = this.root.querySelector("#artist-more");
    if (other.length) {
      area.innerHTML = `<h2 class="am-shelf-title">${htmlMsg("artist.023", esc(artist))}</h2>${albumCards(other, artist)}`;
    } else {
      const ids = new Set(album.tracks.map(t => t.id));
      const neighbors = this.related(album.tracks[0].id).filter(t => !ids.has(t.id));
      if (neighbors.length) area.innerHTML = `<h2 class="am-shelf-title">${htmlMsg("inspector.005")}</h2><div class="am-album-row">
        ${neighbors.map(t => `<button class="am-album-card" data-inspect-id="${t.id}">
          <span class="am-album-art"><img src="${esc(t.cover_url)}" alt="" loading="lazy"></span>
          <span class="am-album-meta"><span class="am-album-title">${esc(t.title)}</span><span class="am-album-artist">${esc(t.artist)}</span></span>
        </button>`).join("")}
      </div>`;
    }
  }
}
