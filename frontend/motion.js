// Play once, on navigation or a deliberate change of subject. Never attach an
// entrance to a virtual row, a polling cycle or a live search by default.
export const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");
const active = new Set();
reducedMotion.addEventListener("change", () => {
  if (reducedMotion.matches) for (const motion of active) motion.cancel();
});

export function reveal(root, selector, {
  from = { opacity: 0, translate: "0 6px" },
  delay = 0, step = 0, duration = 260, limit = 1,
  easing = "cubic-bezier(.2,.78,.23,1)",
} = {}) {
  if (reducedMotion.matches || !root?.closest(".view.active, .right-inspector, .player-bar, dialog[open]") || !Element.prototype.animate) return;
  const nodes = limit === 1 ? [root.querySelector(selector)] : root.querySelectorAll(selector);
  for (let i = 0; i < Math.min(nodes.length, limit); i++) {
    const el = nodes[i];
    if (!el) continue;
    const start = typeof from === "function" ? from(el, i) : from;
    // A neutral end keyframe preserves the actual layout, hover and playback styles.
    const motion = el.animate(Array.isArray(start) ? start : [start, {}], { duration, delay: delay + step * i, easing, fill: "backwards" });
    active.add(motion);
    motion.onfinish = motion.oncancel = () => active.delete(motion);
  }
}

// Only static labels belong here. Slow reads get a small, announced indicator.
// A quick read replaces it immediately, with no minimum wait or blocked input.
export function loading(label, motif = "levels") {
  return `<div class="encore-loading" role="status">
    <span class="load-${motif}" aria-hidden="true"><i></i><i></i><i></i><i></i><i></i></span>
    ${label}
  </div>`;
}

// Keep only a viewport rect and a URL while the destination is loading.
// A recycled virtual row may already refer to a different track on arrival.
let transfer;
export function takeCover(image, round = false) {
  if (!image?.naturalWidth || reducedMotion.matches || !image.animate) return;
  const box = image.getBoundingClientRect();
  if (!box.width || box.bottom < 0 || box.top > innerHeight || box.left >= innerWidth) return;
  return { box, src: image.currentSrc || image.src, round, at: performance.now() };
}

export function cancelTransfer() {
  transfer?.cancel();
  transfer = null;
}

export function landCover(from, to, round = false) {
  if (!from || !to?.width || reducedMotion.matches || performance.now() - from.at > 700) return;
  cancelTransfer();
  const image = document.createElement("img");
  image.alt = "";
  image.className = "cover-transfer";
  image.src = from.src;
  document.body.append(image);
  const pose = (rect, circle) => ({
    transform: `translate3d(${rect.left}px,${rect.top}px,0) scale(${rect.width / 200},${rect.height / 200})`,
    borderRadius: circle ? "50%" : "5%",
  });
  const animation = image.animate([
    { ...pose(from.box, from.round), opacity: .95 },
    { opacity: .98, offset: .73 },
    { ...pose(to, round), opacity: 0 },
  ], { duration: 330, easing: "cubic-bezier(.23,.76,.26,1)" });
  transfer = animation;
  active.add(animation);
  animation.onfinish = animation.oncancel = () => {
    active.delete(animation);
    if (transfer === animation) transfer = null;
    image.remove();
  };
}
