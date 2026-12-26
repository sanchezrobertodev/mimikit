import assert from "node:assert/strict";
import { upgradeBaseline, verifyInstaller } from "./upgrade-baselines.mjs";

const staged = upgradeBaseline("1.0.2");
assert.deepEqual(upgradeBaseline("1.0.1", "release/1.0.2"), staged);
assert.deepEqual([staged.version, staged.schema, staged.targetSchema], ["1.0.1", 10, 10]);
const legacy = upgradeBaseline("1.0.2", "release/1.0.2", true);
assert.deepEqual(legacy, upgradeBaseline("1.0.1"));
assert.deepEqual([legacy.version, legacy.schema, legacy.targetSchema], ["1.0.0", 9, 10]);
assert.throws(() => upgradeBaseline("1.0.2", "release/1.0.3"), /No reviewed/);
assert.throws(() => upgradeBaseline("1.0.3"), /No reviewed/);
assert.throws(() => upgradeBaseline("1.0.0", "release/1.0.2"), /Unexpected build/);
for (const pin of [legacy, staged]) {
  assert.match(pin.sha256, /^[0-9a-f]{64}$/);
  assert.throws(() => verifyInstaller(Buffer.from("corrupt"), pin), /SHA-256 mismatch/);
}
