import assert from "node:assert/strict";
import { localPath, anchorOf, isHtml } from "./paths.ts";
import { parseMarkdown } from "./parseMarkdown.ts";
import { parseData, readRows } from "./parseData.ts";
import { tableRows, treeRows } from "./dataView.ts";
import { parseCode, visibleLines } from "./parseCode.ts";
import { parseHtml, type ImageRequests } from "./parseHtml.ts";
import { pageScale } from "./pdfBounds.ts";
import { previewImport, previewRecovery } from "../../lib/previewRecovery.ts";
import { openPreviewReference } from "../../lib/previewNavigation.ts";
import { noFilters, visibleAssets, type Scope } from "../../lib/filter.ts";
import { resolveSelection } from "../../lib/selection.ts";
import type { Asset } from "../../types";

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

const sampleCode = parseCode('function item() {\n  /* ignored }\n  */ return "}";\n}', "js");
assert.equal(sampleCode[0].end, 3);
assert.deepEqual(visibleLines(sampleCode, new Set([0]), ""), [0]);
assert.deepEqual(visibleLines(sampleCode, new Set([0]), "return"), [2]);
assert.equal(parseCode("def f():\n    if x:\n        return 1\npass", "py")[0].end, 2);
assert.equal(parseCode("public void Test() {\n}", "cs")[0].end, 1);
for (const ext of ["js", "mjs", "cjs", "jsx", "ts", "tsx"]) {
  const template = parseCode([
    "function f() {", "  const s = \x60hello", "  } literal", "  escaped \\\x60 }",
    "  end\x60; return s;", "}",
  ].join("\n"), ext);
  assert.equal(template[0].end, 5);
  assert.deepEqual(visibleLines(template, new Set([0]), ""), [0]);
  for (const line of template.slice(2, 4)) assert.deepEqual(line.spans, [[0, line.raw.length, "string"]]);
  assert.deepEqual(template[4].spans, [[0, 6, "string"], [8, 14, "keyword"]]);
}
assert.equal(parseCode("uniform vec4 tint;", "glsl")[0].spans[0][2], "keyword");
assert.throws(() => parseCode("x".repeat(8193), "ts"));
assert.throws(() => parseCode("\n".repeat(20001), "py"));
console.log("Source highlighting, fold boundaries and line caps passed");

const markup = [
  '<!-- <img', 'src=x> --><my-card data-id=42', ' title="a >', 'b" hidden>',
  '<script>const s = "<em>";</script>', '🌲 &amp; </my-card>',
];
for (const ext of ["html", "htm"]) {
  assert(isHtml(ext));
  const lines = parseCode(markup.join("\r\n"), ext);
  assert.deepEqual(lines.map((line) => line.raw), markup);
  assert.deepEqual(lines.map(({ raw, spans }) => spans.map(([a, b, style]) => [raw.slice(a, b), style])), [
    [['<!-- <img', "comment"]],
    [['src=x> -->', "comment"], ["<my-card", "keyword"], ["data-id", "name"], ["42", "string"]],
    [["title", "name"], ['"a >', "string"]],
    [['b"', "string"], ["hidden", "name"]],
    [["<script", "keyword"], ["</script", "keyword"]],
    [["</my-card", "keyword"]],
  ]);
  assert.deepEqual(visibleLines(lines, new Set(), "<em>"), [4]);
}
assert(!isHtml("xhtml"));
assert.throws(() => parseCode("<".repeat(8193), "html"), /limit/);
assert.throws(() => parseCode(("<a>".repeat(2001) + "\n").repeat(30), "htm"), /limit/);
console.log("HTML source, multiline spans and limits passed");

