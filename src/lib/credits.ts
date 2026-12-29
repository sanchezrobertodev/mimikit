import type { LicenseRecord, Pack } from "../api";
import type { Asset } from "../types";

export function licenseIndex(packs: Pack[], records: LicenseRecord[]) {
  const parents = new Map<number, Pack[]>();
  const overrides = new Map<number, LicenseRecord>();
  const defaults = new Map<number, LicenseRecord>();
  for (const p of packs) for (const id of p.assetIds) {
    const row = parents.get(id) ?? [];
    row.push(p);
    parents.set(id, row);
  }
  for (const r of records) {
    if (r.assetId !== null) overrides.set(r.assetId, r);
    if (r.packId !== null) defaults.set(r.packId, r);
  }
  return { parents, overrides, defaults };
}

export function inheritedTags(id: number, index: ReturnType<typeof licenseIndex>) {
  return [...new Set((index.parents.get(id) ?? []).flatMap((p) =>
    (index.defaults.get(p.id)?.tags ?? "").split(",").map((tag) => tag.trim()).filter(Boolean)))];
}

export type Issue = "missingLicense" | "checkDocument" | "needsReview" | "conflict";
type Credit = { license: string; attribution: string; source: string };
type Group = { credit: Credit; files: string[] };

function resolve(record?: LicenseRecord, pack?: Pack): Credit | Issue {
  if (record?.stale) return "checkDocument";
  if (!record?.license.trim() || /^(unknown|unspecified|none|n\/a|\?)$/i.test(record.license.trim())) return "missingLicense";
  const attribution = record.attribution.trim() || pack?.creator.trim() || "";
  if (!record.reviewed || !attribution) return "needsReview";
  return { license: record.license.trim(), attribution, source: pack?.sourceUrl ?? "" };
}

/** Reuse the exact export checks when grouping by license status. */
export function creditFor(id: number, index: ReturnType<typeof licenseIndex>): Credit | Issue {
  const override = index.overrides.get(id);
  if (override) return resolve(override);
  const parents = index.parents.get(id);
  if (!parents?.length) return "missingLicense";
  const credit = resolve(index.defaults.get(parents[0].id), parents[0]);
  if (parents.length === 1) return credit;
  const key = JSON.stringify(credit);
  return parents.some((pack) => JSON.stringify(resolve(index.defaults.get(pack.id), pack)) !== key) ? "conflict" : credit;
}

export function credits(items: Pick<Asset, "id" | "relPath">[], packs: Pack[], records: LicenseRecord[]) {
  const index = licenseIndex(packs, records);
  const groups = new Map<string, Group>();
  const issues: { file: string; issue: Issue }[] = [];
  // Keep credits stable across folder moves. Qualify duplicate filenames only.
  const names = new Map<string, number>();
  const basename = (path: string) => path.split("/").pop()!;
  for (const item of items) {
    const name = basename(item.relPath);
    names.set(name, (names.get(name) ?? 0) + 1);
  }
  for (const { id, relPath: path } of items) {
    const name = basename(path);
    const relPath = names.get(name) === 1 ? name : path;
    const credit = creditFor(id, index);
    const key = JSON.stringify(credit);
    if (typeof credit === "string") issues.push({ file: relPath, issue: credit });
    else {
      const group = groups.get(key) ?? { credit, files: [] };
      group.files.push(relPath);
      groups.set(key, group);
    }
  }
  return { groups: [...groups.values()], issues };
}

export function renderCredits(result: ReturnType<typeof credits>, markdown: boolean, labels: Record<Issue | "credits" | "unresolved", string>) {
  const escape = (s: string) => markdown ? s.replace(/[\\*_[\]<>#|~!&\x60]/g, "\\$&") : s;
  const lines = [(markdown ? "# " : "") + labels.credits];
  for (const { credit, files } of result.groups) {
    lines.push("", (markdown ? "## " : "") + escape(credit.license.replace(/[\r\n]+/g, " ")));
    for (const line of credit.attribution.split(/\r\n?|\n/)) lines.push((markdown ? "> " : "") + escape(line));
    if (credit.source) lines.push(escape(credit.source));
    lines.push("");
    for (const file of files) lines.push("- " + escape(file.replace(/[\r\n]+/g, " ")));
  }
  if (result.issues.length) {
    lines.push("", (markdown ? "## " : "") + labels.unresolved);
    for (const { file, issue } of result.issues) lines.push("- " + escape(file.replace(/[\r\n]+/g, " ")) + " — " + labels[issue]);
  }
  return lines.join("\n") + "\n";
}
