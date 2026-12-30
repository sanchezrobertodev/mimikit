import type { CollectionRule, FolderFilter, Kind } from "../types";
import type { Prefs } from "./prefs";
import { KIND_NAMES, noFilters, parseQuery, type Filters } from "./filter.ts";
import { isSameFolder, type FolderState } from "./folderState.ts";
import { readGroupBy, readLayout, readCollapsed } from "./browsing.ts";

export type ViewStyle = Pick<Prefs, "sort" | "layout" | "thumbSize" | "groupBy" | "collapsedGroups" | "subfolders">;
export const defaultStyle: ViewStyle = { sort: { key: "name", desc: false }, layout: "grid", thumbSize: 160, groupBy: "folder", collapsedGroups: [], subfolders: true };
export type Preset = { name: string; query: string; filters: Filters; kinds: Kind[] };
type Settings = { presets: Preset[]; views: [string, ViewStyle][] };
export const settingsKey = (libraryId: string) => "mimikit.views.v1." + libraryId;
export const savedName = (s: string) => s.trim().replace(/\s+/g, " ").slice(0, 72);

export function viewScope(state: FolderState, folder: FolderFilter | null, collection: number | null, pack: number | null) {
  if (pack !== null) return "pack:" + pack;
  if (collection !== null) return "collection:" + collection;
  if (!folder) return null;
  const match = state.folders.find((f) => isSameFolder(f, folder) && (f.status === "online" || f.status === "offline"));
  return match ? "folder:" + match.id : null;
}

// Presets retain the chips for editing. A smart collection stores the same
// search as type: words instead, unless the query already specifies a type.
export function searchRule({ query, kinds, filters }: Omit<Preset, "name">): CollectionRule {
  const types = parseQuery(query).types ? [] : kinds.map((k) => "type:" + k);
  return { query: [query.trim(), ...types].filter(Boolean).join(" "), filters };
}

export function viewStyle(input: Partial<ViewStyle> & { grouped?: boolean }): ViewStyle {
  const sort = input.sort;
  return {
    sort: sort && ["name", "kind", "size", "mtime", "folder"].includes(sort.key) && typeof sort.desc === "boolean"
      ? { key: sort.key, desc: sort.desc } : defaultStyle.sort,
    layout: readLayout(input.layout),
    groupBy: readGroupBy(input.groupBy, input.grouped),
    collapsedGroups: readCollapsed(input.collapsedGroups),
    thumbSize: typeof input.thumbSize === "number" && input.thumbSize >= 64 && input.thumbSize <= 512 ? input.thumbSize : 160,
    subfolders: typeof input.subfolders === "boolean" ? input.subfolders : true,
  };
}

export function replaceView(settings: Settings, key: string, view?: ViewStyle): Settings {
  const views = settings.views.filter(([k]) => k !== key);
  if (view) views.unshift([key, viewStyle(view)]);
  return { ...settings, views: views.slice(0, 256) };
}

function restoreFilters(value: unknown): Filters {
  const f = { ...noFilters };
  if (!value || typeof value !== "object") return f;
  for (const key of Object.keys(f) as (keyof Filters)[]) {
    const v = (value as Record<string, unknown>)[key];
    if (key === "exts" || key === "anyTags") {
      if (Array.isArray(v)) f[key] = v.filter((s) => typeof s === "string").slice(0, 1024);
    } else if (key === "square" || key === "untagged" || key === "suggested") f[key] = v === true;
    else if (key === "color") f.color = typeof v === "string" ? v : null;
    else if (typeof v === "number" && Number.isFinite(v)) f[key] = v;
  }
  return f;
}

export function parseSettings(raw: string | null): Settings {
  const result: Settings = { presets: [], views: [] };
  if (!raw) return result;
  try {
    const value = JSON.parse(raw) as Partial<Settings>;
    if (Array.isArray(value.presets)) for (const p of value.presets) {
      if (!p || typeof p.name !== "string" || !savedName(p.name) || typeof p.query !== "string") continue;
      result.presets.push({ name: savedName(p.name), query: p.query, filters: restoreFilters(p.filters),
        kinds: Array.isArray(p.kinds) ? p.kinds.filter((k) => Object.hasOwn(KIND_NAMES, k)) : [] });
    }
    if (Array.isArray(value.views)) for (const pair of value.views.slice(0, 256)) {
      if (Array.isArray(pair) && typeof pair[0] === "string" && pair[1]) result.views.push([pair[0], viewStyle(pair[1])]);
    }
  } catch { /* The next explicit save can replace damaged preferences. */ }
  return result;
}
