import type { Asset, FolderFilter, Root, ViewName } from "../types";
import type { Pack } from "../api";
import { rootLabel } from "./format.ts";
import { folderKey } from "./folders.ts";
import { collator } from "./nameOrder.ts";

export type GalleryLocation = { scope: string; folder: FolderFilter };
type Scope = { view: ViewName; shown: { packId?: number } | null; colSel: number | null };

export function galleryScope({ view, shown, colSel }: Scope) {
  if (view === "library" && shown?.packId) return "pack:" + shown.packId;
  return view === "collections" && colSel ? "collection:" + colSel : null;
}

// A subfolder within a pack or collection never changes the library folder filter.
export function galleryFolder(s: Scope & { galleryLocation?: GalleryLocation | null }) {
  return s.galleryLocation?.scope === galleryScope(s) ? s.galleryLocation.folder : null;
}

export interface FolderCard extends FolderFilter {
  name: string;
  key: string;
  count: number;
  bytes: number;
  offline: boolean;
  zip: boolean;
  previews: Asset[];
}

/** One pass over the filtered scope. A file belongs to exactly one child or the loose list. */
export function galleryPage(assets: Asset[], roots: Root[], parent: FolderFilter | null, packs: Pack[]) {
  const folders = new Map<string, FolderCard>();
  const loose: Asset[] = [];
  const offline = new Set(roots.filter((r) => r.missing || r.status === "offline").map((r) => r.id));
  const covers = new Set(packs.map((pack) => pack.coverId).filter((id) => id !== null));
  const prefix = parent?.path ? parent.path + "/" : "";
  for (const a of assets) {
    if (parent && (a.rootId !== parent.rootId || !a.relPath.startsWith(prefix))) continue;
    const end = a.relPath.indexOf("/", prefix.length);
    if (parent && end < 0) {
      loose.push(a);
      continue;
    }
    const path = parent ? a.relPath.slice(0, end) : "";
    const key = folderKey(a.rootId, path);
    let row = folders.get(key);
    if (!row) {
      const name = parent ? path.slice(prefix.length) : rootLabel(roots, a.rootId);
      row = { rootId: a.rootId, key, path, name, count: 0, bytes: 0, zip: false, previews: [], offline: offline.has(a.rootId) };
      folders.set(key, row);
    }
    row.count++;
    row.bytes += a.size;
    if (a.ext === "zip") row.zip = true;
    if (covers.has(a.id)) {
      row.previews.unshift(a);
      if (row.previews.length > 4) row.previews.pop();
    } else if (row.previews.length < 4 && ["image", "video", "model", "font"].includes(a.kind)) {
      row.previews.push(a);
    }
  }
  return { loose, cards: [...folders.values()].sort((a, b) => collator.compare(a.name, b.name) || a.rootId - b.rootId) };
}
