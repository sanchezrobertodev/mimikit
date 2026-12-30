import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { requestGlbThumbnail } from "./modelThumb.ts";
import { glbRoute, MAX_GLB_BYTES } from "./modelThumbPolicy.ts";

// A compressed, multi-million triangle mesh still fits a thumbnail job.
const packed = { byteLength: 60_000_000, extensions: { EXT_meshopt_compression: { count: 15_000_000, byteStride: 4 } } };
assert.equal(glbRoute({
  buffers: [{}], bufferViews: [packed], images: [{}],
  accessors: [{ type: "VEC3", count: 2_500_000 }, { type: "SCALAR", count: 15_000_000 }],
}), "worker");
// These need the original dependency tracker or a specialized decoder.
assert.equal(glbRoute({ images: [{ uri: "paint.png" }] }), "fallback");
assert.equal(glbRoute({ buffers: [{ uri: "mesh.bin" }] }), "fallback");
for (const name of ["KHR_draco_mesh_compression", "KHR_texture_basisu"]) {
  assert.equal(glbRoute({ extensionsUsed: [name] }), "fallback");
}
assert.equal(glbRoute({ bufferViews: [{ ...packed, byteLength: 128 }] }), "skip");
assert.equal(glbRoute({ bufferViews: [packed, packed, packed, packed] }), "skip");
assert.equal(glbRoute({ accessors: [{ type: "MAT4", count: 4_000_000 }] }), "skip");
assert.equal(glbRoute({ accessors: [{ type: "SCALAR", count: -1 }] }), "skip");
assert.equal(glbRoute({ images: Array(65).fill({}) }), "skip");

// This file runs in its own Node process. The native walkthrough covers real WebGL.
const workers: TestWorker[] = [];
class TestWorker {
  onmessage: ((event: { data: unknown }) => void) | null = null;
  closed = false;
  constructor() { workers.push(this); }
  postMessage(data: ArrayBuffer, transfer: ArrayBuffer[]) {
    assert.equal(transfer[0], data, "transfer the buffer without copying it");
  }
  terminate() { this.closed = true; }
}
const request = (controller = new AbortController(), size = 4) => requestGlbThumbnail("test.glb", size, controller.signal);
const original = globalThis.fetch;
let reads = 0;
globalThis.fetch = async () => { reads++; return new Response(new Uint8Array(4)); };
assert.equal(await request(), undefined, "unsupported webview should use the regular renderer");
Object.assign(globalThis, { Worker: TestWorker, OffscreenCanvas: class {} });
assert.equal(await request(undefined, MAX_GLB_BYTES + 1), null);
assert.equal(reads, 0);
assert.equal(await request(undefined, 8), null, "file size changed on disk");
assert.equal(workers.length, 0);
const active = new AbortController();
const pending = request(active);
await setImmediate();
active.abort();
assert.equal(await pending, null);
assert.equal(workers[0].closed, true);
assert.equal(workers[0].onmessage, null);
const next = request();
await setImmediate();
const png = new Uint8Array([1, 2, 3]);
workers[1].onmessage!({ data: png });
assert.equal(await next, png);
const linked = request();
await setImmediate();
assert.equal(workers.length, 2, "reuse the live worker");
workers[1].onmessage!({ data: "fallback" });
assert.equal(await linked, undefined);
const failed = request();
await setImmediate();
workers[1].onmessage!({ data: null });
assert.equal(await failed, null, "a failed render should not repeat on the UI thread");
assert.equal(workers[1].closed, true);
const reading = new AbortController();
globalThis.fetch = (_, init) => new Promise((_, reject) => {
  init!.signal!.addEventListener("abort", () => reject(new Error("cancelled")));
});
const stopped = request(reading);
reading.abort();
assert.equal(await stopped, null);
assert.equal(workers.length, 2, "a cancelled read should not launch a worker");
globalThis.fetch = original;
console.log("GLB thumbnail routing, budgets, cancellation, fallback and worker reuse passed");
