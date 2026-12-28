import type { Asset } from "../types";
import { activeFilterCount, parseQuery, visibleAssets, type Scope } from "./filter.ts";
import { locale } from "./i18n.ts";

type Sort = Parameters<typeof visibleAssets>[2];

// A new immutable asset snapshot, notes edit, tag group edit or language
// change retires the entire cache. Store positions only for this revision.
export class ViewCache {
  private readonly entries = new Map<string, Uint32Array>();
  private used = 0;
  private readonly budget: number;
  private revision?: { assets: WeakRef<Asset[]>; notes: Scope["notes"]; groups: Scope["groups"]; language: string };
  constructor(budget = 1024 * 1024) { this.budget = budget; }

  get bytes() { return this.used; }
  get size() { return this.entries.size; }

  read(assets: Asset[], scope: Scope, sort: Sort) {
    const { view, folder, kinds, subfolders, query, filters } = scope;
    const previous = this.revision;
    if (!previous || previous.assets.deref() !== assets || previous.notes !== scope.notes ||
      previous.groups !== scope.groups || previous.language !== locale()) {
      this.entries.clear();
      this.used = 0;
      this.revision = { assets: new WeakRef(assets), notes: scope.notes, groups: scope.groups, language: locale() };
    }
    const parsed = parseQuery(query);
    // Avoid caching live rankings, date cutoffs and the unfiltered library.
    if ((view !== "library" && view !== "favorites") || scope.meaning || scope.similar ||
      scope.within || filters.days !== null || filters.color || parsed.looks.length ||
      parsed.colors.length || (view === "library" && !folder && !query && !kinds.length && !activeFilterCount(filters)))
      return visibleAssets(assets, scope, sort);

    const key = JSON.stringify([view, folder, subfolders, kinds, query, filters, sort]);
    const hit = this.entries.get(key);
    if (hit) {
      this.entries.delete(key);
      this.entries.set(key, hit);
      return Array.from(hit, (index) => assets[index]);
    }
    const rows = visibleAssets(assets, scope, sort);
    // Bound both the transient reverse lookup and long-lived index storage.
    const cost = key.length * 2 + rows.length * 4;
    if (rows.length > 65_536 || rows.length === assets.length || cost > this.budget) return rows;
    const ranks = new Map<Asset, number>();
    rows.forEach((row, i) => ranks.set(row, i));
    const indices = new Uint32Array(rows.length);
    for (let i = 0, left = rows.length; left && i < assets.length; i++) {
      const rank = ranks.get(assets[i]);
      if (rank !== undefined) {
        indices[rank] = i;
        left--;
      }
    }
    while (this.entries.size >= 16 || this.used + cost > this.budget) {
      const [oldest, positions] = this.entries.entries().next().value!;
      this.entries.delete(oldest);
      this.used -= oldest.length * 2 + positions.byteLength;
    }
    this.entries.set(key, indices);
    this.used += cost;
    return rows;
  }
}
