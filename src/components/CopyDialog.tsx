import { useEffect, useState } from "react";
import { api, errorText, type CopyPlan } from "../api";
import { bytes } from "../lib/fmt";
import { t } from "../lib/i18n";
import { useStore } from "../store";
import type { Asset } from "../types";
import { Button, Modal } from "./ui";

interface Props {
  selected: Asset[];
  visible?: Asset[];
  all?: Asset[];
  close: () => void;
}

export function CopyDialog({ selected, visible, all, close }: Props) {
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
  const [dest, setDest] = useState("");
  const [tree, setTree] = useState(false);
  const [plan, setPlan] = useState<CopyPlan | null>(null);
  const [limit, setLimit] = useState(100);
  const [busy, setBusy] = useState(false);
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

  const pick = async () => {
    try {
      const path = await api.pickFolder(t("store.copyTo", { name: title }));
      if (path) {
        reset();
        setDest(path);
        setRevision((r) => r + 1);
      }
    } catch (e) {
      setError(errorText(e));
    }
  };
  const copy = async () => {
    if (!plan || busy) return;
    setBusy(true);
    try {
      const r = await api.copyCollection(ids, dest, tree, plan.token, models);
      const s = useStore.getState();
      if (r.failed.length) {
        s.setError(t("store.copyFailed", { copied: t("store.copiedPart", { count: r.copied }), count: r.failed.length, errors: r.failed.slice(0, 3).join("; ") }));
      } else s.showToast(t("store.copied", { count: r.copied, folder: dest }));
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
  const blocked = !!plan?.bundle && (!!plan.bundle.problems.length || missing > 0);
  return (
    <Modal wide title={t("collectionsView.copyToFolder")} onClose={() => !busy && close()}
      footer={<>
        <Button disabled={busy} onClick={close}>{t("collectionsView.deleteConfirm.cancel")}</Button>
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
            <span className="text-muted">{plan.bundle.folder} · {t("assetBrowser.requiredFiles")} · {ready.filter((a) => a.required).length}</span>
            {plan.bundle.problems.map((msg, i) => <span role="alert" key={i} className="break-all text-danger">{msg}</span>)}
            {plan.bundle.warnings.map((msg, i) => <span key={i} className="break-all text-warn-fg">{msg}</span>)}
          </div>}
          <div className="max-h-60 overflow-auto rounded-lg border border-line bg-bg p-2 font-mono text-xs">
            {plan.entries.slice(0, limit).map((row) => (
              <div key={row.id} className="grid grid-cols-[1fr_auto_1fr] gap-2 py-1">
                <span dir="rtl" title={row.source} className={row.required ? "truncate text-left text-accent" : "truncate text-left text-muted"}><bdi>{row.source}</bdi></span>
                <span>→</span>
                <span className={row.error ? "break-all text-danger" : row.renamed ? "break-all text-accent" : "break-all"}>{row.error ?? row.target}</span>
              </div>
            ))}
            {plan.entries.length > limit && <Button size="sm" onClick={() => setLimit(limit + 100)}>{t("assetBrowser.more")}</Button>}
          </div>
        </>}
      </fieldset>
    </Modal>
  );
}
