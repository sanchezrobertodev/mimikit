// Exercise the real store and its toast callbacks, with in-memory stand-ins for the Tauri commands.
import assert from "node:assert/strict";
import { after, beforeEach, test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { createServer } from "vite";
import messages from "./locales/en/store.json" with { type: "json" };

// Use the app's existing module loader for its extensionless imports. No HTTP listener or file watchers.
const vite = await createServer({
  configFile: false,
  server: { middlewareMode: true, ws: false, watch: null },
  optimizeDeps: { noDiscovery: true },
});
const { useStore } = await vite.ssrLoadModule("/src/store.ts");
const { api } = await vite.ssrLoadModule("/src/api.ts");
const { loadPrefs } = await vite.ssrLoadModule("/src/lib/prefs.ts");
const { addLocale } = await vite.ssrLoadModule("/src/lib/i18n.ts");
addLocale("en", "store", messages);
const state = useStore.getState;
after(async () => {
  state().dismissToast();
  await vite.close();
});

const initial = () => [
  { id: 1, name: "A", favorite: true, rating: 4 },
  { id: 2, name: "B", favorite: false, rating: 0 },
];

test("tray choices survive restart and a shortcut conflict keeps the previous binding", async (t) => {
  const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  let stored = "{}";
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    getItem: () => stored,
    setItem: (_: string, value: string) => { stored = value; },
  } });
  const { closeBehavior, summonShortcut, summonActive } = state();
  try {
    assert.equal(loadPrefs().closeBehavior, "ask");
    assert.equal(loadPrefs().summonShortcut, "Ctrl+Shift+M");
    stored = JSON.stringify({ closeBehavior: "unexpected", summonShortcut: 42 });
    assert.equal(loadPrefs().closeBehavior, "ask");
    assert.equal(loadPrefs().summonShortcut, "Ctrl+Shift+M");
    t.mock.method(api, "setSummonShortcut", async (binding: string) => {
      if (binding === "Ctrl+K") throw "shortcut_unavailable";
    });
    state().setCloseBehavior("tray");
    await state().setSummonShortcut(" Ctrl + Shift + T ");
    await assert.rejects(state().setSummonShortcut("Ctrl+K"));
    assert.equal(state().summonActive, true);
    assert.equal(loadPrefs().summonShortcut, "Ctrl+Shift+T");
    assert.equal(loadPrefs().closeBehavior, "tray");
    await state().setSummonShortcut("");
    state().setCloseBehavior("quit");
    assert.equal(state().summonActive, false);
    assert.equal(loadPrefs().summonShortcut, "");
    assert.equal(loadPrefs().closeBehavior, "quit");
  } finally {
    useStore.setState({ closeBehavior, summonShortcut, summonActive });
    if (original) Object.defineProperty(globalThis, "localStorage", original);
    else Reflect.deleteProperty(globalThis, "localStorage");
  }
});
let assets = initial();
let members: Set<number>;
let writes: number[][];
beforeEach(async () => {
  assets = initial();
  members = new Set([1]);
  writes = [];
  Object.assign(api, {
    startupPage: async () => null,
    listRoots: async () => [],
    folderState: async () => ({ libraryId: "test", folders: [] }),
    listAssets: async () => ({ assets, seq: 0 }),
    listCollections: async () => [{ id: 7, name: "Loot", assetIds: [...members], rule: null }],
    listNotes: async () => ({}),
    tagGroups: async () => [],
    setFavorite: async (ids: number[], favorite: boolean) => {
      writes.push(ids);
      assets = assets.map((a) => (ids.includes(a.id) ? { ...a, favorite } : a));
    },
    setInCollection: async (_collection: number, ids: number[], add: boolean) => {
      writes.push(ids);
      for (const id of ids) add ? members.add(id) : members.delete(id);
    },
    setRating: async (ids: number[], rating: number) => {
      assets = assets.map((a) => (ids.includes(a.id) ? { ...a, rating } : a));
    },
  });
  state().dismissToast();
  await state().reload();
});

