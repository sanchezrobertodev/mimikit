import { api } from "../api";
import type { Asset } from "../types";
import { previewKey } from "./browsing";
import { createScheduler } from "./scheduler";

// A document card never owns a webview. Rasterize the sanitized desktop image once,
// so scrolling a sheet of HTML files doesn't retain a DOM for each page.
function snapshot(svg: string, signal: AbortSignal): Promise<string | null> {
  return new Promise((resolve) => {
    const image = new Image();
    const finish = (result: string | null) => {
      clearTimeout(timer);
      signal.removeEventListener("abort", cancel);
      image.onload = image.onerror = null;
      image.removeAttribute("src");
      resolve(result);
    };
    const cancel = () => finish(null);
    const timer = window.setTimeout(cancel, 2500);
    signal.addEventListener("abort", cancel, { once: true });
    image.onerror = cancel;
    image.onload = () => {
      // Some webviews allow displaying an SVG containing HTML but disallow canvas readback.
      let result = svg;
      try {
        const canvas = document.createElement("canvas");
        canvas.width = 320;
        canvas.height = 320;
        const ctx = canvas.getContext("2d");
        if (ctx) {
          ctx.fillStyle = "#fff";
          ctx.fillRect(0, 0, canvas.width, canvas.height);
          ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
          result = canvas.toDataURL("image/webp", 0.9);
        }
      } catch { /* Keep the inert image on WebKit. */ }
      finish(result.length <= 512 * 1024 ? result : null);
    };
    image.src = svg;
  });
}

// Separate from disk-backed thumbnails used for native drag icons and tagging.
// Keep at most 64 cards for the session, with only two files rendering at a time.
// Cache deterministic misses (false) by revision, while transient failures (null) can retry.
const cards = createScheduler(async (asset: Asset, signal): Promise<string | false | null> => {
  try {
    if (!asset.size || asset.size > 1024 * 1024) return false;
    const { text, truncated } = await api.readText(asset.id, asset);
    if (signal.aborted) return null;
    if (truncated || text.includes("\uFFFD")) return false;
    const { renderHtml } = await import("../components/documents/htmlPreview");
    if (signal.aborted) return null;
    const preview = await renderHtml(text, "image", signal, asset);
    if (preview === undefined || signal.aborted) return null;
    if (!preview?.content) return preview?.missing ? null : false;
    return snapshot(preview.content, signal);
  } catch {
    return null;
  }
}, 2, 64);

export function requestHtmlThumbnail(asset: Asset, ready: (src: string | null) => void) {
  return cards.request(previewKey(asset), asset, result => ready(result || null));
}

export function clearHtmlThumbnails() {
  cards.clear(null);
}
