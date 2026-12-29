import assert from "node:assert/strict";
import type { Asset } from "../types";
import type { Pack } from "../api";
import { licenseIndex } from "./credits.ts";
import { filmstripOrigin, GROUPS, orderReady, previewKey } from "./browsing.ts";
import { galleryPage } from "./gallery.ts";
import { moveField, readColumns, splitColumns } from "./detailColumns.ts";
import { mosaic, mosaicStep, mosaicWindow } from "./mosaic.ts";
import { rowStep } from "./grid.ts";
import { constrain, fitBoth, replacements, replaceSide, type Pair } from "./compare.ts";
import { readEnvironment, renderEnvironment } from "./environment.ts";
import { changeVisibility, frameSequence, readSheet } from "./layerSheet.ts";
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

const sample = assets.map((a) => ({
  ...a, ext: a.id === 1 ? "PNG" : "png", firstIndexed: a.id === 3 ? Date.now() : null,
  size: a.id === 1 ? 1024 : 123, rating: a.id === 3 ? 5 : 0, width: 8, height: 16,
}));
const licenses = licenseIndex(packs.map((p) => ({ ...p, creator: "Studio " + p.id })), [{
  packId: 1, assetId: null, license: "CC0", attribution: "", reviewed: true,
  tags: "", documentId: null, documentSize: null, documentStamp: null, stale: false,
}]);
const context = { ...ctx, licenses, palettes: new Map<number, [number, number, number, number, number][]>([[1, [[0, 0, 0, 10, 0], [0, 0, 0, 90, 5]]]]) };
for (const by of ["pack", "creator", "license"] as const) {
  const pending = groupAssets(sample, by, false, { ...ctx, packs: null });
  assert.equal(orderReady(pending), false);
  assert.equal(orderReady(collapseGroups(pending, [by + ":pending"])), false);
  assert.equal(orderReady(groupAssets(sample, by, false, context)), true);
  assert.equal(orderReady(groupAssets(sample, by, true, ctx)), true);
}
assert.equal(orderReady(null), true); // failed membership requests fall back to the sorted list
assert.equal(orderReady(groupAssets(sample, "color", false, ctx)), true);
for (const by of GROUPS) {
  const sections = groupAssets(sample, by, false, context);
  assert.deepEqual(displayOrder(sample, sections).map((a) => a.id).sort(), [1, 2, 3, 4, 5]);
  if (sections) assert.equal(sections.reduce((total, g) => total + g.bytes, 0), 1516);
}
const keys = (by: typeof GROUPS[number]) => groupAssets(sample, by, false, context)!.map((g) => g.key);
assert.deepEqual(keys("format"), ["format:.png"]);
assert.deepEqual(keys("size"), ["size:0", "size:1"]);
assert.deepEqual(keys("dimensions"), ["dimensions:8x16"]);
assert.deepEqual(keys("rating"), ["rating:5", "rating:0"]);
assert.ok(keys("creator").includes("creator:conflicting"));
assert.ok(keys("license").includes("license:conflict"));
assert.ok(keys("license").includes("license:reviewed"));
assert.deepEqual(keys("color"), ["color:blue", "color:unknown"]);
assert.equal(keys("added").at(-1), "added:unknown");
assert.equal(keys("added").length, 2);

const galleryItems = [
  ...sample.map((a) => ({ ...a, relPath: "art/more/things/" + a.id + ".png" })),
  { ...sample[0], id: 6, relPath: "art/loose.png" },
  { ...sample[0], id: 7, relPath: "art/more/pack.zip", ext: "zip", kind: "other" as const },
  { ...sample[0], id: 8, relPath: "artist/not-in-art.png" },
  { ...sample[0], rootId: 2, id: 9, relPath: "art/more/other.png" },
];
const gallery = galleryPage(galleryItems, [{ id: 1, path: "/assets", missing: true }], { rootId: 1, path: "art" }, [{ ...packs[0], coverId: 5 }]);
assert.deepEqual(gallery.loose.map((a) => a.id), [6]);
assert.equal(gallery.cards.length, 1);
assert.equal(gallery.cards[0].name, "more");
assert.equal(gallery.cards[0].previews.length, 4);
assert.equal(gallery.cards[0].previews[0].id, 5);
assert.equal(gallery.cards[0].zip, true);
assert.equal(gallery.cards[0].offline, true);
assert.equal(gallery.cards[0].count, 6);
assert.equal(gallery.cards[0].bytes, 2540);
assert.equal(readLayout("filmstrip"), "filmstrip");
assert.equal(filmstripOrigin("gallery", "grid"), "gallery");
assert.equal(filmstripOrigin("filmstrip", "list"), "list");
assert.equal(filmstripOrigin("filmstrip", "filmstrip"), "grid");
assert.notEqual(previewKey(sample[0]), previewKey({ ...sample[0], cacheStamp: 6 }));
assert.notEqual(previewKey(sample[0]), previewKey({ ...sample[0], path: "moved.png" }));