test("HTML cards skip source reads on disk hits and retire obsolete lookups", async () => {
  const { requestHtmlThumbnail, forgetThumbnails, refreshLinkedThumbnails } = await vite.ssrLoadModule("/src/lib/thumbs.ts");
  const { thumbnailLookup, readText } = api;
  const file = { id: 1, path: "/board.htm", ext: "htm", size: 27, mtime: 42 };
  let reads = 0, requests = 0;
  const request = (a = file) => new Promise(resolve => requestHtmlThumbnail(a, resolve));
  try {
    api.readText = async () => { reads++; throw Error("offline"); };
    api.thumbnailLookup = async () => [{ card: "card" + ++requests }];
    assert.equal(await request(), "card1");
    assert.equal(await request(), "card1");
    refreshLinkedThumbnails();
    assert.equal(await request(), "card2");
    assert.equal(await request({ ...file, path: "/new.htm" }), "card3");
    assert.equal(await request({ ...file, mtime: 43 }), "card4");
    assert.equal(await request({ ...file, size: 1048577 }), null);
    const late = { ...file, id: 2 };
    api.thumbnailLookup = async () => { await setImmediate(); return [{}]; };
    const withdraw = requestHtmlThumbnail(late, () => assert.fail("withdrawn card published"));
    withdraw();
    await setImmediate();
    await setImmediate();
    assert.equal(reads, 0);
    assert.equal(await request(late), null);
    assert.equal(reads, 1);
    api.thumbnailLookup = async () => [{ card: "retried" }];
    assert.equal(await request(late), "retried");
  } finally {
    forgetThumbnails();
    Object.assign(api, { thumbnailLookup, readText });
  }
});

test("visible preview requests share batches, skip withdrawn cards and retire stale responses", async () => {
  const { requestThumbnail, thumbnailFor, saveFontSample, forgetThumbnails, refreshLinkedThumbnails } =
    await vite.ssrLoadModule("/src/lib/thumbs.ts");
  const original = { thumbnailLookup: api.thumbnailLookup, thumbnail: api.thumbnail, saveThumbnail: api.saveThumbnail };
  const calls: number[][] = [];
  const lookup = (path: string | null) => ({ path, generation: 1, seq: 5 });
  const file = (id: number, kind = "image") => ({ id, path: "/test/" + id, kind, size: 8, mtime: 1 });
  try {
    api.thumbnailLookup = async (rows: { id: number }[]) => {
      calls.push(rows.map(a => a.id));
      return rows.map(a => lookup("cached-" + a.id));
    };
    api.thumbnail = api.saveThumbnail = () => assert.fail("a hit must never decode or render");
    const model = file(3, "model");
    const image = file(1);
    const pending = [thumbnailFor(image), thumbnailFor(image), thumbnailFor(file(2, "video")),
      thumbnailFor(model), saveFontSample(file(4, "font"))];
    const cancel = requestThumbnail(file(5), () => assert.fail("withdrawn"));
    cancel();
    assert.deepEqual(await Promise.all(pending), ["cached-1", "cached-1", "cached-2", "cached-3", true]);
    assert.deepEqual(calls, [[1, 2, 3, 4]]);
    await thumbnailFor(model);
    refreshLinkedThumbnails();
    await thumbnailFor(model);
    await thumbnailFor({ ...image, cacheStamp: 7 });
    await thumbnailFor({ ...image, path: "/moved" });
    assert.deepEqual(calls.slice(1), [[3], [1], [1]]);

    const delayed = Promise.withResolvers<unknown[]>();
    api.thumbnailLookup = () => delayed.promise;
    const stale = thumbnailFor(file(6));
    await setImmediate();
    forgetThumbnails();
    assert.equal(await stale, null);
    delayed.resolve([lookup("stale")]);
    await setImmediate();
    api.thumbnailLookup = async () => [lookup(null)];
    api.thumbnail = async () => "rebuilt";
    assert.equal(await thumbnailFor(file(6)), "rebuilt");
  } finally {
    forgetThumbnails();
    Object.assign(api, original);
  }
});

