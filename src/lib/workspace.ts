import { KIND_NAMES, noFilters, parseQuery, type Filters, type Looks } from "./filter.ts";
import { pathTo, treeFor } from "./folders.ts";
import type { FolderState } from "./folderState";
import type { Prefs } from "./prefs";
import type { ArchiveLocation, Asset, Collection, FolderFilter, Kind, Root, ViewName } from "../types";

const key = "mimikit.workspace.v1";
const maxLength = 64 * 1024;
const limit = 128;
const views = ["home", "library", "favorites", "collections", "tags", "insights"];
type Ref = Pick<Asset, "id" | "rootId" | "path">;
type Anchor = { id: number; top: number };
export interface Cursor {
  selected: Ref[];
  active: Ref | null;
  anchor: (Ref & { top: number }) | null;
}
interface Browsing {
  archive?: ArchiveLocation | null;
  view: ViewName;
  folder: FolderFilter | null;
  colSel: number | null;
  query: string;
  filters: Filters;
  kinds: Kind[];
  sort: Prefs["sort"];
}
export interface Saved extends Browsing {
  library: string;
  rootPath: string | null;
  cursor: Cursor;
}

const id = (n: number) => Number.isSafeInteger(n) && n > 0;
const strings = (list: unknown): list is string[] =>
  Array.isArray(list) && list.every((item) => typeof item === "string");
const ref = (a: Ref) => a && id(a.id) && id(a.rootId) && typeof a.path === "string";
const same = (a: Asset, b?: Ref | null) => a.id === b?.id && a.rootId === b.rootId && a.path === b.path;

function validFilters(filters: Filters) {
  return filters && Object.keys(noFilters).every((k) => {
    const name = k as keyof Filters;
    const value = filters[name];
    if (name === "color") return value === null || typeof value === "string";
    if (Array.isArray(noFilters[name])) return strings(value);
    if (typeof noFilters[name] === "boolean") return typeof value === "boolean";
    return value === null || (typeof value === "number" && Number.isFinite(value) && value >= 0);
  });
}

export function clearWorkspace() {
  try { localStorage.removeItem(key); } catch { /* unavailable storage */ }
}

type WorkspaceState = Browsing & { roots: Root[]; selected: Set<number>; activeId: number | null };

export function captureWorkspace(library: string, s: WorkspaceState,
  order: Asset[], anchor: Anchor | null) {
  const { view, colSel, sort } = s;
  if (!views.includes(view)) return;
  const folder = view === "library" || view === "favorites" ? s.folder : null;
  const rootPath = folder ? s.roots.find((r) => r.id === folder.rootId)?.path ?? null : null;
  const browsing = ["library", "favorites", "collections"].includes(view);
  const cursor: Cursor = { selected: [], active: null, anchor: null };
  // Persist only visible selection. Never save part of an oversized batch.
  if (browsing && (s.activeId !== null || s.selected.size || anchor)) {
    const expected = s.selected.size <= limit ? s.selected.size : 0;
    for (const a of order) {
      const { id, rootId, path } = a;
      if (expected && s.selected.has(id)) cursor.selected.push({ id, rootId, path });
      if (id === s.activeId && s.selected.size <= limit) cursor.active = { id, rootId, path };
      if (id === anchor?.id) cursor.anchor = { id, rootId, path, top: anchor.top };
      if (cursor.selected.length === expected && (s.activeId === null || cursor.active || s.selected.size > limit)
        && (!anchor || cursor.anchor)) break;
    }
  }
  return { library, view, folder, rootPath, colSel, sort, cursor,
    archive: s.archive?.revision && s.archive.folder.length < 4096 ? s.archive : null,
    query: browsing ? s.query : "", kinds: browsing ? s.kinds : [], filters: browsing ? s.filters : noFilters };
}

export function saveWorkspace(library: string, s: WorkspaceState, order: Asset[], anchor: Anchor | null) {
  const saved = captureWorkspace(library, s, order, anchor);
  if (!saved) return;
  try {
    const raw = JSON.stringify(saved);
    if (raw.length > maxLength) clearWorkspace();
    else if (localStorage.getItem(key) !== raw) localStorage.setItem(key, raw);
  } catch { clearWorkspace(); }
}

