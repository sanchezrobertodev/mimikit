import assert from "node:assert/strict";
import { noFilters, visibleAssets, type Scope } from "./filter.ts";
import { pathTo, treeFor } from "./folders.ts";
import { addLocale, setLocale } from "./i18n.ts";
import { ViewCache } from "./viewCache.ts";
import { clearWorkspace, cursorLooks, readWorkspace, resolveCursor, saveWorkspace, waitingForLooks } from "./workspace.ts";
import type { Asset } from "../types";

const roots = [{ id: 1, path: "/game", missing: false }];
const folder = { rootId: 1, path: "tiles" };
const asset = (id: number, dir: string): Asset => ({
  id, rootId: 1, name: id + ".png", relPath: dir + "/" + id + ".png", path: "/game/" + dir + "/" + id + ".png",
  ext: "png", kind: "image", size: id, mtime: 10, rating: 0, favorite: false, tags: [], suggested: [],
  width: 10, height: 10, durationMs: null, sampleRate: null, channels: null, bits: null,
});
const assets = Array.from({ length: 300 }, (_, i) => asset(i + 1, i < 150 ? "tiles" : "tiles/small"));
const scope: Scope = { view: "library", folder, subfolders: true, query: "tiles", kinds: ["image"], filters: { ...noFilters, minBytes: 5 }, collection: null, notes: {} };
const sort = { key: "size" as const, desc: true };
const state = { ...scope, colSel: null, sort, roots, selected: new Set([7, 23]), activeId: 23 };
const order = visibleAssets(assets, scope, sort);

const collections = [{ id: 2, name: "Coins", assetIds: [], rule: { query: "looks:gold-coin", filters: {} } }];
const search = { ...state, query: "looks:treasure", collections };
assert.deepEqual(cursorLooks(search), ["treasure"]);
const required = cursorLooks({ ...search, view: "collections", colSel: 2 });
assert.deepEqual(required, ["treasure", "gold coin"]);
const scores = new Map([["treasure", new Map([[23, 1]])]]);
assert.ok(waitingForLooks(required, scores, null, false));
assert.ok(waitingForLooks(required, scores, true, false));
assert.equal(waitingForLooks(required, scores, false, false), false);
assert.equal(waitingForLooks(required, scores, true, true), false);
scores.set("gold coin", new Map());
assert.equal(waitingForLooks(required, scores, true, false), false);

let value = "";
Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
  getItem: () => value, setItem: (_: string, data: string) => { value = data; }, removeItem: () => { value = ""; },
} });
saveWorkspace("one", state, order, { id: 16, top: -21 });
const saved = readWorkspace("one", assets, roots, [])!;
const archive = { assetId: 7, revision: "b".repeat(64), folder: "Art/", offset: 48, focus: 52 };
saveWorkspace("one", { ...state, archive }, order, null);
assert.deepEqual(readWorkspace("one", assets, roots, [])?.archive, archive);
saveWorkspace("one", { ...state, archive: { ...archive, revision: null } }, order, null);
assert.equal(readWorkspace("one", assets, roots, [])?.archive, null);
saveWorkspace("one", state, order, { id: 16, top: -21 });
assert.deepEqual([saved.folder, saved.query, saved.filters, saved.kinds, saved.sort], [folder, "tiles", scope.filters, ["image"], sort]);
assert.deepEqual(resolveCursor(saved.resume, order), { selected: new Set([7, 23]), activeId: 23, scroll: { id: 16, top: -21 } });
const changed = order.filter((a) => a.id !== 16).map((a) => a.id === 23 ? { ...a, path: "/different" } : a);
assert.deepEqual(resolveCursor(saved.resume, changed), { selected: new Set([7]), activeId: null, scroll: null });
assert.equal(readWorkspace("two", assets, roots, []), null);
assert.equal(readWorkspace("one", assets, [{ ...roots[0], path: "/relinked" }], []), null);
assert.equal(readWorkspace("one", [asset(1, "other")], roots, []), null);
const original = value;
for (const invalid of ["{", "x".repeat(65537), JSON.stringify({ ...JSON.parse(original), filters: {} }),
  JSON.stringify({ ...JSON.parse(original), sort: { key: "unknown", desc: false } })]) {
  value = invalid;
  assert.equal(readWorkspace("one", assets, roots, []), null);
}
saveWorkspace("one", { ...state, view: "collections", colSel: 8 }, order, null);
assert.equal(readWorkspace("one", assets, roots, []), null);
saveWorkspace("one", { ...state, selected: new Set(order.map((a) => a.id)) }, order, null);
assert.deepEqual(readWorkspace("one", assets, roots, [])!.resume, { selected: [], active: null, anchor: null });
clearWorkspace();
assert.equal(value, "");
Object.defineProperty(globalThis, "localStorage", { get() { throw Error("blocked"); } });
saveWorkspace("one", state, order, null);
assert.equal(readWorkspace("one", assets, roots, []), null);

