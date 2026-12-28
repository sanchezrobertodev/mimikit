import { ArrowLeft, ArrowUpRight, FileArchive, Search, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { api, type ArchiveCursor, type ArchivePage, type ArchiveStatus } from "../api";
import { kindLabel } from "../lib/fmt";
import { rootLabel } from "../lib/format";
import { t } from "../lib/i18n";
import { useStore } from "../store";
import { KINDS } from "../types";
import { Button, IconButton, KindPill } from "./ui";

/** The only library action here selects the physical ZIP. */
export function ArchiveSearch({ initial, back, select }: {
  initial: string;
  back: () => void;
  select: (assetId: number) => void;
}) {
  const [query, setQuery] = useState(initial);
  const [filter, setFilter] = useState("");
  const [history, setHistory] = useState<ArchiveCursor[]>([null]);
  const [page, setPage] = useState<ArchivePage>();
  const [status, setStatus] = useState<ArchiveStatus>();
  const [failed, setFailed] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const after = history.at(-1) ?? null;
  const roots = useStore((s) => s.roots);
  useEffect(() => { input.current?.focus(); }, []);

  // Poll only while this scope is visible. One in-flight request per timer.
  useEffect(() => {
    let closed = false;
    let timer: number;
    const poll = async () => {
      try {
        const next = await api.archiveStatus();
        if (!closed) setStatus(next);
      } catch {
        if (!closed) setFailed(true);
      }
      if (!closed) timer = window.setTimeout(poll, 900);
    };
    void poll();
    return () => { closed = true; clearTimeout(timer); };
  }, [refresh]);

  useEffect(() => {
    let stale = false;
    const timer = window.setTimeout(() => {
      void api.archiveSearch(query, filter, after).then((result) => {
        if (stale) return;
        setPage(result);
        setFailed(false);
      }, () => {
        if (!stale) { setFailed(true); setPage(undefined); }
      });
    }, 100);
    return () => { stale = true; clearTimeout(timer); };
  }, [query, filter, after, status?.revision, status?.offline, roots, refresh]);

  function move(cursors: ArchiveCursor[] = [null]) {
    setHistory(cursors);
    setPage(undefined);
    list.current?.scrollTo(0, 0);
  }
  async function act(action: "cancel" | "retry" | "rebuild") {
    try {
      await api.archiveAction(action);
      setRefresh((n) => n + 1);
    } catch { setFailed(true); }
  }

  const close = () => useStore.getState().setPalette(false);
  const last = page?.hits.at(-1);
  const partial = status?.incomplete || status?.paused || status?.busy || !!status?.failed;
  return (
    <div className="flex min-h-0 flex-col" onKeyDown={(e) => {
      if (e.key === "Escape") { e.preventDefault(); close(); }
    }}>
      <div className="flex items-center gap-2 border-b border-line px-3 py-2">
        <IconButton label={t("palette.zip.back")} onClick={back}><ArrowLeft className="size-4" /></IconButton>
        <FileArchive aria-hidden className="size-4 text-accent" />
        <h2 className="flex-1 font-semibold">{t("palette.zip.title")}</h2>
        <IconButton label={t("palette.zip.close")} onClick={close}><X className="size-4" /></IconButton>
      </div>
      <div className="flex items-center gap-3 border-b border-line px-4 py-3">
        <Search aria-hidden className="size-4 shrink-0 text-muted" />
        <input ref={input} value={query} type="search" aria-label={t("palette.zip.find")} placeholder={t("palette.zip.find")}
          className="min-w-0 flex-1 bg-transparent text-base text-fg outline-none"
          onChange={(e) => { setQuery(e.target.value); move(); }}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown") { e.preventDefault(); list.current?.querySelector("button")?.focus(); }
            if (e.key === "Enter") list.current?.querySelector("button")?.click();
          }} />
        <select className="max-w-[42%] rounded-lg border border-line-strong bg-field px-2 py-1 text-xs" value={filter}
          aria-label={t("palette.zip.types")} onChange={(e) => { setFilter(e.target.value); move(); }}>
          <option value="">{t("palette.zip.types")}</option>
          {KINDS.map((k) => <option key={k} value={k}>{kindLabel[k]}</option>)}
        </select>
      </div>
      <div className="flex flex-wrap items-center gap-2 border-b border-line px-4 py-2 text-xs text-muted">
        <div role="status" className="min-w-32 flex-1">
          {failed ? t("palette.zip.error") : status?.busy ? t("palette.zip.busy", { done: status.done, total: status.total })
            : partial ? t("palette.zip.partial") : status?.manual ? t("palette.zip.saved") : t("palette.zip.hint")}
          {!!status?.offline && <div>{t("palette.zip.offline", { n: status.offline })}</div>}
          {!!page?.skipped && <div>{t("palette.zip.skipped", { n: page.skipped })}</div>}
        </div>
        {status?.busy ? <Button size="sm" onClick={() => void act("cancel")}>{t("palette.zip.cancel")}</Button> : <>
          {(partial || failed || status?.manual) && <Button size="sm" onClick={() => void act("retry")}>{t("palette.zip.retry")}</Button>}
          <Button size="sm" onClick={() => void act("rebuild")}>{t("palette.zip.rebuild")}</Button>
        </>}
      </div>
      <div ref={list} className="min-h-0 overflow-y-auto p-2" onKeyDown={(e) => {
        const row = (e.target as HTMLElement).closest("button");
        if (!row || !["ArrowUp", "ArrowDown"].includes(e.key)) return;
        e.preventDefault();
        const next = e.key === "ArrowDown" ? row.nextElementSibling : row.previousElementSibling ?? input.current;
        if (next instanceof HTMLElement) next.focus();
      }}>
        {!last && !failed && <div className="px-3 py-8 text-center text-muted">{page ? t("palette.zip.empty") : "…"}</div>}
        {page?.hits.map((hit) => {
          const split = hit.path.lastIndexOf("/") + 1;
          const folder = hit.path.slice(0, split);
          const name = hit.path.slice(split);
          const container = roots.length > 1 ? `${rootLabel(roots, hit.rootId)} / ${hit.container}` : hit.container;
          return (
            <button type="button" key={`${hit.assetId}-${hit.revision}-${hit.ordinal}`}
              className="group flex w-full items-center gap-3 rounded-lg px-3 py-2 text-left hover:bg-active focus-visible:bg-active"
              title={`${container} › ${hit.path}`}
              onClick={() => {
                if (useStore.getState().assets.some((a) => a.id === hit.assetId && a.ext === "zip")) select(hit.assetId);
                else setRefresh((n) => n + 1);
              }}>
              <FileArchive aria-hidden className="size-5 shrink-0 text-muted" />
              <span className="min-w-0 flex-1">
                <bdi className="block truncate font-medium">{name}</bdi>
                <span className="block truncate text-xs text-muted"><bdi>{container}</bdi>{folder && <> › <bdi>{folder}</bdi></>}</span>
              </span>
              <KindPill kind={hit.kind} />
              <ArrowUpRight aria-hidden className="size-4 shrink-0 text-faint group-hover:text-accent" />
            </button>
          );
        })}
      </div>
      {(history.length > 1 || page?.more) && <div className="flex justify-between border-t border-line px-4 py-2">
        <Button size="sm" disabled={history.length === 1} onClick={() => move(history.slice(0, -1))}>{t("palette.zip.prev")}</Button>
        <Button size="sm" disabled={!page?.more || !last} onClick={() => last && move([...history, [last.assetId, last.ordinal]])}>{t("palette.zip.next")}</Button>
      </div>}
    </div>
  );
}
