// node --experimental-strip-types scripts/bench-library.mjs [--stress] [--mixed] [--refresh]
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
const mixed = process.argv.includes("--mixed");
const refresh = process.argv.includes("--refresh");
const prefixes = ["sprite_", "Tile", "tile", "草", "Héro-", "wall.", "Icon ", "élément"];
const sizes = process.argv.includes("--stress") ? [500_000] : [10_000, 100_000];
console.log(mixed ? "Mixed filenames" : "Numbered sequence");
console.log(process.version, process.platform, cpus()[0]?.model, "· 20 samples after warmup");
for (const n of sizes) {
  const assets = Array.from({ length: n }, (_, id) => {
    const prefix = mixed ? prefixes[id % prefixes.length] : "sprite_";
    const name = prefix + ((id * 71237) % n) + ".png";
    return {
      id, rootId: 1, name, kind: "image", ext: "png", relPath: "Pack" + (id % 50) + "/Heroes/" + name,
      mtime: 0, width: 64, height: 64, size: 1000, tags: [], rating: 0, suggested: [], favorite: false,
    };
  });
  const measure = (name, run, check, prepare = () => assets) => {
    const warmup = prepare();
    check(run(warmup), warmup);
    const times = Array.from({ length: 20 }, () => {
      const input = prepare();
      const start = performance.now();
      const result = run(input);
      const elapsed = performance.now() - start;
      check(result, input);
      return elapsed;
    }).sort((a, b) => a - b);
    console.log(n, name, "p50", ((times[9] + times[10]) / 2).toFixed(1), "ms  p95", times[18].toFixed(1), "ms");
  };
  const sortNames = (input) => visibleAssets(input, scope, { key: "name", desc: false });
  const reference = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
  const expected = assets.slice().sort((a, b) => reference.compare(a.name, b.name));
  const checkNames = (result, input) => {
    assert.equal(result.length, n);
    for (let i = 0; i < n; i++) assert.equal(result[i], refresh && expected[i].id === 0 ? input[0] : expected[i]);
  };
  // Refresh models a metadata edit. For a real rebuild, change the input
  // order each time while keeping the same set of distinct filenames.
  let swap = 0;
  measure(refresh ? "name sort (refresh)" : "name sort (rebuild)", sortNames, checkNames, () => {
    const input = assets.slice();
    if (refresh) {
      input[0] = { ...input[0], rating: 5 };
    } else {
      swap++;
      [input[0], input[swap]] = [input[swap], input[0]];
    }
    return input;
  });
  measure("name sort (repeat)", sortNames, checkNames);
  const count = (expected) => (actual) => assert.equal(actual, expected);
  measure("filter", () => visibleAssets(assets, { ...scope, query: "sprite_134" }, null).length,
    count(assets.filter((a) => a.name.startsWith("sprite_134")).length));
  measure("20 smart collections", () => {
    const matches = smartMembers(rules, assets, {});
    return [...matches.values()].reduce((sum, group) => sum + group.length, 0);
  }, count(n * 20 / 50));
  console.log("Process peak RSS so far", Math.round(process.resourceUsage().maxRSS / 1024), "MiB");
}
