import type { HtmlTarget } from "./parseHtml";

// Reuse at most two warm parsers during scroll. Drop them when browsing stops.
const idle = new Map<Worker, number>();

// null means unsupported content. Transient failures return undefined so a later visit can retry.
export function renderHtml(text: string, target: HtmlTarget, signal: AbortSignal): Promise<string | null | undefined> {
  if (signal.aborted) return Promise.resolve(undefined);
  if (!text || text.length > 1048576) return Promise.resolve(null);
  return new Promise((resolve) => {
    let worker: Worker;
    try {
      worker = idle.keys().next().value ?? new Worker(new URL("./html.worker.ts", import.meta.url), { type: "module" });
    } catch {
      resolve(undefined);
      return;
    }
    clearTimeout(idle.get(worker));
    idle.delete(worker);
    const cancel = () => finish(undefined);
    const timeout = window.setTimeout(cancel, 2500);
    function finish(result: string | null | undefined) {
      clearTimeout(timeout);
      signal.removeEventListener("abort", cancel);
      worker.onmessage = worker.onerror = null;
      if (result !== undefined && idle.size < 2) {
        idle.set(worker, window.setTimeout(() => {
          idle.delete(worker);
          worker.terminate();
        }, 6000));
      } else worker.terminate();
      resolve(result);
    }
    signal.addEventListener("abort", cancel, { once: true });
    worker.onmessage = (event) => finish(event.data);
    worker.onerror = cancel;
    worker.postMessage({ text, target });
  });
}
