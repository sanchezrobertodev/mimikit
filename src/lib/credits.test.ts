import assert from "node:assert/strict";
import { credits, inheritedTags, licenseIndex, renderCredits } from "./credits.ts";

const pack = { id: 1, title: "Forest", creator: "Pine", sourceUrl: "https://example.org", version: "1", coverId: null, rootId: 1, folder: "Forest", assetIds: [1, 2, 3] };
const other = { ...pack, id: 2, assetIds: [2] };
const record = { packId: 1, assetId: null, tags: "tree, bg", reviewed: true, license: "Custom", attribution: "Studio <Pine>", documentId: 5, documentStamp: 7, documentSize: 4, stale: false };
const conflict = { ...record, packId: 2, license: "Other", tags: "bg, scene" };
const override = { ...record, packId: null, assetId: 2, license: "Specific" };
const items = [1,2,3,4].map((id) => ({ id, relPath: "Moved/" + id + ".png" }));
const packs = [pack,other];
assert.deepEqual(inheritedTags(2,licenseIndex(packs,[record,conflict])),["tree","bg","scene"]);
const result = credits(items, packs, [record,conflict]);
assert.equal(result.groups.length,1);
assert.deepEqual(result.groups[0].files,["1.png","3.png"]);
assert.deepEqual(credits(items.map((a) => ({ ...a, relPath: a.relPath.replace("Moved/", "Original/") })), packs, [record,conflict]), result);
assert.deepEqual(result.issues.map((i)=>i.issue),["conflict","missingLicense"]);
const labels = { credits: "Credits", unresolved: "Unresolved", missingLicense: "Unknown", checkDocument: "Missing", conflict: "Conflict", needsReview: "Review" };
const md = renderCredits(result,true,labels);
assert.ok(md.includes("## Unresolved") && !md.includes("<Pine>"));
assert.equal(renderCredits(result,false,labels).split("Studio <Pine>").length,2);
assert.equal(credits(items,packs,[record,conflict,override]).groups[1].credit.license,"Specific");
for (const change of [{stale:true},{reviewed:false},{license:"unknown"},{license:""}]) {
  const r = credits([items[1]],packs,[record,conflict,{...override,...change}]);
  assert.equal(r.groups.length,0);
  assert.equal(r.issues.length,1);
}
console.log("credits: group, conflicts, tags, overrides, review and documents passed");
