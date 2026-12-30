// Play once, on navigation or a deliberate change of subject. Never attach an
// entrance to a virtual row, a polling cycle or a live search by default.
export const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");
const active = new Set();
reducedMotion.addEventListener("change", () => {
  if (reducedMotion.matches) for (const motion of active) motion.cancel();
});

export function reveal(root, selector, {
  from = { opacity: 0, translate: "0 9px" },
  delay = 0, step = 0, duration = 370, limit = 1,
  easing = "cubic-bezier(.2,.78,.23,1)",
} = {}) {
  if (reducedMotion.matches || !root?.closest(".view.active, .right-inspector, .player-bar") || !Element.prototype.animate) return;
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
