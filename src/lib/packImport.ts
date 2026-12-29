import type { ImportChoice, ImportReview } from "../api";

// Only explicit labels can suggest public metadata. Never copy purchase,
// receipt or free-form document text into the fields used for credits.
export function suggestPack(review: ImportReview) {
  const fields = new Map<string, Set<string>>();
  for (const doc of review.documents) {
    for (const line of (doc.text ?? "").split(/\r?\n/)) {
      const match = /^\s*(title|creator|author|source(?: url)?|version|license|licence|attribution)\s*:\s*(.{1,240})$/i.exec(line);
      if (!match || !match[2].trim()) continue;
      const key = match[1].toLowerCase().replace("author", "creator").replace("source url", "source").replace("licence", "license");
      const values = fields.get(key) ?? new Set();
      values.add(match[2].trim());
      fields.set(key, values);
    }
  }
  function value(field: string) {
    const values = fields.get(field);
    return values?.size === 1 ? [...values][0] : "";
  }
  const licenses = review.documents.filter((d) => d.license);
  const conflict = licenses.length > 1 || (fields.get("license")?.size ?? 0) > 1;
  const file = review.archive.replace(/\.zip$/i, "");
  const version = /[ _-]v(\d+(?:\.\d+){0,3})$/i.exec(file);
  const limit = review.incomplete || conflict;
  const cover = review.items.find((i) => i.image && /^(cover|preview|banner)\./i.test(i.name.split("/").at(-1)!))
    ?? review.items.find((i) => i.image);
  const document = limit ? null : review.items.find((i) => i.ordinal === licenses[0]?.ordinal);
  const source = value("source");
  let sourceUrl = "";
  if (URL.canParse(source)) {
    const url = new URL(source);
    if (/^https?:$/.test(url.protocol) && !url.username && !url.password && !url.search && !url.hash) sourceUrl = source;
  }
  const choice: ImportChoice = {
    details: {
      title: value("title") || file.slice(0, version?.index).replace(/_/g, " "),
      version: value("version") || version?.[1] || "",
      creator: value("creator"), sourceUrl, coverId: cover?.id ?? null,
    },
    ids: review.items.flatMap((i) => i.id === null ? [] : [i.id]),
    license: limit ? "" : value("license"),
    attribution: limit ? "" : value("attribution"),
    purchase: "", documentId: document?.id ?? null,
  };
  return { choice, conflict };
}
