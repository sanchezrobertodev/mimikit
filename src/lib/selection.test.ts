import assert from "node:assert/strict";
import { cardTargets, resolveSelection } from "./selection.ts";
import type { Asset } from "../types";

const all = Array.from({ length: 11 }, (_, id) => ({ id }) as Asset);
const visible = [all[4], all[0], all[7]];
const selected = new Set(all.slice(0, 10).map((a) => a.id));
const result = resolveSelection(visible, selected, 6);
assert.equal(result.hidden, 7);
assert.deepEqual(result.targets, visible);
assert.equal(result.active, undefined);
assert.deepEqual(cardTargets(visible, selected, all[4]), visible);
assert.deepEqual(cardTargets(all, selected, all[10]), [all[10]]);
assert.deepEqual(resolveSelection(visible, new Set([5]), 4).targets, []);
assert.deepEqual(resolveSelection(visible, new Set(), 5).targets, []);
assert.deepEqual(resolveSelection(visible, new Set(), 4).targets, [all[4]]);
assert.deepEqual(resolveSelection([], selected, null).items, []);
assert.equal(selected.size, 10);
console.log("selection: hidden targets, focus and card actions passed");
