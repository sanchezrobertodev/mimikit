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
]);

export function upgradeBaseline(version, branch = "", legacy = false, direct101 = false) {
  // Before staging, the app still reports the previous version.
  const target = branch.startsWith("release/") ? branch.slice(8) : version;
  const entry = releases.get(target);
  assert.ok(entry, "No reviewed upgrade baseline for " + target);
  assert.ok([target, entry.version].includes(version), "Unexpected build version for " + target);
  if (direct101) {
    assert.ok(!legacy && target === "1.0.3", "Direct 1.0.1 upgrade requires a 1.0.3 target without legacy mode");
  }
  const from = legacy ? releases.get("1.0.1") : direct101 ? releases.get("1.0.2") : entry;
  return { ...from, targetSchema: entry.targetSchema };
}

export function verifyInstaller(bytes, baseline) {
  assert.equal(createHash("sha256").update(bytes).digest("hex"), baseline.sha256,
    "Published installer SHA-256 mismatch");
}