test("first import tip waits for a successful import and doesn't repeat on a second folder", async () => {
  api.pickFolder = async () => null;
  await state().importFolder();
  assert.equal(state().firstImportRoot, null);
  api.pickFolder = async () => "Sprites";
  api.addRoot = async (path: string) => ({ id: state().roots.length + 1, path });
  await state().importFolder();
  assert.equal(state().firstImportRoot, 1);
  assert.equal(state().toast, null);
  assert.equal(state().modal, null);
  api.pickFolder = async () => "Models";
  await state().importFolder();
  assert.equal(state().firstImportRoot, null);
  assert.equal(state().toast, null);
  useStore.setState({ scanning: {}, folder: null });
});

test("reload keeps only selections and cached data still in the library", async () => {
  useStore.setState({
    selected: new Set([1, 3]), activeId: 3, peek: true, full: true,
    sheets: { 1: null, 3: null },
  });
  await state().reload();
  assert.deepEqual([...state().selected], [1]);
  assert.equal(state().activeId, null);
  assert.equal(state().peek, false);
  assert.equal(state().full, false);
  assert.deepEqual(state().sheets, { 1: null });
  useStore.setState({ selected: new Set(), sheets: {} });
});

// undo() schedules its callback on a microtask. All the test commands resolve without any I/O.
async function undo(viaToast = false) {
  if (viaToast) assert.ok(state().toast?.undo);
  state().undo(viaToast ? state().toast.undo : undefined);
  await setImmediate();
}

test("opening the displayed asset in full screen preserves the entire selection", () => {
  state().select(1);
  state().setSelected([1, 2]);
  // A filter hides the active asset, so the panel displays asset 2.
  state().setFull(true, 2);
  assert.equal(state().activeId, 2);
  assert.equal(state().full, true);
  state().setFull(false);
  assert.equal(state().peek, true);
  assert.deepEqual([...state().selected], [1, 2]);
});

for (const value of [true, false]) {
  const changed = value ? 2 : 1;
  test(`favorite=${value} restores a mixed selection via keyboard Undo`, async () => {
    await state().setFavorite([1, 2], value);
    assert.ok(assets.every((a) => a.favorite === value));
    await undo();
    assert.deepEqual(state().assets, initial());
    await state().reload();
    assert.deepEqual(state().assets, initial());
    assert.deepEqual(writes, [[changed], [changed]]);
  });

  test(`member=${value} restores a mixed selection via the toast`, async () => {
    await state().setInCollection(7, [1, 2], value);
    assert.equal(members.size, value ? 2 : 0);
    await undo(true);
    assert.deepEqual(state().collections[0].assetIds, [1]);
    await state().reload();
    assert.deepEqual(state().collections[0].assetIds, [1]);
    assert.deepEqual(writes, [[changed], [changed]]);
  });
}

test("no-ops preserve the last Undo and the toast names only what changed", async () => {
  await state().setFavorite([1, 2, 2, 99], true);
  assert.equal(state().toast.message, "Added B to Favorites");
  await state().setFavorite([1, 2], true);
  await state().setInCollection(7, [1], true);
  assert.deepEqual(writes, [[2]]);
  await undo();
  assert.deepEqual(assets, initial());
});

test("deleted targets are skipped while surviving members still undo", async () => {
  assets.push({ ...assets[1], id: 3, name: "C" });
  await state().reload();
  await state().setInCollection(7, [1, 2, 3], true);
  assets.pop();
  members.delete(3);
  await state().reload();
  await undo();
  assert.deepEqual(writes, [[2, 3], [2]]);
  assert.deepEqual([...members], [1]);
});

test("failed writes reload the original state and offer no Undo for the failure", async () => {
  api.setFavorite = api.setInCollection = async () => {
    throw new Error("write failed");
  };
  await state().setFavorite([1, 2], true);
  assert.deepEqual(state().assets, initial());
  assert.equal(state().toast.error, true);
  await state().setInCollection(7, [1, 2], true);
  assert.deepEqual(state().collections[0].assetIds, [1]);
  assert.equal(state().toast.error, true);
  assert.equal(state().toast.undo, undefined);
});

