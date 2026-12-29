import assert from "node:assert/strict";
import { localPath, anchorOf } from "./paths.ts";
import { parseMarkdown } from "./parseMarkdown.ts";

const doc = "Kit/docs/README.md";
assert.equal(localPath(doc, "../Sprites/%E8%8A%B1.png"), "Kit/Sprites/花.png");
assert.equal(localPath(doc, "./使用.md#read"), "Kit/docs/使用.md");
for (const link of ["https://remote/image.png", "//x", "/image.png", "file:///doc", "%2F%2Fbad", "C:%5Ctemp", "data:text/html", "javascript:run()", "../../../outside", "%2e%2e/../../file", "%", "a%00b", "a/%5C/b"]) {
  assert.equal(localPath(doc, link), null, link);
}
assert.equal(anchorOf("Included files 参照"), "included-files-参照");
const nodes = parseMarkdown("# Title\n\n| A | B |\n|---|---|\n|1|2|\n\n<script>alert(1)</script>\n\n- One\n- Two\n\n~~~ts\nx()\n~~~");
for (const type of ["heading", "table", "html", "list", "code"]) assert(nodes.some((node) => node.type === type));
assert.throws(() => parseMarkdown("x".repeat(262145)));
assert.throws(() => parseMarkdown("- a\n".repeat(9000)));
console.log("Markdown tokens and reference limits passed");
