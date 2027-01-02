// The real app ID and native installers are intentional. Never run this on
// a persistent machine, even if its library appears to be empty.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import {
  appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync,
  readdirSync, readFileSync, realpathSync, statSync, writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";

assert.equal(process.env.GITHUB_ACTIONS, "true");
assert.equal(process.env.RUNNER_ENVIRONMENT, "github-hosted");
const tmp = mkdtempSync(join(realpathSync(process.env.RUNNER_TEMP), "mimikit-packages-"));
const { identifier, version } = JSON.parse(readFileSync("src-tauri/tauri.conf.json", "utf8"));
const mac = process.platform === "darwin";
const win = process.platform === "win32";
const base = win ? process.env.APPDATA : mac ? join(homedir(), "Library/Application Support")
  : process.env.XDG_DATA_HOME || join(homedir(), ".local/share");
const profile = join(base, identifier);
assert.ok(!existsSync(profile), "Refusing to use an existing profile");
mkdirSync(profile, { recursive: true });
const db = new DatabaseSync(join(profile, "asset-den.db"));
const bundle = resolve("src-tauri/target", mac ? "universal-apple-darwin" : "", "release/bundle");

function artifact(folder, suffix) {
  const path = join(bundle, folder);
  const names = readdirSync(path).filter((name) => name.includes(version) && name.endsWith(suffix));
  assert.equal(names.length, 1, `Expected one ${version} ${suffix} package in ${path}`);
  const file = join(path, names[0]);
  console.log("Testing", names[0], statSync(file).size, "bytes");
  return file;
}

function run(program, ...args) {
  execFileSync(program, args, { stdio: "inherit" });
}

// Probe the system registration without sending keystrokes to the runner.
// Check availability before and after the installed process as a control.
function checkWindowsShortcut(state) {
  run("pwsh", "-NoProfile", "-NonInteractive", "-File", "scripts/validate-shortcut.ps1", state);
}

// A separate root on each launch proves it is this process that scanned it.
async function scan(label, command, args = [], env = {}) {
  const source = mkdtempSync(join(tmp, "Read only "));
  const originals = new Map([
    ["Tile.png", readFileSync("src-tauri/icons/32x32.png")],
    ["Board.HTML", Buffer.from('<h1>Tile board</h1><img src="Tile.png">')],
    ["Chart.htm", Buffer.from('<canvas></canvas><script>document.title="Chart"</script>')],
  ]);
  for (const [name, bytes] of originals) {
    const file = join(source, name);
    writeFileSync(file, bytes);
    chmodSync(file, 0o444);
  }
  if (!win) chmodSync(source, 0o555);
  const { lastInsertRowid } = db.prepare("INSERT INTO roots(path) VALUES (?)").run(source);
  const app = spawn(command, args, { stdio: "inherit", env: { ...process.env, ...env }, detached: !win });
  const exit = once(app, "exit");
  try {
    for (let attempt = 0; attempt < 300; attempt++) {
      await delay(200);
      assert.ok(app.exitCode === null && !app.signalCode, label + " exited before scan");
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'available_assets'").get()) continue;
      const rows = db.prepare("SELECT name, size, kind, ext FROM available_assets WHERE root_id = ?").all(lastInsertRowid);
      if (rows.length < originals.size) continue;
      assert.equal(rows.length, originals.size);
      await delay(2000);
      assert.deepEqual(readdirSync(source).sort(), [...originals.keys()].sort());
      for (const [name, bytes] of originals) {
        const row = rows.find(r => r.name === name);
        assert.equal(row?.size, bytes.length, name);
        assert.equal(row.ext, name.split(".").pop().toLowerCase());
        assert.equal(row.kind, name === "Tile.png" ? "image" : "other");
        assert.deepEqual(readFileSync(join(source, name)), bytes);
      }
      if (win) {
        checkWindowsShortcut("Registered");
        // A second launch must return to the running instance and exit.
        execFileSync(command, [], { timeout: 15000, stdio: "inherit" });
      }
      assert.ok(app.exitCode === null && !app.signalCode, label + " exited after scan");
      const result = `${label} ${version} launched and indexed read-only PNG, HTML and HTM files without changing them`;
      console.log(result);
      appendFileSync(process.env.GITHUB_STEP_SUMMARY, "- " + result + "\n");
      return;
    }
    throw Error(label + " scan timed out");
  } finally {
    if (app.exitCode === null && !app.signalCode) {
      // AppImage extraction may start a child. Stop only this isolated process group.
      if (win) app.kill();
      else process.kill(-app.pid, "SIGTERM");
    }
    await exit;
  }
}

try {
  // Let the packaged app create the rest of its schema on first launch.
  db.exec("PRAGMA busy_timeout = 5000; CREATE TABLE roots (id INTEGER PRIMARY KEY, path TEXT NOT NULL UNIQUE)");
  if (win) {
    const dest = join(tmp, "installed");
    run(artifact("nsis", "-setup.exe"), "/S", "/D=" + dest);
    checkWindowsShortcut("Available");
    await scan("Windows x64 NSIS", join(dest, "mimikit.exe"));
    checkWindowsShortcut("Available");
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, "- Windows shortcut registration, release and second launch passed\n");
  } else if (mac) {
    const mount = join(tmp, "mounted");
    run("hdiutil", "attach", "-readonly", "-nobrowse", "-mountpoint", mount, artifact("dmg", ".dmg"));
    const app = join(tmp, "Mimikit.app");
    run("ditto", join(mount, "Mimikit.app"), app);
    run("hdiutil", "detach", mount);
    run("codesign", "--verify", "--strict", app);
    const exe = join(app, "Contents/MacOS/mimikit");
    run("lipo", exe, "-verify_arch", "arm64", "x86_64");
    await scan("macOS ARM64", "arch", ["-arm64", exe]);
    await scan("macOS Intel under Rosetta", "arch", ["-x86_64", exe]);
  } else {
    run("sudo", "dpkg", "-i", artifact("deb", ".deb"));
    await scan("Linux x64 Debian", "/usr/bin/mimikit");
    await scan("Linux x64 AppImage", artifact("appimage", ".AppImage"), [], { APPIMAGE_EXTRACT_AND_RUN: "1" });
  }
  assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
  console.log("Packaged library integrity passed");
} finally {
  db.close();
}
