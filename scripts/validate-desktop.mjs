// Run after npm run build. Only the test host receives the injected page and
// temporary application identifier. No test commands are compiled into Mimikit.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, statSync, truncateSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { build, preview } from "vite";

// Extraction refuses linked ancestors, including macOS's /var alias.
const dir = realpathSync(mkdtempSync(join(tmpdir(), "mimikit-")));
const identifier = "dev.sanchezroberto.validation." + randomUUID();
const source = join(dir, "Pack");
// Leave enough batches for a round trip through the WebView, without large files.
const second = { path: join(dir, "Second library"), count: 2048 };
mkdirSync(join(second.path, "node_modules"), { recursive: true });
writeFileSync(join(second.path, "node_modules", "ignored.txt"), "");
for (let i = 0; i < second.count; i++) writeFileSync(join(second.path, `item-${i}.txt`), "");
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
const large = join(source, "large.txt");
writeFileSync(join(source, "Notes.md"), "# Field notes\n\n" + "Along the ridge.\n\n".repeat(160) + "End of trail");
const artifact = [
  `<!doctype html><base href="${pathToFileURL(join(source, "Oak")).href}/">`,
  '<style>body { background: #142f29; color: white; }</style>',
  '<h1 id="sample">Forest trail</h1>',
  '<img id="oak" src="wood.png"><img id="pine" src="../Pine/wood.png">',
  '<img id="missing" src="missing.png"><img id="remote" src="https://example.invalid/remote.png">',
  '<a href="https://example.invalid/trail">Map</a>',
  '<button id="visit">Visit</button><span id="visits">0</span>',
  '<button id="toggle">Switch route</button><span id="route">Bridge</span>',
  '<svg width="16" height="16"><circle id="marker" cx="8" cy="8" r="6" fill="#fff"/></svg>',
  '<canvas id="map" width="16" height="16"></canvas><span id="boundary"></span><span id="clock"></span>',
  `<script>
    window.artifactRan = true;
    const el = id => document.getElementById(id);
    // A new path to an indexed texture was never declared in the original image tags.
    const guest = document.createElement("img");
    guest.id = "guest";
    guest.setAttribute("src", "../Oak/wood.png");
    document.body.appendChild(guest);
    const unavailable = [typeof window.__TAURI_INTERNALS__, typeof window.__TAURI__, typeof fetch,
      typeof XMLHttpRequest, typeof WebSocket, typeof indexedDB, typeof localStorage, typeof sessionStorage]
      .every(type => type === "undefined") && (typeof navigator === "undefined" || typeof navigator.sendBeacon === "undefined");
    el("boundary").textContent = unavailable ? "Offline" : "Host access";
    let visits = 0;
    el("visit").addEventListener("click", () => {
      el("visits").textContent = String(++visits);
      el("marker").setAttribute("fill", "#2a9d8f");
    });
    el("toggle").addEventListener("click", () => {
      el("route").textContent = el("route").textContent === "Bridge" ? "Ridge" : "Bridge";
    });
    const ctx = el("map").getContext("2d");
    ctx.fillStyle = "#2a9d8f";
    ctx.fillRect(0, 0, 16, 16);
    setTimeout(() => { el("clock").textContent = "Ready"; }, 50);
  </script>`,
  ...Array(160).fill("<p>Along the ridge.</p>"),
].join("\n");
writeFileSync(join(source, "Trail.HTML"), artifact);
const dashboard = [
  '<!doctype html><style>body{background:#182537;color:#fff;font:18px system-ui}</style>',
  '<h1>Trail dashboard</h1><img src="Oak/wood.png"><button id="next">Next</button><p id="total">12</p>',
  '<script>window.cardRan=true;document.getElementById("next").addEventListener("click",()=>{',
  'document.getElementById("total").textContent="13";})</script>',
].join("\n");
writeFileSync(join(source, "Dashboard.htm"), dashboard);
const partial = join(dir, "large.txt");
writeFileSync(large, "");
truncateSync(large, 192 * 1024 ** 2);
writeFileSync(join(source, "Tile.obj"), [
  "mtllib Tile.mtl", "v 0 0 0", "v 1 0 0", "v 1 1 0", "v 0 1 0",
  "usemtl oak", "f 1 2 3", "usemtl pine", "f 1 3 4", "",
].join("\n"));
writeFileSync(join(source, "Tile.mtl"), "newmtl oak\nmap_Kd Oak/wood.png\nnewmtl pine\nmap_Kd Pine/wood.png\n");

// One animated textured triangle in a binary glTF. Keep this independent of any user's models.
const glb = (() => {
  const chunk = (data, kind, fill) => {
    const out = Buffer.alloc(8 + Math.ceil(data.length / 4) * 4, fill);
    out.writeUInt32LE(out.length - 8);
    out.write(kind, 4);
    data.copy(out, 8);
    return out;
  };
  const texture = readFileSync("src-tauri/icons/32x32.png");
  const geometry = new Float32Array([-1,-1,0, 1,-1,0, 0,1,0, 0,1, 1,1, .5,0]);
  const motion = new Float32Array([0, 1, 0, 0, 0, 0, 0.2, 0]);
  const bin = Buffer.concat([Buffer.from(geometry.buffer), Buffer.from(motion.buffer), texture]);
  const json = {
    asset: { version: "2.0" }, scene: 0, scenes: [{ nodes: [0] }], nodes: [{ mesh: 0 }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0, TEXCOORD_0: 1 }, material: 0 }] }],
    accessors: [
      { bufferView: 0, componentType: 5126, count: 3, type: "VEC3", min: [-1,-1,0], max: [1,1,0] },
      { bufferView: 1, componentType: 5126, count: 3, type: "VEC2" },
      { bufferView: 3, componentType: 5126, count: 2, type: "SCALAR", min: [0], max: [1] },
      { bufferView: 4, componentType: 5126, count: 2, type: "VEC3" },
    ],
    animations: [{ samplers: [{ input: 2, output: 3 }],
      channels: [{ sampler: 0, target: { node: 0, path: "translation" } }] }],
    materials: [{ doubleSided: true, pbrMetallicRoughness: { baseColorTexture: { index: 0 }, metallicFactor: 0 } }],
    textures: [{ source: 0 }], images: [{ bufferView: 2, mimeType: "image/png" }],
    buffers: [{ byteLength: bin.length }],
    bufferViews: [{ buffer: 0, byteLength: 36 }, { buffer: 0, byteOffset: 36, byteLength: 24 },
      { buffer: 0, byteOffset: 92, byteLength: texture.length },
      { buffer: 0, byteOffset: 60, byteLength: 8 }, { buffer: 0, byteOffset: 68, byteLength: 24 }],
  };
  const bytes = Buffer.concat([Buffer.alloc(12), chunk(Buffer.from(JSON.stringify(json)), "JSON", 32), chunk(bin, "BIN\0", 0)]);
  bytes.write("glTF");
  bytes.writeUInt32LE(2, 4);
  bytes.writeUInt32LE(bytes.length, 8);
  return bytes;
})();
writeFileSync(join(source, "Swatch.glb"), glb);

