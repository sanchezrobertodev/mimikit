import clsx from "clsx";
import { CheckCircle2, ChevronRight, FileQuestion, Folder, FolderOpen, FolderSearch, Search } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { api, errorText, type MissingAsset } from "../api";
import { bytes, num } from "../lib/fmt";
import { ancestorKeys, buildTree, type FolderNode } from "../lib/folders";
import { baseName, folderOf } from "../lib/format";
import { t } from "../lib/i18n";
import { missingIn, originalFolder } from "../lib/missing";
import { useStore } from "../store";
import type { Asset, FolderFilter } from "../types";
import { MissingBatch, type Batch } from "./MissingBatch";
import { Button, Label, Modal, Segmented } from "./ui";

const PAGE = 100;

export function MissingFiles({ rail }: { rail: boolean }) {
  // Collections refresh after each completed scan, watcher batch and full reload.
  const collections = useStore((s) => s.collections);
  const [missing, setMissing] = useState<MissingAsset[]>([]);
  const [open, setOpen] = useState(false);
  const request = useRef(0);
  async function refresh() {
    const current = ++request.current;
    try {
      const rows = await api.listMissing();
      if (current === request.current) setMissing(rows);
    } catch (e) {
      if (current === request.current) useStore.getState().setError(e);
    }
  }
  useEffect(() => {
    void refresh();
    return () => { request.current++; };
  }, [collections]);

  const pending = useMemo(() => missing.reduce((n, a) => n + Number(!a.ignored), 0), [missing]);
  if (!missing.length && !open) return null;
  return (
    <>
      <button
        type="button"
        title={rail ? t("sidebar.missingFiles") : undefined}
        className={clsx(
          "relative mt-1 flex flex-none items-center gap-2 rounded-lg hover:bg-active",
          rail ? "size-9 self-center justify-center" : "w-full px-3 py-2",
          pending ? "text-warn-fg" : "text-muted",
        )}
        onClick={() => setOpen(true)}
      >
        <FileQuestion aria-hidden className="size-4" />
        <span className={rail ? "sr-only" : "truncate"}>{t("sidebar.missingFiles")}</span>
        <span className={rail ? "sr-only" : "ml-auto font-mono text-xs"}>{num(pending)}</span>
        {rail && pending > 0 && <span aria-hidden className="absolute top-1 right-1 size-1.5 rounded-full bg-warn-fg" />}
      </button>
      {open && <MissingDialog files={missing} onClose={() => setOpen(false)} refresh={refresh} />}
    </>
  );
}

type Action = { kind: "forget" | "single"; file: MissingAsset } | Batch;

