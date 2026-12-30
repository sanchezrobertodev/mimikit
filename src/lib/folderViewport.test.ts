import assert from "node:assert/strict";
import { buildTree, includeSavedFolders, pathTo } from "./folders.ts";
import { clampSidebar, folderRows, ROW, visibleFolders } from "./folderViewport.ts";
import type { Asset } from "../types";

const path = Array.from({ length: 11 }, (_, i) => "level-" + i).join("/");
const assets = Array.from({ length: 10_000 }, (_, index) => ({
  rootId: 4, size: 1, relPath: (index < 5000 ? "A" : "B") + "/" + path + "/item " + index + "/tile.png",
} as Asset));
const tree = buildTree(assets, [{ id: 4, path: "/pack", missing: false }]);
const rows = folderRows(tree, "all", "");
assert.equal(rows.length, 10025);
assert.equal(folderRows(tree, new Set(), "").length, 1);
assert.equal(folderRows(tree, new Set(), "item 9999").at(-1)?.node.name, "item 9999");
assert.equal(folderRows(tree, "all", "nonsense").length, 0);
for (const [name, branch] of [["item 50", "A"], ["item 5050", "B"]]) {
  const index = rows.findIndex((row) => row.node.name === name);
  for (const height of [140, 215, 410]) {
    const visible = visibleFolders(rows, index * ROW + 2, height);
    const ancestors = visible.hidden.concat(visible.parents);
    assert.equal(ancestors.length, 13);
    assert.equal(rows[ancestors[1]].node.name, branch);
    assert.ok(visible.start <= index && visible.end > index);
    assert.ok(visible.end - visible.start <= 8 + Math.ceil(height / ROW));
    assert.ok((visible.parents.length + 1) * ROW <= height - 3 * ROW);
  }
}
assert.equal(visibleFolders([], 1000, 200).end, 0);
assert.equal(clampSidebar(-12), 220);
assert.equal(clampSidebar(850), 440);
assert.equal(clampSidebar(420, 330), 330);
const pin = { rootId: 4, path: "A/Empty/Pin", pinned: 1, tint: null, icon: null, iconColor: null, id: "pin", status: "online" } as const;
const augmented = includeSavedFolders(tree, { libraryId: "library", folders: [
  pin, { ...pin, id: "pin2", path: "A/Empty/Other" },
  { ...pin, id: "gone", path: "A/Gone", status: "changed" },
  { ...pin, id: "missing", path: "A/Removed", status: "missing" },
  { ...pin, id: "offline", path: "A/Offline", status: "offline" },
] });
assert.equal(pathTo(augmented, pin).at(-1)?.path, pin.path);
assert.equal(pathTo(augmented, pin).at(-1)?.count, 0);
assert.equal(pathTo(augmented, pin).at(-2)?.children.length, 2);
assert.equal(augmented[0].count, 10_000);
assert.equal(augmented[0].bytes, 10_000);
for (const path of ["A/Gone", "A/Removed", "A/Offline"]) {
  assert.equal(pathTo(augmented, { rootId: 4, path }).at(-1)?.path, "A");
}
assert.equal(pathTo(tree, pin).at(-1)?.path, "A");
console.log("10,000 folders, short windows, sticky ancestry, branch changes and width limits passed");
