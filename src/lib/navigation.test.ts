import assert from "node:assert/strict";
import { noFilters } from "./filter.ts";
import { galleryFolder, galleryScope } from "./gallery.ts";
import { closeArchive, emptyTrail, moved, pushLocation, readTrail, restoreVisit, saveTrail, step, trailLimit, visit } from "./navigation.ts";
import { resolveCursor } from "./workspace.ts";
import type { Asset } from "../types";

const roots = [{ id: 1, path: "/pack", missing: false }];
const folder = { rootId: 1, path: "assets" };
const assets = [1,2,3].map((id) => ({ id, rootId: 1, path: "/pack/assets/" + id, relPath: "assets/" + id,
  ext: id === 3 ? "zip" : "png", size: 100 }) as Asset);
const selection = { view: "library" as const, folder, roots, colSel: null, sort: { key: "size" as const, desc: true },
  query: "sprite", kinds: [], filters: { ...noFilters, exts: ["png"] }, subfolders: false, groupBy: "kind" as const, collapsedGroups: ["audio"], layout: "list" as const,
  thumbSize: 150, shown: null, peek: true, activeId: 2, selected: new Set([2, 1]), folderState: null };
const a = visit("a", selection, assets, { id: 1, top: -9 }, "Search")!;
const b = visit("a", { ...selection, folder: null }, assets, null, "Library")!;
const zip = visit("a", { ...selection, archive: { assetId: 3, revision: "e".repeat(64), folder: "Data/", offset: 20, focus: 22 } }, assets, null, "Archive")!;
assert.ok(moved(selection, { ...selection, query: "" }));
assert.equal(moved(selection, { ...selection, selected: new Set() }), false);
const trail = pushLocation(emptyTrail(), a);
const back = step(trail, "back", b);
assert.deepEqual(back, { back: [], forward: [b] });
assert.deepEqual(step(back, "forward", a), trail);
assert.deepEqual(pushLocation(back, b).forward, []);
assert.deepEqual(closeArchive(trail, zip), { back: [a], forward: [zip] });
assert.deepEqual(step({ back: [a, b, zip], forward: [] }, "back", b, 3), { back: [], forward: [b, zip, b] });
const restored = restoreVisit(a, "a", assets, roots, [], null)!;
assert.deepEqual(restored.sort, selection.sort);
assert.equal(restored.layout, "list");
assert.equal(restored.groupBy, "kind");
assert.deepEqual(restored.collapsedGroups, ["audio"]);
assert.equal(restored.query, "sprite");
assert.equal(restored.subfolders, false);
assert.deepEqual(restored.filters, selection.filters);
const cursor = resolveCursor(restored.resume, assets.slice().reverse());
assert.equal(cursor.activeId, 2);
assert.deepEqual(cursor.scroll, { id: 1, top: -9 });
assert.deepEqual(cursor.selected, new Set([1,2]));
assert.equal(resolveCursor(restored.resume, assets.filter((a) => a.id !== 2)).activeId, null);
assert.equal(restoreVisit(a, "b", assets, roots, [], null), null);
assert.equal(restoreVisit(a, "a", assets, [{...roots[0], path:"/other"}], [], null), null);
assert.equal(restoreVisit(a, "a", [], roots, [], null), null);
assert.equal(restoreVisit(zip, "a", assets, roots, [], null)?.archive?.focus, 22);
assert.equal(restoreVisit(zip, "a", assets.slice(0,2), roots, [], null), null);

// Both scope types keep a child separate from the physical library folder.
const collections = [{ id: 4, name: "Tiles", assetIds: [1, 2, 3], rule: null }];
for (const parent of [
  { ...selection, layout: "gallery" as const, folder: null, shown: { by: "Harbor", packId: 4 } },
  { ...selection, layout: "gallery" as const, folder: null, view: "collections" as const, colSel: 4 },
]) {
  const scope = galleryScope(parent)!;
  const child = { ...parent, galleryLocation: { scope, folder } };
  assert.ok(moved(parent, child));
  assert.ok(moved(child, parent));
  assert.equal(moved(child, { ...child, selected: new Set() }), false);
  assert.equal(galleryFolder({ ...child, shown: null, colSel: 5 }), null);
  const top = visit("a", parent, assets, null, "Top")!;
  const nested = visit("a", child, assets, null, "Assets")!;
  const history = pushLocation(emptyTrail(), top);
  const back = step(history, "back", nested);
  const before = restoreVisit(history.back[0], "a", assets, roots, collections, null)!;
  assert.equal(before.galleryLocation, null);
  const after = restoreVisit(back.forward[0], "a", assets, roots, collections, null)!;
  assert.deepEqual(after.galleryLocation, child.galleryLocation);
  assert.equal(after.folder, null);
  assert.equal(after.view, parent.view);
  if (parent.shown) assert.equal(back.forward[0].packId, 4);
  else assert.equal(after.colSel, 4);
  assert.deepEqual(step(back, "forward", top), history);
  assert.equal(restoreVisit(nested, "a", [], roots, collections, null), null);
  assert.equal(restoreVisit(nested, "a", assets, [{ ...roots[0], path: "/moved" }], collections, null), null);
  assert.equal(restoreVisit({ ...nested, gallery: { rootPath: "/pack", folder: { ...folder, path: "missing" } } },
    "a", assets, roots, collections, null), null);
}
assert.equal(restoreVisit({ ...zip, saved: { ...zip.saved, archive: { ...zip.saved.archive!, revision: "invalid" } } },
  "a", assets, roots, [], null), null);
let history = emptyTrail();
for (let i = 0; i < 100; i++) history = pushLocation(history, a);
assert.equal(history.back.length, trailLimit);
let raw: string | null = null;
Object.defineProperty(globalThis, "localStorage", { value: {
  getItem: () => raw, setItem: (_key: string, v: string) => { raw = v; }, removeItem: () => { raw = null; },
} });
saveTrail("a", history);
assert.deepEqual(readTrail("a"), history);
assert.deepEqual(readTrail("b"), emptyTrail());
saveTrail(null, history);
assert.equal(raw, null);
raw = "invalid";
assert.deepEqual(readTrail("a"), emptyTrail());
saveTrail("a", emptyTrail());
assert.equal(raw, null);
console.log("Navigation, history bounds, selection, archive revision and library isolation passed");
