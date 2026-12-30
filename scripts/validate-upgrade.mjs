// Uses the real app ID, installer and WebView2 profile. Only run in the
// disposable Windows job. Never point this at an existing installation.
import assert from "node:assert/strict";
import { upgradeBaseline, verifyInstaller } from "./upgrade-baselines.mjs";
import { journey, restoreSteps } from "./validate-upgrade.journey.mjs";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  appendFileSync, copyFileSync, cpSync, existsSync, mkdirSync, readdirSync,
  readFileSync, realpathSync, renameSync, writeFileSync,
} from "node:fs";
import { release } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";

assert.equal(process.env.GITHUB_ACTIONS, "true");
assert.equal(process.env.RUNNER_ENVIRONMENT, "github-hosted");
assert.equal(process.platform, "win32");
const { identifier, version } = JSON.parse(readFileSync("src-tauri/tauri.conf.json", "utf8"));
assert.equal(identifier, "dev.sanchezroberto.assetden");
const pin = upgradeBaseline(version, process.env.MIMIKIT_RELEASE_REF,
  process.env.MIMIKIT_LEGACY === "true", process.env.MIMIKIT_DIRECT === "true");
const { schema, targetSchema } = pin;
const dir = join(realpathSync(process.env.RUNNER_TEMP), "mimikit-upgrade");
const profile = join(process.env.APPDATA, identifier);
const live = join(profile, "asset-den.db");
const backups = join(profile, "backups");
const source = join(dir, "Library");
const dest = join(dir, "Game");
const baseline = join(dir, "v1", "mimikit.exe");
const candidate = resolve("src-tauri/target/release/mimikit.exe");
const samples = 10;
const count = 2000;
const hash = (data) => createHash("sha256").update(data).digest("hex");
const fileHash = (path) => hash(readFileSync(path));

function treeHash(root) {
  const entries = readdirSync(root, { recursive: true, withFileTypes: true });
  const files = entries.filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name)).sort();
  assert.ok(files.length);
  return hash(JSON.stringify(files.map((file) => [file.slice(root.length + 1), fileHash(file)])));
}

// Ignore transient scan counters and derived caches. Include stable asset
// IDs, every membership, the license fields and the actual receipt hashes.
function metadata(path, schema) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    assert.equal(db.prepare("PRAGMA user_version").get().user_version, schema);
    assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
    assert.equal(db.prepare("PRAGMA foreign_key_check").get(), undefined);
    const tables = ["roots", "packs", "pack_assets", "licenses", "sprite_sheets", "projects",
      "project_assets", "export_receipts", "asset_meta", "asset_tags", "assets"];
    const rows = tables.map((table) => {
      const fields = table === "assets" ? "id, root_id, rel_path, size, favorite, missing_path" : "*";
      const records = db.prepare(`SELECT ${fields} FROM ${table}`).all();
      assert.equal(records.length, table === "assets" ? count :
        ["pack_assets", "export_receipts"].includes(table) ? 3 : 1, table);
      return [table, records.map((row) => JSON.stringify(row)).sort()];
    });
    assert.ok(db.prepare("SELECT 1 FROM licenses WHERE reviewed = 1 AND attribution = 'Test studio'").get());
    assert.ok(db.prepare("SELECT 1 FROM sprite_sheets WHERE cols = 4 AND rows = 4 AND fps = 12").get());
    assert.ok(db.prepare(`SELECT 1 FROM assets a JOIN asset_meta m ON m.asset_id = a.id
      JOIN project_assets p ON p.asset_id = a.id JOIN asset_tags t ON t.asset_id = a.id
      WHERE a.name = 'Crate.obj' AND favorite = 1 AND rating = 5 AND tag = 'prop' AND note IS NOT NULL`).get());
    return hash(JSON.stringify(rows));
  } finally {
    db.close();
  }
}

