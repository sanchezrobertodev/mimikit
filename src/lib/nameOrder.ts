import type { Asset } from "../types";

export const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

// Indexes depend only on the sequence of names. Never retain filter results
// or asset objects. A rename invalidates the order even for in-place callers.
interface NameOrder {
  names: string[];
  ascending?: number[];
  descending?: number[];
}
// Pin one shared workspace while the library is live. A metadata update can
// replace the whole array. Only reuse positions after checking every name.
const live = new WeakMap<Asset[], NameOrder>();
let latest: WeakRef<NameOrder> | undefined;

// Numbered frames and tiles often differ only in a single run of digits.
// Try cheap numeric keys, then prove the order (including stable ties)
// against the actual locale. Mixed libraries use the normal sort.
function sequenceOrder(names: string[], indexes: number[], dir: number): boolean {
  const digits = names[0]?.match(/[0-9]+/);
  if (!digits || digits.index === undefined) return false;
  const start = digits.index;
  const prefix = names[0].slice(0, start);
  const suffix = names[0].slice(start + digits[0].length);
  const keys = new Float64Array(names.length);
  for (let i = 0; i < names.length; i++) {
    const name = names[i];
    if (!name.startsWith(prefix) || !name.endsWith(suffix)) return false;
    const part = name.slice(start, name.length - suffix.length);
    if (!/^[0-9]{1,15}$/.test(part)) return false;
    keys[i] = Number(part);
  }
  indexes.sort((i, j) => dir * (keys[i] - keys[j]));
  for (let k = 1; k < indexes.length; k++) {
    const i = indexes[k - 1];
    const j = indexes[k];
    const cmp = dir * collator.compare(names[i], names[j]);
    if (cmp > 0 || (cmp === 0 && i > j)) return false;
  }
  return true;
}

function libraryOrder(assets: Asset[], desc: boolean, order: NameOrder | undefined, valid: boolean): number[] {
  const dir = desc ? -1 : 1;
  if (!order || order.names.length !== assets.length) {
    order = { names: new Array<string>(assets.length) };
    latest = new WeakRef(order);
  }
  const { names } = order;
  let indexes: number[];
  const other = valid && (desc ? order.ascending : order.descending);
  if (other) {
    // The opposite direction is already sorted, including stable ties.
    indexes = other.slice();
    indexes.sort((i, j) => dir * collator.compare(names[i], names[j]));
  } else {
    // Refill the same buffers on a rename or reorder. Neither direction
    // remains valid, and both sorts must start with input order for ties.
    indexes = order.ascending ?? order.descending ?? new Array<number>(assets.length);
    order.ascending = order.descending = undefined;
    for (let i = 0; i < assets.length; i++) {
      names[i] = assets[i].name;
      indexes[i] = i;
    }
    if (!sequenceOrder(names, indexes, dir)) {
      indexes.sort((i, j) => dir * collator.compare(names[i], names[j]) || i - j);
    }
  }
  order[desc ? "descending" : "ascending"] = indexes;
  live.set(assets, order);
  return indexes;
}

// Filter in input order, then gather the matching rows into one exact-sized
// array. Build an index only when all rows already need sorting.
export function filterByName(assets: Asset[], keep: (a: Asset) => boolean, desc: boolean): Asset[] {
  const order = live.get(assets) ?? latest?.deref();
  let valid = order?.names.length === assets.length;
  let excluded: Uint8Array | undefined;
  let count = assets.length;
  for (let i = 0; i < assets.length; i++) {
    const asset = assets[i];
    if (valid && order && asset.name !== order.names[i]) valid = false;
    if (!keep(asset)) {
      excluded ??= new Uint8Array(assets.length);
      excluded[i] = 1;
      count--;
    }
  }
  if (!count) return [];
  if (valid && order) live.set(assets, order);
  const indexes = valid && order ? (desc ? order.descending : order.ascending) : undefined;
  const out = new Array<Asset>(count);
  if (!excluded) {
    const sorted = indexes ?? libraryOrder(assets, desc, order, valid);
    for (let i = 0; i < count; i++) out[i] = assets[sorted[i]];
    return out;
  }
  let next = 0;
  if (indexes) {
    for (const i of indexes) if (!excluded[i]) out[next++] = assets[i];
    return out;
  }
  for (let i = 0; i < assets.length; i++) if (!excluded[i]) out[next++] = assets[i];
  const dir = desc ? -1 : 1;
  return out.sort((a, b) => dir * collator.compare(a.name, b.name));
}