export function readWorkspace(library: string, assets: Asset[], roots: Root[], collections: Collection[]) {
  try {
    const raw = localStorage.getItem(key);
    if (!raw || raw.length > maxLength) return null;
    return restoreWorkspace(JSON.parse(raw), library, assets, roots, collections);
  } catch {
    return null;
  }
}

export function restoreWorkspace(saved: Saved, library: string, assets: Asset[], roots: Root[], collections: Collection[],
  state?: FolderState | null) {
  try {
    const { view, folder, rootPath, query, kinds, filters, sort, cursor, colSel } = saved;
    if (saved.library !== library || !views.includes(view) || !roots.length ||
      typeof query !== "string" || !strings(kinds) || !kinds.every((k) => Object.hasOwn(KIND_NAMES, k)) ||
      !validFilters(filters) || !["name", "kind", "size", "mtime", "folder"].includes(sort.key) ||
      typeof sort.desc !== "boolean" || !Array.isArray(cursor.selected) || cursor.selected.length > limit ||
      !cursor.selected.every(ref) || (cursor.active !== null && !ref(cursor.active)) ||
      (cursor.anchor !== null && (!ref(cursor.anchor) || !Number.isFinite(cursor.anchor.top) || Math.abs(cursor.anchor.top) > 4096))) return null;
    if (folder !== null) {
      if (view !== "library" && view !== "favorites") return null;
      if (!id(folder.rootId) || typeof folder.path !== "string" ||
        !roots.some((r) => r.id === folder.rootId && r.path === rootPath) ||
        pathTo(treeFor(assets, roots, state), folder).at(-1)?.path !== folder.path) return null;
    }
    if (view === "collections" && !collections.some((c) => c.id === colSel)) return null;
    const a = saved.archive;
    // Rust reopens by library ID and checks the live revision before displaying anything.
    const archive = a && id(a.assetId) && typeof a.revision === "string" && /^[a-f0-9]{64}$/.test(a.revision)
      && typeof a.folder === "string" && a.folder.length < 4096 && (!a.folder || a.folder.endsWith("/"))
      && Number.isSafeInteger(a.offset) && a.offset >= 0 && (a.focus === null || (Number.isSafeInteger(a.focus) && a.focus >= 0))
      ? a : null;
    return { view, folder, query, kinds, filters, sort, ...(view === "collections" ? { colSel } : {}), resume: cursor, archive };
  } catch {
    return null;
  }
}

// Only the current view's phrases can delay the cursor. Other sidebar counts load independently.
export function cursorLooks(s: Pick<Browsing, "query" | "view" | "colSel"> & { collections: Collection[] }) {
  const rule = s.view === "collections" ? s.collections.find((c) => c.id === s.colSel)?.rule : null;
  return [...parseQuery(s.query).looks, ...parseQuery(rule?.query ?? "").looks];
}

export function waitingForLooks(phrases: string[], scores: Looks, enabled: boolean | null, failed: boolean) {
  return enabled !== false && !failed && phrases.some((p) => !scores.has(p));
}

// Resolve against the final display order, including filters and post-snapshot deltas.
export function resolveCursor(cursor: Cursor, order: Asset[]) {
  const refs = new Map(cursor.selected.map((a) => [a.id, a]));
  const selected = new Set<number>();
  let activeId: number | null = null;
  let scroll: Anchor | null = null;
  for (const a of order) {
    if (selected.size === refs.size && (!cursor.active || activeId !== null) && (!cursor.anchor || scroll)) break;
    if (same(a, refs.get(a.id))) selected.add(a.id);
    if (same(a, cursor.active)) activeId = a.id;
    if (cursor.anchor && same(a, cursor.anchor)) scroll = { id: a.id, top: cursor.anchor.top };
  }
  return { selected, activeId, scroll };
}
