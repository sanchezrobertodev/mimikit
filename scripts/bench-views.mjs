// Run with node --experimental-strip-types scripts/bench-views.mjs in each trusted checkout.
// These measurements cover view logic in fresh Node processes. They exclude rendering, IPC and disk indexing.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpus } from "node:os";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const samples = 10;
const sizes = [10_000, 100_000, 380_000];
const args = process.argv.slice(2);
if (args[0] === "--sample") {
  const local = (name) => pathToFileURL(resolve("src/lib/" + name + ".ts"));
  const { noFilters } = await import(local("filter"));
  const { resolveSelection } = await import(local("selection"));
  const { ViewCache } = await import(local("viewCache"));
  const n = Number(args[1]);
  assert(sizes.includes(n));
  const rows = Array.from({ length: n }, (_, id) => {
    const ext = id % 10 ? "png" : "md";
    const name = "asset_" + ((id * 71237) % n) + "." + ext;
    return { id, rootId: 1, name, kind: ext === "png" ? "image" : "text", ext,
      relPath: "pack" + (id % 25) + "/Art/" + name, size: 1024, mtime: 0, rating: 0,
      favorite: false, tags: [], suggested: [], width: 64, height: 64 };
  });
  const cache = new ViewCache();
  const scope = { view: "library", kinds: [], folder: null, subfolders: true, query: "",
    filters: noFilters, collection: null, notes: {} };
  const folder = { ...scope, folder: { rootId: 1, path: "pack0" } };
  const filter = { ...folder, filters: { ...noFilters, exts: ["md"] } };
  const sort = { key: "name", desc: false };
  const sample = {};
  const time = (key, fn) => {
    const start = performance.now();
    const result = fn();
    sample[key] = performance.now() - start;
    return result;
  };
  const sorted = time("sort", () => cache.read(rows, scope, sort));
  assert.equal(sorted.length, n);
  const active = sorted.at(-1).id;
  const selection = time("select", () => resolveSelection(sorted, new Set([active]), active));
  assert.deepEqual(selection.items.map((a) => a.id), [active]);
  const first = cache.read(rows, folder, sort);
  const result = time("filter", () => cache.read(rows, filter, sort));
  assert.equal(result.length, n / 50);
  const repeat = time("revisit", () => cache.read(rows, folder, sort));
  assert.equal(repeat.length, n / 25);
  assert(repeat.every((a, i) => a === first[i]));
  if (existsSync(local("extensionOptions"))) {
    const { extensionSource, extensionOptions } = await import(local("extensionOptions"));
    const source = extensionSource(rows, filter, result);
    const counts = time("counts", source);
    assert.equal(counts.get("md"), n / 50);
    assert.equal(counts.get("png"), n / 50);
    assert.equal(source(), counts);
    const match = time("search", () => extensionOptions(counts, ["md"], ".pn", false));
    assert.deepEqual(match.items, ["md", "png"]);
  }
  console.log(JSON.stringify({ ...sample, peakMiB: process.resourceUsage().maxRSS / 1024 }));
} else {
  const builds = args.length ? [resolve(args[0]), process.cwd()] : [process.cwd()];
  const results = [];
  for (const n of sizes) {
    for (let i = 0; i < samples; i++) {
      for (const cwd of i % 2 ? [...builds].reverse() : builds) {
        const data = execFileSync(process.execPath, ["--experimental-strip-types", fileURLToPath(import.meta.url), "--sample", String(n)],
          { cwd, windowsHide: true, encoding: "utf8", timeout: 120000 });
        results.push({ n, build: cwd === process.cwd() ? "candidate" : "baseline", run: i + 1, ...JSON.parse(data) });
      }
    }
  }
  const summary = [];
  for (const n of sizes) for (const build of new Set(results.map((r) => r.build))) {
    const data = results.filter((r) => r.build === build && r.n === n);
    const row = { n, build };
    for (const key of Object.keys(data[0]).slice(3)) {
      const values = data.map((r) => r[key]).sort((a, b) => a - b);
      row[key] = [(values[4] + values[5]) / 2, values[9]].map((v) => Number(v.toFixed(3)));
    }
    summary.push(row);
  }
  console.log(JSON.stringify({ node: process.version, cpu: cpus()[0].model, samples, summary, results }, null, 2));
}
