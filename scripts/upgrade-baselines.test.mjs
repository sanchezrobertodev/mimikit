import assert from "node:assert/strict";
import { upgradeBaseline, verifyInstaller } from "./upgrade-baselines.mjs";

const staged = upgradeBaseline("1.0.2");
assert.deepEqual(upgradeBaseline("1.0.1", "release/1.0.2"), staged);
assert.deepEqual([staged.version, staged.schema, staged.targetSchema], ["1.0.1", 10, 10]);
const legacy = upgradeBaseline("1.0.2", "release/1.0.2", true);
assert.deepEqual(legacy, upgradeBaseline("1.0.1"));
assert.deepEqual([legacy.version, legacy.schema, legacy.targetSchema], ["1.0.0", 9, 10]);
const next = upgradeBaseline("1.0.3");
assert.deepEqual(upgradeBaseline("1.0.2", "release/1.0.3"), next);
assert.deepEqual([next.version, next.schema, next.targetSchema], ["1.0.2", 10, 10]);
assert.deepEqual(upgradeBaseline("1.0.3", "release/1.0.3", true), legacy);
assert.deepEqual(upgradeBaseline("1.0.3", "release/1.0.3", false, true), staged);
assert.deepEqual(upgradeBaseline("1.0.2", "release/1.0.3", false, true), staged);
assert.throws(() => upgradeBaseline("1.0.3", "release/1.0.3", true, true), /without legacy/);
assert.throws(() => upgradeBaseline("1.0.2", "release/1.0.2", false, true), /reviewed direct/);
const archive = upgradeBaseline("1.1.0");
assert.deepEqual([archive.version, archive.schema, archive.targetSchema], ["1.0.3", 10, 11]);
for (const version of ["1.0.3", "1.1.0"]) {
  assert.deepEqual(upgradeBaseline(version, "release/1.1.0"), archive);
  assert.deepEqual(upgradeBaseline(version, "release/1.1.0", false, true), { ...next, targetSchema: 11 });
  assert.deepEqual(upgradeBaseline(version, "release/1.1.0", true), { ...legacy, targetSchema: 11 });
  assert.throws(() => upgradeBaseline(version, "release/1.1.0", true, true), /without legacy/);
}
assert.throws(() => upgradeBaseline("1.0.2", "release/1.1.0"), /Unexpected build/);
assert.throws(() => upgradeBaseline("1.0.3", "release/1.0.4"), /No reviewed/);
assert.throws(() => upgradeBaseline("1.0.4"), /No reviewed/);
assert.throws(() => upgradeBaseline("1.0.0", "release/1.0.2"), /Unexpected build/);
const library = upgradeBaseline("1.2.0");
assert.deepEqual([library.version, library.schema, library.targetSchema], ["1.1.0", 11, 12]);
for (const version of ["1.1.0", "1.2.0"]) {
  assert.deepEqual(upgradeBaseline(version, "release/1.2.0"), library);
  assert.deepEqual(upgradeBaseline(version, "release/1.2.0", false, true), { ...archive, targetSchema: 12 });
  assert.deepEqual(upgradeBaseline(version, "release/1.2.0", true), { ...legacy, targetSchema: 12 });
  assert.throws(() => upgradeBaseline(version, "release/1.2.0", true, true), /without legacy/);
}
assert.throws(() => upgradeBaseline("1.0.3", "release/1.2.0"), /Unexpected build/);
const html = upgradeBaseline("1.2.1");
assert.deepEqual([html.version, html.schema, html.targetSchema], ["1.2.0", 12, 12]);
for (const version of ["1.2.0", "1.2.1"]) {
  assert.deepEqual(upgradeBaseline(version, "release/1.2.1"), html);
  assert.deepEqual(upgradeBaseline(version, "release/1.2.1", false, true), library);
  assert.deepEqual(upgradeBaseline(version, "release/1.2.1", true), { ...legacy, targetSchema: 12 });
  assert.throws(() => upgradeBaseline(version, "release/1.2.1", true, true), /without legacy/);
}
assert.throws(() => upgradeBaseline("1.1.0", "release/1.2.1"), /Unexpected build/);
const tray = upgradeBaseline("1.2.2");
assert.deepEqual([tray.version, tray.schema, tray.targetSchema], ["1.2.1", 12, 12]);
for (const version of ["1.2.1", "1.2.2"]) {
  assert.deepEqual(upgradeBaseline(version, "release/1.2.2"), tray);
  assert.deepEqual(upgradeBaseline(version, "release/1.2.2", false, true), html);
  assert.deepEqual(upgradeBaseline(version, "release/1.2.2", true), { ...legacy, targetSchema: 12 });
  assert.throws(() => upgradeBaseline(version, "release/1.2.2", true, true), /without legacy/);
}
assert.throws(() => upgradeBaseline("1.2.0", "release/1.2.2"), /Unexpected build/);
assert.throws(() => upgradeBaseline("1.2.2", "release/1.2.3"), /No reviewed/);
for (const pin of [legacy, staged, next, archive, library, html, tray]) {
  assert.match(pin.sha256, /^[0-9a-f]{64}$/);
  assert.throws(() => verifyInstaller(Buffer.from("corrupt"), pin), /SHA-256 mismatch/);
}