// Executed inside the unmodified production WebView2 page via its local
// debugging endpoint. No test-only commands or flags in the app itself.
async function exercise({ mode, identifier, expected, dir, source, dest, count, started }) {
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const ensure = (ok, why) => { if (!ok) throw new Error(why); };
  while (!window.__TAURI_INTERNALS__?.invoke) await wait(10);
  const { invoke, transformCallback } = window.__TAURI_INTERNALS__;
  ensure(await invoke("plugin:app|identifier") === identifier, "Unexpected app ID");
  ensure(await invoke("plugin:app|version") === expected, "Unexpected version");
  const roots = await invoke("list_roots");
  let finish;
  await invoke("plugin:event|listen", {
    event: "scan-progress", target: { kind: "Any" },
    handler: transformCallback(({ payload }) => {
      // A completed startup scan can still have our explicit rescan queued.
      // Older installers omit status, which also counts as a final event.
      if (payload.done && payload.status !== "pending") finish?.(payload);
    }),
  });
  async function scan(command, args) {
    const completed = new Promise((resolve) => { finish = resolve; });
    await invoke(command, args);
    const result = await completed;
    ensure(!result.missing && result.count === count, "Unexpected scan " + JSON.stringify(result));
    return result.rootId;
  }

  if (mode === "seed") {
    ensure(!roots.length, "Existing library");
    const rootId = await scan("add_root", { path: source });
    const { rows } = await invoke("list_assets");
    const id = rows.find((row) => row[4] === "Crate.obj")[0];
    const sprite = rows.find((row) => row[4] === "sprite.png")[0];
    const ids = [id];
    const packId = await invoke("create_pack", { rootId, folder: "Harbor",
      details: { title: "Harbor", creator: "Test studio", sourceUrl: "", version: "1" } });
    await invoke("save_license", { record: { packId, license: "Example license",
      attribution: "Test studio", tags: "", reviewed: true }, clear: false });
    await invoke("set_sprite_sheet", { id: sprite, sheet: { cols: 4, rows: 4, fps: 12 } });
    await invoke("add_tag", { ids, tag: "prop" });
    await invoke("set_note", { id, note: "Keep this crate" });
    await invoke("set_favorite", { ids, favorite: true });
    await invoke("set_rating", { ids, rating: 5 });
    const project = await invoke("register_project", { path: dest });
    await invoke("set_shortlist", { project, ids, add: true });
    const args = { ids, dest, models: true, tree: true };
    const { token } = await invoke("preview_copy", args);
    const result = await invoke("copy_collection", { ...args, token, credits: "# Credits\n\nTest studio\n" });
    ensure(result.copied === 3 && !result.failed.length, "Model export failed");
    localStorage.setItem("assetden.prefs.v2", JSON.stringify({
      language: "en", startView: "library", grouped: false, checkUpdates: false, ai: { on: false },
    }));
    const backup = await invoke("backup_library", { dest: dir });
    await wait(1000); // Let WebView2 persist preferences before process exit.
    return { backup };
  }

  ensure(roots.length === 1, "Expected one library folder");
  const card = () => document.querySelector('[data-assets] [role="option"]');
  while (!card()) await wait(10);
  if (mode === "revisit") return { rootId: roots[0].id };
  const launch = Date.now() - started;
  const before = performance.now();
  card().dispatchEvent(new MouseEvent("click", { bubbles: true, ctrlKey: true }));
  while (card()?.getAttribute("aria-selected") !== "true") await wait(1);
  const selection = performance.now() - before;
  // Drain the automatic catch-up scan and any queued follow-up before timing.
  const args = { id: roots[0].id };
  await scan("rescan", args);
  const start = performance.now();
  await scan("rescan", args);
  const rescan = performance.now() - start;
  const [{ id: project }] = await invoke("list_projects");
  const receipts = await invoke("project_history", { id: project });
  ensure(receipts.length === 3, "Missing receipts");
  for (const receipt of receipts) {
    const files = await invoke("compare_export", { project, receipt: receipt.id });
    ensure(files.source === "matches" && files.destination === "matches", "Receipt mismatch");
  }
  // Exercise the original ZIP only on the candidate, outside the measured intervals.
  if (mode === "upgrade" || mode === "restore") {
    const { rows } = await invoke("list_assets");
    const archives = rows.filter((row) => row[4] === "tiles.zip");
    ensure(rows.length === count && archives.length === 1, "Expected one physical tiles.zip");
    const session = "upgrade-" + mode;
    try {
      const location = { assetId: archives[0][0], folder: "", offset: 0 };
      const page = await invoke("archive_folder", { session, first: true, location });
      const entry = page.entries.find((item) => item.name === "tile.png");
      const doc = page.entries.find((item) => item.name === "README.md");
      ensure(page.total === 2 && entry?.preview === "image" && doc?.preview === "document",
        "Expected tile.png and README.md in the pre-existing ZIP");
      await invoke("archive_preview", { session, request: "tile", ordinal: entry.ordinal, large: false });
      const result = await invoke("archive_document", {
        session, request: "readme", revision: page.revision, ordinal: doc.ordinal, relative: null,
      });
      ensure(result.path === "README.md" && result.text?.startsWith("# Harbor tiles"), "ZIP document changed");
    } finally {
      await invoke("archive_close", { session });
    }
  }
  if (mode === "mutate") {
    await invoke("set_note", { id: receipts.find((r) => r.sourcePath.endsWith("Crate.obj")).sourceId, note: "Changed before restore" });
    localStorage.setItem("mimikit.perf", "1");
    await wait(1000);
  }
  if (mode === "restore") {
    localStorage.removeItem("mimikit.perf");
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    for (const name of ["snapshot.request", "snapshot.unpack", "grid.first", "grid.selection"]) {
      ensure(performance.getEntriesByName("mimikit." + name, "measure").length, "Missing timing " + name);
    }
  }
  return { launch, selection, rescan };
}