const artifact = [
  '<!doctype html><html style="color:tomato"><head style="color:lime"><title>Alignment</title>',
  '<meta http-equiv="refresh" content="0;url=https://example.invalid">',
  '<style>@import "https://example.invalid";body{color:#eeffdd;background:#142f29}</style>',
  '<body onload="run()"><h1>Forest &amp; fern</h1><a href="https://example.invalid">Walk</a>',
  '<svg viewBox="0 0 10 10"><circle cx="5" cy="5" r="2" fill="url(#pine)"/><script>run()</script></svg>',
  '<iframe srcdoc="run()"></iframe><img src="https://example.invalid" onerror="run()">',
  '<img src="file:///sample.png"><img src="asset://localhost/sample.png"><link rel="stylesheet" href="theme.css">',
  '<form action="/submit"><input name="field"></form><div style="background:url(https://example.invalid)">Notes</div>',
].join("");
const page = parseHtml(artifact, "page");
const thumbnail = parseHtml(artifact, "image");
assert(page && thumbnail);
assert.match(page, /^<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="default-src 'none';/);
assert.match(page, /<body tabindex="0">/);
assert.match(parseHtml('<button onclick="run()">Draw</button>', "page")!, /<button tabindex="-1">Draw<\/button>/);
assert(thumbnail.startsWith("data:image/svg+xml;charset=utf-8,"));
for (const view of [page, decodeURIComponent(thumbnail.split(",", 2)[1])]) {
  assert.match(view, /Forest &amp; fern/);
  assert.match(view, /background:#142f29/);
  assert.match(view, /fill="url\(#pine\)"/);
  assert.doesNotMatch(view, /example\.invalid|file:|asset:|theme\.css|run\(\)|<script|<iframe|<form|<input|onload=|onerror=|refresh|@import/i);
}
assert(parseHtml('<style>.box{background:red;height:40px}</style><div class="box"></div>', "page"));
assert(parseHtml('<div style="height:20px;background:teal"></div>', "image"));
assert.equal(parseHtml("<p hidden>Loading...</p><div id='app'></div><script>draw()</script>", "page"), null);
assert.equal(parseHtml("<p>lost\uFFFD</p>", "page"), null);
assert.equal(parseHtml("x".repeat(1048577), "image"), null);
assert.throws(() => parseHtml("<div>".repeat(65) + "nested", "page"), /depth/);
assert.throws(() => parseHtml("<br>".repeat(12001), "image"), /nodes/);
console.log("Static HTML reconstruction, CSS and SVG, inactive resources and limits passed");

const sheet = '<base href="file:///Library/review%20images/"><base href="https://ignored.invalid">' +
  '<img src="north.png"><img src="../out/south.jpg"><img src="north.png">' +
  '<img src="https://example.invalid/a"><img src="//server/share/file.png"><img src="asset://other">' +
  '<script>draw("unlisted.png")</script><div hidden><img src="hidden.png"></div>';
const png = "data:image/png;base64,Aw==";
for (const target of ["page", "image"] as const) {
  const request: ImageRequests = { base: null, refs: [], missing: false };
  assert.equal(parseHtml(sheet, target, request), null);
  assert.equal(request.base, "file:///Library/review%20images/");
  assert.deepEqual(request.refs, ["north.png", "../out/south.jpg"]);
  assert(request.missing);
  const images = new Map([["north.png", png], ["../out/south.jpg", "file:///outside.jpg"]]);
  const result = decodeURIComponent(parseHtml(sheet, target, request, images)!);
  assert.equal(result.split(png).length, 3);
  assert.doesNotMatch(result, /<base|file:|asset:|https:|server|\.png|\.jpg|<script/);
  const many: ImageRequests = { base: null, refs: [], missing: false };
  parseHtml(Array.from({ length: 30 }, (_, i) => '<img src="' + i + '.png">').join(""), target, many);
  assert.equal(many.refs.length, target === "page" ? 24 : 6);
  assert(many.missing);
}
const bounded: ImageRequests = { base: null, refs: [], missing: false };
const large = "data:image/png;base64," + "a".repeat(300000);
const repeated = parseHtml('<img src="big">'.repeat(100), "image", bounded, new Map([["big", large]]));
assert(repeated && repeated.length < 524288 && bounded.missing);
console.log("Local HTML image discovery, deduplication, reconstruction and expansion limits passed");

for (const thumb of [true, false]) {
  const scale = pageScale(9000, 24000, 6000, 3, thumb);
  assert(9000 * 24000 * scale ** 2 <= (thumb ? 100001 : 6000001));
  assert(24000 * scale <= (thumb ? 301 : 5000));
}
assert.throws(() => pageScale(0, 12, 10, 1, false));
assert.throws(() => pageScale(2, Infinity, 10, 1, false));
console.log("PDF canvas limits passed");
assert.equal(await previewImport(Promise.resolve("viewer")), "viewer");
await assert.rejects(previewImport(Promise.reject(new Error("chunk missing"))), (e) => previewRecovery(e) === "reload");
assert.equal(previewRecovery(new TypeError("Importing a module script failed.")), "reload");
assert.equal(previewRecovery(new Error("Missing texture")), "retry");
console.log("Recovery distinguishes cached import rejection from a retryable decoder error");

for (const full of [false, true]) {
  const target = { id: 6, rootId: 2, path: "/kit/Art/a.png", relPath: "Art/a.png", ext: "png", kind: "image", mtime: 7 } as Asset;
  const scope: Scope = {
    view: full ? "favorites" : "collections", folder: { rootId: 2, path: "Docs" }, subfolders: false, kinds: ["audio"],
    query: "notes", filters: { ...noFilters, exts: ["md"] }, collection: null, notes: {}, similar: [4],
  };
  let selected: number | null = null;
  let mode = "";
  const browser: Parameters<typeof openPreviewReference>[0] = {
    full, activeId: 4, assets: [target],
    go: (view, extra) => { Object.assign(scope, extra, { view, similar: null }); },
    setFilters: (filters) => { scope.filters = { ...scope.filters, ...filters }; },
    select: (id) => { selected = id; },
    setFull: (open) => { if (open) mode = "full"; },
    setPeek: (open) => { if (open) mode = "peek"; },
  };
  openPreviewReference(browser, 3, target);
  assert.throws(() => openPreviewReference(browser, 4, { ...target, mtime: 8 }));
  assert.equal(selected, null);
  assert.deepEqual(visibleAssets(browser.assets, scope, null), []);
  openPreviewReference(browser, 4, target);
  const order = visibleAssets(browser.assets, scope, null);
  assert.deepEqual(scope.folder, { rootId: 2, path: "Art" });
  assert.equal(resolveSelection(order, new Set([6]), selected).active, target);
  assert.equal(mode, full ? "full" : "peek");
}
console.log("Linked previews survive folder, search, collection and extension changes");