function MissingDialog({ files, onClose, refresh }: {
  files: MissingAsset[];
  onClose: () => void;
  refresh: () => Promise<void>;
}) {
  const roots = useStore((s) => s.roots);
  const [ignored, setIgnored] = useState(() => files.every((a) => a.ignored));
  const [folder, setFolder] = useState<FolderFilter | null>(null);
  const [recursive, setRecursive] = useState(true);
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(PAGE);
  const [action, setAction] = useState<Action | null>(null);
  const [message, setMessage] = useState("");
  const pending = useMemo(() => files.filter((a) => !a.ignored).length, [files]);
  const group = useMemo(() => files.filter((a) => a.ignored === ignored), [files, ignored]);
  const tree = useMemo(() => buildTree(group, roots).filter((n) => n.count), [group, roots]);
  const records = useMemo(() => missingIn(group, folder, recursive, query), [group, folder, recursive, query]);
  const path = folder ? originalFolder(roots, folder) : t("sidebar.recovery.all");
  useEffect(() => setLimit(PAGE), [folder, recursive, query, ignored]);

  function select(next: FolderFilter | null) {
    setFolder(next);
    setMessage("");
  }
  async function done(result: string) {
    if (action?.kind === "single" || action?.kind === "relink" || action?.kind === "forget") await useStore.getState().reload();
    await refresh();
    setMessage(result);
    setAction(null);
  }
  const back = () => setAction(null);
  if (action) {
    if ("file" in action) {
      return <SingleFile source={action.file} forget={action.kind === "forget"} back={back} done={done} />;
    }
    return <MissingBatch batch={action} back={back} done={done} />;
  }

  const toggleLabel = t(ignored ? "sidebar.recovery.restore" : "sidebar.recovery.ignore");
  const review = (items: MissingAsset[]) => setAction({ kind: ignored ? "restore" : "ignore", files: items, path });
  function reviewForget() {
    const scope = [
      t(ignored ? "sidebar.recovery.ignored" : "sidebar.recovery.pending"),
      folder && recursive && t("sidebar.recovery.descendants"),
      query.trim() && `“${query.trim()}”`,
    ].filter(Boolean).join(" · ");
    setAction({ kind: "forget", files: records, path, scope });
  }
  return (
    <Modal
      pages
      title={t("sidebar.missingFiles")}
      onClose={onClose}
      footer={
        <div className="flex w-full flex-wrap items-center justify-end gap-2">
          <span className="mr-auto text-xs text-muted">{t("sidebar.recovery.inScope", { total: records.length })}</span>
          <Button onClick={onClose}>{t("ui.close")}</Button>
          <Button variant="danger" disabled={!records.length} onClick={reviewForget}>
            {t("sidebar.recovery.forgetBatch")}
          </Button>
          <Button disabled={!records.length} onClick={() => review(records)}>
            {t(ignored ? "sidebar.recovery.restoreBatch" : "sidebar.recovery.ignoreBatch")}
          </Button>
          <Button variant="accent" disabled={!folder || !records.length} title={folder ? undefined : t("sidebar.recovery.pickSource")}
            onClick={() => folder && setAction({ kind: "relink", files: records, path, folder })}>
            <FolderSearch aria-hidden className="size-4" /> {t("sidebar.recovery.relinkBatch")}
          </Button>
        </div>
      }
    >
      <div className="flex min-w-0 flex-1 flex-col">
        <div className="flex items-center gap-4 border-b border-line-soft px-5 pb-3">
          <Segmented
            label={t("sidebar.missingFiles")}
            value={ignored ? "ignored" : "pending"}
            options={[
              { value: "pending", label: `${t("sidebar.recovery.pending")} ${num(pending)}` },
              { value: "ignored", label: `${t("sidebar.recovery.ignored")} ${num(files.length - pending)}` },
            ]}
            onChange={(value) => { setIgnored(value === "ignored"); select(null); setQuery(""); }}
          />
          <label className="focus-ring-within flex min-w-0 flex-1 items-center gap-2 rounded-lg border border-line-strong bg-bg px-2.5">
            <Search aria-hidden className="size-4 text-muted" />
            <input data-autofocus type="search" aria-label={t("sidebar.findMissing")} placeholder={t("sidebar.findMissing")}
              className="h-8 min-w-0 flex-1 bg-transparent focus-visible:outline-none" value={query}
              onChange={(e) => { setQuery(e.target.value); setMessage(""); }} />
          </label>
        </div>
        <div className="grid min-h-0 flex-1 grid-cols-[240px_minmax(0,1fr)] border-b border-line-soft">
          <FolderScope key={String(ignored)} tree={tree} selected={folder} total={group.length} onSelect={select} />
          <div className="flex min-h-0 min-w-0 flex-col">
            <div className="flex flex-none items-center gap-3 border-b border-line-soft px-4 py-3">
              <span dir="rtl" className="min-w-0 flex-1 truncate text-left font-medium" title={path}><bdi>{path}</bdi></span>
              {folder && <label className="flex shrink-0 items-center gap-1.5 text-xs text-muted">
                <input type="checkbox" checked={recursive} onChange={(e) => { setRecursive(e.target.checked); setMessage(""); }} />
                {t("sidebar.recovery.descendants")}
              </label>}
            </div>
            {message && <p role="status" className="flex items-center gap-2 bg-active px-4 py-2 text-xs">
              <CheckCircle2 aria-hidden className="size-4 shrink-0 text-accent" />{message}
            </p>}
            <div key={JSON.stringify([folder, query, recursive])} className="min-h-0 flex-1 divide-y divide-line-soft overflow-auto px-4">
              {records.slice(0, limit).map((a) => (
                <div key={a.id} className="flex items-center gap-1 py-2.5">
                  <div className="mr-auto min-w-0">
                    <div className="flex items-baseline gap-2">
                      <span className="truncate font-medium" title={a.path}>{baseName(a.relPath)}</span>
                      <span className="shrink-0 text-xs text-faint">{bytes(a.size)}</span>
                    </div>
                    <button type="button" dir="rtl" title={a.path} aria-label={t("sidebar.recovery.locate", { path: a.path })}
                      className="mt-0.5 block max-w-full truncate text-left text-xs text-muted hover:text-accent hover:underline"
                      onClick={() => { setQuery(""); select({ rootId: a.rootId, path: folderOf(a.relPath) }); }}>
                      <bdi>{originalFolder(roots, { rootId: a.rootId, path: folderOf(a.relPath) })}</bdi>
                    </button>
                  </div>
                  <Button size="sm" onClick={() => setAction({ kind: "single", file: a })}>{t("sidebar.connectFile")}</Button>
                  <Button size="sm" variant="ghost" onClick={() => review([a])}>{toggleLabel}</Button>
                  <Button size="sm" variant="ghost" className="hover:text-danger" onClick={() => setAction({ kind: "forget", file: a })}>{t("sidebar.forget")}</Button>
                </div>
              ))}
              {records.length > limit && <Button className="my-2" onClick={() => setLimit(limit + PAGE)}>{t("assetBrowser.more")}</Button>}
              {!records.length && <p className="py-14 text-center text-muted">{t("sidebar.recovery.empty")}</p>}
            </div>
            <p className="border-t border-line-soft px-4 py-2.5 text-xs text-muted">
              {t(!folder ? "sidebar.recovery.pickSource" : ignored ? "sidebar.recovery.ignoredHint" : "sidebar.missingHint")}
            </p>
          </div>
        </div>
      </div>
    </Modal>
  );
}

