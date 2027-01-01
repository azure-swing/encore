import { getLanguage, trText, htmlMsg } from "./i18n.js";
import { drawPitchLine } from "./pitch-line.js";

// Describe only supplied features. Do not turn an absent analysis into a mood.
export function listeningSummary(p) {
  const genre = p.genres?.[0]?.name;
  const instruments = (p.instruments || []).slice(0, 2).map(t => t.name).filter(Boolean);
  const sound = new Intl.ListFormat(getLanguage(), { type: "conjunction" }).format(instruments);
  const style = genre && sound ? trText("inspector.style", genre, sound)
    : genre ? trText("inspector.genre", genre) : sound ? trText("inspector.sound", sound) : "";
  const axis = (p.mood_axes || []).filter(a => Math.abs(a.pos - .5) >= .22)
    .sort((a, b) => Math.abs(b.pos - .5) - Math.abs(a.pos - .5))[0];
  const mood = axis ? trText("inspector.mood", axis.pos > .5 ? axis.right : axis.left) : "";
  return [style, mood].filter(Boolean).join(["zh-CN", "zh-TW", "ja"].includes(getLanguage()) ? "" : " ");
}

export function pitchFigure(id) {
  return `<figure class="profile-pitch">
    <figcaption>${htmlMsg("library.120")}</figcaption>
    <svg data-pitch="/api/spectrum/${Number(id)}" viewBox="0 0 100 30" preserveAspectRatio="none" aria-hidden="true">
      <path data-layer="wave" transform="translate(0 3) scale(1 .9)" />
      <path data-layer="ripple" transform="translate(0 10.5) scale(1 .65)" />
      <path data-layer="detail" vector-effect="non-scaling-stroke" />
    </svg>
  </figure>`;
}

export function paintPitch(parent, cache) {
  const figure = parent.querySelector(".profile-pitch");
  if (!figure) return;
  drawPitchLine(figure.querySelector("svg"), cache).then(ready => {
    if (!ready) figure.remove();
  });
}

// Keep the preferred width on a wide monitor even if a smaller window clamps it.
export function bindProfileWidth(panel) {
  const handle = panel.querySelector("#ri-resize");
  const sidebar = document.querySelector(".sidebar");
  const key = "encore.profileWidth";
  const min = 306, normal = 356;
  let wanted = normal, drag = null, width, max;
  try { wanted = Number(localStorage.getItem(key)) || normal; } catch {}
  function fit() {
    const available = innerWidth > 1060 ? innerWidth - sidebar.offsetWidth - 545 : innerWidth - 64;
    max = Math.max(min, Math.min(556, available));
    width = Math.round(Math.max(min, Math.min(wanted, max)));
    document.body.style.setProperty("--inspector-w", width + "px");
    handle.setAttribute("aria-valuemax", max);
    handle.setAttribute("aria-valuenow", width);
  }
  const save = () => {
    try { localStorage.setItem(key, String(wanted)); } catch {}
  };
  function adjust(next) {
    wanted = Math.min(max, Math.max(min, next));
    fit();
  }
  handle.setAttribute("aria-valuemin", min);
  handle.onpointerdown = e => {
    if (e.button !== 0 || !e.isPrimary) return;
    handle.setPointerCapture(e.pointerId);
    drag = { id: e.pointerId, x: e.clientX, width };
    panel.classList.add("is-resizing");
  };
  handle.onpointermove = e => {
    if (drag?.id === e.pointerId) adjust(drag.width + drag.x - e.clientX);
  };
  handle.onlostpointercapture = () => {
    drag = null;
    panel.classList.remove("is-resizing");
    save();
  };
  handle.ondblclick = () => { wanted = normal; fit(); save(); };
  handle.onkeydown = e => {
    const step = e.shiftKey ? 40 : 12;
    const next = { ArrowLeft: width + step, ArrowRight: width - step, Home: min, End: max }[e.key];
    if (next == null) return;
    e.preventDefault();
    e.stopPropagation();
    adjust(next);
    save();
  };
  new ResizeObserver(fit).observe(sidebar);
  window.addEventListener("resize", fit);
  fit();
}
