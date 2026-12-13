// Run after npm run build. Only the test host receives the injected page and
// temporary application identifier. No test commands are compiled into Mimikit.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { preview } from "vite";

const dir = mkdtempSync(join(tmpdir(), "mimikit-"));
const identifier = "dev.sanchezroberto.validation." + randomUUID();
const source = join(dir, "Pack");
const projects = ["First project", "Second project"].map((name) => join(dir, name));
const moved = join(dir, "Moved project");
const credits = "# Credits\n\nStudio Pine\n";
const testPath = "/" + randomUUID();
const textures = ["Oak", "Pine"];
for (const folder of [...projects, source]) mkdirSync(folder);
for (const [i, name] of textures.entries()) {
  mkdirSync(join(source, name));
  copyFileSync("src-tauri/icons/" + (i ? "64x64" : "32x32") + ".png", join(source, name, "wood.png"));
}
writeFileSync(join(source, "Tile.obj"), "mtllib Tile.mtl\nv 0 0 0\nv 1 0 0\nv 0 1 0\nusemtl oak\nf 1 2 3\n");
writeFileSync(join(source, "Tile.mtl"), "newmtl oak\nmap_Kd Oak/wood.png\nnewmtl pine\nmap_Kd Pine/wood.png\n");

// Runs in the platform webview. Exercise the rendered grid as well as the
// native commands so a broken snapshot decoder cannot give a passing result.
async function check({ identifier, source, projects, moved, dir, credits, previous }) {
  const invoke = window.__TAURI_INTERNALS__.invoke;
  const ensure = (ok, reason) => { if (!ok) throw Error(reason); };
  ensure(await invoke("plugin:app|identifier") === identifier, "unexpected profile");
  if (!previous) {
    ensure((await invoke("list_roots")).length === 0, "profile already in use");
    await invoke("add_root", { path: source });
  }
  const wait = () => new Promise((resolve) => setTimeout(resolve, 100));
  const selector = '[data-assets] [role="option"][aria-label^="Tile.obj"]';
  while (!document.querySelector(selector)) await wait();
  const card = document.querySelector(selector);
  card.dispatchEvent(new MouseEvent("click", { bubbles: true, ctrlKey: true }));
  while (document.querySelector(selector)?.getAttribute("aria-selected") !== "true") await wait();
  const id = Number(card.id.slice("asset-".length));
  ensure(id > 0, "missing model ID");

  if (previous) {
    const root = (await invoke("list_roots"))[0];
    ensure(root.missing, "source still available");
    ensure((await invoke("list_notes"))[id] === "before backup", "note did not restore");
    ensure((await invoke("list_packs"))[0].assetIds.includes(id), "lost pack membership");
    await invoke("relink_project", { project: previous.ids[0], path: moved });
    const receipts = [];
    for (const [index, project] of previous.ids.entries()) {
      const history = await invoke("project_history", { id: project });
      ensure(history.length === 4, "lost export history");
      const receipt = history.find((r) => r.sourceId === id).id;
      const result = await invoke("compare_export", { project, receipt });
      ensure(result.source === "unavailable" && result.destination === (index ? "matches" : "changed"),
        "unexpected comparison " + JSON.stringify(result));
      receipts.push({ project, receipt, destination: result.destination });
    }
    await invoke("relink_root", { id: root.id, path: previous.offline });
    for (const { project, receipt, destination } of receipts) {
      const result = await invoke("compare_export", { project, receipt });
      ensure(result.source === "matches" && result.destination === destination, "source reconnect failed");
    }
    return { restored: true };
  }

  const root = (await invoke("list_roots"))[0];
  await invoke("create_pack", { rootId: root.id, folder: "",
    details: { title: "Wood", creator: "Studio Pine", sourceUrl: "", version: "1" } });
  const ids = [];
  for (const dest of projects) {
    ids.push(await invoke("register_project", { path: dest }));
    const args = { ids: [id], dest, models: true, tree: true };
    const { token } = await invoke("preview_copy", args);
    const result = await invoke("copy_collection", { ...args, token, credits });
    ensure(result.copied === 4 && !result.failed.length, JSON.stringify(result));
  }
  // Closed <details> can give hidden buttons a layout rectangle in WebView2.
  // Tab at the last receipt must wrap to Close, and Shift+Tab must return.
  const button = (name) => [...document.querySelectorAll("button")].find((b) => b.textContent.trim() === name);
  const projectsButton = button("Projects");
  projectsButton.focus();
  projectsButton.click();
  while (!button("History")) await wait();
  button("History").click();
  const dialog = document.querySelector('[role="dialog"]');
  while (dialog.querySelectorAll("details summary").length !== 4) await wait();
  const last = [...dialog.querySelectorAll("details summary")].at(-1);
  const key = (key, shiftKey = false) =>
    document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key, shiftKey, bubbles: true, cancelable: true }));
  last.focus();
  ensure(document.activeElement === last, "cannot focus receipt");
  key("Tab");
  ensure(document.activeElement === dialog.querySelector("button"), "Tab escaped Projects");
  key("Tab", true);
  ensure(document.activeElement === last, "Shift+Tab missed last receipt");
  key("Escape");
  while (dialog.isConnected) await wait();
  ensure(document.activeElement === projectsButton, "lost Projects focus");
  await invoke("set_note", { id, note: "before backup" });
  const backup = await invoke("backup_library", { dest: dir });
  await invoke("set_note", { id, note: "after backup" });
  ensure((await invoke("list_notes"))[id] === "after backup", "note did not change");
  return { ids, backup, backups: await invoke("backups_folder") };
}

