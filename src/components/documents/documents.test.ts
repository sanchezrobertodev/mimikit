import assert from "node:assert/strict";
import { localPath, anchorOf } from "./paths.ts";
import { parseMarkdown } from "./parseMarkdown.ts";
import { parseData, readRows } from "./parseData.ts";
import { tableRows, treeRows } from "./dataView.ts";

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

const sample = readRows('price,name\r\n10,"oak, ""tall"""\r\n2,"été\nflower"\r\n3,=1+2\r\n', ",");
assert.deepEqual(sample, [["price", "name"], ["10", 'oak, "tall"'], ["2", "été\nflower"], ["3", "=1+2"]]);
assert.equal(tableRows(sample, "", { column: 0, ascending: true })[0][0], "2");
assert.equal(tableRows(sample, "flower")[0][1], "été\nflower");
assert.deepEqual(parseData("a\tb\n1\t2", "tsv"), { table: [["a", "b"], ["1", "2"]] });
assert.throws(() => readRows('"oops', ","));
assert.throws(() => readRows("a".repeat(65537), ","));
assert.throws(() => parseData("{", "json"));
assert.throws(() => parseData("[".repeat(44) + "]".repeat(44), "json"));
assert.throws(() => parseData("foo: !exec run", "yaml"));
assert.throws(() => parseData("foo: &a [1, 2]\ncopy: *a", "yaml"));
const data = parseData("meta:\n  author: Studio\n  revision: 2", "yaml");
assert("tree" in data);
assert.equal(treeRows(data.tree, new Set([1]), "").length, 1);
assert.equal(treeRows(data.tree, new Set([1]), "studio").length, 3);
assert.equal(treeRows(data.tree, new Set(), "not here").length, 0);
console.log("Structured data parsing, limits, search and sorting passed");
