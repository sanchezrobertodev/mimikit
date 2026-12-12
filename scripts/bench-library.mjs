// node --experimental-strip-types scripts/bench-library.mjs [--stress]
// In-memory only. This excludes filesystem, SQLite, IPC, thumbnails and rendering.
import assert from "node:assert/strict";
import { cpus } from "node:os";
import { noFilters, smartMembers, visibleAssets } from "../src/lib/filter.ts";

const scope = {
  view: "library", kinds: [], folder: null, subfolders: true, query: "",
  filters: noFilters, collection: null, notes: {},
};
const rules = Array.from({ length: 20 }, (_, id) => ({
  id, name: "Pack " + id, assetIds: [], rule: { query: "pack" + id + "/", filters: {} },
}));
const sizes = process.argv.includes("--stress") ? [500_000] : [10_000, 100_000];
console.log(process.version, process.platform, cpus()[0]?.model, "· 20 samples after warmup");
for (const n of sizes) {
  const assets = Array.from({ length: n }, (_, id) => {
    const name = "sprite_" + ((id * 71237) % n) + ".png";
    return {
      id, rootId: 1, name, kind: "image", ext: "png", relPath: "Pack" + (id % 50) + "/Heroes/" + name,
      mtime: 0, width: 64, height: 64, size: 1000, tags: [], rating: 0, suggested: [], favorite: false,
    };
  });
  const measure = (name, run, expected) => {
    assert.equal(run(), expected);
    const times = Array.from({ length: 20 }, () => {
      const start = performance.now();
      const count = run();
      const elapsed = performance.now() - start;
      assert.equal(count, expected);
      return elapsed;
    }).sort((a, b) => a - b);
    console.log(n, name, "p50", ((times[9] + times[10]) / 2).toFixed(1), "ms  p95", times[18].toFixed(1), "ms");
  };
  measure("name sort", () => visibleAssets(assets, scope, { key: "name", desc: false }).length, n);
  measure("filter", () => visibleAssets(assets, { ...scope, query: "sprite_134" }, null).length,
    assets.filter((a) => a.name.startsWith("sprite_134")).length);
  measure("20 smart collections", () => {
    const matches = smartMembers(rules, assets, {});
    return [...matches.values()].reduce((sum, group) => sum + group.length, 0);
  }, n * 20 / 50);
  console.log("Process peak RSS so far", Math.round(process.resourceUsage().maxRSS / 1024), "MiB");
}