test("duplicate cleanup refreshes an empty sprite cache even after partial success", async () => {
  const grid = { cols: 3, rows: 4, fps: 8 };
  api.findDuplicates = async () => [];
  for (const partial of [false, true]) {
    useStore.setState({ sheets: { 1: null } });
    api.trashDuplicates = async () => { if (partial) throw new Error("second move failed"); };
    api.getSpriteSheet = async () => grid;
    await state().trashDuplicates(1, [2]);
    assert.deepEqual(state().sheets[1], grid);
  }
  api.getSpriteSheet = async () => { throw new Error("read failed"); };
  useStore.setState({ sheets: { 1: null } });
  await state().trashDuplicates(1, [2]);
  assert.equal(state().sheets[1], undefined);
});

test("mixed ratings still restore each previous value", async () => {
  await state().setRating([1, 2], 5);
  await undo();
  assert.deepEqual(assets, initial());
});

function stubStartupEvents() {
  const noop = async () => {};
  Object.assign(api, {
    onAssetsDelta: noop, onFoldersChanged: noop, onScanProgress: noop,
    onImageFeatures: noop, onAnalysisStatus: noop, analysisStatus: noop,
    onMeaningStatus: noop, meaningStatus: noop, onMeaningPreview: noop, meaningWindow: noop,
    onTaggingStatus: noop, taggingStatus: noop, restoreResult: noop, onAssetsChanged: noop,
    findDuplicates: noop,
  });
}

test("tray restore coalesces changes, invalidates a deleted selection and never rescans", async () => {
  stubStartupEvents();
  let emit: (event: unknown) => void;
  let reads = 0;
  api.onAssetsDelta = (cb: typeof emit) => { emit = cb; };
  api.listAssets = async () => { reads++; return { assets, seq: 0 }; };
  await state().init();
  state().select(1);
  state().setTrayHidden(true);
  for (let seq = 1; seq <= 100; seq++)
    emit!({ seq, removed: [], upserted: [{ ...assets[1], rating: seq % 5 }] });
  emit!({ seq: 101, removed: [1], upserted: [] });
  assert.equal(state().assets, assets);
  assert.equal(state().activeId, 1);
  state().setTrayHidden(false);
  state().setTrayHidden(false);
  assert.equal(state().activeId, null);
  assert.deepEqual(state().assets, [{ ...assets[1], rating: 0 }]);
  assert.equal(reads, 1);
});

test("a discarded tray backlog invalidates reused IDs even outside the selection", async () => {
  stubStartupEvents();
  let emit: (event: unknown) => void;
  api.onAssetsDelta = (cb: typeof emit) => { emit = cb; };
  await state().init();
  state().select(2);
  const sheet = { cols: 2, rows: 2, fps: 12 };
  useStore.setState({ sheets: { 1: sheet, 2: sheet }, palettes: new Map([[1, []], [2, []]]) });
  state().setTrayHidden(true);
  emit!({ seq: 1, removed: Array.from({ length: 2049 }, (_, i) => 1 + i * 2), upserted: [] });
  api.listAssets = async () => ({ assets: [{ ...assets[0], path: "/replacement.png" }, assets[1]], seq: 2 });
  state().setTrayHidden(false);
  await setImmediate();
  assert.equal(state().activeId, 2);
  assert.deepEqual(state().sheets, { 2: sheet });
  assert.deepEqual([...state().palettes.keys()], [2]);
  useStore.setState({ sheets: {}, palettes: null });
});

