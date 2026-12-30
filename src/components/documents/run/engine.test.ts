import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { startEngine, Unsupported } from "./engine.ts";
import { filterOutput, type Picture } from "./output.ts";

const library = readFileSync(new URL(import.meta.resolve("linkedom/worker")), "utf8");
const guest = readFileSync(new URL("./guest.js", import.meta.url), "utf8");
const size = { width: 1024, height: 600, events: [] };
const create = (markup: string) => startEngine(markup, library, guest, size);
const inline = await create('<button onclick="this.textContent = innerWidth">Width</button>' +
  '<button id="count">0</button><p>Loading</p><canvas width="32" height="16"></canvas>' +
  '<script>const target = document.getElementById("count");' +
  'target.addEventListener("click", () => { target.textContent = String(+target.textContent + 1) });' +
  'document.querySelector("canvas").getContext("2d").fillRect(0,0,8,8);' +
  'requestAnimationFrame(() => {document.querySelector("p").textContent="Ready"});' +
  'for (const name of ["__TAURI_INTERNALS__","__TAURI__","fetch","XMLHttpRequest","WebSocket","localStorage","indexedDB","Worker","postMessage","parent","opener","location","process","require"])' +
  ' if (name in globalThis || name in window) throw Error("host");</script>');
const initial = inline(size);
const [width, count, label, canvas] = initial.body.children as Picture[];
assert.deepEqual(initial.drawing, [[canvas.id, "fillRect", 0, 0, 8, 8]]);
assert.equal(label.children[0], "Ready");
assert.equal(width.attrs.onclick, undefined);
const click = (id: number) => ({ id, type: "click" });
const changed = inline({ ...size, width: 390, events: [click(width.id), click(count.id)] });
assert.equal((changed.body.children[0] as Picture).children[0], "390");
assert.equal((changed.body.children[1] as Picture).children[0], "1");
assert.equal(changed.delay, null);
const form = await create('<input id="toggle" type="checkbox" checked><input type="range" value="5">' +
  '<output></output><svg><title>Chart</title><circle r="12"></circle></svg><script>' +
  'const [toggle, slider] = document.querySelectorAll("input");' +
  'function step(){document.querySelector("output").textContent = toggle.checked ? slider.value : "off"}' +
  'toggle.onclick = slider.oninput = step; step();</script>');
const [toggle, slider, result, svg] = form(size).body.children as Picture[];
assert.equal(result.children[0], "5");
assert.equal((svg.children[0] as Picture).tag, "circle");
const set = form({ ...size, events: [{ id: slider.id, type: "input", value: "7" }] });
assert.equal((set.body.children[2] as Picture).children[0], "7");
const off = form({ ...size, events: [{ ...click(toggle.id), checked: false }] });
assert.equal((off.body.children[2] as Picture).children[0], "off");
assert.equal((off.body.children[0] as Picture).attrs.checked, undefined);
await assert.rejects(create('<script src="bundle.js"></script>'), Unsupported);
await assert.rejects(create('<script type="module">import "pkg"</script>'), Unsupported);
await assert.rejects(create("bad\uFFFDtext"));
await assert.rejects(create("x".repeat(1048577)));

const busy = await create('<script>while(true){}</script>');
assert.throws(() => busy(size), /script/);
const tree = (children: unknown[]) => filterOutput({ body: [1, "body", [], children], delay: null, drawing: [] });
const output = tree([
  [2, "script", [], ["bad()"]], [3, "input", [["type", "file"]], []], [4, "iframe", [], []],
  [5, "a", [["href", "file:///test"], ["onclick", "bad()"]], ["link"]],
  [6, "style", [], ['@import "linked.css"; p {background:url(https://example.invalid)}']],
  [7, "img", [["src", "https://example.invalid"]], []],
]);
assert.equal(output.body.children.length, 3);
assert.doesNotMatch(JSON.stringify(output), /file:|https:|linked.css|bad\(\)|iframe|onclick/);
assert.throws(() => tree([[2, "canvas", [["width", "9000"]], []]]), /canvas/);
assert.throws(() => tree(Array.from({ length: 5 }, (_, i) => [i + 2, "canvas", [], []])), /canvas/);
assert.throws(() => tree([[1, "span", [], []]]), /node/);
console.log("Interactive HTML, local events, canvas, isolation, limits and interruption passed");
