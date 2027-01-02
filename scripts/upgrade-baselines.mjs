import assert from "node:assert/strict";
import { createHash } from "node:crypto";

// Review the published installer and both schema versions before adding a target.
const releases = new Map([
  ["1.0.1", {
    version: "1.0.0", schema: 9, targetSchema: 10,
    sha256: "4672b9cc2a5b62c83c29b7f1ba7c53b6e1be66145d77c110c04770ccee562c2f",
  }],
  ["1.0.2", {
    version: "1.0.1", schema: 10, targetSchema: 10,
    sha256: "4fcb6c20583251a237a8766019a92c0727a564eb52cf1b6da17125bb1f821160",
  }],
  ["1.0.3", {
    version: "1.0.2", schema: 10, targetSchema: 10,
    sha256: "00527c30b81a9970edf3d977a6c70aa649cf3828b0686ae8e45eae5d08078d9b",
  }],
  ["1.1.0", {
    version: "1.0.3", schema: 10, targetSchema: 11,
    sha256: "9c24927a032877ee0447fdb5d3ec8507fad84dd686b5c8e22265fef4f4ac14fb",
  }],
  ["1.2.0", {
    version: "1.1.0", schema: 11, targetSchema: 12,
    sha256: "98375e40471908229b7978df986b0f77a79a56047c358e3fe10a07a5db4c46e6",
  }],
  ["1.2.1", {
    version: "1.2.0", schema: 12, targetSchema: 12,
    sha256: "c11fc862ba06826a08e3413ea22ac4d71a917e05d0291a221c6291ae68482047",
  }],
  ["1.2.2", {
    version: "1.2.1", schema: 12, targetSchema: 12,
    sha256: "10940b67cf713978681e1c53a0197ae5d2db23dbb23a600e0d485470917547d2",
  }],
]);

export function upgradeBaseline(version, branch = "", legacy = false, direct = false) {
  // Before staging, the app still reports the previous version.
  const target = branch.startsWith("release/") ? branch.slice(8) : version;
  const entry = releases.get(target);
  assert.ok(entry, "No reviewed upgrade baseline for " + target);
  assert.ok([target, entry.version].includes(version), "Unexpected build version for " + target);
  // The second profile skips one release, using the preceding target's reviewed pin.
  if (direct) {
    assert.ok(!legacy && ["1.0.3", "1.1.0", "1.2.0", "1.2.1", "1.2.2"].includes(target), "Expected a reviewed direct upgrade without legacy mode");
  }
  const from = legacy ? releases.get("1.0.1") : direct ? releases.get(entry.version) : entry;
  assert.ok(from, "Missing installer pin for " + target);
  return { ...from, targetSchema: entry.targetSchema };
}

export function verifyInstaller(bytes, baseline) {
  assert.equal(createHash("sha256").update(bytes).digest("hex"), baseline.sha256,
    "Published installer SHA-256 mismatch");
}
