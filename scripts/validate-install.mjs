// Only for disposable GitHub-hosted runners. Installs two test builds, including
// one through the app's updater. Never use a release key or upload these files.
import assert from "node:assert/strict";
import { upgradeBaseline } from "./upgrade-baselines.mjs";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  copyFileSync, cpSync, createReadStream, mkdirSync, mkdtempSync, readFileSync,
  readdirSync, realpathSync, statSync, writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

assert.equal(process.env.GITHUB_ACTIONS, "true", "requires an isolated CI runner");
assert.equal(process.env.RUNNER_ENVIRONMENT, "github-hosted", "never install on a persistent runner");
const mac = process.platform === "darwin";
const win = process.platform === "win32";
const linux = process.platform === "linux";
// Tauri refuses to update through a symlink, including the macOS /var alias.
const tmp = mkdtempSync(join(realpathSync(process.env.RUNNER_TEMP), "mimikit-install-"));
const identifier = "dev.sanchezroberto.validation." + randomUUID();
const source = join(tmp, "Library");
mkdirSync(source);
copyFileSync("src-tauri/icons/32x32.png", join(source, "Keep.png"));
const tauri = JSON.parse(readFileSync("src-tauri/tauri.conf.json", "utf8"));
const candidate = tauri.version;
const baseline = upgradeBaseline(candidate).version;
const route = "/" + randomUUID();
const report = [];
let payload;
let feed;
let downloads = 0;
const server = createServer((req, res) => {
  res.setHeader("Cache-Control", "no-store");
  if (req.url === route && req.method === "POST") {
    res.setHeader("Access-Control-Allow-Origin", "*");
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      console.log("Installed app", body);
      report.push(body);
      res.end();
    });
  } else if (req.url === route + "/latest.json" && feed) {
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify(feed));
  } else if (req.url === route + "/bundle" && payload) {
    // Test signature verification and the actual Retry button before serving the valid bundle.
    if (++downloads === 1) return res.end("invalid update");
    res.setHeader("Content-Length", statSync(payload).size);
    createReadStream(payload).pipe(res);
  } else {
    res.writeHead(404).end();
  }
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const origin = "http://127.0.0.1:" + server.address().port;
const url = origin + route;

