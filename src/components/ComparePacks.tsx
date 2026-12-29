import { useEffect, useMemo, useRef, useState } from "react";
import { api, type CompareInput, type Difference, type Pack } from "../api";
import { type FolderNode, treeFor } from "../lib/folders";
import { formatLocale, t } from "../lib/i18n";
import { useStore } from "../store";
import { Button, Modal } from "./ui";

const kinds = {
  equal: "sidebar.diffEqual", renamed: "sidebar.diffRename", changed: "sidebar.diffChanged",
  left: "sidebar.diffLeft", right: "sidebar.diffRight", unknown: "sidebar.diffUnknown",
} as const;
type Choice = { label: string; input: CompareInput; key: string };
const field = "h-8 w-full min-w-0 rounded-lg border border-line-strong bg-bg px-2 text-xs text-fg";

function Source({ side, list, value, select }: {
  side: string; list: Choice[]; value?: Choice; select: (item?: Choice) => void;
}) {
  const [query, search] = useState("");
  const [limit, more] = useState(100);
  const options = useMemo(() => list.filter((a) => a.label.toLowerCase().includes(query.trim().toLowerCase())), [list, query]);
  return (
    <fieldset className="min-w-0 flex-1 space-y-1.5">
      <legend className="text-sm font-semibold">{side}</legend>
      <input type="search" className={field} aria-label={side + " " + t("sidebar.comparePick")}
        placeholder={t("sidebar.comparePick")} value={query}
        onChange={(e) => { search(e.target.value); select(undefined); more(100); }} />
      <select size={4} className={field + " min-h-24 px-0 py-1"} aria-label={side} value={value?.key ?? ""}
        onChange={(e) => select(list.find((a) => a.key === e.target.value))}>
        {options.slice(0, limit).map((a) => <option key={a.key} title={a.label} value={a.key} className="px-2 py-1">{a.label}</option>)}
      </select>
      {options.length > limit && <Button variant="ghost" size="sm" onClick={() => more(limit + 100)}>{t("sidebar.compareMore")}</Button>}
      {value && <p className="break-all text-xs text-muted">{value.label}</p>}
    </fieldset>
  );
}

function Report({ rows }: { rows: Difference[] }) {
  const [kind, filter] = useState<Difference["kind"] | "all">("all");
  const [query, search] = useState("");
  const [limit, show] = useState(100);
  const counts = useMemo(() => {
    const map = new Map<string, number>();
    for (const { kind } of rows) map.set(kind, (map.get(kind) ?? 0) + 1);
    return map;
  }, [rows]);
  const visible = useMemo(() => {
    const term = query.trim().toLowerCase();
    return rows.filter((r) => (kind === "all" || kind === r.kind) &&
      (!term || r.left?.toLowerCase().includes(term) || r.right?.toLowerCase().includes(term)));
  }, [rows, kind, query]);
  return <>
    <div className="my-2 flex flex-wrap items-center gap-1">
      {(["all", ...Object.keys(kinds)] as (typeof kind)[]).map((k) => <button type="button" key={k}
        aria-pressed={kind === k} className="rounded-lg border border-line-strong px-2 py-1 text-xs tabular-nums aria-pressed:border-accent aria-pressed:bg-accent/15"
        onClick={() => { filter(k); show(100); }}>
        {k === "all" ? t("sidebar.diffAll") : t(kinds[k])} {(k === "all" ? rows.length : counts.get(k) ?? 0).toLocaleString(formatLocale())}
      </button>)}
    </div>
    <input type="search" className={field} placeholder={t("sidebar.compareSearch")} aria-label={t("sidebar.compareSearch")}
      value={query} onChange={(e) => { search(e.target.value); show(100); }} />
    <div className="mt-2 max-h-[30vh] overflow-auto" tabIndex={0}>
      <table className="w-full table-fixed text-left text-xs">
        <thead className="sticky top-0 bg-field"><tr><th className="w-28">{visible.length.toLocaleString(formatLocale())}</th><th>A</th><th>B</th></tr></thead>
        <tbody>{visible.slice(0, limit).map((r, i) => (
          <tr key={i} className="border-t border-line">
            <td className="py-2 pr-2 text-muted">{t(kinds[r.kind])}</td>
            <td className="pr-2 break-all">{r.left ?? "—"}</td><td className="break-all">{r.right ?? "—"}</td>
          </tr>
        ))}</tbody>
      </table>
      {limit < visible.length && <Button variant="outline" onClick={() => show(limit + 100)}>{t("sidebar.compareMore")}</Button>}
    </div>
  </>;
}