test("a tray backlog or sequence gap waits for one fresh snapshot, even across another hide", async () => {
  stubStartupEvents();
  let emit: (event: unknown) => void;
  api.onAssetsDelta = (cb: typeof emit) => { emit = cb; };
  await state().init();
  let reads = 0;
  const snapshot = Promise.withResolvers<void>();
  api.listAssets = async () => {
    reads++;
    await snapshot.promise;
    return { assets: [assets[1]], seq: 2050 };
  };
  state().setTrayHidden(true);
  for (let seq = 1; seq <= 2050; seq++) emit!({ seq, removed: [1], upserted: [] });
  assert.equal(reads, 0);
  state().setTrayHidden(false);
  await setImmediate();
  assert.equal(reads, 1);
  assert.equal(state().trayHidden, true);
  state().setTrayHidden(true);
  snapshot.resolve();
  await setImmediate();
  assert.equal(state().trayHidden, true);
  state().setTrayHidden(false);
  assert.equal(state().trayHidden, false);
  assert.deepEqual(state().assets, [assets[1]]);
  assert.equal(reads, 1);
  state().select(2);
  state().setTrayHidden(true);
  emit!({ seq: 2052, removed: [2], upserted: [] });
  const replacement = { ...assets[1], path: "/another/file" };
  api.listAssets = async () => { reads++; return { assets: [replacement], seq: 2052 }; };
  state().setTrayHidden(false);
  await setImmediate();
  assert.equal(reads, 2);
  assert.deepEqual(state().assets, [replacement]);
  assert.equal(state().activeId, null);
  assert.equal(state().selected.size, 0);
  assert.equal(state().trayHidden, false);
});

test("a second folder keeps early progress, shows a stopped scan and reports an unchanged rescan", async () => {
  stubStartupEvents();
  const { scanPhase } = await vite.ssrLoadModule("/src/lib/startup.ts");
  const phase = () => scanPhase(state().checks[2]);
  let progress: (event: unknown) => void;
  const emit = (phase: string, count: number, status = "pending") =>
    progress({ rootId: 2, phase, count, status, done: status !== "pending", missing: false });
  let stops = 0;
  let starts = 0;
  const request = Promise.withResolvers<void>();
  Object.assign(api, {
    listRoots: async () => [{ id: 1, path: "/existing", status: "online" }],
    onScanProgress: (cb: typeof progress) => { progress = cb; },
    pickFolder: async () => "/work",
    addRoot: async (path: string) => {
      emit("preparing", 0);
      emit("indexing", 27);
      return { path, id: 2 };
    },
    cancelScan: async () => { stops++; },
    rescan: async () => { starts++; await request.promise; },
  });
  await state().init();
  const existing = state().assets;
  await state().importFolder();
  assert.equal(state().scanNotice, 2);
  assert.equal(phase(), "indexing");
  assert.equal(state().scanning[2], 27);
  await Promise.all([state().stopScan(2), state().stopScan(2)]);
  assert.equal(stops, 1);
  emit("checking", 30);
  assert.equal(phase(), "stopping");
  emit("stopped", 30, "incomplete");
  assert.equal(state().scanning[2], undefined);
  assert.equal(phase(), "stopped");
  assert.equal(state().checks[2].count, 30);

  const starting = state().rescan(2);
  await state().rescan(2);
  assert.equal(starts, 1);
  assert.equal(phase(), "queued");
  assert.equal(state().scanning[2], 0);
  const stopping = state().stopScan(2);
  assert.equal(phase(), "stopping");
  api.listRoots = async () => [{ id: 1, path: "/existing", status: "online" }, { id: 2, path: "/work", status: "incomplete" }];
  await state().reload();
  assert.equal(phase(), "stopping");
  assert.equal(stops, 1);
  request.resolve();
  await Promise.all([starting, stopping]);
  assert.equal(stops, 2);
  emit("stopped", 0, "incomplete");

  await state().rescan(2);
  emit("metadata", 30);
  assert.equal(phase(), "metadata");
  emit("complete", 30, "online");
  assert.equal(phase(), "complete");
  assert.equal(state().checks[2].count, 30);
  assert.equal(state().scanning[2], undefined);
  assert.equal(state().assets, existing);
  useStore.setState({ scanNotice: null, folder: null });
});

test("a failed rescan or stop leaves its controls available for retry", async () => {
  stubStartupEvents();
  const root = { id: 1, path: "/work", status: "online" };
  api.listRoots = async () => [root];
  api.rescan = async () => { throw Error("enqueue failed"); };
  await state().init();
  await state().rescan(1);
  assert.equal(state().scanning[1], undefined);
  assert.equal(state().checks[1].status, "online");
  assert.match(state().toast.message, /enqueue failed/);
  api.rescan = async () => {};
  api.cancelScan = async () => { throw Error("stop failed"); };
  await state().rescan(1);
  await state().stopScan(1);
  assert.equal(state().scanning[1], 0);
  assert.equal(state().checks[1].stopping, false);
  assert.match(state().toast.message, /stop failed/);
  useStore.setState({ scanNotice: null });
});

