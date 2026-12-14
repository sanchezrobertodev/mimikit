// Run with `node --experimental-strip-types src/lib/delta.test.ts` (part of `make check`).
import assert from "node:assert/strict";
import type { Asset } from "../types";
import { applyDeltas, deltasAfter, unpackAssets, type AssetSnapshot, type AssetsDelta } from "./delta.ts";
import fixture from "./asset-snapshot.test.json" with { type: "json" };

// The Rust test serializes a real database snapshot to this same fixture.
const snapshot = unpackAssets(fixture as AssetSnapshot);
assert.equal(snapshot.seq, 37);
assert.deepEqual(snapshot.assets, [
  {
    id: 2, rootId: 7, relPath: "Tile 2.png", path: "Tile 2.png", name: "Tile 2.png", ext: "png", kind: "image",
    size: 4100, mtime: 500, cacheStamp: -12, width: 32, height: 48, favorite: true, hidden: false, rating: 4,
    tags: ["sand"], suggested: ["tile"], durationMs: null, sampleRate: null, channels: null, bits: null,
  },
  {
    id: 9, rootId: 7, relPath: "音.ogg", path: "音.ogg", name: "音.ogg", ext: "ogg", kind: "audio",
    size: 6000, mtime: 300, cacheStamp: 300, width: null, height: null, favorite: false, hidden: true, rating: 0,
    tags: [], suggested: [], durationMs: 1700, sampleRate: 44100, channels: 2, bits: null,
  },
]);
assert.deepEqual(unpackAssets({ seq: 1, rows: [] }), { seq: 1, assets: [] });

const asset = (id: number, relPath: string, size = 10): Asset => ({
  id,
  rootId: 1,
  relPath,
  path: `/r/${relPath}`,
  name: relPath.split("/").pop()!,
  ext: "png",
  kind: "image",
  size,
  mtime: 0,
  width: null,
  height: null,
  favorite: false,
  hidden: false,
  tags: [],
  rating: 0,
  durationMs: null,
  sampleRate: null,
  channels: null,
  bits: null,
});
const delta = (seq: number, upserted: Asset[] = [], removed: number[] = []): AssetsDelta => ({ seq, upserted, removed });
const sameDate = asset(12, "a.png");
assert.ok(applyDeltas([sameDate], [delta(1, [{ ...sameDate, cacheStamp: -42 }])]).changed.has(12));
const all = [asset(1, "a.png"), asset(2, "b.png"), asset(3, "c.png")];

// Changed rows keep their place, new rows go last, removed rows drop out.
{
  const { assets, gone } = applyDeltas(all, [delta(1, [asset(2, "sub/b.png", 99), asset(4, "d.png")], [3])]);
  assert.deepEqual(
    assets.map((a) => [a.id, a.relPath, a.size]),
    [
      [1, "a.png", 10],
      [2, "sub/b.png", 99],
      [4, "d.png", 10],
    ],
  );
  assert.deepEqual([...gone], [3]);
  assert.equal(all.length, 3, "input is not mutated");
}

// Later deltas win: added then removed is gone; a removed id reused for a new file comes back as a new row, and
// still counts as gone so the old file's selection and settings are cleared.
{
  const { assets, gone } = applyDeltas(all, [delta(1, [asset(5, "e.png")]), delta(2, [], [5, 1]), delta(3, [asset(1, "again.png")])]);
  assert.deepEqual(
    assets.map((a) => a.relPath),
    ["b.png", "c.png", "again.png"],
  );
  assert.deepEqual([...gone], [5, 1]);
}

// `changed` lists kept rows whose file is a new version (size or mtime), so colours from the old one can be dropped. A
// rename alone, a new row and a reused id are not changes of a known file.
{
  const touched = { ...asset(3, "c.png"), mtime: 5 };
  const { changed } = applyDeltas(all, [delta(1, [asset(1, "moved/a.png"), asset(2, "b.png", 99), touched, asset(4, "d.png")])]);
  assert.deepEqual([...changed].sort(), [2, 3]);
  assert.deepEqual([...applyDeltas(all, [delta(1, [], [1]), delta(2, [asset(1, "new.png", 5)])]).changed], []);
}

// Nothing to do keeps the same array, so memoized views don't recompute.
assert.equal(applyDeltas(all, [delta(1)]).assets, all);
assert.equal(applyDeltas(all, []).assets, all);

// Ordering against a snapshot: older deltas are dropped, the rest sorted, a missing one means reload.
assert.deepEqual(
  deltasAfter(5, [delta(7), delta(4), delta(6), delta(5)])?.map((d) => d.seq),
  [6, 7],
);
assert.deepEqual(deltasAfter(5, [delta(3)]), []);
// The same delta received twice (two listeners) is applied once.
assert.deepEqual(
  deltasAfter(5, [delta(6), delta(6), delta(7), delta(7)])?.map((d) => d.seq),
  [6, 7],
);
assert.equal(deltasAfter(5, [delta(6), delta(8)]), null);
assert.equal(deltasAfter(5, [delta(7)]), null);

console.log("delta tests passed");
