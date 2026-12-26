import { ArrowLeft, ArrowRight, FileQuestion, ShieldCheck } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { api, errorText, type MissingAsset, type MissingCursor, type MissingFilter, type MissingPage, type MissingPreview } from "../api";
import { bytes } from "../lib/fmt";
import { baseName, folderOf, rootLabel } from "../lib/format";
import { t } from "../lib/i18n";
import { useStore } from "../store";
import type { Asset } from "../types";
import { Button, Modal } from "./ui";

export function MissingFiles() {
  const version = useStore((s) => s.missingVersion);
  const [count, setCount] = useState(0);
  useEffect(() => {
    if (!version) return; // Wait for the first snapshot and change listener.
    let live = true;
    api.missingCount().then((n) => { if (live) setCount(n); }, useStore.getState().setError);
    return () => { live = false; };
  }, [version]);
  if (!count) return null;
  return (
    <button type="button" className="mt-1 flex w-full items-center gap-2 rounded-lg px-3 py-2 text-warn-fg hover:bg-active"
      onClick={() => useStore.getState().setModal("missing")}>
      <FileQuestion className="size-4" /><span className="truncate">{t("sidebar.missingFiles")}</span>
      <span className="ml-auto font-mono text-xs">{count.toLocaleString()}</span>
    </button>
  );
}

const initial: MissingFilter = { root: null, query: "", protected: null };
const field = "min-w-0 rounded-lg border border-line-strong bg-bg px-3 py-2";
const refreshCount = () => useStore.setState((s) => ({ missingVersion: s.missingVersion + 1 }));

