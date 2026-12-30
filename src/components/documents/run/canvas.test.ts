import assert from "node:assert/strict";
import variant from "@jitl/quickjs-singlefile-browser-release-sync";
import { newQuickJSWASMModuleFromVariant } from "quickjs-emscripten-core";
import { canvasShim, paintCanvas } from "./canvas.ts";

const engine = await newQuickJSWASMModuleFromVariant(variant);
const opacity = engine.evalCode(`
  class Canvas { setAttribute() {} }
  globalThis.document = { createElement: () => new Canvas() };
  globalThis.__artifactRuntime = { nodeId: () => 1 };
  ${canvasShim}
  const { takeDrawing } = globalThis.__artifactRuntime;
  const ctx = document.createElement("canvas").getContext("2d");
  const frames = [];
  for (let i = 0; i < 3; i++) {
    ctx.save();
    ctx.globalAlpha *= 0.5;
    ctx.fillRect(0, 0, 10, 10);
    ctx.restore();
    frames.push(takeDrawing().find(([, op]) => op === "globalAlpha")[2]);
  }
  ctx.fillStyle = "red";
  ctx.save();
  ctx.fillStyle = "blue";
  ctx.save();
  ctx.fillStyle = "green";
  takeDrawing();
  ctx.restore();
  if (ctx.fillStyle !== "blue") throw Error("nested restore");
  ctx.restore();
  ctx.restore();
  if (ctx.fillStyle !== "red") throw Error("empty restore");
  for (let i = 0; i < 32; i++) ctx.save();
  let limited = false;
  try { ctx.save(); } catch (error) { limited = error.message === "canvas stack"; }
  if (!limited) throw Error("unbounded guest stack");
  ctx.canvas.width = 16;
  ctx.restore();
  if (ctx.fillStyle !== "#000000") throw Error("resize retained saved state");
  frames;
`);
assert.deepEqual(opacity, [0.5, 0.5, 0.5]);

const batch = engine.evalCode(`
  class Canvas { getAttribute(key) { return key === 'width' ? '256' : null; } }
  globalThis.document = { createElement: () => new Canvas() };
  globalThis.__artifactRuntime = { nodeId: node => node === canvas ? 1 : 0 };
  ${canvasShim}
  const { takeDrawing } = globalThis.__artifactRuntime;
  const canvas = document.createElement("canvas"), ctx = canvas.getContext("2d");
  if (canvas.getContext("webgl") || ctx !== canvas.getContext("2d")) throw Error("context");
  ctx.fillStyle = "#24c";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.beginPath();
  ctx.arc(5, 5, 3, 0, Math.PI, true);
  ctx.fill();
  const batch = takeDrawing();
  if (takeDrawing().length) throw Error("drain");
  batch;
`);
const calls: unknown[] = [];
const ctx = {
  fillStyle: "",
  fillRect(...args: number[]) { calls.push(args); },
  beginPath() {}, arc(...args: unknown[]) { calls.push(args); }, fill() {}, save() {},
};
const canvas = { localName: "canvas", namespaceURI: "http://www.w3.org/1999/xhtml", width: 256, height: 150, getContext: () => ctx };
const nodes = new Map([[1, canvas as unknown as Element]]);
paintCanvas(batch, nodes);
assert.equal(ctx.fillStyle, "#24c");
assert.deepEqual(calls, [[0, 0, 256, 150], [5, 5, 3, 0, Math.PI, true]]);

for (const op of [
  ["constructor"], ["drawImage", "source"], ["fillStyle", "url(file.png)"],
  ["fillRect", 0, NaN, 10, 10], ["lineWidth", 1e7], ["arc", 0, 0, -1, 0, 1],
]) assert.throws(() => paintCanvas([[1, ...op]], nodes), /canvas/);
assert.throws(() => paintCanvas(Array(513).fill([1, "fill"]), nodes), /limit/);
paintCanvas(Array(32).fill([1, "save"]), nodes);
assert.throws(() => paintCanvas([[1, "save"]], nodes), /stack/);
canvas.width = 4096;
assert.throws(() => paintCanvas(batch, nodes), /limit/);
console.log("Guest canvas recording, replay and limits passed");
