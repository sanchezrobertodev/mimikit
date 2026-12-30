import { api, type PreviewLookup } from "../api";
import type { Asset } from "../types";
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
          result = canvas.toDataURL("image/png");
          // Keep unusually dense images in the session only.
          if (result.length > 350000) result = canvas.toDataURL("image/webp", 0.9);
        }
      } catch { /* Keep the inert image on WebKit. */ }
      finish(result.length <= 512 * 1024 ? result : null);
    };
    image.src = svg;
  });
}

export async function renderHtmlThumbnail({ a: asset, lookup }: { a: Asset; lookup: PreviewLookup }, signal: AbortSignal) {
  try {
    const { text, truncated } = await api.readText(asset.id, asset);
    if (signal.aborted) return null;
    if (truncated || text.includes("\uFFFD")) return false;
    const { renderHtml } = await import("../components/documents/htmlPreview");
    if (signal.aborted) return null;
    const preview = await renderHtml(text, "image", signal, asset);
    if (preview === undefined || signal.aborted) return null;
    if (!preview?.content) return preview?.missing ? null : false;
    const image = await snapshot(preview.content, signal);
    if (!image || signal.aborted) return null;
    const prefix = "data:image/png;base64,";
    if (!preview.missing && image.startsWith(prefix)) {
      const png = Uint8Array.from(atob(image.slice(prefix.length)), c => c.charCodeAt(0));
      // A full or unavailable cache must not hide a usable preview.
      await api.saveThumbnail(asset, lookup, png, preview.paths).catch(() => null);
    }
    return signal.aborted ? null : image;
  } catch {
    return null;
  }
}
