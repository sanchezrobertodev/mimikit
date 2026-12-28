// Font files registered as FontFaces for the cards and the side panel. Keyed by family, which includes mtime, so an
// edited font (or a new one reusing an id) loads afresh. Faces nobody shows are unloaded, oldest first, once there are
// more than FONT_LIMIT, so scrolling through a big font pack doesn't keep every font in memory.

import type { Asset } from "../types";

export const FONT_LIMIT = 200;
export const FONT_BYTES = 16 * 1024 * 1024;
let bytes = 0, serial = 0;
const fonts = new Map<string, { family: string; bytes: number; face: Promise<FontFace | null>; users: number }>();

/**
 * Loads the font file as a FontFace and passes its family name to `onReady` (null if it fails to load). Returns a
 * function to call when the font isn't shown anymore.
 */
export function holdFont(a: Asset, url: string, onReady: (family: string | null) => void): () => void {
  const key = JSON.stringify([url, a.id, a.cacheStamp ?? a.mtime, a.size]);
  const cached = fonts.get(key);
  const family = cached?.family ?? `asset-font-${++serial}-${a.id}-${a.cacheStamp ?? a.mtime}`;
  const entry = cached ?? {
    family,
    bytes: a.size || 0,
    users: 0,
    face: new FontFace(family, `url("${url}")`)
      .load()
      .then((f) => {
        document.fonts.add(f);
        return f;
      })
      .catch(() => {
        // Not cached, so a later try (say, after its folder is relinked) loads it again.
        if (fonts.get(key) === entry) {
          fonts.delete(key);
          bytes -= entry.bytes;
        }
        return null;
      }),
  };
  if (!cached) bytes += entry.bytes;
  fonts.delete(key); // set again, as the most recent
  fonts.set(key, entry);
  entry.users++;
  let live = true;
  void entry.face.then((f) => live && onReady(f && family));
  return () => {
    if (!live) return;
    live = false;
    entry.users--;
    for (const [k, e] of fonts) {
      if (fonts.size <= FONT_LIMIT && bytes <= FONT_BYTES) break;
      if (e.users) continue;
      fonts.delete(k);
      bytes -= e.bytes;
      void e.face.then((f) => f && document.fonts.delete(f));
    }
  };
}