// Included only in the temporary copy of the built frontend.
async function probe({ url, identifier, source, baseline, candidate, linux, win }) {
  const send = (body) => fetch(url, { method: "POST", body });
  const invoke = window.__TAURI_INTERNALS__.invoke;
  const dialog = () => document.querySelector('[role="dialog"]');
  const button = (name) => [...document.querySelectorAll("button")].find((b) => b.textContent.trim() === name);
  const check = () => document.querySelector('button[aria-label="Check for updates"]');
  const until = async (test, label) => {
    const deadline = Date.now() + 60000;
    while (Date.now() < deadline) {
      if (test()) return;
      const error = dialog()?.querySelector('[role="alert"]');
      if (error) throw Error(label + " " + error.innerText);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw Error(label + " " + (dialog() ?? document.body).innerText.slice(0, 400));
  };
  try {
    if (await invoke("plugin:app|identifier") !== identifier) throw Error("unexpected profile");
    const version = await invoke("plugin:app|version");
    await send("started " + version);
    if (!await invoke("app_updates_supported")) {
      if (!linux || check()) throw Error("unexpected updater availability");
      await send("deb");
      return;
    }
    if (version !== baseline && version !== candidate) throw Error("unexpected version");
    if (version === baseline && !sessionStorage.getItem("seeded")) {
      if ((await invoke("list_roots")).length) throw Error("expected a fresh profile");
      await invoke("add_root", { path: source });
      // Direct IPC bypasses the Import button's store refresh. Reload the
      // page so the initial snapshot includes the new root on every host.
      sessionStorage.setItem("seeded", "true");
      location.reload();
      return;
    }
    const card = () => document.querySelector('[data-assets] [aria-label^="Keep.png"]');
    await until(() => card() && check(), "waiting for library and updater");
    const id = Number(card().id.slice("asset-".length));
    if (version === baseline) {
      await invoke("set_note", { id, note: "preserved" });
      await send("library seeded");
      if (win) {
        // Exercise the packaged WebView and single-instance handler before
        // handing the running app to the updater. No extra window permissions.
        await invoke("hide_to_tray", { showLabel: "Show Mimikit", quitLabel: "Quit Mimikit" });
        await until(() => document.hidden, "installed WebView stayed visible");
        await send("hidden");
        await until(() => !document.hidden && card() && check(), "restore before update");
        await send("restored before update");
      }
      check().click();
      await until(() => button("Install & restart"), "update offer");
      await send("update offered");
      button("Install & restart").click();
      await until(() => button("Try again"), "failed download");
      const message = dialog().innerText;
      if (!/signatur|verif/i.test(message)) throw Error(message);
      await send("signature rejected");
      // React still shows the first failure during this click. The next
      // process confirms success by reporting the new version and note.
      button("Try again").click();
    } else {
      if ((await invoke("list_notes"))[id] !== "preserved") throw Error("lost note");
      check().click();
      await until(() => dialog()?.innerText.includes("latest version"), "same-version check");
      await send("updated");
    }
  } catch (e) {
    await send("error " + String(e));
  }
}

const bundle = resolve("src-tauri/target/debug/bundle");
function find(folder, suffix, version = "") {
  const dir = join(bundle, folder);
  const files = readdirSync(dir).filter((name) => name.endsWith(suffix) && name.includes(version));
  assert.equal(files.length, 1, files.join(", "));
  return join(dir, files[0]);
}
function run(command, args, env = {}) {
  execFileSync(command, args, { stdio: "inherit", env: { ...process.env, ...env } });
}
const cli = resolve("node_modules/@tauri-apps/cli/tauri.js");
// An absolute Windows drive path is parsed as a file URL by Tauri. Use a
// relative frontendDist on the same drive so the CLI embeds the frontend.
const frontendDist = "target/validation-site";
const site = resolve("src-tauri", frontendDist);
const key = join(tmp, "test.key");
function build(version, bundles) {
  const csp = tauri.app.security.csp;
  const config = {
    identifier, version,
    build: { frontendDist, beforeBuildCommand: null },
    app: { security: { csp: csp.replace("connect-src ", "connect-src " + origin + " ") } },
    plugins: { updater: { endpoints: [url + "/latest.json"], dangerousInsecureTransportProtocol: true,
      pubkey: readFileSync(key + ".pub", "utf8").trim() } },
  };
  run(process.execPath, [cli, "build", "--ci", "--debug", "--bundles", bundles, "--config", JSON.stringify(config)],
    { TAURI_SIGNING_PRIVATE_KEY: key, TAURI_SIGNING_PRIVATE_KEY_PASSWORD: "", ...(mac && { APPLE_SIGNING_IDENTITY: "-" }) });
}

async function launch(exe, expected) {
  const env = { ...process.env };
  if (linux && expected === "updated") env.APPIMAGE_EXTRACT_AND_RUN = "1";
  const app = spawn(exe, [], { stdio: "inherit", env });
  let relaunched = false;
  app.on("exit", (code) => console.log("Original process exited", code));
  try {
    for (let i = 0; i < 900; i++) {
      const error = report.find((r) => r.startsWith("error "));
      if (error) throw Error(error);
      if (win && !relaunched && report.includes("hidden")) {
        relaunched = true;
        execFileSync(exe, [], { timeout: 15000, stdio: "inherit" });
      }
      if (report.includes(expected)) return;
      await delay(200);
    }
    throw Error("Timed out waiting for " + expected + " after " + report.join(", "));
  } finally {
    if (app.exitCode === null) app.kill();
  }
}

try {
  cpSync("dist", site, { recursive: true });
  const index = join(site, "index.html");
  writeFileSync(index, readFileSync(index, "utf8").replace("<head>", '<head><script src="/probe.js"></script>'));
  const params = { url, identifier, source, baseline, candidate, linux, win };
  writeFileSync(join(site, "probe.js"), `
    localStorage.setItem("assetden.prefs.v2", JSON.stringify({language:"en", startView:"library", grouped:false, checkUpdates:false}));
    addEventListener("load", () => (${probe})(${JSON.stringify(params)}));
  `);
  execFileSync(process.execPath, [cli, "signer", "generate", "--ci", "--write-keys", key], { stdio: "ignore" });
  build(baseline, win ? "nsis" : mac ? "app,dmg" : "appimage,deb");
  let exe;
  if (win) {
    const dest = join(tmp, "installed");
    run(find("nsis", "-setup.exe"), ["/S", "/D=" + dest]);
    exe = join(dest, "mimikit.exe");
  } else if (mac) {
    const mount = join(tmp, "mounted");
    run("hdiutil", ["attach", "-readonly", "-nobrowse", "-mountpoint", mount, find("dmg", ".dmg")]);
    const app = join(tmp, "Mimikit.app");
    run("ditto", [join(mount, "Mimikit.app"), app]);
    run("hdiutil", ["detach", mount]);
    run("codesign", ["--verify", "--strict", app]);
    exe = join(app, "Contents/MacOS/mimikit");
  } else {
    run("sudo", ["dpkg", "-i", find("deb", ".deb")]);
    await launch("/usr/bin/mimikit", "deb");
    exe = join(tmp, "Mimikit.AppImage");
    copyFileSync(find("appimage", ".AppImage"), exe);
  }
  build(candidate, win ? "nsis" : mac ? "app" : "appimage");
  payload = win ? find("nsis", "-setup.exe", candidate) : mac ? find("macos", ".app.tar.gz") : find("appimage", ".AppImage", candidate);
  const entry = { url: url + "/bundle", signature: readFileSync(payload + ".sig", "utf8").trim() };
  const platforms = win ? { "windows-x86_64-nsis": entry, "windows-x86_64": entry }
    : mac ? { "darwin-aarch64": entry, "darwin-x86_64": entry } : { "linux-x86_64": entry };
  feed = { version: candidate, platforms, notes: "Local validation" };
  await launch(exe, "updated");
  if (win) assert.ok(report.includes("restored before update"));
  assert.ok(report.includes("signature rejected"));
  assert.equal(downloads, 2);
  console.log("Installed, rejected invalid update, retried, restarted, retained library and confirmed current version");
} finally {
  server.close();
}
