import assert from "node:assert/strict";
import { after, beforeEach, test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { createServer } from "vite";

// Load the actual store and JS plugin. Only the native IPC boundary and storage are faked.
const vite = await createServer({
  configFile: false,
  server: { middlewareMode: true, ws: false, watch: null },
  optimizeDeps: { noDiscovery: true },
});
const { createAppUpdateStore } = await vite.ssrLoadModule("/src/appUpdate.ts");
after(() => vite.close());

const sixHours = 6 * 60 * 60 * 1000;
const offer = { currentVersion: "1.0.1", version: "1.0.2", rid: 7, body: "notes", rawJson: { url: "private" } };
const fresh = () => createAppUpdateStore().getState;
let saved: string | null;
let requests: number;
let downloads: number;
let supported: boolean;
let response: () => Promise<unknown>;

beforeEach((t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1800000000000 });
  saved = null;
  requests = downloads = 0;
  supported = true;
  response = async () => offer;
  Object.assign(globalThis, {
    localStorage: { getItem: () => saved, setItem: (_: string, raw: string) => { saved = raw; } },
    window: { __TAURI_INTERNALS__: {
      transformCallback: () => 1,
      invoke: async (name: string, args: Record<string, unknown>) => {
        switch (name) {
          case "app_updates_supported": return supported;
          case "plugin:app|version": return "1.0.1";
          case "plugin:resources|close": return;
          case "plugin:updater|check":
            requests++;
            assert.equal(args.timeout, 8000);
            return response();
          case "plugin:updater|download_and_install":
            assert.equal(args.timeout, undefined);
            assert.equal(args.rid, 7);
            downloads++;
            if (downloads === 1) throw Error("invalid signature");
            return;
          case "plugin:process|restart": return;
          default: throw Error(name);
        }
      },
    } },
  });
});

test("manual actions share a request and replace the scheduled launch check", async (t) => {
  const state = fresh();
  await Promise.all([state().init(true), state().init(true)]);
  await Promise.all([state().check(), state().check(), state().check()]);
  assert.equal(state().phase, "available");
  t.mock.timers.tick(sixHours - 1);
  assert.equal(requests, 1);
  t.mock.timers.tick(1);
  await setImmediate();
  assert.equal(requests, 2);
  await state().init(false);
  t.mock.timers.tick(sixHours);
  assert.equal(requests, 2);
});

test("a manual check joins quiet discovery and exposes a retryable error", async (t) => {
  const state = fresh();
  await state().init(true);
  response = async () => { throw Error("offline"); };
  t.mock.timers.tick(4000);
  state().setDialogOpen(true);
  await state().check();
  assert.equal(requests, 1);
  assert.equal(state().phase, "error");
  assert.equal(state().error, "offline");
  response = async () => null;
  await state().check();
  assert.equal(state().phase, "upToDate");
  assert.equal(requests, 2);
});

test("a cached offer is display-only, survives a quiet failure and clears on a current feed", async (t) => {
  const first = fresh();
  await first().init(false);
  await first().check();
  const last = { checkedAt: Date.now(), version: offer.version };
  assert.deepEqual(JSON.parse(saved!), { installed: "1.0.1", platform: navigator.platform, ...last });
  const next = fresh();
  await next().init(true);
  assert.deepEqual(next().last, last);
  await next().install();
  assert.equal(downloads, 0);
  response = async () => { throw Error("malformed"); };
  t.mock.timers.tick(sixHours - 1);
  assert.equal(requests, 1);
  t.mock.timers.tick(1);
  await setImmediate();
  assert.equal(requests, 2);
  assert.equal(next().phase, "idle");
  assert.deepEqual(next().last, last);
  response = async () => null;
  await next().check();
  assert.equal(next().last.version, null);
  assert.equal(JSON.parse(saved!).version, null);
});

test("bad, foreign, future and downgraded entries never defer discovery", async (t) => {
  const valid = { installed: "1.0.1", platform: navigator.platform, checkedAt: Date.now(), version: "1.0.2" };
  for (const change of [{ installed: "1.0.0" }, { platform: "other" }, { checkedAt: Date.now() + sixHours },
    { version: "1.0.0" }, { version: "broken" }, null]) {
    saved = change ? JSON.stringify({ ...valid, ...change }) : "{";
    const state = fresh();
    await state().init(true);
    assert.equal(state().last, null);
    t.mock.timers.tick(4000);
    await setImmediate();
    assert.equal(state().phase, "available");
    await state().init(false);
  }
  assert.equal(requests, 6);
});

test("opt-out cancels pending work, manual discovery still works and retry needs consent", async (t) => {
  const state = fresh();
  await state().init(true);
  await state().init(false);
  t.mock.timers.tick(sixHours);
  assert.equal(requests, 0);
  await state().check();
  assert.equal(downloads, 0);
  await state().install();
  assert.equal(state().error, "invalid signature");
  assert.equal(state().installFailed, true);
  assert.equal(downloads, 1);
  await state().install();
  assert.equal(downloads, 2);
  assert.equal(state().error, null);
});

test("package-managed builds never check, even manually", async (t) => {
  supported = false;
  const state = fresh();
  await state().init(true);
  await state().check();
  t.mock.timers.tick(sixHours);
  assert.equal(state().supported, false);
  assert.equal(requests, 0);
});

test("a failed refresh retires the previous handle even if the version is still shown", async () => {
  const state = fresh();
  await state().init(false);
  await state().check();
  response = async () => { throw Error("offline"); };
  await state().check();
  assert.equal(state().phase, "error");
  assert.equal(state().last.version, offer.version);
  assert.equal(state().update, null);
  await state().install();
  assert.equal(downloads, 0);
});

test("blocked storage does not disable discovery or cause an immediate second request", async (t) => {
  const blocked = () => { throw Error("storage blocked"); };
  Object.assign(globalThis, { localStorage: { getItem: blocked, setItem: blocked } });
  const state = fresh();
  await state().init(true);
  await state().check();
  t.mock.timers.tick(5000);
  assert.equal(requests, 1);
  assert.equal(state().phase, "available");
});