// WebView2 can briefly lock the port marker while replacing it between launches.
// Keep the old marker for comparison and never attach to a previous app.
async function readMarker(path, read = readFileSync) {
  for (let attempt = 0; ; attempt++) {
    try {
      return read(path, "utf8");
    } catch (error) {
      if (error.code === "ENOENT") return null;
      if (error.code !== "EBUSY" || attempt >= 25) throw error;
      await delay(20);
    }
  }
}

async function run(exe, mode) {
  const webview = join(dir, "WebView");
  const marker = join(webview, "EBWebView", "DevToolsActivePort");
  const previous = await readMarker(marker);
  const started = Date.now();
  const app = spawn(exe, [], { env: {
    ...process.env,
    ...(mode === "restore" && { MIMIKIT_PERF_LOG: join(dir, "timings.log") }),
    WEBVIEW2_USER_DATA_FOLDER: webview,
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: "--remote-debugging-port=0 --disable-background-timer-throttling",
  } });
  const exited = once(app, "exit");
  const signal = AbortSignal.timeout(mode === "restore" ? 150000 : 90000);
  let ws;
  try {
    let page, targets;
    while (!page) {
      assert.equal(app.exitCode, null, "App exited before loading");
      if (Date.now() - started > 30000) {
        throw new Error(`${mode}: no Mimikit page, database=${existsSync(live)}, port file=${existsSync(marker)}, targets=${targets?.length}`);
      }
      await delay(20, undefined, { signal });
      const active = await readMarker(marker);
      if (!active || active === previous) continue;
      const port = Number(active.split("\n")[0]);
      if (!port) continue;
      const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal }).catch(() => null);
      if (response?.ok) {
        targets = await response.json();
        // The URL changes while WebView2 still has the about:blank execution context.
        page = targets.find((p) => p.type === "page" && p.title === "Mimikit" &&
          /^https?:\/\/tauri\.localhost\//.test(p.url));
      }
    }
    ws = new WebSocket(page.webSocketDebuggerUrl);
    await once(ws, "open", { signal });
    let id = 0;
    async function call(method, params) {
      ws.send(JSON.stringify({ id: ++id, method, params }));
      const [reply] = await once(ws, "message", { signal });
      const message = JSON.parse(reply.data);
      assert.equal(message.id, id);
      if (message.error) throw new Error(message.error.message);
      return message.result;
    }
    async function evaluate(fn, arg) {
      const { result, exceptionDetails: failure } = await call("Runtime.evaluate", {
        expression: `(${fn})(${JSON.stringify(arg)})`, returnByValue: true, awaitPromise: true,
      });
      if (failure) throw new Error(failure.exception?.description || failure.exception?.value || failure.text);
      return result.value;
    }
    async function capture(name) {
      const { data } = await call("Page.captureScreenshot", { format: "png" });
      const png = Buffer.from(data, "base64");
      assert.equal(png.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
      writeFileSync(`fixture-${name}.png`, png);
    }
    const args = { mode, identifier, expected: exe === baseline ? pin.version : version, dir, source, dest, count, started };
    const result = await evaluate(exercise, args);
    if (mode !== "seed") console.log(mode, result);
    // Interact with the rendered candidate only after all measured launches.
    if (["warmup", "upgrade", "restore"].includes(mode)) await capture(mode);
    const steps = mode === "restore" ? restoreSteps : mode === "revisit" ? ["revisit"] : [];
    for (const step of steps) {
      try {
        await evaluate(journey, { step, source });
        await capture(step);
      } catch (error) {
        await capture("failed-" + step).catch(() => {});
        throw new Error(`${step}: ${error.message}`, { cause: error });
      }
    }
    return result;
  } finally {
    ws?.close();
    app.kill();
    await exited;
    await delay(750); // Release the WebView2 profile before opening it again.
  }
}

