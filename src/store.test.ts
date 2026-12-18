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
const { loadPrefs, MODEL_BACKGROUNDS } = await vite.ssrLoadModule("/src/lib/prefs.ts");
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
let assets = initial();
let members: Set<number>;
let writes: number[][];
beforeEach(async () => {
  assets = initial();
  members = new Set([1]);
  writes = [];
  Object.assign(api, {
    listRoots: async () => [],
    listAssets: async () => ({ assets, seq: 0 }),
    listCollections: async () => [{ id: 7, name: "Loot", assetIds: [...members], rule: null }],
    listNotes: async () => ({}),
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

test("model backdrops persist separately from image colours, including upgrades and invalid values", () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const { imageBackground, modelBackground } = state();
  let json = JSON.stringify({ imageBackground: "black" });
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: { getItem: () => json, setItem: (_key: string, value: string) => { json = value; } },
  });
  try {
    assert.equal(loadPrefs().imageBackground, "black");
    assert.equal(loadPrefs().modelBackground, "studio");
    assert.deepEqual(MODEL_BACKGROUNDS, ["studio", "stripes", "white", "black", "gray"]);
    json = JSON.stringify({ imageBackground: "studio", modelBackground: "checker" });
    assert.equal(loadPrefs().imageBackground, "checker");
    assert.equal(loadPrefs().modelBackground, "studio");
    state().setImageBackground("white");
    for (const value of MODEL_BACKGROUNDS) {
      state().setModelBackground(value);
      assert.equal(loadPrefs().modelBackground, value);
      assert.equal(loadPrefs().imageBackground, "white");
    }
    state().setModelBackground("stripes");
    state().setImageBackground("black");
    assert.equal(loadPrefs().modelBackground, "stripes");
    assert.equal(loadPrefs().imageBackground, "black");
  } finally {
    useStore.setState({ imageBackground, modelBackground });
    if (previous) Object.defineProperty(globalThis, "localStorage", previous);
    else Reflect.deleteProperty(globalThis, "localStorage");
  }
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

test("hiding a visible selection closes its preview and keeps selections outside the current filter", async () => {
  const { browserContents } = await vite.ssrLoadModule("/src/lib/filter.ts");
  const { resolveSelection } = await vite.ssrLoadModule("/src/lib/selection.ts");
  const files = assets.map((a) => ({ ...a, rootId: 1, relPath: `art/${a.name}.png`, size: 1, hidden: false }));
  api.setHidden = async (ids: number[]) => { writes.push(ids); };
  useStore.setState({ assets: files });
  state().select(1);
  state().setSelected([1, 2]);
  state().setFull(true, 1);
  const visible = () => browserContents(state().assets.slice(0, 1), [], null, true, state().expandedHidden);
  const selection = () => resolveSelection(visible().order, state().selected, state().activeId);
  await state().setHidden(selection().items.map((a: { id: number }) => a.id), true);
  assert.deepEqual(writes, [[1]]);
  assert.deepEqual([...state().selected], [2]);
  assert.equal(state().full, false);
  assert.equal(state().peek, false);
  assert.equal(state().activeId, null);
  assert.deepEqual(visible().order, []);
  assert.equal(selection().hidden, 1);
  state().setHiddenExpanded("1:art", true);
  assert.equal(visible().order[0].id, 1);
  assert.deepEqual(selection().targets, []);
  await state().setHidden([1], false);
  state().setHiddenExpanded("1:art", false);
  assert.equal(visible().order[0].hidden, false);
});
