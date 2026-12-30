import assert from "node:assert/strict";
import { folderColors, mergePreference, orderedPins, type FolderPreference } from "./folderState.ts";

const a: FolderPreference = {
  id: "a", rootId: 1, path: "Art/Trees", pinned: 1, icon: "pine", iconColor: "#70df97", tint: "#70df97", status: "online",
};
const b: FolderPreference = { ...a, id: "b", rootId: 2, pinned: 2, status: "offline" };
const state = { libraryId: "Library", folders: [a, b] };
assert.deepEqual(orderedPins(state), [b, a]);
assert.deepEqual(state.folders, [a, b]);
const unpinned = mergePreference(state, { ...a, status: "offline", pinned: null }, { type: "unpin", id: a.id });
assert.deepEqual(orderedPins(unpinned), [b]);
assert.deepEqual(unpinned.folders[0], { ...a, pinned: null });
const fresh = { ...a, id: "c", pinned: null, tint: null, icon: null, iconColor: null };
assert.deepEqual(mergePreference(state, fresh, { type: "remember" }).folders, [fresh, b]);
assert.deepEqual(orderedPins(null), []);

const luminance = (hex: string) => [1, 3, 5].map((p) => parseInt(hex.slice(p, p+2), 16) / 255)
  .map((c) => c <= .04045 ? c / 12.92 : ((c + .055) / 1.055) ** 2.4)
  .reduce((sum, v, i) => sum + [0.2126, 0.7152, 0.0722][i] * v, .05);
for (const bg of ["#000000", "#ffffff", "#f7f5f0", "#131210", "#766862"]) {
  for (const color of [bg, "#ff0000", "#ffffee", "#111122", "#00ffee"]) {
    const { backgroundColor, iconColor } = folderColors({ ...a, iconColor: color, tint: color }, bg);
    assert.ok(iconColor && backgroundColor);
    const ratio = luminance(iconColor) / luminance(backgroundColor);
    assert.ok(Math.max(ratio, 1 / ratio) >= 3);
  }
}
assert.equal(folderColors({ ...a, iconColor: "url(x)" }, "#ffffff").iconColor, undefined);
assert.equal(folderColors(a, "#131210").iconColor, a.iconColor);
for (const [short, full] of [["#000", "#000000"], ["#fff", "#ffffff"], ["#3aC", "#33aaCC"]]) {
  assert.deepEqual(folderColors(a, short), folderColors(a, full));
}
console.log("Folder colors, pin ordering, stale identities and unpin passed");
