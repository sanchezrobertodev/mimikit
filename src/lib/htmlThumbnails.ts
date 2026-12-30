import { api, type PreviewLookup } from "../api";
import type { Asset } from "../types";

type Snapshot = { src: string; png?: Blob };

// A document card never owns a webview. Rasterize the sanitized desktop image once,
// so scrolling a sheet of HTML files doesn't retain a DOM for each page.
function snapshot(svg: string, signal: AbortSignal): Promise<Snapshot | null> {
  return new Promise((resolve) => {
    const image = new Image();
    const reader = new FileReader();
    let finished = false;
    const finish = (result: Snapshot | null) => {
      if (finished) return;
      finished = true;
      reader.abort();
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
    const fallback = () => finish(svg.length <= 512 * 1024 ? { src: svg } : null);
    image.onload = () => {
      // PNG encoding can occupy the main thread for several frames on first selection.
      // Keep the sanitized SVG in memory if the webview forbids canvas readback.
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = 320;
      const encode = (type: string) => {
        try {
          canvas.toBlob(blob => {
            if (finished) return;
            if (!blob) return fallback();
            if (blob.size > 256 * 1024 && type === "image/png") return encode("image/webp");
            if (blob.size > 384 * 1024) return finish(null);
            reader.onerror = fallback;
            reader.onload = () => finish({
              src: String(reader.result),
              png: blob.type === "image/png" && blob.size <= 256 * 1024 ? blob : undefined,
            });
            reader.readAsDataURL(blob);
          }, type, 0.9);
        } catch { fallback(); }
      };
      try {
        const ctx = canvas.getContext("2d");
        if (!ctx) return fallback();
        ctx.fillStyle = "#fff";
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
        encode("image/png");
      } catch { fallback(); }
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
    if (!preview.missing && image.png) {
      const png = new Uint8Array(await image.png.arrayBuffer());
      if (signal.aborted) return null;
      // A full or unavailable cache must not hide a usable preview.
      await api.saveThumbnail(asset, lookup, png, preview.paths).catch(() => null);
    }
    return signal.aborted ? null : image.src;
  } catch {
    return null;
  }
}
