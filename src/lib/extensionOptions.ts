import type { Asset } from "../types";
import { visibleAssets, type Scope } from "./filter.ts";

export type ExtensionCounts = ReadonlyMap<string, number>;

// A date cutoff moves whenever the grid recomputes, even on a sort change.
export function extensionCountKey(filters: Scope["filters"], visible: Asset[]) {
  return filters.days === null ? JSON.stringify({ ...filters, exts: undefined }) : visible;
}

// One lazy result per immutable view revision. Opening the panel needs no
// extra filter pass until an extension is selected. Typing in the extension
// search only inspects distinct extensions, even for large libraries.
export function extensionSource(assets: Asset[], scope: Scope, visible: Asset[]) {
  let saved: ExtensionCounts | undefined;
  return () => {
    if (saved) return saved;
    const rows = scope.filters.exts.length
      ? visibleAssets(assets, { ...scope, filters: { ...scope.filters, exts: [] } }, null)
      : visible;
    const counts = new Map<string, number>();
    for (const row of rows) if (row.ext) counts.set(row.ext, (counts.get(row.ext) ?? 0) + 1);
    saved = new Map([...counts].sort(([a, x], [b, y]) => y - x || a.localeCompare(b)));
    return saved;
  };
}

export function extensionOptions(counts: ExtensionCounts, selected: string[], search: string, expanded: boolean) {
  const term = search.trim().replace(/^\./, "").toLowerCase();
  const matches = [...counts.keys()].filter((ext) => ext.toLowerCase().includes(term));
  const shown = new Set(term || expanded ? matches : matches.slice(0, 6));
  const extra = selected.filter((ext) => !shown.has(ext));
  const hidden = term ? 0 : matches.slice(6).filter((ext) => !selected.includes(ext)).length;
  return { items: [...extra, ...shown], hidden, empty: matches.length === 0 };
}
