import { MAX_GLB_BYTES } from "./modelThumbPolicy.ts";
import { startTiming } from "./timings.ts";

// The model scheduler admits one job at a time. Reuse the context during a
// scroll, but let the worker and its WebGL/WASM allocations go when idle.
let worker: Worker | undefined;
let idle: ReturnType<typeof setTimeout> | undefined;
let unsupported = false;

function release() {
  clearTimeout(idle);
  worker?.terminate();
  worker = undefined;
}

async function readGlb(url: string, size: number, signal: AbortSignal) {
  const read = new AbortController();
  const cancel = () => read.abort();
  const timeout = setTimeout(cancel, 30_000);
  signal.addEventListener("abort", cancel, { once: true });
  try {
    const response = await fetch(url, { signal: read.signal });
    const length = response.headers.get("content-length");
    if (!response.ok || (length !== null && Number(length) !== size)) {
      cancel();
      return null;
    }
    return await response.arrayBuffer();
  } catch {
    return null;
  } finally {
    signal.removeEventListener("abort", cancel);
    clearTimeout(timeout);
  }
}

/** undefined = use the existing loader. null = cancelled or failed, never retry heavy work on the UI thread. */
export async function requestGlbThumbnail(url: string, size: number, signal: AbortSignal): Promise<Uint8Array | null | undefined> {
  if (signal.aborted || !Number.isSafeInteger(size) || size <= 0 || size > MAX_GLB_BYTES) return null;
  if (unsupported || typeof Worker === "undefined" || typeof OffscreenCanvas === "undefined") return undefined;
  const finish = startTiming("thumbnail.glb.worker");
  // Fetch through the window's scoped asset protocol. Only transfer bytes;
  // a worker doesn't need access to the library path or Tauri commands.
  const bytes = await readGlb(url, size, signal);
  if (signal.aborted || !bytes || bytes.byteLength !== size) return null;
  try {
    worker ??= new Worker(new URL("./modelThumbWorker.ts", import.meta.url), { type: "module" });
  } catch {
    unsupported = true;
    return undefined;
  }

  clearTimeout(idle);
  const current = worker;
  return new Promise((resolve) => {
    const stop = () => complete(null);
    const timeout = setTimeout(stop, 30_000);
    function complete(result: Uint8Array | "unsupported" | "fallback" | null) {
      clearTimeout(timeout);
      signal.removeEventListener("abort", stop);
      current.onmessage = current.onerror = current.onmessageerror = null;
      if (result === "unsupported") unsupported = true;
      if (!result || unsupported) release();
      else idle = setTimeout(release, 15_000);
      if (result instanceof Uint8Array) finish?.();
      resolve(typeof result === "string" ? undefined : result);
    }
    signal.addEventListener("abort", stop, { once: true });
    current.onmessage = ({ data }) => complete(data);
    current.onerror = current.onmessageerror = stop;
    try {
      current.postMessage(bytes, [bytes]);
    } catch {
      stop();
    }
  });
}