const html = readFileSync("dist/index.html", "utf8");
let report;
let previous;
const server = await preview({
  configFile: false,
  preview: { host: "127.0.0.1", port: 0 },
  plugins: [{
    name: "candidate-validation",
    configurePreviewServer(server) {
      server.middlewares.use((req, res, next) => {
        if (req.method === "POST" && req.url === testPath) {
          let body = "";
          req.on("data", (chunk) => { body += chunk; });
          req.on("end", () => { res.end(); report(body); });
          return;
        }
        if (req.url !== "/" && req.url !== "/index.html") return next();
        const config = JSON.stringify({ identifier, source, projects, moved, dir, credits, previous }).replaceAll("<", "\\u003c");
        const script = `<script>
          localStorage.setItem("assetden.prefs.v2", JSON.stringify({language:"en", startView:"library", grouped:false, checkUpdates:false}));
          const send = (value) => fetch("${testPath}", {method:"POST", body:JSON.stringify(value)});
          addEventListener("load", () => (${check})(${config}).then(send, e => send({error:String(e)})));
        </script>`;
        res.setHeader("Content-Type", "text/html; charset=utf-8");
        res.setHeader("Cache-Control", "no-store");
        res.end(html.replace("<head>", () => "<head>" + script));
      });
    },
  }],
});

const exe = resolve(process.env.CARGO_TARGET_DIR || "src-tauri/target", "debug", process.platform === "win32" ? "mimikit.exe" : "mimikit");
async function launch() {
  const result = new Promise((resolve) => { report = resolve; });
  const app = spawn(exe, [], { stdio: "inherit" });
  const exited = once(app, "exit");
  let timer;
  try {
    const body = await Promise.race([
      result,
      exited.then(([code]) => { throw Error("Premature app exit " + code); }),
      new Promise((_, reject) => { timer = setTimeout(() => reject(Error("Desktop check timed out")), 90000); }),
    ]);
    const data = JSON.parse(body);
    assert.ok(!data.error, data.error);
    return data;
  } finally {
    clearTimeout(timer);
    app.kill();
    await exited;
  }
}

try {
  const devUrl = "http://127.0.0.1:" + server.httpServer.address().port;
  const config = { identifier, build: { devUrl } };
  execFileSync("cargo", ["build", "--locked", "--manifest-path", "src-tauri/Cargo.toml", "--bin", "mimikit"],
    { stdio: "inherit", env: { ...process.env, TAURI_CONFIG: JSON.stringify(config) } });
  assert.ok(readFileSync(exe).includes(identifier), "test identifier missing from build");
  previous = await launch();
  console.log("Selected Tile.obj and exported both projects", process.platform, process.arch);
  const data = dirname(previous.backups);
  assert.equal(basename(data), identifier);
  assert.equal(dirname(previous.backup), dir);
  // Stage the saved copy with the application stopped. The Rust workflow
  // test separately exercises validation and staging through backup::stage.
  copyFileSync(previous.backup, join(data, "restore.db"));
  const offline = join(dir, "Offline");
  renameSync(source, offline);
  previous.offline = offline;
  for (const project of projects) {
    const out = join(project, "Mimikit export");
    for (const file of ["Tile.obj", "Tile.mtl", ...textures.map((name) => join(name, "wood.png"))]) {
      assert.deepEqual(readFileSync(join(out, file)), readFileSync(join(offline, file)));
    }
    assert.equal(readFileSync(join(out, "CREDITS.md"), "utf8"), credits);
  }
  renameSync(projects[0], moved);
  const edited = join(moved, "Mimikit export", "Tile.obj");
  writeFileSync(edited, "local edits");
  assert.equal((await launch()).restored, true);
  assert.equal(readFileSync(edited, "utf8"), "local edits");
  console.log("Offline restore, project reconnect, independent receipts and local edit passed");
} finally {
  await server.close();
}