function FolderScope({ tree, selected, total, onSelect }: {
  tree: FolderNode[];
  selected: FolderFilter | null;
  total: number;
  onSelect: (folder: FolderFilter | null) => void;
}) {
  const [expanded, setExpanded] = useState(new Map<string, boolean>());
  const activeRow = useRef<HTMLButtonElement>(null);
  const roots = useStore((s) => s.roots);
  useEffect(() => {
    if (selected) setExpanded((prev) => {
      const next = new Map(prev);
      for (const key of ancestorKeys(selected)) next.set(key, true);
      return next;
    });
  }, [selected]);
  useEffect(() => {
    if (!selected) return;
    const frame = requestAnimationFrame(() => activeRow.current?.scrollIntoView({ block: "nearest" }));
    return () => cancelAnimationFrame(frame);
  }, [selected]);
  function branch(n: FolderNode, depth: number) {
    const open = expanded.get(n.key) ?? depth === 0;
    const active = selected?.rootId === n.rootId && selected.path === n.path;
    const Icon = active ? FolderOpen : Folder;
    return (
      <div key={n.key}>
        <div className="flex items-center" style={{ paddingLeft: Math.min(5, depth) * 10 }}>
          {n.children.length > 0 ? (
            <button type="button" aria-label={t("sidebar.folder.subfolders", { name: n.name })} aria-expanded={open}
              className="flex size-6 shrink-0 items-center justify-center rounded text-muted -outline-offset-2 hover:bg-active"
              onClick={() => setExpanded((prev) => new Map(prev).set(n.key, !open))}>
              <ChevronRight aria-hidden className={clsx("size-3.5", open && "rotate-90")} />
            </button>
          ) : <span className="w-6 shrink-0" />}
          <button type="button" ref={active ? activeRow : undefined} aria-current={active ? "page" : undefined} title={originalFolder(roots, n)}
            className={clsx("flex h-8 min-w-0 flex-1 items-center gap-2 rounded-lg px-2 text-left -outline-offset-2", active ? "bg-active font-medium" : "text-fg-2 hover:bg-hover")}
            onClick={() => onSelect({ rootId: n.rootId, path: n.path })}>
            <Icon aria-hidden className={clsx("size-3.5 shrink-0", active ? "text-accent" : "text-muted")} />
            <span dir="rtl" className="truncate"><bdi>{n.name}</bdi></span>
            <span className="ml-auto font-mono text-xs text-muted">{num(n.count)}</span>
          </button>
        </div>
        {open && n.children.map((child) => branch(child, depth + 1))}
      </div>
    );
  }
  return (
    <nav aria-label={t("sidebar.recovery.original")} className="min-h-0 overflow-auto border-r border-line-soft bg-panel px-2 py-3">
      <Label className="block px-3 pb-2">{t("sidebar.recovery.original")}</Label>
      <button type="button" aria-current={!selected ? "page" : undefined} onClick={() => onSelect(null)}
        className={clsx("mb-1 flex h-8 w-full items-center justify-between rounded-lg px-3", !selected ? "bg-active font-medium" : "hover:bg-hover")}>
        {t("sidebar.recovery.all")}<span className="font-mono text-xs text-muted">{num(total)}</span>
      </button>
      {tree.map((n) => branch(n, 0))}
    </nav>
  );
}