// One selectable image, one unselected document, one collision with the model.
const archive = join(source, "Extras.zip");
const fixture = join(dir, "fixture");
const leaf = readFileSync("src-tauri/icons/128x128.png");
const material = readFileSync(join(source, "Tile.mtl"));
mkdirSync(join(fixture, "Sprites"), { recursive: true });
writeFileSync(join(fixture, "Sprites", "leaf.png"), leaf);
writeFileSync(join(fixture, "README.md"), "Creator: Studio Pine");
writeFileSync(join(fixture, "Tile.mtl"), "must not overwrite");
const members = ["Sprites/leaf.png", "README.md", "Tile.mtl"];
if (process.platform === "win32") {
  execFileSync(join(process.env.SystemRoot, "System32", "tar.exe"), ["-a", "-cf", archive, ...members], { cwd: fixture });
} else {
  execFileSync("zip", ["-q", archive, ...members], { cwd: fixture });
}
const originalZip = readFileSync(archive);

// A 1×1 Aseprite with one visible layer, a raw RGBA cel and a second blank
// frame. This exercises the real layer inspector and its playback controls.
{
  const word = (n) => [n & 255, n >> 8];
  const dword = (n) => [...word(n), 0, 0];
  const layer = [...dword(25), ...word(0x2004), ...word(1), ...Array(10).fill(0), 255, 0, 0, 0, ...word(1), 76];
  const cel = [...dword(30), ...word(0x2005), ...Array(6).fill(0), 255, ...Array(9).fill(0),
    ...word(1), ...word(1), 0, 128, 64, 255];
  const frame = (...chunks) => [...dword(16 + chunks.flat().length), ...word(0xf1fa), ...word(chunks.length),
    ...word(100), 0, 0, ...dword(chunks.length), ...chunks.flat()];
  const frames = [...frame(layer, cel), ...frame()];
  writeFileSync(join(source, "Layers.aseprite"), Buffer.from([...dword(128 + frames.length), ...word(0xa5e0),
    ...word(2), ...word(1), ...word(1), ...word(32), ...dword(1), ...Array(110).fill(0), ...frames]));
}

