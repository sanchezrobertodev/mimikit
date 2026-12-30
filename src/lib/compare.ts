import type { Asset } from "../types";

export type Pair = [number, number];
export type Side = 0 | 1;

export function replaceSide(ids: Pair, side: Side, id: number): Pair {
  if (ids[1 - side] === id || ids[side] === id) return ids;
  return side === 0 ? [id, ids[1]] : [ids[0], id];
}

/** Keep the chooser small even without a search string. Each match retains the source's stable id. */
export function replacements(order: Asset[], ids: Pair, query: string) {
  const word = query.trim().toLocaleLowerCase();
  const result: Asset[] = [];
  for (const item of order) {
    if (ids.includes(item.id) || (word && !item.path.toLocaleLowerCase().includes(word))) continue;
    result.push(item);
    if (result.length >= 40) break;
  }
  return result;
}

export const fitBoth = { zoom: 1, x: 0, y: 0 };
export type Transform = typeof fitBoth;

/** Normalized pan keeps the same fraction of differently sized views on screen. */
export function constrain({ zoom, x, y }: Transform): Transform {
  const z = Math.min(16, Math.max(1, zoom));
  const bound = (a: number) => Math.max((1 - z) / 2, Math.min((z - 1) / 2, a));
  return { zoom: z, x: bound(x), y: bound(y) };
}
