import assert from "node:assert/strict";
import type { ImportReview } from "../api";
import { suggestPack } from "./packImport.ts";
import { credits, renderCredits } from "./credits.ts";

const review: ImportReview = {
  archive: "Forest_Set_v2.1.ZIP", revision: "a", folder: "", incomplete: false,
  items: [
    { ordinal: 0, name: "tree.png", id: 81, image: true },
    { ordinal: 1, name: "Forest/cover.png", id: 92, image: true },
    { ordinal: 3, name: "LICENSE", id: 17, image: false },
  ],
  documents: [
    { ordinal: 2, name: "README.md", license: false, text: "Author: Pine\r\nSource URL: https://example.org/pack\nPurchase: 12345" },
    { ordinal: 3, name: "LICENSE", license: true, text: "Licence: Custom\nAttribution: Studio Pine" },
  ],
};
const { choice } = suggestPack(review);
assert.deepEqual(choice, {
  details: { title: "Forest Set", creator: "Pine", version: "2.1", sourceUrl: "https://example.org/pack", coverId: 92 },
  ids: [81, 92, 17], license: "Custom", attribution: "Studio Pine", documentId: 17, purchase: "",
});
const noDocs = suggestPack({ ...review, archive: "Forest.zip", documents: [] }).choice;
assert.equal(noDocs.details.title, "Forest");
assert.equal(noDocs.documentId, null);
assert.equal(noDocs.license, "");
const other = { ordinal: 4, name: "COPYING", license: true, text: null };
for (const extra of [other, { ...other, license: false, text: "License: Different" }]) {
  const result = suggestPack({ ...review, documents: [...review.documents, extra] });
  assert(result.conflict);
  assert.equal(result.choice.license, "");
  assert.equal(result.choice.attribution, "");
  assert.equal(result.choice.documentId, null);
}
assert.equal(suggestPack({ ...review, incomplete: true }).choice.license, "");
assert.equal(suggestPack({ ...review, items: review.items.slice(0, 2) }).choice.documentId, null);
for (const source of ["file:///private", "https://a:b@example.org", "https://example.org/?token=123", "https://example.org/#secret", "bad url"]) {
  const result = suggestPack({ ...review, documents: [{ ...other, text: "Source: " + source }] });
  assert.equal(result.choice.details.sourceUrl, "");
}
const pack = { ...choice.details, id: 1, rootId: 1, folder: "", assetIds: choice.ids, purchase: "private-order" };
const record = { packId: 1, assetId: null, tags: "", reviewed: true, license: choice.license, attribution: choice.attribution,
  documentId: null, documentStamp: null, documentSize: null, stale: false };
const report = credits([{ id: 81, relPath: "tree.png" }], [pack], [record]);
const labels = { credits: "Credits", unresolved: "Unresolved", missingLicense: "Unknown", checkDocument: "Missing", conflict: "Conflict", needsReview: "Review" };
for (const md of [true, false]) {
  const output = renderCredits(report, md, labels);
  assert.match(output, /Studio Pine/);
  assert.doesNotMatch(output, /private-order|12345/);
}