// Runs in the platform webview. Exercise the rendered grid as well as the
// native commands so a broken snapshot decoder cannot give a passing result.
async function check({ identifier, source, second, projects, moved, dir, credits, previous, testPath, windows }) {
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

  async function cachedCard(name) {
    const row = (await invoke("list_assets")).rows.find(row => row[4] === name);
    const source = { id: row[0], path: row[3], size: row[7], stamp: Array.isArray(row[9]) ? row[9][0] : row[9] };
    const [hit] = await invoke("thumbnail_lookup", { sources: [source] });
    return hit?.card;
  }

  if (previous) {
    ensure((await invoke("workspace_id")) !== previous.workspace, "restored library reused a workspace identity");
    const root = (await invoke("list_roots"))[0];
    ensure(root.missing, "source still available");
    if (previous.card) {
      ensure(await cachedCard("Dashboard.htm") === previous.card, "HTML card lost after offline restart");
    }
    ensure((await invoke("list_notes"))[id] === "before backup", "note did not restore");
    ensure((await invoke("list_packs"))[0].assetIds.includes(id), "lost pack membership");
    const pending = await invoke("pending_imports");
    ensure(pending.length === 1 && pending[0].archive === "Extras.zip" && pending[0].batch === previous.batch,
      "ZIP review did not survive offline restore");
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
    // Use the viewer's OBJ/MTL loader in the native webview, without requiring a GPU.
    const { loadModel, dispose } = await import("/validation-models.js");
    const duplicates = [];
    for (const path of [moved, projects[1]]) {
      const project = await invoke("add_root", { path });
      let files;
      do {
        await wait();
        files = (await invoke("list_assets")).rows.filter((row) => row[1] === project.id);
      } while (files.length < 4);
      const model = files.find((row) => row[4] === "Tile.obj");
      const { object } = await loadModel({ path: model[3], ext: "obj" });
      const widths = {};
      object.traverse((mesh) => {
        if (mesh.isMesh) for (const material of [mesh.material].flat()) widths[material.name] = material.map?.image?.width;
      });
      ensure(widths.oak === 32 && widths.pine === 64, "wrong offline textures " + JSON.stringify(widths));
      dispose(object);
      duplicates.push(files.find((row) => row[2].replaceAll("\\", "/").endsWith("Oak/wood.png"))[0]);
    }
    const checks = await Promise.all([invoke("find_duplicates"), invoke("find_duplicates")]);
    for (const groups of checks) {
      ensure(groups.some((g) => duplicates.every((id) => g.ids.includes(id))), "missing duplicate project textures");
    }
    const guard = await invoke("review_duplicates", { keep: duplicates[0], remove: [duplicates[1]] });
    ensure(guard.protected && guard.references.length, "project texture was not protected");
    await invoke("relink_root", { id: root.id, path: previous.offline });
    for (const { project, receipt, destination } of receipts) {
      const result = await invoke("compare_export", { project, receipt });
      ensure(result.source === "matches" && result.destination === destination, "source reconnect failed");
    }
    if (windows) {
      // A full close request must reach the new dialog. Cancel should preserve the library.
      await invoke("plugin:window|close", { label: "main" });
      const prompt = () => [...document.querySelectorAll('[role="dialog"]')]
        .find(el => el.innerText.includes("Close Mimikit?"));
      while (!prompt()) await wait();
      const button = label => [...prompt().querySelectorAll("button")].find(el => el.innerText === label);
      ensure(button("Minimize to tray") && button("Quit Mimikit"), "missing Windows close choices");
      ensure(document.activeElement === button("Cancel"), "close prompt did not focus Cancel");
      document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      while (prompt()) await wait();
      ensure(document.querySelector(selector), "library lost after cancel");
      await invoke("plugin:window|close", { label: "main" });
      while (!prompt()) await wait();
    }
    return { restored: true };
  }

  const root = (await invoke("list_roots"))[0];
  const packId = await invoke("create_pack", { rootId: root.id, folder: "",
    details: { title: "Wood", creator: "Studio Pine", sourceUrl: "", version: "1" } });
  await invoke("save_license", { record: { packId, license: "Example license", attribution: "Studio Pine",
    tags: "", reviewed: true }, clear: false });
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
  ensure(document.documentElement.dataset.theme === "hc-dark", "high contrast theme not applied");
  // Apply the app's reduced-motion rule without changing the runner's OS preferences.
  const reduced = [...document.styleSheets].flatMap((sheet) => [...sheet.cssRules])
    .find((rule) => rule.media?.mediaText.includes("prefers-reduced-motion"));
  ensure(reduced, "missing reduced-motion styles");
  reduced.media.mediaText = "all";
  const checkMotion = (control) => {
    const style = getComputedStyle(control);
    for (const time of [style.animationDuration, style.transitionDuration]) {
      ensure(parseFloat(time) <= 0.00002, "motion not reduced: " + time);
    }
  };
  const projectsButton = button("Projects");
  projectsButton.focus();
  projectsButton.click();
  while (!button("History")) await wait();
  button("History").click();
  const dialog = document.querySelector('[role="dialog"]');
  while (dialog.querySelectorAll("details summary").length !== 4) await wait();
  checkMotion(button("History"));
  const last = [...dialog.querySelectorAll("details summary")].at(-1);
  const key = (key, shiftKey = false) =>
    document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key, shiftKey, bubbles: true, cancelable: true }));
  last.focus();
  ensure(document.activeElement === last, "cannot focus receipt");
  key("Tab");
  ensure(document.activeElement === dialog.querySelector("button"), "Tab escaped Projects");
  key("Tab", true);
  ensure(document.activeElement === last, "Shift+Tab missed last receipt");
  button("Review exported files").click();
  while (!button("Credits") || button("Credits").disabled) await wait();
  button("Credits").click();
  const pre = () => document.querySelector('[role="dialog"] pre')?.textContent;
  while (!pre()) await wait();
  for (const part of ["Studio Pine", "Tile.obj", "Tile.mtl", "Oak/wood.png", "Pine/wood.png"]) {
    ensure(pre().includes(part), "missing credit " + part);
  }
  const save = button("Save credits");
  checkMotion(save);
  save.focus();
  key("Tab");
  ensure(document.activeElement === document.querySelector('[role="dialog"] button'), "Tab escaped Credits");
  key("Tab", true);
  ensure(document.activeElement === save, "Shift+Tab missed Save credits");
  key("Escape");
  while (!button("History")) await wait();
  key("Escape");
  while (document.querySelector('[role="dialog"]')) await wait();
  ensure(document.activeElement === projectsButton, "lost Projects focus");
  // Returning users can revisit the guide without opening GitHub or changing their selection.
  const settings = document.querySelector('button[aria-label="Settings"]');
  settings.focus();
  settings.click();
  while (!button("Help")) await wait();
  button("Help").click();
  while (!button("Report a bug")) await wait();
  ensure(document.querySelector('#settings-tab-help[aria-selected="true"]'), "Help page not selected");
  ensure(document.querySelectorAll("#settings-page ol li").length === 3, "missing export steps");
  const request = button("Request a feature");
  request.focus();
  key("Tab");
  ensure(document.activeElement === document.querySelector('[role="dialog"] button'), "Tab escaped Help");
  key("Escape");
  while (document.querySelector('[role="dialog"]')) await wait();
  ensure(document.activeElement === settings, "lost Settings focus");
  ensure(document.querySelector(selector)?.getAttribute("aria-selected") === "true", "Help lost selection");
  // Narrow windows start with an icon rail. Only the full sidebar mounts MissingFiles.
  const expand = document.querySelector('button[aria-label^="Expand the sidebar"]');
  if (expand) {
    expand.click();
    await wait();
    ensure(document.querySelector('button[aria-label^="Collapse the sidebar"]'), "sidebar did not expand");
  }
  // The test profile enables local timings before the frontend loads. Wait
  // for the first check, then verify an unchanged rescan skips the IPC call.
  const requests = () => performance.getEntriesByName("mimikit.duplicates.request", "measure").length;
  while (!requests()) await wait();
  const snapshot = performance.getEntriesByName("mimikit.snapshot.request", "measure")[0];
  const counts = () => performance.getEntriesByName("mimikit.missing.count", "measure");
  for (let i = 0; !counts().length && i < 100; i++) await wait();
  ensure(counts().length, "expanded sidebar did not request a missing count");
  ensure(counts()[0].startTime >= snapshot.startTime + snapshot.duration, "missing count preceded initial snapshot");
  const initialCounts = counts().length;
  const before = requests();
  let done;
  const completed = new Promise((resolve) => { done = resolve; });
  await invoke("plugin:event|listen", {
    event: "scan-progress", target: { kind: "Any" },
    handler: window.__TAURI_INTERNALS__.transformCallback(({ payload }) => {
      if (payload.done && payload.rootId === root.id) done(payload);
    }),
  });
  await invoke("rescan", { id: root.id });
  ensure((await completed).count === 11, "fixture rescan incomplete");
  await new Promise((resolve) => setTimeout(resolve, 500)); // Allow the 150ms refresh debounce.
  ensure(requests() === before, "unchanged rescan repeated a duplicate check");
  ensure(counts().length === initialCounts, "unchanged rescan repeated a missing count");

  // Intercept writes in this disposable webview. Never read or change the system clipboard.
  let copiedPath;
  Object.defineProperty(navigator, "clipboard", { configurable: true,
    value: { writeText: async (text) => { copiedPath = text; } } });
  const copyFrom = async (target, expected, keyboard = false) => {
    ensure(target, "missing Copy path target");
    copiedPath = null;
    if (keyboard) {
      target.focus();
      key("F10", true);
    } else target.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    await wait();
    const label = expected.length > 1 ? "Copy paths" : "Copy path";
    const item = [...document.querySelectorAll('[role="menu"] [role="menuitem"]')]
      .find((b) => b.textContent.trim() === label);
    ensure(item, "missing " + label + " for " + target.id);
    item.click();
    await wait();
    ensure(copiedPath === expected.join("\n"), "wrong path copied for " + target.id + ": " + copiedPath);
    ensure(!document.querySelector('[role="menu"]'), "Copy path left the menu open");
  };
  const sep = source.startsWith("/") ? "/" : "\\";
  const tile = source + sep + "Tile.obj";
  const layer = '[data-assets] [role="option"][aria-label^="Layers.aseprite"]';
  try {
    const top = document.getElementById("folder-" + root.id + ":");
    await copyFrom(top, [source]);
    top.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }));
    await wait();
    const oak = document.getElementById("folder-" + root.id + ":Oak");
    await copyFrom(oak, [source + sep + "Oak"], true);
    ensure(document.activeElement === oak, "folder menu lost focus");
    await copyFrom(document.querySelector(selector), [tile]);
    const toggleLayer = () => document.querySelector(layer).dispatchEvent(new MouseEvent("click", { bubbles: true, ctrlKey: true }));
    toggleLayer();
    await wait();
    await copyFrom(document.querySelector(selector), [source + sep + "Layers.aseprite", tile]);
    toggleLayer();
    await wait();
  } finally {
    delete navigator.clipboard;
  }

  // Only the inspector should handle Tab while it overlays the full view.
  const layerCard = document.querySelector(layer);
  layerCard.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
  const inspect = () => [...document.querySelectorAll('[role="dialog"] button')]
    .find((b) => b.textContent.trim() === "Inspect layers");
  while (!inspect()) await wait();
  const trigger = inspect();
  trigger.focus();
  trigger.click();
  const toggle = () => document.querySelector('[role="dialog"][aria-labelledby] input[type="checkbox"]:enabled');
  while (!toggle()) await wait();
  const inspector = toggle().closest('[role="dialog"]');
  const close = inspector.querySelector("button");
  close.focus();
  ensure(key("Tab") && document.activeElement === close, "fullscreen intercepted Tab inside Layers");
  // A synthetic key cannot perform the browser's default Tab movement.
  inspector.querySelector('input[type="range"]').focus();
  ensure(key("Tab", true), "fullscreen intercepted Shift+Tab inside Layers");
  toggle().focus();
  key("Tab");
  ensure(document.activeElement === close, "Tab escaped Layers");
  key("Escape");
  while (inspector.isConnected) await wait();
  ensure(document.activeElement === trigger, "Layers lost fullscreen focus");
  key("Escape");
  while (document.querySelector('[role="dialog"]')) await wait();

  // Count actual WebGL draws in the viewer. An idle, static model should not
  // keep submitting geometry, but both single changes and movement must wake it.
  let modelCheck = "WebGL2 unavailable";
  if (document.createElement("canvas").getContext("webgl2")) {
    const swatch = document.querySelector('[data-assets] [role="option"][aria-label^="Swatch.glb"]');
    swatch.scrollIntoView({ block: "center" });
    const picture = () => swatch.querySelector('[data-kind="model"] img');
    for (let i = 0; i < 120 && !picture()?.naturalWidth; i++) await wait();
    ensure(picture()?.naturalWidth === 256 && picture().naturalHeight === 256, "missing GLB card");
    const workers = performance.getEntriesByName("mimikit.thumbnail.glb.worker", "measure").length;
    if (navigator.userAgent.includes("Windows") &&
        typeof OffscreenCanvas !== "undefined" && new OffscreenCanvas(1, 1).getContext("webgl2")) {
      ensure(workers > 0, "GLB did not use the thumbnail worker");
    }
    const proto = WebGL2RenderingContext.prototype;
    const original = { drawArrays: proto.drawArrays, drawElements: proto.drawElements };
    let draws = 0;
    for (const [method, draw] of Object.entries(original)) {
      proto[method] = function (...args) {
        if (this.canvas.closest?.('[role="dialog"]')) draws++;
        return draw.apply(this, args);
      };
    }
    const nextFrame = () => new Promise((resolve) => requestAnimationFrame(resolve));
    const checkIdle = async () => {
      // Damping eases the camera to rest after auto-rotation. Wait for it
      // to settle, then observe actual frames so a busy host cannot fake idle.
      let last = draws, quiet = 0;
      for (let i = 0; i < 180 && quiet < 5; i++) {
        await nextFrame();
        quiet = draws === last ? quiet + 1 : 0;
        last = draws;
      }
      ensure(quiet === 5, "viewer did not settle after 180 frames");
      await wait();
      ensure(draws === last, "idle viewer continued drawing");
    };
    try {
      swatch.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
      for (let i = 0; i < 80 && (!button("Auto-rotate") || !draws); i++) await wait();
      ensure(draws && button("Wireframe"), "GLB did not draw in full screen");
      const animate = () => [...document.querySelectorAll('[role="dialog"] button')]
        .find(b => b.textContent.trim() === "Animate");
      ensure(animate(), "missing animation control");
      if (animate().getAttribute("aria-pressed") === "true") animate().click();
      await checkIdle();
      const idle = draws;
      button("Wireframe").click();
      await wait();
      ensure(draws > idle, "wireframe did not redraw the model");
      button("Wireframe").click();
      button("Auto-rotate").click();
      await wait();
      const spinning = draws;
      await wait();
      ensure(draws > spinning, "auto-rotate stalled");
      if (windows) {
        animate().click();
        await wait();
        ensure(animate().getAttribute("aria-pressed") === "true", "animation never started");
        await invoke("plugin:window|close", { label: "main" });
        while (!button("Minimize to tray")) await wait();
        button("Minimize to tray").closest('[role="dialog"]').querySelector('input[type="checkbox"]').click();
        button("Minimize to tray").click();
        while (button("Auto-rotate") || await invoke("plugin:window|is_visible", { label: "main" })) await wait();
        ensure(document.hidden, "WebView stayed visible in tray");
        ensure(JSON.parse(localStorage.getItem("assetden.prefs.v2")).closeBehavior === "tray", "tray choice lost");
        const hidden = draws;
        await wait();
        ensure(draws === hidden, "model continued rendering in tray");
        ensure(!document.querySelector('[role="dialog"] canvas'), "hidden model retained its canvas");
        const response = await fetch(testPath + "/restore", { method: "POST" });
        ensure(response.ok, "second launch failed");
        while (!button("Auto-rotate") || draws === hidden) await wait();
        ensure(await invoke("plugin:window|is_visible", { label: "main" }), "tray restore left window hidden");
        ensure(!document.hidden, "WebView stayed hidden on return");
        ensure(button("Auto-rotate").getAttribute("aria-pressed") === "false", "rotation restarted in tray");
        ensure(animate()?.getAttribute("aria-pressed") === "false", "animation restarted on restore");
        // The remembered choice should hide directly, even on the very next close.
        await invoke("plugin:window|close", { label: "main" });
        while (await invoke("plugin:window|is_visible", { label: "main" })) {
          ensure(!button("Minimize to tray"), "remembered choice prompted again");
          await wait();
        }
        ensure((await fetch(testPath + "/restore", { method: "POST" })).ok, "repeat launch failed");
        while (document.hidden || !animate()) await wait();
      } else button("Auto-rotate").click();
      await checkIdle();
      const paused = draws;
      button("Reset view").click();
      await wait();
      ensure(draws > paused, "reset did not wake the viewer");
      key("Escape");
      while (document.querySelector('[role="dialog"]')) await wait();
      modelCheck = "GLB card, idle viewer, wireframe and rotation passed (" + workers + " worker renders)";
    } finally {
      Object.assign(proto, original);
    }
  }

  // Long documents must scroll inside the middle row, leaving the filmstrip clickable.
  const viewer = () => document.querySelector('[role="dialog"] .document-view');
  const checkFilmstrip = () => {
    const strip = document.querySelector('[role="dialog"] > [role="group"]');
    const tile = strip.querySelector('[aria-current="true"]').getBoundingClientRect();
    ensure(viewer().getBoundingClientRect().bottom <= strip.getBoundingClientRect().top &&
      strip.contains(document.elementFromPoint(tile.left + tile.width / 2, tile.top + tile.height / 2)),
      "full-screen document overlaps the filmstrip");
  };
  const notes = document.querySelector('[data-assets] [role="option"][aria-label^="Notes.md"]');
  notes.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
  for (let i = 0; i < 100 && !viewer()?.querySelector(".doc-md"); i++) await wait();
  const article = viewer()?.querySelector(".doc-md");
  ensure(article, "missing Markdown preview");
  const pane = article.parentElement;
  pane.scrollTop = pane.scrollHeight;
  ensure(pane.scrollTop > 0 && article.lastElementChild.getBoundingClientRect().bottom <= pane.getBoundingClientRect().bottom + 1,
    "cannot scroll to the last Markdown paragraph");
  checkFilmstrip();
  key("Escape");
  while (document.querySelector('[role="dialog"]')) await wait();

  // Verify a real thumbnail before opening the HTML page. A filename or extension alone is not a preview.
  const trail = document.querySelector('[data-assets] [role="option"][aria-label^="Trail.HTML"]');
  trail.scrollIntoView({ block: "center" });
  const hasThumbnail = () => {
    const image = trail.querySelector('[data-kind="other"] :is(img, canvas)');
    return image?.clientWidth > 0 && image.clientHeight > 0 &&
      (image instanceof HTMLImageElement ? image.complete && image.naturalWidth > 0 : image.width > 0);
  };
  for (let i = 0; i < 100 && !hasThumbnail(); i++) await wait();
  ensure(hasThumbnail(), "missing HTML thumbnail");
  const dashboardCard = document.querySelector('[data-assets] [role="option"][aria-label^="Dashboard.htm"]');
  dashboardCard.scrollIntoView({ block: "center" });
  const dashboardImage = () => dashboardCard.querySelector('[data-kind="other"] img');
  for (let i = 0; i < 100 && !dashboardImage()?.naturalWidth; i++) await wait();
  ensure(dashboardImage()?.naturalWidth && !window.cardRan, "missing or active HTML card");
  const cardPng = await cachedCard("Dashboard.htm");
  if (dashboardImage().src.startsWith("data:image/png") || navigator.userAgent.includes("Windows")) {
    ensure(cardPng?.startsWith("data:image/png;base64,"), "missing persistent HTML thumbnail");
    const png = new Image();
    png.src = cardPng;
    await png.decode();
    ensure(png.naturalWidth === 320 && png.naturalHeight === 320, "bad cached HTML dimensions");
  }
  ensure(!await cachedCard("Trail.HTML"), "persisted an incomplete HTML card");
  const trailId = Number(trail.id.slice("asset-".length));
  const stale = { id: trailId, path: "old/Trail.HTML", size: 0, stamp: 0 };
  const changed = await invoke("read_text", { id: trailId, source: stale }).then(() => false, e => e === "changed");
  ensure(changed, "HTML read accepted an outdated file revision");
  trail.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
  const mode = (label) => [...viewer().querySelectorAll("button")].find((b) => b.textContent.trim() === label);
  for (let i = 0; i < 100 && !viewer()?.querySelector("iframe"); i++) await wait();
  const frame = viewer()?.querySelector("iframe");
  ensure(frame?.getAttribute("sandbox") === "" && frame.referrerPolicy === "no-referrer" && frame.tabIndex === 0,
    "HTML preview must stay sandboxed and keyboard accessible");
  ensure(frame.srcdoc.includes("Forest trail") && !/artifactRan|example\.invalid|<script\b/i.test(frame.srcdoc),
    "HTML preview lost its heading or retained active content");
  ensure(!/<base\b|file:|wood\.png|missing\.png|remote\.png/i.test(frame.srcdoc), "HTML preview exposed an image path");
  // The sandbox prevents inspecting the static frame. Decode its embedded images independently.
  const staticPage = new DOMParser().parseFromString(frame.srcdoc, "text/html");
  const images = [["oak", 32], ["pine", 64]];
  for (const [id, width] of images) {
    const src = staticPage.getElementById(id)?.getAttribute("src");
    ensure(/^data:image\/[a-z]+;base64,/i.test(src), "missing embedded image in Preview " + id);
    const image = new Image();
    image.src = src;
    await image.decode();
    ensure(image.naturalWidth === width, "wrong local image in Preview " + id);
  }
  for (const id of ["missing", "remote"]) {
    ensure(!staticPage.getElementById(id)?.hasAttribute("src"), "unexpected image in Preview " + id);
  }
  ensure(mode("Preview")?.getAttribute("aria-pressed") === "true" &&
    mode("Source")?.getAttribute("aria-pressed") === "false", "HTML did not open in Preview");
  checkFilmstrip();

  // Only a confirmed run starts the guest. The frame receives its output, never its script.
  const output = () => viewer().querySelector('iframe[sandbox="allow-same-origin"]')?.contentDocument;
  const node = (id) => output()?.getElementById(id);
  const ready = () => node("clock")?.textContent === "Ready" && node("visits")?.textContent === "0" &&
    node("route")?.textContent === "Bridge";
  const until = async (test, message) => {
    for (let i = 0; i < 100; i++) {
      if (test()) return;
      await wait();
    }
    throw Error(message);
  };
  const runOnce = async () => {
    mode("Run").click();
    await until(() => mode("Run once"), "missing Run confirmation");
    ensure(!output(), "HTML ran before confirmation");
    mode("Run once").click();
    await until(ready, "HTML guest did not start or fire its timer");
  };
  const checkRunImages = async () => {
    await until(() => images.every(([id, width]) => node(id)?.naturalWidth === width &&
      node(id).src.startsWith("data:image/")), "Run did not decode both local images");
    for (const id of ["missing", "remote", "guest"]) {
      const image = node(id);
      ensure(image && !image.hasAttribute("src") && !image.naturalWidth, "unexpected image in Run " + id);
    }
  };
  // Independently verify the webview restriction before accepting the fallback.
  // A missing Run control on a capable engine is always a failure.
  const probe = document.createElement("iframe");
  probe.setAttribute("sandbox", "allow-same-origin");
  probe.hidden = true;
  probe.srcdoc = '<button>Test</button>';
  document.body.append(probe);
  await until(() => probe.contentDocument?.querySelector("button"), "input probe did not load");
  const target = probe.contentDocument.querySelector("button");
  let runSupported = false;
  target.addEventListener("click", () => { runSupported = true; });
  target.click();
  probe.remove();
  if (!runSupported) {
    ensure(!/^Win/.test(navigator.platform), "Windows blocked interactive input");
    await until(() => viewer().textContent.includes("webview blocks interactive controls"), "missing compatibility notice");
    ensure(!mode("Run") && !output(), "offered an inert interactive session");
  } else {
    await until(() => mode("Run"), "no Run on a capable webview");
    await runOnce();
    await checkRunImages();
    const policy = output().querySelector('meta[http-equiv="Content-Security-Policy"]');
    ensure(policy?.content.includes("default-src 'none'") && !output().querySelector("script, a[href]"),
      "active content reached the HTML output frame");
    ensure(node("boundary").textContent === "Offline" && !window.artifactRan, "HTML guest exposed host APIs");
    ensure(node("map").getContext("2d").getImageData(8, 8, 1, 1).data[3] === 255, "missing canvas drawing");
    await until(() => node("map").querySelector("img")?.naturalWidth === 16, "missing scriptless canvas fallback");
    node("visit").click();
    await until(() => node("visits")?.textContent === "1" && node("marker")?.getAttribute("fill") === "#2a9d8f",
      "HTML button did not update the count and SVG");
    node("toggle").click();
    await until(() => node("route")?.textContent === "Ridge", "HTML route did not switch");
    mode("Restart").click();
    await until(ready, "Restart retained HTML state");
    await checkRunImages();
    mode("Stop").click();
    await until(() => mode("Run") && viewer().querySelector('iframe[sandbox=""]') && !output(), "Stop did not restore Preview");
  }
  if (/^Win/.test(navigator.platform)) {
    mode("Browser preview").click();
    await until(() => mode("Open once"), "missing browser confirmation");
    ensure(!mode("Stop"), "browser opened before confirmation");
    mode("Open once").click();
    await until(() => [...viewer().querySelectorAll('[role="status"]')].some(el => el.textContent === "Browser preview"),
      "browser companion did not finish loading");
    mode("Stop").click();
    await until(() => mode("Browser preview") && !mode("Stop"), "browser did not close");
  }
  if (runSupported) await runOnce();
  mode("Source").click();
  for (let i = 0; i < 100 && !viewer()?.querySelector("code"); i++) await wait();
  ensure(viewer()?.textContent.includes('<h1 id="sample">Forest trail</h1>'), "missing HTML source");
  ensure(!window.artifactRan && !viewer().querySelector("h1, script, iframe"), "active HTML source");
  checkFilmstrip();
  const codePane = viewer().querySelector("code").closest('[tabindex="0"]');
  codePane.scrollTop = 200;
  ensure(codePane.scrollTop > 0, "cannot scroll HTML source");
  codePane.scrollTop = 0;
  const find = viewer().querySelector('input[type="search"]');
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(find, "artifactran");
  find.dispatchEvent(new Event("input", { bubbles: true }));
  for (let i = 0; i < 50 && viewer().textContent.includes("Forest trail"); i++) await wait();
  ensure(!viewer().textContent.includes("Forest trail") && viewer().textContent.includes("window.artifactRan"),
    "HTML search did not filter lines");
  key("Escape");
  while (document.querySelector('[role="dialog"]')) await wait();

  // Follow an indexed result into the unopened ZIP, then leave the import pending for restore.
  let hit;
  for (let i = 0; i < 100 && !hit; i++) {
    if (!(await invoke("archive_status")).busy) {
      const page = await invoke("archive_search", { query: "leaf.png", filter: "image", after: null });
      hit = page.hits.find((h) => h.container === "Extras.zip" && h.path === "Sprites/leaf.png");
    }
    if (!hit) await wait();
  }
  ensure(hit, "missing ZIP search result");
  const session = "validation";
  const location = { assetId: hit.assetId, revision: hit.revision, folder: "", offset: 0, focus: null };
  const top = await invoke("archive_folder", { session, first: true, location });
  const collision = top.entries.find((e) => e.name === "Tile.mtl");
  ensure(collision && top.entries.some((e) => e.name === "Sprites" && e.preview === "folder"), "bad ZIP root");
  const sprites = await invoke("archive_folder", { session, first: false,
    location: { ...location, folder: "Sprites/", focus: hit.ordinal } });
  ensure(sprites.entries.some((e) => e.ordinal === hit.ordinal && e.preview === "image"), "missing ZIP image");
  ensure(await invoke("archive_preview", { session, request: "leaf", ordinal: hit.ordinal, large: true }), "ZIP preview failed");
  const plan = await invoke("archive_plan", { session, dest: root.path, ordinals: [hit.ordinal, collision.ordinal] });
  ensure(plan.rows[1].skip === "conflict", "ZIP overwrite not blocked");
  const result = await invoke("archive_extract", { session, token: plan.token, review: true });
  await invoke("archive_close", { session });
  ensure(!result.error && result.batch && result.completed.length === 1 && result.completed[0] === hit.ordinal,
    "unexpected ZIP extraction " + JSON.stringify(result));
  const review = await invoke("review_import", { batch: result.batch });
  ensure(review.items.length === 1 && review.items[0].name === hit.path &&
    review.documents.some((d) => d.text === "Creator: Studio Pine"), "incorrect ZIP review");

  await invoke("set_note", { id, note: "before backup" });
  const workspace = await invoke("workspace_id");
  const backup = await invoke("backup_library", { dest: dir });
  await invoke("set_note", { id, note: "after backup" });
  ensure((await invoke("list_notes"))[id] === "after backup", "note did not change");
  const file = (await invoke("list_assets")).rows.find((row) => row[4] === "large.txt");
  const args = { ids: [file[0]], dest: dir, tree: false, models: false };
  const { token } = await invoke("preview_copy", args);
  const copy = () => invoke("copy_collection", { ...args, token });
  const active = copy();
  const signal = await fetch(testPath + "/copying");
  ensure(signal.ok, "copy never started");
  await invoke("cancel_copy", { token });
  ensure((await active).canceled, "copy finished before cancellation");
  if (windows) {
    // This path also runs on hosts without WebGL. Keep the duplicate launch
    // disabled until both the retried write and the second scan have finished.
    await invoke("hide_to_tray", { showLabel: "Show Mimikit", quitLabel: "Quit Mimikit" });
    await until(() => document.hidden, "copy test failed to enter tray");
  }
  const retry = await copy();
  ensure(retry.copied === 1 && !retry.failed.length, "retry with the same preview failed");

  // The backup above still has just the original pack. Listen before adding the
  // second folder because progress can arrive before add_root resolves.
  const progress = [];
  let stop, requested, stopped;
  await invoke("plugin:event|listen", {
    event: "scan-progress", target: { kind: "Any" },
    handler: window.__TAURI_INTERNALS__.transformCallback(({ payload }) => {
      if (payload.rootId === root.id) return;
      progress.push(payload);
      if (!stop && payload.phase === "indexing" && !payload.done) {
        requested = performance.now();
        stop = invoke("cancel_scan", { id: payload.rootId });
      }
      if (payload.phase === "stopped") stopped = performance.now();
    }),
  });
  const added = await invoke("add_root", { path: second.path });
  await until(() => progress.at(-1)?.done, "second folder did not stop");
  await stop;
  const final = progress.at(-1);
  ensure(stop && final.rootId === added.id && final.phase === "stopped" && final.status === "incomplete",
    "second folder did not acknowledge Stop " + JSON.stringify(final));
  progress.length = 0;
  await invoke("rescan", { id: added.id });
  await until(() => progress.at(-1)?.done, "second folder did not finish Rescan");
  const finished = progress.at(-1);
  ensure(progress.every(p => p.rootId === added.id) &&
    progress.some(p => p.phase === "indexing" && !p.done && p.count > 0 && p.count < second.count),
    "no intermediate file count during Rescan");
  ensure(finished.phase === "complete" && finished.status === "online" && finished.count === second.count,
    "Rescan did not verify the whole folder " + JSON.stringify(finished));
  if (windows) {
    ensure(document.hidden, "background work unexpectedly reopened the window");
    ensure((await fetch(testPath + "/restore", { method: "POST" })).ok, "restore after scan failed");
    await until(() => !document.hidden, "hidden after rescan");
  }
  const rows = (await invoke("list_assets")).rows;
  ensure(rows.filter(row => row[1] === added.id).length === second.count &&
    rows.some(row => row[0] === id && row[1] === root.id), "Rescan disturbed the original pack or missed files");
  return { ids, backup, workspace, batch: result.batch, backups: await invoke("backups_folder"),
    modelCheck, runSupported, card: cardPng, stopMs: Math.round(stopped - requested) };
}