function SingleFile({ source, forget, back, done }: {
  source: MissingAsset;
  forget: boolean;
  back: () => void;
  done: (message: string) => Promise<void>;
}) {
  const assets = useStore((s) => s.assets);
  const [target, setTarget] = useState<Asset | null>(null);
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(PAGE);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const needle = query.trim().toLowerCase();
  const candidates = forget ? [] : assets.filter((a) => !needle || a.path.toLowerCase().includes(needle));
  const close = () => { if (!busy) back(); };
  async function apply() {
    if (busy) return;
    setBusy(true);
    try {
      if (forget) {
        const removed = await api.forgetMissing([source]);
        await done(removed ? "" : t("sidebar.recovery.changed"));
      } else if (target) {
        await api.relinkAsset(source.id, target);
        await done(t("sidebar.recovery.relinked", { total: 1 }));
      }
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal wide title={t(forget ? "sidebar.forget" : "sidebar.connectFile")} onClose={close}
      footer={<>
        <Button disabled={busy} onClick={close}>{t("sidebar.cancel")}</Button>
        <Button variant={forget ? "danger" : "accent"} disabled={busy || (!forget && !target)} onClick={() => void apply()}>
          {t(forget ? "sidebar.forget" : "sidebar.connectFile")}
        </Button>
      </>}>
      <div className="flex flex-col gap-3">
        <p className="break-all font-mono text-xs">{source.path} · {bytes(source.size)}</p>
        <p className="text-muted">{t(forget ? "sidebar.forgetHint" : "sidebar.chooseHint")}</p>
        {!forget && <>
          <input data-autofocus type="search" aria-label={t("sidebar.findReplacement")} placeholder={t("sidebar.findReplacement")} value={query}
            className="rounded-lg border border-line-strong bg-bg px-3 py-2"
            onChange={(e) => { setQuery(e.target.value); setTarget(null); setLimit(PAGE); }} />
          <div key={query} className="max-h-[36vh] divide-y divide-line overflow-auto">
            {candidates.slice(0, limit).map((a) => (
              <label key={a.id} className="flex cursor-pointer items-center gap-2 p-2 hover:bg-active">
                <input type="radio" name="target" checked={target?.id === a.id} onChange={() => setTarget(a)} />
                <span className="break-all">{a.path}</span><span className="ml-auto shrink-0 text-xs text-muted">{bytes(a.size)}</span>
              </label>
            ))}
            {candidates.length > limit && <Button onClick={() => setLimit(limit + PAGE)}>{t("assetBrowser.more")}</Button>}
          </div>
        </>}
        {error && <p role="alert" className="text-danger">{error}</p>}
      </div>
    </Modal>
  );
}