export function ComparePacks({ packs, onClose }: { packs: Pack[]; onClose: () => void }) {
  const assets = useStore((s) => s.assets);
  const roots = useStore((s) => s.roots);
  const choices = useMemo(() => {
    const list: Choice[] = packs.map((p) => ({ key: "p" + p.id, input: { type: "pack", id: p.id },
      label: t("sidebar.packs") + " · " + p.title + " " + p.version + " (#" + p.id + ")" }));
    const paths = new Map(roots.map((r) => [r.id, r.path]));
    for (const a of assets) if (a.ext === "zip") list.push({
      key: "z" + a.id, input: { type: "zip", id: a.id }, label: "ZIP · " + paths.get(a.rootId) + "/" + a.relPath,
    });
    const add = (n: FolderNode) => {
      if (!n.count) return;
      list.push({ key: "f" + n.key, label: paths.get(n.rootId) + "/" + n.path, input: { type: "folder", root: n.rootId, path: n.path } });
      n.children.forEach(add);
    };
    treeFor(assets, roots).forEach(add);
    return list;
  }, [assets, roots, packs]);
  const [left, a] = useState<Choice>();
  const [right, b] = useState<Choice>();
  const [rows, report] = useState<Difference[]>();
  const [error, fail] = useState("");
  const [busy, setBusy] = useState(false);
  const request = useRef<string | null>(null);
  function cancel() {
    if (request.current) void api.cancelCopy(request.current).catch(useStore.getState().setError);
    request.current = null;
  }
  useEffect(() => {
    a(undefined); b(undefined); report(undefined); setBusy(false); fail("");
    return cancel;
  }, [choices]);
  async function compare() {
    if (!left || !right || request.current) return;
    const token = crypto.randomUUID();
    request.current = token;
    setBusy(true); fail(""); report(undefined);
    try {
      const result = await api.comparePacks(left.input, right.input, token);
      if (request.current === token) report(result);
    } catch (e) {
      if (request.current === token) fail(t(e === "changed" ? "sidebar.compareChanged" : "sidebar.compareUnavailable"));
    } finally {
      if (request.current === token) { request.current = null; setBusy(false); }
    }
  }
  return <Modal title={t("sidebar.compareTitle")} wide onClose={onClose}
    footer={<>
      {busy && <span role="status" className="mr-auto text-xs text-muted">{t("sidebar.compareBusy")}</span>}
      <Button variant="outline" onClick={() => { if (busy) { cancel(); setBusy(false); } else onClose(); }}>{t("sidebar.cancel")}</Button>
      <Button disabled={busy || !left || !right || left.key === right.key} onClick={compare}>{t("sidebar.compareRun")}</Button>
    </>}>
    <p className="mb-3 text-sm text-muted">{t("sidebar.compareHelp")}</p>
    <fieldset disabled={busy} className="flex min-w-0 flex-wrap gap-4">
      <Source side="A" list={choices} value={left} select={(v) => { a(v); report(undefined); }} />
      <Source side="B" list={choices} value={right} select={(v) => { b(v); report(undefined); }} />
    </fieldset>
    {error && <p role="alert" className="py-2 text-sm text-danger">{error}</p>}
    {rows && <Report rows={rows} />}
  </Modal>;
}
