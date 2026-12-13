import type { Asset } from "../types";

export const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

// Indexes belong to one library snapshot. Never retain filter results or lend out
// a cached array. A rename invalidates the order even for in-place callers.
interface NameOrder {
  names: string[];
  ascending?: number[];
  descending?: number[];
}
const nameOrders = new WeakMap<Asset[], NameOrder>();

function currentOrder(assets: Asset[]): NameOrder | undefined {
  const order = nameOrders.get(assets);
  if (order && order.names.length === assets.length && assets.every((a, i) => a.name === order.names[i])) return order;
}

// Numbered frames and tiles often differ only in a single run of digits.
// Try cheap numeric keys, then prove the order (including stable ties)
// against the actual locale. Mixed libraries use the normal sort.
function sequenceOrder(names: string[], dir: number): number[] | undefined {
  const digits = names[0]?.match(/[0-9]+/);
  if (!digits || digits.index === undefined) return;
  const start = digits.index;
  const prefix = names[0].slice(0, start);
  const suffix = names[0].slice(start + digits[0].length);
  const keys = new Float64Array(names.length);
  for (let i = 0; i < names.length; i++) {
    const name = names[i];
    if (!name.startsWith(prefix) || !name.endsWith(suffix)) return;
    const part = name.slice(start, name.length - suffix.length);
    if (!/^[0-9]{1,15}$/.test(part)) return;
    keys[i] = Number(part);
  }
  const indexes = names.map((_, i) => i);
  indexes.sort((i, j) => dir * (keys[i] - keys[j]));
  for (let k = 1; k < indexes.length; k++) {
    const i = indexes[k - 1];
    const j = indexes[k];
    const cmp = dir * collator.compare(names[i], names[j]);
    if (cmp > 0 || (cmp === 0 && i > j)) return;
  }
  return indexes;
}

function libraryOrder(assets: Asset[], desc: boolean, cached?: NameOrder): number[] {
  const dir = desc ? -1 : 1;
  const order = cached ?? { names: assets.map((a) => a.name) };
  const { names } = order;
  // Starting from the opposite order lets the stable sort reuse runs. Simply
  // reversing would also reverse ties (e.g. "Tile2" and "tile02").
  const other = desc ? order.ascending : order.descending;
  let indexes = other ? undefined : sequenceOrder(names, dir);
  if (!indexes) {
    indexes = other ? other.slice() : names.map((_, i) => i);
    indexes.sort((i, j) => dir * collator.compare(names[i], names[j]));
  }
  order[desc ? "descending" : "ascending"] = indexes;
  nameOrders.set(assets, order);
  return indexes;
}

// Filter in input order, then gather the matching rows into one exact-sized
// array. Build an index only when all rows already need sorting.
export function filterByName(assets: Asset[], keep: (a: Asset) => boolean, desc: boolean): Asset[] {
  const matches = new Uint8Array(assets.length);
  let count = 0;
  for (let i = 0; i < assets.length; i++) {
    if (keep(assets[i])) {
      matches[i] = 1;
      count++;
    }
  }
  if (!count) return [];
  const cached = currentOrder(assets);
  let indexes = desc ? cached?.descending : cached?.ascending;
  if (!indexes && count === assets.length) indexes = libraryOrder(assets, desc, cached);
  const out = new Array<Asset>(count);
  let next = 0;
  if (indexes) {
    for (const i of indexes) if (matches[i]) out[next++] = assets[i];
    return out;
  }
  for (let i = 0; i < assets.length; i++) if (matches[i]) out[next++] = assets[i];
  const dir = desc ? -1 : 1;
  return out.sort((a, b) => dir * collator.compare(a.name, b.name));
}