async function seed() {
  assert.ok(!existsSync(profile), "Refusing to use an existing library");
  assert.ok(!existsSync(join(process.env.LOCALAPPDATA, identifier)), "Existing WebView profile");
  mkdirSync(dir);
  const url = `https://github.com/sanchezrobertodev/mimikit/releases/download/v${pin.version}/Mimikit_${pin.version}_x64-setup.exe`;
  const installer = join(dir, "setup.exe");
  const response = await fetch(url, { signal: AbortSignal.timeout(120000) });
  assert.ok(response.ok, `Download failed: ${response.status}`);
  writeFileSync(installer, new Uint8Array(await response.arrayBuffer()));
  verifyInstaller(readFileSync(installer), pin);
  execFileSync(installer, ["/S", "/D=" + join(dir, "v1")], { timeout: 120000 });

  mkdirSync(source);
  mkdirSync(dest);
  cpSync("docs/first-export/harbor-props", join(source, "Harbor"), { recursive: true });
  copyFileSync("src-tauri/icons/32x32.png", join(source, "sprite.png"));
  for (let i = 1; i < count / 4; i++) {
    const parent = i >= 40 && i <= 60 ? join(source, "Regions", "Art") : source;
    const folder = join(parent, "Set-" + i);
    mkdirSync(folder, { recursive: true });
    copyFileSync("src-tauri/icons/32x32.png", join(folder, "tile.png"));
    writeFileSync(join(folder, "readme.txt"), "Set " + i);
    writeFileSync(join(folder, "mesh.obj"), `o mesh${i}\nv 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n`);
    if (i === 1) {
      // Stage both entries outside the scanned tree so the ZIP is one asset.
      const staging = join(dir, "ArchiveFixture");
      mkdirSync(staging);
      copyFileSync(join(folder, "tile.png"), join(staging, "tile.png"));
      writeFileSync(join(staging, "README.md"), "# Harbor tiles\n\n- **Tile size** 32 px\n- Transparent background\n");
      const tar = join(process.env.SystemRoot, "System32", "tar.exe");
      execFileSync(tar, ["-a", "-cf", join(folder, "tiles.zip"), "tile.png", "README.md"], { cwd: staging });
    } else if (i <= 5) {
      // Exercise Show more without changing the number of physical assets.
      const ext = ["md", "csv", "yaml", "xml"][i - 2];
      writeFileSync(join(folder, "notes." + ext), "Set " + i);
    } else {
      writeFileSync(join(folder, "scene.json"), JSON.stringify({ id: i }));
    }
  }
  const files = treeHash(source);
  const { backup } = await run(baseline, "seed");
  const data = metadata(backup, schema);
  assert.equal(metadata(live, schema), data);
  assert.equal(treeHash(source), files);
  return { backup, original: fileHash(backup), data, files, exports: treeHash(dest) };
}

