import type { Pack } from "../api";
import type { Asset, FolderFilter, Root } from "../types";
import { groupByFolder, type Group } from "./filter.ts";
import { collator } from "./nameOrder.ts";
import { formatLocale, t } from "./i18n.ts";
import { creditFor, type licenseIndex } from "./credits.ts";
import { colorName, NAMED_COLORS, type LabSwatch } from "./colors.ts";

export const GROUPS = ["none", "folder", "kind", "pack", "dimensions", "size", "format", "modified", "added", "creator", "license", "rating", "color"] as const;
export type GroupBy = typeof GROUPS[number];
export const LAYOUTS = ["grid", "list", "gallery", "filmstrip", "columns", "details", "masonry", "contact"] as const;
export type Layout = typeof LAYOUTS[number];

export function previewKey(a: Asset) {
  return JSON.stringify([a.id, a.path, a.size, a.mtime, a.cacheStamp]);
}

export function filmstripOrigin(current: Layout, last: Layout): Layout {
  return current === "filmstrip" ? last === "filmstrip" ? "grid" : last : current;
}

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
  licenses?: ReturnType<typeof licenseIndex> | null;
  palettes?: ReadonlyMap<number, LabSwatch[]> | null;
  analyzing?: boolean;
}

type Bucket = [id: string, label: string, order?: number];
const colorIds = Object.keys(NAMED_COLORS);
const limits = [1024, 1024 ** 2, 10 * 1024 ** 2, 100 * 1024 ** 2, 1024 ** 3];
const bands = ["< 1 KiB", "1 KiB – < 1 MiB", "1 MiB – < 10 MiB", "10 MiB – < 100 MiB", "100 MiB – < 1 GiB", "≥ 1 GiB"];
const unknown = (): Bucket => ["unknown", t("browsing.unknown"), Number.MAX_SAFE_INTEGER];
const pending = (): Bucket => ["pending", t("browsing.pending"), Number.MAX_SAFE_INTEGER];

function bucket(a: Asset & { firstIndexed?: number | null }, by: Exclude<GroupBy, "none" | "folder">, ctx: GroupContext): Bucket {
  switch (by) {
    case "kind": return [a.kind, t(`fmt.kinds.${a.kind}`)];
    case "pack": {
      if (!ctx.packs) return pending();
      const pack = ctx.packs.get(a.id);
      if (pack === null) return ["multiple", t("browsing.multiple")];
      return pack ? [String(pack.id), pack.title] : ["unassigned", t("browsing.unassigned")];
    }
    case "dimensions":
      return a.width && a.height ? [`${a.width}x${a.height}`, `${a.width} × ${a.height} px`, a.width * a.height] : unknown();
    case "size": {
      let band = 0;
      while (a.size >= limits[band]) band++;
      return [String(band), bands[band], band];
    }
    case "format": return a.ext ? ["." + a.ext.toLowerCase(), "." + a.ext.toLowerCase()] : unknown();
    case "modified":
    case "added": {
      const ms = by === "modified" ? a.mtime : a.firstIndexed;
      if (!ms || !Number.isFinite(ms)) return unknown();
      const d = new Date(ms);
      const day = d.setHours(0, 0, 0, 0);
      return Number.isFinite(day) ? [String(day), "", -day] : unknown();
    }
    case "creator": {
      if (!ctx.licenses) return pending();
      const parents = ctx.licenses.parents.get(a.id);
      if (!parents?.length) return unknown();
      const creator = parents[0].creator.trim();
      if (parents.some((p) => p.creator.trim() !== creator)) return ["conflicting", t("browsing.conflicting")];
      return creator ? ["name:" + creator, creator] : unknown();
    }
    case "license": {
      if (!ctx.licenses) return pending();
      const credit = creditFor(a.id, ctx.licenses);
      return typeof credit === "string" ? [credit, t(`sidebar.${credit}`)] : ["reviewed", t("browsing.reviewed")];
    }
    case "rating":
      return a.rating ? [String(a.rating), `${a.rating} / 5 ★`, -a.rating] : ["0", t("browsing.unrated"), 0];
    case "color": {
      if (a.kind !== "image") return unknown();
      if (!ctx.palettes) return pending();
      const swatches = ctx.palettes.get(a.id);
      if (!swatches?.length) return ctx.analyzing && !swatches ? pending() : unknown();
      const dominant = swatches.reduce((best, swatch) => swatch[3] > best[3] ? swatch : best);
      const name = colorIds[dominant[4]];
      return name ? [name, colorName(name), dominant[4]] : unknown();
    }
  }
}

/** Keep the incoming sort within each group. Ranking takes precedence over grouping. */
export function groupAssets(assets: Asset[], by: GroupBy, ranked: boolean, ctx: GroupContext): Group[] | null {
  if (by === "none" || ranked) return null;
  if (by === "folder") return groupByFolder(assets, ctx.roots, ctx.folder);
  const groups = new Map<string, Group & { order: number }>();
  const dates = by === "added" || by === "modified" ? new Intl.DateTimeFormat(formatLocale(), { dateStyle: "medium" }) : null;
  for (const a of assets) {
    const [id, label, order = 0] = bucket(a, by, ctx);
    const key = by + ":" + id;
    let g = groups.get(key);
    if (!g) {
      g = { key, label: dates && !label ? dates.format(Number(id)) : label, items: [], bytes: 0, order };
      groups.set(key, g);
    }
    g.items.push(a);
    g.bytes += a.size;
  }
  return [...groups.values()].sort((a, b) => a.order - b.order || collator.compare(a.label, b.label) || collator.compare(a.key, b.key));
}

export function collapseGroups(groups: Group[] | null, collapsed: string[]) {
  if (!groups || !collapsed.length) return groups;
  const keys = new Set(collapsed);
  return groups.map((g) => keys.has(g.key) ? { ...g, collapsed: true } : g);
}

/** Waiting for the membership index puts every result in one temporary bucket.
 * Its row positions are invalid for scroll restoration, even when the bucket is collapsed.
 * Color analysis, in contrast, can continue in the background indefinitely. */
export function orderReady(groups: Group[] | null) {
  const key = groups?.[0]?.key;
  return key !== "pack:pending" && key !== "creator:pending" && key !== "license:pending";
}

/** One order drives keyboard, shift range, drag, multi-edit and fullscreen navigation. */
export function displayOrder(assets: Asset[], groups: Group[] | null) {
  return groups ? groups.flatMap((g) => g.collapsed ? [] : g.items) : assets;
}
