import assert from "node:assert/strict";
import type { Asset } from "../types";
import type { Pack } from "../api";
import { collapseGroups, displayOrder, groupAssets, packIndex, readCollapsed, readGroupBy, readLayout } from "./browsing.ts";

const assets = [1, 2, 3, 4, 5].map((id) => ({
  id, kind: id === 4 ? "audio" : "image", size: id, rootId: 1, relPath: "art/" + id,
})) as Asset[];
const packs = [
  { id: 1, title: "Sky", assetIds: [1, 1, 2, 5] },
  { id: 2, title: "Sky", assetIds: [2, 2, 3] },
] as Pack[];
const ctx = { roots: [], folder: null, packs: packIndex(packs) };
assert.equal(readGroupBy(undefined, false), "none");
assert.equal(readGroupBy(undefined, true), "folder");
assert.equal(readGroupBy("kind", false), "kind");
assert.equal(readLayout("unknown"), "grid");
assert.deepEqual(readCollapsed([1, 2, "folder", "folder", ""]), ["folder"]);
assert.equal(readCollapsed(Array.from({ length: 550 }, (_, i) => String(i))).length, 512);
assert.equal(groupAssets(assets, "pack", true, ctx), null);
assert.equal(displayOrder(assets, null), assets);
const groups = groupAssets(assets, "pack", false, ctx)!;
assert.deepEqual(groups.find((g) => g.key === "pack:1")?.items.map((a) => a.id), [1, 5]);
assert.equal(groups.find((g) => g.key === "pack:multiple")?.bytes, 2);
assert.equal(groups.find((g) => g.key === "pack:unassigned")?.bytes, 4);
assert.equal(groups.filter((g) => g.label === "Sky").length, 2);
assert.equal(groups.reduce((n, g) => n + g.bytes, 0), 15);
assert.deepEqual(displayOrder(assets, groups).map((a) => a.id).sort(), [1, 2, 3, 4, 5]);
const folded = collapseGroups(groups, ["pack:1"]);
assert.deepEqual(displayOrder(assets, folded).map((a) => a.id).sort(), [2, 3, 4]);
assert.equal(groups.some((g) => g.collapsed), false);
assert.deepEqual(displayOrder(assets, collapseGroups(groups, groups.map((g) => g.key))), []);
assert.equal(groupAssets(assets, "kind", false, ctx)?.length, 2);
assert.equal(groupAssets(assets, "pack", false, { ...ctx, packs: null })?.[0].key, "pack:pending");
