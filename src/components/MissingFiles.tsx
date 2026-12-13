import { FileQuestion } from "lucide-react";
import { useEffect, useState } from "react";
import { api, errorText, type MissingAsset } from "../api";
import { bytes } from "../lib/fmt";
import { t } from "../lib/i18n";
import { useStore } from "../store";
import type { Asset } from "../types";
import { Button, Modal } from "./ui";

export function MissingFiles() {
  // Collections refresh after each completed scan, watcher batch and full reload.
  const collections = useStore((s) => s.collections);
  const assets = useStore((s) => s.assets);
  const [missing, setMissing] = useState<MissingAsset[]>([]);
  const [open, setOpen] = useState(false);
  const [source, setSource] = useState<MissingAsset | null>(null);
  const [target, setTarget] = useState<Asset | null>(null);
  const [forget, setForget] = useState(false);
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(100);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    let live = true;
    api.listMissing().then((rows) => {
      if (!live) return;
      setMissing(rows);
      if (!rows.length) setOpen(false);
    }, useStore.getState().setError);
    return () => { live = false; };
  }, [collections]);

  useEffect(() => setLimit(100), [source, query]);
  function reset() {
    setQuery("");
    setError("");
    setForget(false);
    setTarget(null);
    setSource(null);
  }
  const close = () => {
    if (busy) return;
    reset();
    setOpen(false);
  };
  async function apply() {
    if (busy || !source) return;
    setBusy(true);
    try {
      if (forget) await api.forgetMissing(source.id);
      else if (target) await api.relinkAsset(source.id, target);
      await useStore.getState().reload();
      reset();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }
  if (!missing.length) return null;
  const needle = query.trim().toLowerCase();
  const matches = (a: MissingAsset) => !needle || a.path.toLowerCase().includes(needle);
  const search = source ? t("sidebar.findReplacement") : t("sidebar.findMissing");
  const candidates = source ? assets.filter(matches) : [];
  const records = source ? [] : missing.filter(matches);
  return <>
    <button type="button" className="mt-1 flex w-full items-center gap-2 rounded-lg px-3 py-2 text-warn-fg hover:bg-active"
      onClick={() => { reset(); setOpen(true); }}>
      <FileQuestion className="size-4" /><span className="truncate">{t("sidebar.missingFiles")}</span>
      <span className="ml-auto font-mono text-xs">{missing.length}</span>
    </button>
    {open && <Modal wide title={t("sidebar.missingFiles")} onClose={close}
      footer={<>
        <Button disabled={busy} onClick={source ? reset : close}>{t("sidebar.cancel")}</Button>
        {source && <Button variant={forget ? "danger" : "accent"} disabled={busy || (!forget && !target)} onClick={() => void apply()}>
          {forget ? t("sidebar.forget") : t("sidebar.connectFile")}
        </Button>}
      </>}>
      <div className="flex flex-col gap-3">
        {source && <p className="break-all font-mono text-xs">{source.path} · {bytes(source.size)}</p>}
        <p className="text-muted">{t(forget ? "sidebar.forgetHint" : source ? "sidebar.chooseHint" : "sidebar.missingHint")}</p>
        {!forget && <>
          <input data-autofocus type="search" aria-label={search} placeholder={search} value={query}
            className="rounded-lg border border-line-strong bg-bg px-3 py-2"
            onChange={(e) => { setQuery(e.target.value); setTarget(null); }} />
          <div className="max-h-[36vh] overflow-auto divide-y divide-line">
            {source ? candidates.slice(0, limit).map((a) => (
              <label key={a.id} className="flex cursor-pointer items-center gap-2 p-2 hover:bg-active">
                <input type="radio" name="target" checked={target?.id === a.id} onChange={() => setTarget(a)} />
                <span className="break-all">{a.path}</span><span className="ml-auto shrink-0 text-xs text-muted">{bytes(a.size)}</span>
              </label>
            )) : records.slice(0, limit).map((a) => (
              <div key={a.id} className="flex items-center gap-2 py-2">
                <span className="mr-auto break-all">{a.path}</span>
                <Button size="sm" onClick={() => { setQuery(""); setSource(a); }}>{t("sidebar.connectFile")}</Button>
                <Button size="sm" variant="ghost" onClick={() => { setSource(a); setForget(true); }}>{t("sidebar.forget")}</Button>
              </div>
            ))}
            {candidates.length + records.length > limit && <Button onClick={() => setLimit(limit + 100)}>{t("assetBrowser.more")}</Button>}
          </div>
        </>}
        {error && <p role="alert" className="text-danger">{error}</p>}
      </div>
    </Modal>}
  </>;
}