const tree = treeFor(assets, roots);
assert.equal(treeFor(assets, roots), tree);
assert.equal(pathTo(tree, folder).at(-1)?.direct, 150);
assert.equal(pathTo(tree, folder).at(-1)?.count, 300);
assert.equal(pathTo(treeFor(assets.slice(1), roots), folder).at(-1)?.count, 299);
const cache = new ViewCache(4096);
for (const by of [sort, { ...sort, desc: false }, null]) {
  const result = cache.read(assets, scope, by);
  assert.deepEqual(result, visibleAssets(assets, scope, by));
  result.pop();
  assert.deepEqual(cache.read(assets, scope, by), visibleAssets(assets, scope, by));
}
// Saved folder views rehydrate sort settings as new objects. Reuse the
// matching positions, even after visiting a view with a different order.
const savedViews = new ViewCache(8192);
for (const desc of [true, false, true]) {
  const restored = { ...sort, desc };
  assert.deepEqual(savedViews.read(assets, scope, restored), visibleAssets(assets, scope, restored));
}
assert.equal(savedViews.size, 2);
for (let i = 0; i < 40; i++) {
  const r = { ...scope, query: String(i) };
  assert.deepEqual(cache.read(assets, r, sort), visibleAssets(assets, r, sort));
  assert.ok(cache.bytes <= 4096 && cache.size <= 16);
}
const note = { ...scope, query: "note:boss", notes: { 7: "boss" } };
assert.deepEqual(cache.read(assets, note, sort).map((a) => a.id), [7]);
assert.deepEqual(cache.read(assets, { ...note, notes: {} }, sort), []);
assert.equal(cache.size, 1);
cache.read(assets, scope, sort);
assert.deepEqual(cache.read(changed, scope, sort), visibleAssets(changed, scope, sort));
addLocale("de", "test", {});
setLocale("de");
assert.notEqual(treeFor(assets, roots), tree);
cache.read(changed, { ...scope, filters: { ...noFilters, days: 1 } }, sort);
assert.equal(cache.size, 0);
console.log("workspace, cursor, folder totals and bounded cache passed");

// Optional timing exercise. Correctness and space are asserted, never machine speed.
if (process.argv.includes("--bench")) {
  const large = Array.from({ length: 100_000 }, (_, i) => asset(i + 1, "pack" + Math.floor(i / 1000)));
  const views = new ViewCache();
  const pack = (i: number) => ({ ...scope, query: ".png", folder: { rootId: 1, path: "pack" + i } });
  for (let i = 0; i < 100; i++) {
    views.read(large, pack(i), sort);
    assert.ok(views.size <= 16 && views.bytes <= 1024 * 1024);
  }
  const uncached: number[] = [], warm: number[] = [];
  const measure = (samples: number[], fn: () => Asset[]) => {
    const start = performance.now();
    const rows = fn();
    samples.push(performance.now() - start);
    return rows;
  };
  for (let i = 0; i < 40; i++) {
    const query = pack(96 + i % 4);
    const a = () => measure(uncached, () => visibleAssets(large, query, sort));
    const b = () => measure(warm, () => views.read(large, query, sort));
    const [left, right] = i % 2 ? [a(), b()] : [b(), a()];
    assert.equal(left.length, 1000);
    assert.deepEqual(left, right);
  }
  const stats = (times: number[]) => {
    times.sort((a, b) => a - b);
    return { medianMs: (times[19] + times[20]) / 2, p95Ms: times[37] };
  };
  console.log({ uncached: stats(uncached), warm: stats(warm), entries: views.size, bytes: views.bytes });
}
