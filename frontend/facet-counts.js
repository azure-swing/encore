// Compact membership masks are optional. Old servers still supply catalogue counts.
const bits = new Uint8Array(256);
for (let n = 1; n < 256; n++) bits[n] = bits[n >> 1] + (n & 1);

export class FacetCounts {
  constructor(ids, items) {
    this.index = new Map(ids.map((id, i) => [id, i]));
    this.bytes = Math.ceil(ids.length / 8);
    this.masks = new Map();
    for (const item of items) {
      if (item.matches == null) continue;
      const mask = Uint8Array.from(atob(item.matches), char => char.charCodeAt(0));
      this.masks.set(item, mask);
      delete item.matches;
    }
  }

  mask(tracks) {
    const mask = new Uint8Array(this.bytes);
    for (const track of tracks) {
      const i = this.index.get(track.id);
      if (i != null) mask[i >> 3] |= 1 << (i & 7);
    }
    return mask;
  }

  // Replacing a choice (e.g. language) releases just that choice. Keyword,
  // playlist, custom ranges, confidence and skipped songs still apply.
  update(items, base, results, entries, matches) {
    const current = this.mask(results);
    const selected = new Set(entries.map(c => c.type + ":" + c.id));
    const alternatives = new Map();
    for (const choice of entries.filter(c => c.type === "choice")) {
      const others = entries.filter(c => c !== choice);
      alternatives.set(choice.choice_id, this.mask(base.filter(t => matches(t, others))));
    }
    for (const item of items) {
      if (selected.has(item.type + ":" + item.id)) {
        item.count = results.length;
        continue;
      }
      const scope = alternatives.get(item.choice_id) || current;
      const mask = this.masks.get(item);
      if (!mask) continue;
      let count = 0;
      for (let i = 0; i < mask.length; i++) count += bits[scope[i] & mask[i]];
      item.count = count;
    }
  }
}