export function MissingDialog() {
  const roots = useStore((s) => s.roots);
  const assets = useStore((s) => s.assets);
  const [filter, setFilter] = useState(initial);
  const [history, setHistory] = useState<MissingCursor[]>([null]);
  const [page, setPage] = useState<MissingPage>();
  const [all, setAll] = useState(false);
  const [ids, setIds] = useState(new Set<number>());
  const [preview, setPreview] = useState<MissingPreview>();
  const [outcome, setOutcome] = useState<{ removed: number; backup: string }>();
  const [source, setSource] = useState<MissingAsset>();
  const [target, setTarget] = useState<Asset>();
  const [search, setSearch] = useState("");
  const [limit, setLimit] = useState(100);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const revision = useRef("");
  const first = useRef<HTMLInputElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);

  function selectAll(value: boolean) {
    setAll(value);
    setIds(new Set());
  }

  function reset(next: MissingFilter) {
    revision.current = "";
    setFilter(next);
    selectAll(false);
    setPage(undefined);
    setHistory([null]);
    setError("");
  }

  useEffect(() => {
    let live = true;
    const timer = setTimeout(() => {
      api.missingPage(filter, history[history.length - 1]).then((result) => {
        if (!live) return;
        if (revision.current && revision.current !== result.revision) {
          reset(filter);
          setError(t("sidebar.staleCleanup"));
          return;
        }
        revision.current = result.revision;
        setPage(result);
      }, (e) => { if (live) setError(errorText(e)); });
    }, filter.query ? 180 : 0);
    return () => { live = false; clearTimeout(timer); };
  }, [filter, history]);

  useEffect(() => {
    if (!busy) (first.current ?? cancel.current)?.focus();
  }, [preview, source, outcome, busy]);

  function back() {
    if (busy) return;
    if (preview) {
      void api.cancelMissing(preview.token).catch(useStore.getState().setError);
      setPreview(undefined);
    } else if (source) {
      setSource(undefined);
      setTarget(undefined);
      setSearch("");
      setLimit(100);
    } else {
      useStore.getState().setModal(null);
    }
    setError("");
  }

  async function apply() {
    if (busy || !page) return;
    setBusy(true);
    setError("");
    try {
      if (source && target) {
        await api.relinkAsset(source.id, target);
        await useStore.getState().reload();
        setSource(undefined);
        setTarget(undefined);
        setSearch("");
        reset(initial);
      } else if (preview) {
        const result = await api.forgetMissing(preview.token);
        setPreview(undefined);
        setOutcome(result);
        refreshCount();
      } else {
        setPreview(await api.previewMissing({ filter, revision: page.revision, all, ids: [...ids] }));
      }
    } catch (e) {
      if (!source) {
        setPreview(undefined);
        reset(filter);
        refreshCount();
      }
      setError(e === "missing_scope_changed" ? t("sidebar.staleCleanup") : errorText(e));
    } finally {
      setBusy(false);
    }
  }

  const needle = search.trim().toLowerCase();
  const candidates = source ? assets.filter((a) => a.path.toLowerCase().includes(needle)) : [];
  const selected = all || ids.size > 0;
  function location(path: string) {
    const normalized = path.replaceAll("\\", "/");
    for (const root of roots) {
      const prefix = root.path.replaceAll("\\", "/").replace(/\/?$/, "/");
      if (normalized.startsWith(prefix)) {
        return [rootLabel(roots, root.id), folderOf(normalized.slice(prefix.length))].filter(Boolean).join(" / ");
      }
    }
    return folderOf(normalized);
  }
  return (
    <Modal wide title={t("sidebar.missingFiles")} onClose={back}
      footer={<>
        <Button ref={cancel} disabled={busy} onClick={back}>{t(preview || source ? "sidebar.cancel" : "ui.close")}</Button>
        {!outcome && <Button variant={preview ? "danger" : "accent"}
          disabled={busy || !page || (source ? !target : preview ? !preview.eligible : !selected)}
          onClick={(event) => { if (event.detail < 2) void apply(); }}>
          {busy ? t("sidebar.working") : source ? t("sidebar.connectFile") : preview
            ? t("sidebar.confirmCleanup", { n: preview.eligible.toLocaleString() }) : t("sidebar.review")}
        </Button>}
      </>}>
      <div className="flex flex-col gap-3">
        {outcome ? <div role="status" className="flex flex-col items-start gap-3">
          <p className="flex items-center gap-2 font-semibold text-fg">
            <ShieldCheck className="size-5 text-accent" />{t("sidebar.cleaned", { n: outcome.removed.toLocaleString() })}
          </p>
          <p>{t("sidebar.restoreCleanup")}</p>
          <p className="break-all font-mono text-xs text-muted">{outcome.backup}</p>
          <Button onClick={() => void api.backupsFolder().then(api.revealPath).catch((e) => setError(errorText(e)))}>
            {t("settings.backups.showFolder")}
          </Button>
        </div> : preview ? <>
          <p>{t("sidebar.cleanupHint")}</p>
          <dl className="divide-y divide-line rounded-xl border border-line bg-bg px-4">
            {(["selected", "eligible", "protected", "unavailable"] as const).map((key) => (
              <div key={key} className="flex items-center justify-between gap-3 py-2.5">
                <dt>{t(`sidebar.${key}`)}</dt>
                <dd className="font-semibold tabular-nums text-fg">{preview[key].toLocaleString()}</dd>
              </div>
            ))}
          </dl>
          <p className="text-muted">{t("sidebar.keptHint")}</p>
          <p className="flex items-start gap-2"><ShieldCheck className="size-4 shrink-0 text-accent" />{t("sidebar.backupHint")}</p>
        </> : source ? <>
          <p className="break-all font-mono text-xs">{source.path} · {bytes(source.size)}</p>
          <p>{t("sidebar.chooseHint")}</p>
          <input ref={first} type="search" className={field} aria-label={t("sidebar.findReplacement")} placeholder={t("sidebar.findReplacement")}
            value={search} onChange={(e) => { setSearch(e.target.value); setLimit(100); setTarget(undefined); }} />
          <div className="max-h-[36vh] divide-y divide-line overflow-auto">
            {candidates.slice(0, limit).map((a) => (
              <label key={a.id} className="flex cursor-pointer items-center gap-2 p-2 hover:bg-active">
                <input type="radio" name="target" checked={target?.id === a.id} onChange={() => setTarget(a)} />
                <span className="break-all">{a.path}</span><span className="ml-auto shrink-0 text-xs text-muted">{bytes(a.size)}</span>
              </label>
            ))}
            {candidates.length > limit && <Button onClick={() => setLimit(limit + 100)}>{t("assetBrowser.more")}</Button>}
          </div>
        </> : <>
          <p className="text-muted">{t("sidebar.missingHint")}</p>
          <fieldset disabled={busy} className="flex min-w-0 flex-col gap-2">
            <input data-autofocus ref={first} type="search" className={field} placeholder={t("sidebar.findMissing")}
              aria-label={t("sidebar.findMissing")} value={filter.query} onChange={(e) => reset({ ...filter, query: e.target.value })} />
            <div className="grid grid-cols-2 gap-2">
              <select aria-label={t("sidebar.allRoots")} className={field} value={filter.root ?? ""}
                onChange={(e) => reset({ ...filter, root: Number(e.target.value) || null })}>
                <option value="">{t("sidebar.allRoots")}</option>
                {roots.map((r) => <option key={r.id} value={r.id}>{r.path}</option>)}
              </select>
              <select aria-label={t("sidebar.allRecords")} className={field} value={String(filter.protected)}
                onChange={(e) => reset({ ...filter, protected: e.target.value === "null" ? null : e.target.value === "true" })}>
                <option value="null">{t("sidebar.allRecords")}</option>
                <option value="false">{t("sidebar.unprotected")}</option>
                <option value="true">{t("sidebar.protected")}</option>
              </select>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-1">
              <Button size="sm" variant="ghost" disabled={!page?.rows.length} onClick={() => selectAll(!all)}>
                {t(all ? "assetBrowser.clearSelection" : "sidebar.selectMatching")}
              </Button>
              <span className="text-xs text-muted" aria-live="polite">
                {all ? (ids.size ? t("sidebar.allExcept", { n: ids.size }) : t("sidebar.allSelected")) : t("sidebar.selected") + " · " + ids.size}
              </span>
            </div>
            <div key={history.length} className="max-h-[32vh] divide-y divide-line overflow-auto rounded-xl border border-line">
              {!error && !page?.rows.length && <p className="p-4 text-center text-muted">{t(page ? "sidebar.noMatches" : "sidebar.working")}</p>}
              {page?.rows.map((a) => (
                <div key={a.id} className="flex items-center gap-2 px-3 py-2 hover:bg-active">
                  <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-3">
                    <input type="checkbox" checked={all !== ids.has(a.id)} onChange={() => {
                      const next = new Set(ids);
                      if (next.has(a.id)) next.delete(a.id); else next.add(a.id);
                      setIds(next);
                    }} />
                    <span className="min-w-0" title={a.path}>
                      <span className="block truncate font-medium text-fg">{baseName(a.path)}</span>
                      <span className="block truncate text-xs text-muted">{location(a.path)} · {bytes(a.size)}</span>
                    </span>
                  </label>
                  {a.protected && <span title={t("sidebar.protected")}><ShieldCheck aria-label={t("sidebar.protected")} className="size-4 text-warn-fg" /></span>}
                  <Button size="sm" onClick={() => setSource(a)}>{t("sidebar.connectFile")}</Button>
                </div>
              ))}
            </div>
            {(history.length > 1 || page?.next) && <div className="flex items-center justify-between">
              <Button size="sm" aria-label={t("sidebar.previousPage")} disabled={!page || history.length === 1}
                onClick={() => { setPage(undefined); setHistory(history.slice(0, -1)); }}><ArrowLeft className="size-4" /></Button>
              <span className="tabular-nums">{history.length}</span>
              <Button size="sm" aria-label={t("sidebar.nextPage")} disabled={!page?.next}
                onClick={() => { if (page?.next) { setPage(undefined); setHistory([...history, page.next]); } }}><ArrowRight className="size-4" /></Button>
            </div>}
          </fieldset>
        </>}
        {error && <p role="alert" className="break-words text-danger">{error}</p>}
      </div>
    </Modal>
  );
}