// Reopen the disposable catalog in each language. Limit the content to
// the smallest supported window even when the runner has a larger screen.
async function checkDashboard({ language, labels, runSupported }) {
  const ensure = (ok, what) => { if (!ok) throw Error(language + " / " + what); };
  const wait = () => new Promise(resolve => setTimeout(resolve, 50));
  const until = async (read, what) => {
    for (let i = 0; i < 200; i++) {
      const result = read();
      if (result) return result;
      await wait();
    }
    throw Error(language + " / " + what);
  };
  ensure(document.documentElement.lang === language, "language");
  Object.assign(document.getElementById("root").style, { width: "960px", height: "600px" });
  const card = await until(() => document.querySelector('[data-assets] [role="option"][aria-label^="Dashboard.htm"]'), "dashboard");
  const grid = card.closest("[data-assets]");
  const key = key => grid.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  grid.focus();
  card.click();
  await until(() => card.getAttribute("aria-selected") === "true", "selection");
  key("Escape");
  await wait();
  ensure(!document.querySelector("aside .document-view"), "closed inspector returned");
  key("Enter");
  const viewer = await until(() => document.querySelector('[role="dialog"] .document-view'), "Enter");
  const button = label => [...viewer.querySelectorAll("button")].find(b => b.textContent.trim() === labels[label]);
  const frame = await until(() => viewer.querySelector('iframe[sandbox=""]'), "preview");
  ensure(frame.srcdoc.includes("Trail dashboard") && !frame.srcdoc.includes("cardRan"), "static content");
  ensure(button("preview")?.getAttribute("aria-pressed") === "true" && button("source"), "mode names");
  const phone = [...viewer.querySelectorAll("button")].find(b => b.getAttribute("aria-label") === labels.phone);
  ensure(phone, "phone label");
  phone.click();
  await until(() => frame.style.width === "390px", "phone width");
  if (runSupported) {
    await until(() => button("run"), "Run");
    button("run").click();
    const cancel = await until(() => button("cancelRun"), "confirmation");
    ensure(document.activeElement === cancel && button("runOnce"), "safe initial focus");
  } else {
    await until(() => viewer.textContent.includes(labels.runUnavailable), "compatibility notice");
    ensure(!button("run"), "inert Run control");
  }
  for (const b of viewer.querySelectorAll("button")) {
    const rect = b.getBoundingClientRect();
    ensure(rect.width && rect.left >= 0 && rect.right <= 961 && rect.bottom <= 501 &&
      b.scrollWidth <= b.clientWidth + 1, "clipped control " + b.textContent);
  }
  if (runSupported) {
    button("cancelRun").click();
    await until(() => button("run"), "cancel");
  }
  ensure(!viewer.querySelector('iframe[sandbox="allow-same-origin"]') && !window.cardRan, "unexpected script");
  button("source").click();
  await until(() => viewer.querySelector("code") && viewer.textContent.includes("cardRan"), "literal source");
  key("Escape");
  await until(() => !document.querySelector('[role="dialog"]'), "Escape");
  return { language };
}