const fields = readColumns({ order: ["rating", "format", "rating", "bad"] as never, hidden: ["type", "type"] });
assert.deepEqual(fields.order.slice(0, 2), ["rating", "format"]);
assert.equal(fields.order.length, 9);
assert.deepEqual(fields.hidden, ["type"]);
assert.deepEqual(moveField(fields.order, "format", -1).slice(0, 2), ["format", "rating"]);
assert.equal(moveField(fields.order, "rating", -1), fields.order);
assert.equal(splitColumns(759, [250, 440]).narrow, true);
const split = splitColumns(870, [500, 600]);
assert.ok(split.left + split.right + 268 <= 870);
assert.equal(split.narrow, false);

const art = Array.from({ length: 10000 }, (_, i) => ({ ...assets[0], id: i, width: i % 3 ? 100 : null, height: i % 2 ? 50 : 180 }));
const tiled = mosaic(art, null, 840, 160, false);
for (const lane of tiled.lanes) {
  for (let i = 1; i < lane.length; i++) {
    assert.ok(tiled.top[lane[i]] >= tiled.top[lane[i - 1]] + tiled.height[lane[i - 1]]);
    assert.equal(mosaicStep(tiled, lane[i], -1), lane[i - 1]);
  }
}
const mids = mosaicWindow(tiled, 1600, 2200).items;
assert.ok(mids.length > 0 && mids.length < 64);
assert.deepEqual(mids, art.filter((_, i) => tiled.top[i] <= 2200 && tiled.top[i] + tiled.height[i] >= 1600).map((a) => a.id));
const contact = mosaic(displayOrder(assets, folded), folded, 400, 140, true);
assert.equal(contact.heads.length, groups.length);
assert.equal(contact.height.length, 3);
assert.equal(contact.height[0], contact.height[1]);
const short = mosaic(assets, null, 300, 140, true);
assert.equal(short.lanes.length, 4);
assert.equal(mosaicStep(short, 1, 1), 4);
assert.equal(mosaicStep(short, 4, -1), 0);
for (const sections of [groups, folded, null]) {
  const order = displayOrder(assets, sections);
  const sizes = sections?.map((g) => g.collapsed ? 0 : g.items.length) ?? [order.length];
  for (const width of [160, 300, 800]) {
    const sheet = mosaic(order, sections, width, 140, true);
    for (let i = 0; i < order.length; i++) {
      for (const direction of [-1, 1] as const) {
        assert.equal(mosaicStep(sheet, i, direction), rowStep(sizes, sheet.lanes.length, i, direction));
      }
    }
  }
}

const pair: Pair = [1, 2];
assert.equal(replaceSide(pair, 0, 2), pair);
assert.deepEqual(replaceSide(pair, 1, 4), [1, 4]);
assert.deepEqual(replacements(art, pair, "").slice(0, 2).map((a) => a.id), [0, 3]);
assert.equal(replacements(art, pair, "").length, 40);
assert.equal(replacements([{ ...assets[3], path: "C:/Library/Snow/ice.png" }], pair, "snow").length, 1);
assert.deepEqual(constrain({ zoom: 0.1, x: 20, y: 99 }), fitBoth);
assert.deepEqual(constrain({ zoom: 3, x: 20, y: -5 }), { zoom: 3, x: 1, y: -1 });

const rgba = new ArrayBuffer(40);
new Uint32Array(rgba).set([2, 1]);
new Float32Array(rgba, 8).set([8, 0, 0, 0.5, 0, 0, 0.1, 0]);
const surface = readEnvironment(rgba);
const base = { stops: 0, environment: false, angle: 0 };
const flat = renderEnvironment(surface, base);
assert.equal(flat.rgba.length, 8);
assert.equal(flat.rgba[3], 128);
assert.equal(flat.rgba[7], 0);
assert.equal(renderEnvironment(surface, { ...base, stops: 6 }).rgba[3], 128);
assert.ok(flat.rgba[0] > renderEnvironment(surface, { ...base, stops: -4 }).rgba[0]);
const sky = renderEnvironment(surface, { ...base, environment: true });
const rotated = renderEnvironment(surface, { ...base, angle: 180, environment: true });
assert.ok(sky.rgba[0] > 0 && rotated.rgba[0] === 0);
assert.equal(sky.rgba[3], 128);
assert.equal(rotated.rgba[3], 0);
assert.throws(() => readEnvironment(rgba.slice(0, 16)));

assert.deepEqual(frameSequence(1, 4, 2), [1, 2, 3, 4, 3, 2]);
assert.deepEqual(frameSequence(1, 3, 3), [3, 2, 1, 2]);
assert.deepEqual(frameSequence(0, 0, 2), [0]);
assert.deepEqual(changeVisibility(changeVisibility([], 2), 2), []);
const metadata = new TextEncoder().encode(JSON.stringify({ width: 1, height: 1, durations: [100, 200], tags: [], layers: [{}] }));
const binary = new ArrayBuffer(4 + metadata.length + 8);
new DataView(binary).setUint32(0, metadata.length, true);
new Uint8Array(binary, 4).set(metadata);
new Uint8Array(binary, 4 + metadata.length).set([255,0,0,255,0,0,255,255]);
assert.deepEqual([...readSheet(binary).frame(1)], [0,0,255,255]);
assert.throws(() => readSheet(binary.slice(0, -1)));
