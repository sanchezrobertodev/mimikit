import { captureWorkspace, restoreWorkspace, type Saved } from "./workspace.ts";
import { isSameFolder, type FolderState } from "./folderState.ts";
import { galleryFolder, galleryScope, type GalleryLocation } from "./gallery.ts";
import { pathTo, treeFor } from "./folders.ts";
import type { Asset, Root, Collection } from "../types";
import type { Prefs } from "./prefs";
import { readGroupBy, readLayout, readCollapsed } from "./browsing.ts";

type Position = Parameters<typeof captureWorkspace>[1] & Pick<Prefs, "layout" | "groupBy" | "collapsedGroups" | "thumbSize" | "subfolders"> & {
  folderState: FolderState | null;
  galleryLocation?: GalleryLocation | null;
  peek: boolean;
  shown: { packId?: number; by: string } | null;
};
export interface Visit {
  saved: Saved;
  layout: Prefs["layout"];
  grouped?: boolean;
  groupBy?: Prefs["groupBy"];
  collapsedGroups?: string[];
  thumbSize: number;
  subfolders: boolean;
  peek: boolean;
  packId: number | null;
  folderId: string | null;
  gallery?: { folder: GalleryLocation["folder"]; rootPath: string };
  title: string;
}
export type Trail = { back: Visit[]; forward: Visit[] };
export const trailLimit = 24;
export const emptyTrail = (): Trail => ({ back: [], forward: [] });
const key = "mimikit.navigation.v1";
const maxLength = 256 * 1024;

export function moved(a: Position, b: Position) {
  const from = galleryFolder(a), to = galleryFolder(b);
  return a.view !== b.view || a.query !== b.query || a.shown?.packId !== b.shown?.packId ||
    from?.rootId !== to?.rootId || from?.path !== to?.path ||
    (a.view === "collections" && a.colSel !== b.colSel) ||
    (["library", "favorites"].includes(a.view) &&
      (a.folder?.rootId !== b.folder?.rootId || a.folder?.path !== b.folder?.path));
}

export function visit(library: string, s: Position, order: Asset[], anchor: { id: number; top: number } | null,
  title: string): Visit | null {
  const saved = captureWorkspace(library, s, order, anchor);
  if (!saved || (s.shown && !s.shown.packId)) return null;
  const child = galleryFolder(s);
  const root = child && s.roots.find((r) => r.id === child.rootId);
  if (child && !root) return null;
  const selected = child ?? saved.folder;
  const folderId = selected && s.folderState?.folders.find((item) => isSameFolder(item, selected) &&
    (item.status === "online" || item.status === "offline"))?.id;
  const entry = { saved, layout: s.layout, groupBy: s.groupBy, collapsedGroups: s.collapsedGroups, thumbSize: s.thumbSize, subfolders: s.subfolders,
    ...(child && root ? { gallery: { folder: child, rootPath: root.path } } : {}),
    peek: s.peek, packId: s.shown?.packId ?? null, folderId: folderId ?? null, title: title.slice(0, 240) };
  return JSON.stringify(entry).length <= 64 * 1024 ? entry : null;
}

export function restoreVisit(entry: Visit, library: string, assets: Asset[], roots: Root[], collections: Collection[],
  state: FolderState | null) {
  const restored = restoreWorkspace(entry.saved, library, assets, roots, collections, state);
  if (!restored || (entry.saved.archive && !restored.archive) ||
    (restored.archive && !assets.some((a) => a.id === restored.archive!.assetId && a.ext === "zip")) ||
    typeof entry.peek !== "boolean" || typeof entry.subfolders !== "boolean" ||
    !Number.isFinite(entry.thumbSize) || entry.thumbSize < 110 || entry.thumbSize > 320 ||
    (entry.packId !== null && (!Number.isSafeInteger(entry.packId) || entry.packId <= 0))) return null;
  let galleryLocation: GalleryLocation | null = null;
  if (entry.gallery) {
    const { folder, rootPath } = entry.gallery;
    const scope = galleryScope({ ...entry.saved, shown: entry.packId ? { packId: entry.packId } : null });
    if (!scope || typeof folder?.path !== "string" || !roots.some((r) => r.id === folder.rootId && r.path === rootPath) ||
      pathTo(treeFor(assets, roots, state), folder).at(-1)?.path !== folder.path) return null;
    galleryLocation = { scope, folder };
  }
  const selected = galleryLocation?.folder ?? restored.folder;
  if (entry.folderId && !state?.folders.some((f) => f.id === entry.folderId && selected &&
    isSameFolder(f, selected) && (f.status === "online" || f.status === "offline"))) return null;
  return { ...restored, galleryLocation, groupBy: readGroupBy(entry.groupBy, entry.grouped), collapsedGroups: readCollapsed(entry.collapsedGroups),
    subfolders: entry.subfolders, layout: readLayout(entry.layout),
    thumbSize: entry.thumbSize, peek: entry.peek };
}

const append = (list: Visit[], current: Visit | null) => current ? [...list, current].slice(-trailLimit) : list;
export function pushLocation(trail: Trail, current: Visit | null): Trail {
  return { back: append(trail.back, current), forward: [] };
}

/** The ZIP browser is an overlay. Once closed, Forward reopens the exact
 * verified member while Back continues to the previous physical location. */
export function closeArchive(trail: Trail, zip: Visit | null): Trail {
  return zip?.saved.archive?.revision ? { ...trail, forward: append(trail.forward, zip) } : trail;
}

export function step(trail: Trail, direction: keyof Trail, current: Visit | null, offset = 1): Trail {
  const from = trail[direction];
  const other = direction === "back" ? "forward" : "back";
  const moved = from.slice(from.length - offset + 1).reverse();
  return { ...trail, [direction]: from.slice(0, -offset),
    [other]: [...append(trail[other], current), ...moved].slice(-trailLimit) };
}

export function saveTrail(workspace: string | null, trail: Trail) {
  try {
    if (!workspace || !(trail.back.length || trail.forward.length)) {
      localStorage.removeItem(key);
      return;
    }
    // Keep the most recent entries when long paths consume the byte budget.
    let raw = JSON.stringify({ workspace, ...trail });
    while (raw.length > maxLength && (trail.back.length || trail.forward.length)) {
      const side = trail.back.length > trail.forward.length ? "back" : "forward";
      trail = { ...trail, [side]: trail[side].slice(1) };
      raw = JSON.stringify({ workspace, ...trail });
    }
    if (raw.length <= maxLength) localStorage.setItem(key, raw);
  } catch { /* Session history still works if storage is unavailable. */ }
}

export function readTrail(workspace: string | null): Trail {
  if (!workspace) return emptyTrail();
  try {
    const raw = localStorage.getItem(key);
    if (!raw || raw.length > maxLength) return emptyTrail();
    const parsed = JSON.parse(raw);
    const valid = (list: Visit[]) => Array.isArray(list) && list.length <= trailLimit &&
      list.every((v) => v?.saved?.library === workspace && typeof v.title === "string" && v.title.length <= 240);
    if (parsed.workspace === workspace && valid(parsed.back) && valid(parsed.forward))
      return { back: parsed.back, forward: parsed.forward };
  } catch { /* Ignore truncated or inaccessible local state. */ }
  return emptyTrail();
}