test("a watcher rename refreshes saved folders alone and beats stale snapshots and edit replies", async () => {
  stubStartupEvents();
  const pin = { id: "pin", rootId: 1, path: "old", pinned: 1, icon: "Gem", tint: "#123456" };
  const snapshot = (path: string) => ({ libraryId: "test", folders: [{ ...pin, path }] });
  const stale = Promise.withResolvers<ReturnType<typeof snapshot>>();
  const edit = Promise.withResolvers<typeof pin>();
  let changed: () => void;
  let reads = 0;
  let path = "moved";
  let assetReads = 0;
  Object.assign(api, {
    listRoots: async () => [{ id: 1, status: "online" }],
    listAssets: async () => { assetReads++; return { assets, seq: 0 }; },
    folderState: async () => ++reads === 1 ? stale.promise : snapshot(path),
    updateFolder: () => edit.promise,
    onFoldersChanged: (cb: () => void) => { changed = cb; },
  });
  useStore.setState({ folderState: null });
  await state().init();
  const original = state().assets;
  const before = state().missingVersion;
  changed!();
  await setImmediate();
  assert.deepEqual(state().folderState, snapshot("moved"));
  stale.resolve(snapshot("old"));
  await setImmediate();
  assert.deepEqual(state().folderState, snapshot("moved"));

  // An older command reply cannot move the pin back after a second rename.
  const saving = state().rememberFolder({ rootId: 1, path });
  path = "renamed";
  changed!();
  await setImmediate();
  edit.resolve({ ...pin, path: "moved" });
  await saving;
  await setImmediate();
  assert.deepEqual(state().folderState, snapshot("renamed"));
  assert.equal(assetReads, 1);
  assert.equal(state().assets, original);
  assert.equal(state().missingVersion, before);
});

test("a saved page stays separate while a folder stalls and live changes arrive", async () => {
  stubStartupEvents();
  let delta: (event: unknown) => void;
  let progress: (event: unknown) => void;
  const ready = Promise.withResolvers<void>();
  const full = Promise.withResolvers<void>();
  const file = { ...assets[0], rootId: 1, path: "/local/A", size: 1 };
  const roots = [{ id: 1, status: "pending" }, { id: 2, status: "pending" }];
  Object.assign(api, {
    onAssetsDelta: (cb: typeof delta) => { delta = cb; },
    onScanProgress: (cb: typeof progress) => { progress = cb; },
    listRoots: async () => roots,
    startupPage: async () => ({ assets: [file], seq: 1, counts: { 1: 1, 2: 30000 } }),
    listAssets: async () => {
      ready.resolve();
      await full.promise;
      return { assets: [file, assets[1]], seq: 2 };
    },
  });
  useStore.setState({ opening: true, assets: [], view: "home", checks: {} });
  const init = state().init();
  await ready.promise;
  assert.deepEqual(state().assets, []);
  assert.equal(state().startup.counts[2], 30000);
  state().select(1);
  progress!({ rootId: 1, status: "online", done: true, missing: false });
  delta!({ seq: 2, upserted: [], removed: [1] }); // superseded by snapshot
  delta!({ seq: 3, upserted: [{ ...file, size: 42 }], removed: [2] });
  full.resolve();
  await init;
  assert.deepEqual(state().assets, [{ ...file, size: 42 }]);
  assert.equal(state().startup, null);
  assert.equal(state().activeId, 1);
  assert.equal(state().view, "library");
  assert.equal(state().checks[1].status, "online");
  assert.equal(state().checks[2].status, "pending");
  progress!({ rootId: 2, status: "offline", done: true, missing: true });
  assert.equal(state().missing[2], true);

  // Missing revision 4 forces another read. The restored ID names a different source.
  let calls = 0;
  useStore.setState({ opening: true, assets: [] });
  const restored = { ...file, path: "/restored/B" };
  api.listAssets = async () => {
    if (++calls === 1) {
      state().select(1);
      delta!({ seq: 5, upserted: [], removed: [2] });
      return { assets: [file], seq: 3 };
    }
    return { assets: [restored], seq: 5 };
  };
  await state().reload();
  assert.equal(calls, 2);
  assert.deepEqual(state().assets, [restored]);
  assert.equal(state().activeId, null);
  assert.equal(state().selected.size, 0);
});

