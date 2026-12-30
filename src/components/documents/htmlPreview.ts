import { api } from "../../api";
import type { Asset } from "../../types";
import type { HtmlTarget, ImageRequests } from "./parseHtml";
import { raster } from "./rasters";

type Parsed = { content: string | null; plan: ImageRequests };
export type HtmlPreview = { content: string | null; images: Map<string, string>; paths: string[]; missing: boolean };

export async function renderHtml(text: string, target: HtmlTarget, signal: AbortSignal, asset?: Asset): Promise<HtmlPreview | null | undefined> {
  const first = await parsePage(text, target, signal);
  if (signal.aborted) return undefined;
  if (!first) return first;
  const { refs, base } = first.plan;
  const images = new Map<string, string>();
  let paths: string[] = [];
  if (asset && refs.length && (base?.length ?? 0) <= 4096) {
    try {
      const values = await api.htmlImages(asset, base, refs, target === "image");
      if (signal.aborted) return undefined;
      paths = values.paths;
      values.images.forEach((value, i) => {
        if (value && refs[i] && raster.test(value)) images.set(refs[i], value);
      });
    } catch {
      if (signal.aborted || target === "image") return undefined;
    }
  }
  // Keep parsing and expansion off the UI thread. Most files need only one pass.
  const page = images.size ? await parsePage(text, target, signal, images) : first;
  if (!page) return page;
  return { content: page.content, images, paths, missing: page.plan.missing || refs.length > images.size };
}

// Reuse at most two warm parsers during scroll. Drop them when browsing stops.
const idle = new Map<Worker, number>();

// null means unsupported content. Transient failures return undefined so a later visit can retry.
function parsePage(text: string, target: HtmlTarget, signal: AbortSignal, images?: Map<string, string>): Promise<Parsed | null | undefined> {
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
    function finish(result: Parsed | null | undefined) {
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
    worker.postMessage({ text, target, images });
  });
}
