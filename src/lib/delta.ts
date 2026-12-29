import type { Asset } from "../types";

// Full snapshots omit repeated property names on the wire. Keep this order
// in sync with serialize_rows in src-tauri/src/lib.rs.
type AssetRow = [
  id: number, rootId: number, relPath: string, path: string, name: string, ext: string, kind: Asset["kind"],
  size: number, mtime: number, stamp: number | [cacheStamp: number, firstIndexed: number], width: number | null, height: number | null,
  favorite: boolean, rating: number, tags: [string[], string[]] | null,
  audio: [number | null, number | null, number | null, number | null] | null,
];

export interface AssetSnapshot {
  seq: number;
  rows: AssetRow[];
}

export function unpackAssets({ seq, rows }: AssetSnapshot): { seq: number; assets: Asset[] } {
  const assets = rows.map(([id, rootId, relPath, path, name, ext, kind, size, mtime, stamp, width, height, favorite, rating, tags, audio]) => ({
    id, rootId, relPath, path, name, ext, kind, size, mtime, width, height, favorite, rating,
    cacheStamp: typeof stamp === "number" ? stamp : stamp[0],
    firstIndexed: typeof stamp === "number" ? null : stamp[1],
    tags: tags?.[0] ?? [],
    suggested: tags?.[1] ?? [],
    durationMs: audio?.[0] ?? null,
    sampleRate: audio?.[1] ?? null,
    channels: audio?.[2] ?? null,
    bits: audio?.[3] ?? null,
  }));
  return { seq, assets };
}

/** One backend change: the current rows of changed or added assets, and the ids that are gone. `seq` counts changes in commit order. */
export interface AssetsDelta {
  seq: number;
  upserted: Asset[];
  removed: number[];
}

/**
 * Deltas from `received` that follow `seq`, in order and once each. null when one is missing, so the caller reloads
 * everything instead.
 */
export function deltasAfter(seq: number, received: AssetsDelta[]): AssetsDelta[] | null {
  const next = [...new Map(received.filter((d) => d.seq > seq).map((d) => [d.seq, d])).values()].sort((a, b) => a.seq - b.seq);
  return next.every((d, i) => d.seq === seq + 1 + i) ? next : null;
}

/**
 * `assets` with `deltas` applied in order: changed rows replaced in place, new rows appended, removed rows dropped.
 * `gone` is every id removed along the way, including ones SQLite reused for a new file (that row is appended as new),
 * so state tied to the old file can be cleared. `changed` is every kept row whose file is a new version (size or mtime
 * differ), so state computed from the old contents can be dropped. Returns the same array when nothing changed.
 */
export function applyDeltas(assets: Asset[], deltas: AssetsDelta[]): { assets: Asset[]; gone: Set<number>; changed: Set<number> } {
  const fresh = new Map<number, Asset>();
  const gone = new Set<number>();
  const changed = new Set<number>();
  for (const d of deltas) {
    for (const id of d.removed) {
      fresh.delete(id);
      gone.add(id);
    }
    for (const a of d.upserted) fresh.set(a.id, a);
  }
  if (!fresh.size && !gone.size) return { assets, gone, changed };
  const out: Asset[] = [];
  for (const a of assets) {
    if (gone.has(a.id)) continue;
    const n = fresh.get(a.id);
    if (n) fresh.delete(a.id);
    if (n && (n.size !== a.size || n.mtime !== a.mtime || n.cacheStamp !== a.cacheStamp)) changed.add(a.id);
    out.push(n ?? a);
  }
  out.push(...fresh.values());
  return { assets: out, gone, changed };
}