test("a failed initial snapshot never presents the partial library as empty or ready", async () => {
  useStore.setState({ opening: true, assets: [] });
  api.startupPage = async () => ({ assets, seq: 1 });
  api.listAssets = async () => { throw new Error("snapshot failed"); };
  await state().reload();
  assert.equal(state().opening, true);
  assert.match(state().openingError, /snapshot failed/);
  assert.equal(state().startup, null);
  api.listAssets = async () => ({ assets, seq: 2 });
  await state().reload();
  assert.equal(state().opening, false);
  assert.equal(state().openingError, null);
});

test("resume restores a valid folder, respects an early click and clears the record on opt-out", async () => {
  const { saveWorkspace } = await vite.ssrLoadModule("/src/lib/workspace.ts");
  const storage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const data = new Map<string, string>();
  const previous = state();
  try {
    Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
      getItem: (key: string) => data.get(key), setItem: (key: string, raw: string) => data.set(key, raw),
      removeItem: (key: string) => data.delete(key),
    } });
    const folder = { rootId: 1, path: "tiles" };
    const roots = [{ id: 1, path: "/game", status: "online" }];
    const file = { ...assets[0], rootId: 1, path: "/game/tiles/A", relPath: "tiles/A" };
    let calls = 0;
    Object.assign(api, {
      workspaceId: async () => { calls++; return "one"; },
      listRoots: async () => roots,
      listAssets: async () => ({ assets: [file], seq: 1 }),
      startupPage: async () => ({ assets: [file], seq: 1, counts: { 1: 1 } }),
    });
    saveWorkspace("one", { ...previous, view: "library", roots, folder, query: "tile",
      selected: new Set([1]), activeId: 1 }, [file], null);
    useStore.setState({ startView: "resume", view: "library", opening: true, activeId: null });
    await state().reload();
    assert.deepEqual(state().folder, folder);
    assert.equal(state().query, "tile");
    assert.equal(state().resume.active.id, 1);
    useStore.setState({ opening: true, activeId: 1, query: "", folder: null, resume: null });
    await state().reload();
    assert.equal(state().resume, null);
    assert.equal(state().query, "");
    state().setStartView("home");
    assert.equal(data.has("mimikit.workspace.v1"), false);
    useStore.setState({ opening: true });
    await state().reload();
    assert.equal(calls, 2);
  } finally {
    useStore.setState(previous);
    if (storage) Object.defineProperty(globalThis, "localStorage", storage);
    else Reflect.deleteProperty(globalThis, "localStorage");
  }
});

test("first-page hints tolerate invalid, duplicated, oversized or inaccessible storage", async () => {
  const { startupIds, rememberPage } = await vite.ssrLoadModule("/src/lib/startup.ts");
  const storage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  let value = "";
  try {
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: { getItem: () => value, setItem: (_: string, data: string) => { value = data; } },
    });
    const rows = Array.from({ length: 10_000 }, (_, i) => ({ id: i + 1, path: "private" }));
    rememberPage(rows);
    assert.deepEqual(JSON.parse(value), rows.slice(0, 96).map((a) => a.id));
    assert.deepEqual(startupIds(), JSON.parse(value));
    for (value of ["{", "[]", JSON.stringify(Array(96).fill(1)), "x".repeat(2049)]) {
      assert.deepEqual(startupIds(), []);
    }
    Object.defineProperty(globalThis, "localStorage", { get() { throw Error("blocked"); } });
    rememberPage(rows);
    assert.deepEqual(startupIds(), []);
  } finally {
    if (storage) Object.defineProperty(globalThis, "localStorage", storage);
    else Reflect.deleteProperty(globalThis, "localStorage");
  }
});