async function compare(seed) {
  const report = [`## ${pin.version} → ${version} · Windows ${release()} ${process.arch} · ${count} assets · ${samples} launches per build`,
    "", "Build | Process to grid (ms) | First selection (ms) | Rescan (ms)",
    "--- | ---: | ---: | ---:"];
  function verify(label, schema) {
    assert.equal(metadata(live, schema), seed.data, label + " metadata");
    assert.equal(treeHash(source), seed.files, label + " sources");
    assert.equal(treeHash(dest), seed.exports, label + " exports");
    assert.equal(fileHash(seed.backup), seed.original, "Original backup changed");
    console.log(label, "verified", seed.data, seed.files, seed.exports);
  }
  async function measure(exe, name) {
    const results = [];
    for (let i = 0; i < samples; i++) results.push(await run(exe, name));
    const stats = ["launch", "selection", "rescan"].map((key) => {
      const values = results.map((r) => r[key]).sort((a, b) => a - b);
      const middle = samples / 2;
      const median = (values[middle - 1] + values[middle]) / 2;
      return `${median.toFixed(1)} / ${values[Math.ceil(samples * 0.95) - 1].toFixed(1)}`;
    });
    report.push([name, ...stats].join(" | "));
  }

  await run(baseline, "warmup");
  await measure(baseline, "Published " + pin.version);
  verify("Baseline", schema);
  // Preserve the entire stopped SQLite database, including any WAL. Give
  // the candidate a fresh copy of the original backup in the same profile.
  for (const suffix of ["", "-wal", "-shm", "-journal"]) {
    if (existsSync(live + suffix)) renameSync(live + suffix, live + ".baseline" + suffix);
  }
  copyFileSync(seed.backup, live);
  const first = await run(candidate, "upgrade");
  verify("Upgrade", targetSchema);
  const recovery = existsSync(backups) && readdirSync(backups).find((file) => file.startsWith("before-upgrade-"));
  if (schema !== targetSchema) {
    assert.ok(recovery, "Missing pre-upgrade backup");
    assert.equal(metadata(join(backups, recovery), schema), seed.data);
  } else {
    assert.ok(!recovery, "Unexpected migration backup for unchanged schema");
  }
  await measure(candidate, "Candidate");
  verify("Restart", targetSchema);

  await run(candidate, "mutate");
  const changed = metadata(live, targetSchema);
  assert.notEqual(changed, seed.data, "Restore must undo a real edit");
  const pending = join(profile, "restore.db");
  copyFileSync(seed.backup, pending);
  await run(candidate, "restore");
  const timings = readFileSync(join(dir, "timings.log"), "utf8").trim().split(/\r?\n/);
  for (const line of timings) assert.match(line, /^[a-z.]+ elapsed_us=\d+ lock_wait_us=\d+ count=\d+$/);
  for (const event of ["launch.setup", "roots.read", "watch.start", "snapshot.read", "snapshot.encode", "scan"]) {
    assert.ok(timings.some((line) => line.startsWith(event + " ")), "Missing timing " + event);
  }
  console.log("Verified WebView measures and numeric native timings", timings.length);
  assert.ok(!existsSync(pending));
  verify("Restore", targetSchema);
  const previous = readdirSync(backups).find((file) => file.startsWith("before-restore-"));
  assert.ok(previous, "Missing pre-restore backup");
  assert.equal(metadata(join(backups, previous), targetSchema), changed);
  await run(candidate, "revisit");
  verify("Reopen", targetSchema);

  report.push("", "Median / p95. First upgrade to grid separately: " + first.launch + " ms.",
    "", "Read tile.png and README.md in the original tiles.zip after upgrade and restore.",
    "", "Rendered Markdown, filtered by extension, changed layouts and navigated back and forward.",
    "", "Verified the pin, custom appearance, saved view and filter preset on a fresh launch.",
    "", "Matched after upgrade, restart and staged restore (SHA-256):",
    "", "- Metadata: " + seed.data, "- Sources: " + seed.files, "- Exports: " + seed.exports,
    `- Unmodified ${pin.version} backup (schema ${schema} → ${targetSchema}): ` + seed.original, "");
  console.log(report.join("\n"));
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, report.join("\n"));
}

await compare(await seed());
