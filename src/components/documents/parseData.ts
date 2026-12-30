import { parseDocument } from "yaml";

export type TreeItem = { key: string; value: string; children?: TreeItem[]; path: number };
export type DataResult = { table: string[][] } | { tree: TreeItem };

/** RFC-style quoted fields. Retain formulas, whitespace and newlines as literal strings. */
export function readRows(input: string, separator: string) {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  let closed = false;
  let cells = 0;
  for (let i = 0; i <= input.length; i++) {
    const c = input[i];
    if (quoted) {
      if (c === undefined) throw Error("quote");
      if (c !== '"') cell += c;
      else if (input[i + 1] === '"') {
        cell += '"';
        i++;
      } else {
        quoted = false;
        closed = true;
      }
    } else if (c === separator || c === "\n" || c === "\r" || c === undefined) {
      if (c === undefined && !row.length && !cell && !closed && rows.length) break;
      if (++cells > 60000 || row.length >= 128) throw Error("limit");
      row.push(cell);
      closed = false;
      cell = "";
      if (c !== separator) {
        if (c === "\r" && input[i + 1] === "\n") i++;
        if (rows.length >= 20000) throw Error("limit");
        rows.push(row);
        row = [];
      }
    } else if (closed) throw Error("quote");
    else if (c === '"') {
      if (cell) throw Error("quote");
      quoted = true;
    } else cell += c;
    if (cell.length > 65536) throw Error("limit");
  }
  return rows;
}

export function parseData(raw: string, ext: string): DataResult {
  const text = raw.replace(/^\ufeff/, "");
  if (ext === "csv" || ext === "tsv") return { table: readRows(text, ext === "csv" ? "," : "\t") };
  let obj: unknown;
  if (ext === "json") {
    obj = JSON.parse(text);
  } else {
    if (text.length > 262144) throw Error("limit");
    const doc = parseDocument(text, { schema: "core", resolveKnownTags: false, strict: true });
    if (doc.errors.length || doc.warnings.length) throw Error("yaml");
    obj = doc.toJS({ maxAliasCount: 0 });
  }
  let count = 0;
  function convert(key: string, value: unknown, depth = 0): TreeItem {
    const path = ++count;
    if (depth > 40 || count > 12000) throw Error("limit");
    if (typeof value === "object" && value !== null) {
      const children = Object.entries(value).map(([k, v]) => convert(k, v, depth + 1));
      return { key, path, value: Array.isArray(value) ? "[" + children.length + "]" : "{ " + children.length + " }", children };
    }
    if (typeof value === "number" && (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value)))) throw Error("number");
    return { key, path, value: JSON.stringify(value) };
  }
  return { tree: convert("$", obj) };
}