const html = readFileSync("dist/index.html", "utf8");
const [models] = await build({ configFile: false, logLevel: "error", build: {
  write: false, lib: { entry: "src/lib/models.ts", formats: ["es"] },
} });
let report;
let previous, localeCheck;
const server = await preview({
  configFile: false,
  preview: { host: "127.0.0.1", port: 0 },
  plugins: [{
    name: "candidate-validation",
    configurePreviewServer(server) {
      server.middlewares.use((req, res, next) => {
        if (req.url === "/validation-models.js") {
          res.setHeader("Content-Type", "text/javascript");
          res.end(models.output.find((chunk) => chunk.isEntry).code);
          return;
        }
        if (process.platform === "win32" && req.method === "POST" && req.url === testPath + "/restore") {
          console.log("Restoring hidden window via second launch");
          const secondLaunch = spawn(exe, [], { stdio: "inherit" });
          secondLaunch.once("exit", code => res.writeHead(code === 0 ? 200 : 500).end());
          return;
        }
        if (req.url === testPath + "/copying") {
          // Only signal cancellation after the native command has written data.
          const deadline = Date.now() + 10000;
          const poll = () => {
            const bytes = statSync(partial, { throwIfNoEntry: false })?.size;
            if (bytes) {
              console.log("Canceling active copy after", bytes, "bytes");
              res.end();
            } else if (Date.now() > deadline) res.writeHead(408).end();
            else setTimeout(poll, 2);
          };
          poll();
          return;
        }
        if (req.method === "POST" && req.url === testPath) {
          let body = "";
          req.on("data", (chunk) => { body += chunk; });
          req.on("end", () => { res.end(); report(body); });
          return;
        }
        if (req.url !== "/" && req.url !== "/index.html") return next();
        const config = JSON.stringify(localeCheck ?? { identifier, source, second, projects, moved, dir, credits, previous, testPath, windows: process.platform === "win32" }).replaceAll("<", "\\u003c");
        const script = `<script>
          localStorage.setItem("mimikit.perf", "1");
          localStorage.setItem("assetden.prefs.v2", JSON.stringify({language:${JSON.stringify(localeCheck?.language ?? "en")}, theme:"hc-dark", startView:"library", grouped:false, checkUpdates:false}));
          const send = (value) => fetch("${testPath}", {method:"POST", body:JSON.stringify(value)});
          addEventListener("load", () => (${localeCheck ? checkDashboard : check})(${config}).then(async data => {
            await send(data);
            if (!data.restored) return;
            if (${process.platform === "win32"}) {
              [...document.querySelectorAll('[role="dialog"] button')].find(el => el.innerText === "Quit Mimikit").click();
            } else {
              await window.__TAURI_INTERNALS__.invoke("plugin:window|close", { label: "main" });
            }
          }, e => send({error:String(e)})));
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
      // The main Windows run now includes three real hide/restore cycles.
      // Background WebView timers can be coalesced to one tick per second.
      new Promise((_, reject) => {
        const timeout = process.platform === "win32" && !localeCheck && !previous ? 150000 : 90000;
        timer = setTimeout(() => reject(Error("Desktop check timed out")), timeout);
      }),
    ]);
    const data = JSON.parse(body);
    assert.ok(!data.error, data.error);
    if (data.restored) {
      clearTimeout(timer);
      const [code] = await Promise.race([
        exited,
        new Promise((_, reject) => { timer = setTimeout(() => reject(Error("Window failed to quit")), 10000); }),
      ]);
      assert.equal(code, 0);
      console.log("Normal close passed", process.platform);
    }
    return data;
  } finally {
    clearTimeout(timer);
    if (app.exitCode === null) app.kill();
    await exited;
  }
}

try {
  const devUrl = "http://127.0.0.1:" + server.httpServer.address().port;
  // Only the disposable build can simulate a user clicking the window close button.
  const close = { identifier: "test-close", windows: ["main"], permissions: ["core:window:allow-close"] };
  const config = { identifier, build: { devUrl }, app: { security: { capabilities: ["default", "tray", close] } } };
  execFileSync("cargo", ["build", "--locked", "--manifest-path", "src-tauri/Cargo.toml", "--bin", "mimikit"],
    { stdio: "inherit", env: { ...process.env, TAURI_CONFIG: JSON.stringify(config) } });
  assert.ok(readFileSync(exe).includes(identifier), "test identifier missing from build");
  previous = await launch();
  console.log(previous.modelCheck);
  console.log(previous.card ? "HTML card persisted, checking offline restart" : "Session-only HTML fallback");
  assert.deepEqual(readFileSync(join(source, "Swatch.glb")), glb);
  console.log("Full-screen Markdown and HTML scrolling and filmstrip bounds passed");
  console.log("Local HTML pictures in Preview passed. Missing and remote paths stayed blocked.");
  console.log(previous.runSupported
    ? "HTML confirmation, isolation, timer, clicks, SVG, canvas, restart and stop passed"
    : "Webview blocked sandbox input. Verified compatibility notice, Preview and Source.");
  if (process.platform === "win32") console.log("Browser preview confirmation, separate WebView2 startup and Stop passed");
  assert.equal(readFileSync(join(source, "Trail.HTML"), "utf8"), artifact);
  console.log("HTML thumbnail, sandboxed preview, source search and unchanged original passed");
  assert.deepEqual(readFileSync(archive), originalZip);
  assert.deepEqual(readFileSync(join(source, "Tile.mtl")), material);
  assert.deepEqual(readFileSync(join(source, "Sprites", "leaf.png")), leaf);
  assert.equal(statSync(join(source, "README.md"), { throwIfNoEntry: false }), undefined);
  console.log("ZIP search, preview, selective extraction, collision and pending review passed");
  console.log("Unchanged rescan completed without a duplicate request");
  console.log("Copy path passed for root, nested folder, file and multi-selection with an intercepted clipboard");
  if (process.platform === "win32") console.log("Copy retry, Stop and Rescan in the Windows tray passed");
  console.log("Second folder stopped after", previous.stopMs, "ms and rescanned", second.count, "files with progress");
  assert.equal(statSync(partial).size, statSync(large).size);
  unlinkSync(partial);
  unlinkSync(large);
  console.log("Selected Tile.obj and exported both projects", process.platform, process.arch);
  console.log("Credits, focus, high contrast, reduced-motion styles, cancellation and 192 MiB retry passed");
  for (const language of ["en", "de", "es", "fr", "ja", "pt-BR", "zh-CN"]) {
    const labels = JSON.parse(readFileSync("src/locales/" + language + "/viewers.json", "utf8")).doc;
    localeCheck = { language, labels, runSupported: previous.runSupported };
    assert.equal((await launch()).language, language);
    console.log("HTML dashboard, keyboard, phone width, Run availability and Source at 960 x 600 passed", language);
  }
  localeCheck = undefined;
  assert.equal(readFileSync(join(source, "Dashboard.htm"), "utf8"), dashboard);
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
  const local = readFileSync(edited, "utf8") + "# local edits\n";
  writeFileSync(edited, local);
  assert.equal((await launch()).restored, true);
  assert.equal(readFileSync(edited, "utf8"), local);
  console.log("Both offline models decoded their textures and project duplicate protection passed");
  console.log("Offline restore, project reconnect, independent receipts and local edit passed");
} finally {
  await server.close();
}
