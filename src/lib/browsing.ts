import type { Pack } from "../api";
import type { Asset, FolderFilter, Root } from "../types";
import { groupByFolder, type Group } from "./filter.ts";
import { collator } from "./nameOrder.ts";
import { t } from "./i18n.ts";

export const GROUPS = ["none", "folder", "kind", "pack"] as const;
export type GroupBy = typeof GROUPS[number];
export const LAYOUTS = ["grid", "list"] as const;
export type Layout = typeof LAYOUTS[number];

export function readLayout(input: unknown): Layout {
  return LAYOUTS.includes(input as Layout) ? input as Layout : "grid";
}

export function readGroupBy(input: unknown, legacy?: boolean): GroupBy {
  return GROUPS.includes(input as GroupBy) ? input as GroupBy : legacy === false ? "none" : "folder";
}

export function readCollapsed(input: unknown): string[] {
  if (!Array.isArray(input)) return [];
  return [...new Set(input.filter((x): x is string => typeof x === "string" && x.length > 0))].slice(-512);
}

/** One membership lookup per asset. Multiple memberships form their own bucket. */
export function packIndex(packs: Pack[]) {
  const memberships = new Map<number, Pack | null>();
  for (const pack of packs) {
    for (const id of pack.assetIds) {
      const found = memberships.get(id);
      memberships.set(id, found === undefined || found?.id === pack.id ? pack : null);
    }
  }
  return memberships;
}

export interface GroupContext {
  roots: Root[];
  folder: FolderFilter | null;
  packs: ReturnType<typeof packIndex> | null;
}

type Bucket = [id: string, label: string];

function bucket(a: Asset, by: Exclude<GroupBy, "none" | "folder">, ctx: GroupContext): Bucket {
  if (by === "kind") return [a.kind, t(`fmt.kinds.${a.kind}`)];
  if (!ctx.packs) return ["pending", t("browsing.pending")];
  const pack = ctx.packs.get(a.id);
  if (pack === null) return ["multiple", t("browsing.multiple")];
  return pack ? [String(pack.id), pack.title] : ["unassigned", t("browsing.unassigned")];
}

/** Keep the incoming sort within each group. Ranking takes precedence over grouping. */
export function groupAssets(assets: Asset[], by: GroupBy, ranked: boolean, ctx: GroupContext): Group[] | null {
  if (by === "none" || ranked) return null;
  if (by === "folder") return groupByFolder(assets, ctx.roots, ctx.folder);
  const groups = new Map<string, Group>();
  for (const a of assets) {
    const [id, label] = bucket(a, by, ctx);
    const key = by + ":" + id;
    let g = groups.get(key);
    if (!g) {
      g = { key, label, items: [], bytes: 0 };
      groups.set(key, g);
    }
    g.items.push(a);
    g.bytes += a.size;
  }
  return [...groups.values()].sort((a, b) => collator.compare(a.label, b.label) || collator.compare(a.key, b.key));
}

export function collapseGroups(groups: Group[] | null, collapsed: string[]) {
  if (!groups || !collapsed.length) return groups;
  const keys = new Set(collapsed);
  return groups.map((g) => keys.has(g.key) ? { ...g, collapsed: true } : g);
}

/** One order drives keyboard, shift range, drag, multi-edit and fullscreen navigation. */
export function displayOrder(assets: Asset[], groups: Group[] | null) {
  return groups ? groups.flatMap((g) => g.collapsed ? [] : g.items) : assets;
}
