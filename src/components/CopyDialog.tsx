import { useEffect, useRef, useState } from "react";
import { api, errorText, type CopyPlan, type Project } from "../api";
import { bytes } from "../lib/fmt";
import { rootLabel } from "../lib/format";
import { t } from "../lib/i18n";
import { useStore } from "../store";
import type { Asset } from "../types";
import { bundleCredits } from "./Credits";
import { Button, Modal } from "./ui";

function previewCredits(plan: CopyPlan) {
  return bundleCredits(plan.entries.flatMap((e) => e.target ? [{ id: e.id, relPath: e.target.replaceAll("\\", "/") }] : []));
}

interface Props {
  selected: Asset[];
  destination?: string;
  visible?: Asset[];
  all?: Asset[];
  close: () => void;
}

export function CopyDialog({ selected, destination, visible, all, close }: Props) {
  // Freeze membership while scans, smart collection rules and filters keep updating in the background.
  const [choices] = useState(() => {
    const options = [{ title: t("peek.selected", { count: selected.length }), items: selected }];
    if (visible) options.push({ title: t("assetBrowser.visible") + " · " + visible.length, items: visible });
    if (all) options.push({ title: t("assetBrowser.entire") + " · " + all.length, items: all });
    return options.map(({ title, items }) => ({
      title, ids: items.map((a) => a.id), hasModel: items.some((a) => ["gltf", "obj", "mtl"].includes(a.ext)),
    }));
  });
  const [scope, setScope] = useState(() => Math.max(0, choices.findIndex((c) => c.ids.length > 0)));
  const { ids, title, hasModel } = choices[scope];
  const [includeModels, setIncludeModels] = useState(false);
  const models = hasModel && includeModels;
  const [includeCredits, setIncludeCredits] = useState(false);
  const [credits, setCredits] = useState<string>();
  const wantsCredits = models && includeCredits;
  const [dest, setDest] = useState(destination ?? "");
  const [projects, setProjects] = useState<Project[]>([]);
  const [tree, setTree] = useState(false);
  const [plan, setPlan] = useState<CopyPlan | null>(null);
  const [limit, setLimit] = useState(100);
  const [busy, setBusy] = useState(false);
  const cancelRequested = useRef(false);
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  const reset = () => {
    setPlan(null);
    setLimit(100);
    setError("");
  };
  useEffect(() => {
    if (!dest) return;
    let live = true;
    api.previewCopy(ids, dest, tree, models).then(
      (next) => live && setPlan(next),
      (e) => live && setError(errorText(e)),
    );
    return () => { live = false; };
  }, [dest, ids, tree, revision, models]);

  useEffect(() => {
    setCredits(undefined);
    if (!wantsCredits || !plan?.bundle) return;
    let live = true;
    previewCredits(plan).then((text) => live && setCredits(text), (e) => live && setError(errorText(e)));
    return () => { live = false; };
  }, [plan, wantsCredits]);

  useEffect(() => {
    let live = true;
    api.listProjects().then((rows) => live && setProjects(rows), (e) => live && setError(errorText(e)));
    return () => { live = false; };
  }, []);

  const choose = (path: string) => {
    reset();
    setDest(path);
    setRevision((r) => r + 1);
  };
  const pick = async () => {
    try {
      const path = await api.pickFolder(t("store.copyTo", { name: title }));
      if (path) choose(path);
    } catch (e) {
      setError(errorText(e));
    }
  };
  const cancel = () => {
    if (!busy || !plan) return close();
    cancelRequested.current = true;
    void api.cancelCopy(plan.token).catch((e) => setError(errorText(e)));
  };
  const copy = async () => {
    if (!plan || busy) return;
    cancelRequested.current = false;
    setBusy(true);
    try {
      if (wantsCredits && await previewCredits(plan) !== credits) throw t("sidebar.changedCredits");
      if (cancelRequested.current) return close();
      const r = await api.copyCollection(ids, dest, tree, plan.token, models, wantsCredits ? credits : undefined);
      const s = useStore.getState();
      if (r.failed.length) {
        s.setError(t("store.copyFailed", { copied: t("store.copiedPart", { count: r.copied }), count: r.failed.length, errors: r.failed.slice(0, 3).join("; ") }));
      } else if (r.canceled) s.showToast(t("assetBrowser.stopped") + " · " + t("store.copiedPart", { count: r.copied }));
      else s.showToast(t("store.copied", { count: r.copied, folder: dest }));
      close();
    } catch (e) {
      setError(e === "Copy plan changed" ? t("assetBrowser.stale") : errorText(e));
      setPlan(null);
      setRevision((r) => r + 1);
    } finally {
      setBusy(false);
    }
  };
  const ready = plan?.entries.filter((e) => e.target) ?? [];
  const renamed = ready.filter((e) => e.renamed).length;
  const missing = (plan?.entries.length ?? 0) - ready.length;
  const blocked = !!plan?.bundle && (!!plan.bundle.problems.length || missing > 0 || (wantsCredits && !credits));
  return (
    <Modal wide title={t("collectionsView.copyToFolder")} onClose={() => !busy && close()}
      footer={<>
        <Button onClick={cancel}>{t("collectionsView.deleteConfirm.cancel")}</Button>
        <Button variant="accent" disabled={!ready.length || busy || blocked} onClick={copy}>
          {t("assetBrowser.copy")}{plan && " · " + ready.length}{busy && "…"}
        </Button>
      </>}>
      <fieldset disabled={busy} className="flex min-w-0 flex-col gap-3">
        <div className="flex flex-wrap gap-4">
          {choices.map(({ title, ids }, i) => (
            <label key={i} className="flex items-center gap-2">
              <input type="radio" name="copyScope" disabled={!ids.length} checked={scope === i}
                onChange={() => { reset(); setScope(i); }} />{title}
            </label>
          ))}
        </div>
        <label className="flex items-center gap-2">
          <input type="checkbox" checked={models || tree} disabled={models} onChange={() => { reset(); setTree(!tree); }} />
          {t("assetBrowser.preserve")}
        </label>
        {hasModel && <label className="flex items-center gap-2">
          <input type="checkbox" checked={models} onChange={() => { reset(); setIncludeModels(!models); }} />
          {t("assetBrowser.modelFiles")}
        </label>}
        {models && <label className="flex items-center gap-2">
          <input type="checkbox" checked={includeCredits} onChange={() => { setError(""); setIncludeCredits(!includeCredits); }} />
          {t("sidebar.credits")} · Markdown
        </label>}
        {projects.length > 0 && (
          <label className="flex min-w-0 items-center gap-3">
            <span className="shrink-0">{t("sidebar.projectDestination")}</span>
            <select className="min-w-0 flex-1 truncate rounded-lg border border-line bg-bg px-2 py-1.5"
              value={projects.find((p) => p.path === dest)?.path ?? ""} onChange={(e) => choose(e.target.value)}>
              <option value="">—</option>
              {projects.map((p) => <option key={p.id} value={p.path} title={p.path}>{rootLabel(projects, p.id) || p.path}</option>)}
            </select>
          </label>
        )}
        <div className="flex items-center gap-3">
          <Button data-autofocus onClick={pick}>{t("viewers.export.chooseFolder")}</Button>
          <span title={dest} className="truncate font-mono text-xs">{dest}</span>
        </div>
        {error && <p role="alert" className="text-danger">{error}</p>}
        {dest && !plan && !error && <span role="status">…</span>}
        {plan && <>
          <p role="status" className="text-xs">
            {t("collectionsView.summary", { count: ready.length, size: bytes(ready.reduce((n, a) => n + a.size, 0)) })}
            {!!renamed && " · " + t("assetBrowser.renamed", { count: renamed })}
            {!!missing && <span className="text-danger"> · {t("assetBrowser.missing", { count: missing })}</span>}
          </p>
          {plan.bundle && <div className="flex max-h-36 flex-col gap-1 overflow-auto text-xs">
            <span className="text-muted">{plan.bundle.folder} · <span className="text-accent">{t("assetBrowser.requiredFiles")} · {ready.filter((a) => a.required).length}</span></span>
            {plan.bundle.problems.map((msg, i) => <span role="alert" key={i} className="break-all text-danger">{msg}</span>)}
            {plan.bundle.warnings.map((msg, i) => <span key={i} className="break-all text-warn-fg">{msg}</span>)}
          </div>}
          <div className="max-h-60 overflow-auto rounded-lg border border-line bg-bg p-2 font-mono text-xs">
            {plan.entries.slice(0, limit).map((row) => (
              plan.bundle && row.target ? (
                <div key={row.id} title={row.source} className="flex items-start gap-2 px-1 py-1">
                  <span className={row.required ? "break-all text-accent" : "break-all"}>{row.target.replaceAll("\\", "/").slice(plan.bundle.folder.length + 1)}</span>
                  <span className="ml-auto shrink-0 text-muted">{bytes(row.size)}</span>
                </div>
              ) : <div key={row.id} className="grid grid-cols-[1fr_auto_1fr] gap-2 py-1">
                <span dir="rtl" title={row.source} className={row.required ? "truncate text-left text-accent" : "truncate text-left text-muted"}><bdi>{row.source}</bdi></span>
                <span>→</span>
                <span className={row.error ? "break-all text-danger" : row.renamed ? "break-all text-accent" : "break-all"}>{row.error ?? row.target}</span>
              </div>
            ))}
            {plan.entries.length > limit && <Button size="sm" onClick={() => setLimit(limit + 100)}>{t("assetBrowser.more")}</Button>}
          </div>
          {wantsCredits && credits && <details className="text-xs">
            <summary className="cursor-pointer text-muted">{t("sidebar.credits")} · Markdown</summary>
            <pre className="mt-2 max-h-36 overflow-auto rounded-lg bg-bg p-3 break-words whitespace-pre-wrap">{credits}</pre>
          </details>}
        </>}
      </fieldset>
    </Modal>
  );
}
