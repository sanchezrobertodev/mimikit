import clsx from "clsx";
import { ArrowLeft, ArrowRight, ArrowUp, ChevronRight, File, FileArchive, Folder, ImageOff, LoaderCircle } from "lucide-react";
import { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState } from "react";
import { api, type ArchiveEntry, type ArchiveFolder } from "../api";
import { bytes } from "../lib/fmt";
import { t } from "../lib/i18n";
import { useStore } from "../store";
import type { ArchiveLocation } from "../types";
import { Button, IconButton, Modal } from "./ui";
import { ArchiveExtraction } from "./ArchiveExtraction";

const ArchiveDocument = lazy(() => import("./documents/ArchiveDocument"));

type Position = { location: ArchiveLocation; row: number; scroll: number };
type History = { past: Position[]; next: Position[] };
const close = () => useStore.setState({ archive: null });
const changed = () => {
  // Invalidated revisions must not enter the library's Forward history.
  useStore.setState((s) => ({ archive: s.archive && { ...s.archive, revision: null } }));
  close();
  useStore.getState().showToast(t("palette.browse.changed"));
};

function Picture({ session, item, large = false }: { session: string; item: ArchiveEntry; large?: boolean }) {
  const box = useRef<HTMLSpanElement>(null);
  const [url, setUrl] = useState("");
  const [problem, setProblem] = useState<"large" | "invalid" | null>(null);
  const ordinal = item.ordinal;
  useEffect(() => {
    if (ordinal === null || item.preview !== "image") return;
    let request: string | null = null;
    let loaded = false;
    function stop() {
      if (request) void api.archiveCancelPreview(session, request).catch(() => {});
      request = null;
    }
    function start() {
      if (ordinal === null || loaded || request) return;
      const id = crypto.randomUUID();
      request = id;
      void api.archivePreview(session, id, ordinal, large).then((path) => {
        if (request !== id) return;
        loaded = true;
        request = null;
        setUrl(path);
      }, (error) => {
        if (request !== id) return;
        request = null;
        if (error === "changed") changed();
        else setProblem(error === "large" ? "large" : "invalid");
      });
    }
    if (large) { start(); return stop; }
    const observer = new IntersectionObserver(([entry]) => entry.isIntersecting ? start() : stop());
    observer.observe(box.current!);
    return () => { observer.disconnect(); stop(); };
  }, [session, ordinal, item.preview, large]);

  if (item.preview === "document") return <span className="flex h-full items-center justify-center bg-sunken text-muted"><File className="size-8" /></span>;
  const reason = item.preview === "image" ? problem : item.preview === "large" ? "large" : "unsupported";
  return (
    <span ref={box} className={clsx("flex h-full w-full items-center justify-center overflow-hidden text-muted",
      item.preview === "image" && !reason ? "checker" : "bg-sunken")}>
      {ordinal === null ? <Folder aria-hidden className="size-10 fill-accent/15 text-accent" /> : reason ? (
        <span className="flex flex-col items-center gap-2 px-2 text-center text-xs" title={t(`viewers.archive.${reason}`)}>
          {reason === "unsupported" ? <File className="size-8" /> : <ImageOff className="size-7" />}
          {large && t(`viewers.archive.${reason}`)}
        </span>
      ) : url ? <img src={url} alt="" draggable={false} className="size-full object-contain" onError={() => setProblem("invalid")} />
        : <LoaderCircle aria-hidden className="size-4 motion-safe:animate-spin" />}
    </span>
  );
}

/** Overlay the existing view so search, selection, scroll and the triggering control survive. */
export function ArchiveBrowser({ initial }: { initial: ArchiveLocation }) {
  const [origin] = useState(initial);
  const [name] = useState(() => useStore.getState().assets.find((a) => a.id === initial.assetId)?.name ?? "ZIP");
  const [position, setPosition] = useState<Position>({ location: origin, row: 0, scroll: 0 });
  const [history, setHistory] = useState<History>({ past: [], next: [] });
  const [page, setPage] = useState<ArchiveFolder>();
  const [row, setRow] = useState(0);
  const [selected, setSelected] = useState(new Set<number>());
  const [review, setReview] = useState(false);
  const reviewButton = useRef<HTMLButtonElement>(null);
  const reviewScroll = useRef(0);
  function toggle(ordinal: number) {
    const next = new Set(selected);
    if (!next.delete(ordinal)) {
      if (next.size >= 512) return useStore.getState().showToast(t("palette.extract.limit"));
      next.add(ordinal);
    }
    setSelected(next);
  }
  const grid = useRef<HTMLDivElement>(null);
  const session = useRef("");
  const { folder } = position.location;
  const entries = page?.entries ?? [];
  const item = entries[row];

  useEffect(() => {
    const id = crypto.randomUUID();
    session.current = id;
    return () => {
      session.current = "";
      void api.archiveClose(id).catch(() => {});
    };
  }, []);

  useEffect(() => {
    let stale = false;
    const token = session.current;
    const target = position.location;
    const first = target === origin;
    void api.archiveFolder(token, first, target).then((result) => {
      if (stale) return;
      const index = target.focus === null ? position.row : result.entries.findIndex((e) => e.ordinal === target.focus);
      setRow(Math.max(0, index));
      setPage(result);
    }, (error) => {
      if (stale) return;
      if (error === "changed" || target.revision) changed();
      else {
        close();
        useStore.getState().showToast(t("palette.browse.unreadable"));
      }
    });
    return () => { stale = true; };
  }, [position, origin]);

  useEffect(() => {
    if (!page || review) return;
    const id = session.current;
    let timer: number;
    let stopped = false;
    async function check() {
      const valid = await api.archiveValid(id).catch(() => false);
      if (stopped) return;
      if (!valid) changed();
      else timer = window.setTimeout(check, 2500);
    }
    timer = window.setTimeout(check, 2500);
    return () => { stopped = true; clearTimeout(timer); };
  }, [page, review]);

  useLayoutEffect(() => {
    if (!page || !grid.current) return;
    grid.current.scrollTop = position.scroll;
    const button = grid.current.querySelector<HTMLElement>('[tabindex="0"]');
    button?.focus({ preventScroll: true });
    button?.scrollIntoView({ block: "nearest" });
  }, [page, position]);

  useEffect(() => {
    if (page) useStore.setState({ archive: {
      assetId: origin.assetId, revision: page.revision, folder, offset: page.offset, focus: item?.ordinal ?? null,
    } });
  }, [page, origin, folder, item]);

  function here(): Position {
    return { row, scroll: grid.current?.scrollTop ?? 0, location: {
      assetId: origin.assetId, revision: page!.revision, folder, offset: page!.offset, focus: null,
    } };
  }
  function visit(next: Position, stack: History) {
    setPage(undefined);
    setHistory(stack);
    setPosition(next);
  }
  function go(path: string, offset = 0) {
    if (!page) return;
    const cur = here();
    visit({ row: 0, scroll: 0, location: { ...cur.location, folder: path, offset } },
      { past: [...history.past.slice(-63), cur], next: [] });
  }
  function back() {
    if (!page) return;
    const prev = history.past.at(-1);
    if (!prev) return close();
    visit(prev, { past: history.past.slice(0, -1), next: [here(), ...history.next] });
  }
  function forward() {
    if (page && history.next.length)
      visit(history.next[0], { past: [...history.past, here()], next: history.next.slice(1) });
  }
  const parts = folder.split("/").filter(Boolean);
  const up = () => folder && go(folder.slice(0, folder.lastIndexOf("/", folder.length - 2) + 1));
  const showZip = () => {
    close();
    const s = useStore.getState();
    s.clearFilters();
    s.go("library", { folder: null });
    s.select(origin.assetId);
  };

  if (review) return <ArchiveExtraction session={session.current} assetId={origin.assetId} selected={selected} onBack={(completed) => {
    setSelected(new Set([...selected].filter((id) => !completed.includes(id))));
    setReview(false);
    requestAnimationFrame(() => {
      if (grid.current) grid.current.scrollTop = reviewScroll.current;
      (reviewButton.current?.disabled ? grid.current?.querySelector<HTMLElement>('[tabindex="0"]') : reviewButton.current)?.focus();
    });
  }} />;

  return (
    <Modal title={t("palette.browse.title")} pages onClose={close}>
      <div className="flex min-h-0 min-w-0 flex-1 flex-col" onKeyDown={(e) => {
        if (e.altKey && e.key === "ArrowLeft") back();
        else if (e.altKey && e.key === "ArrowRight") forward();
        else if (e.key === "Backspace" || (e.altKey && e.key === "ArrowUp")) up();
        else return;
        e.preventDefault();
      }}>
        <div className="flex items-center gap-1 border-y border-line bg-panel px-3 py-2">
          <IconButton label={t("palette.browse.back")} onClick={back} disabled={!page}><ArrowLeft className="size-4" /></IconButton>
          <IconButton label={t("palette.browse.forward")} onClick={forward} disabled={!page || !history.next.length}><ArrowRight className="size-4" /></IconButton>
          <IconButton label={t("palette.browse.up")} onClick={up} disabled={!page || !folder}><ArrowUp className="size-4" /></IconButton>
          <nav className="ml-1 flex min-w-0 flex-1 items-center gap-1 overflow-x-auto border-l border-line pl-3" aria-label={t("palette.browse.path")}>
            <FileArchive aria-hidden className="size-4 shrink-0 text-accent" />
            { [name, ...parts].map((label, i) => (
              <span key={i} className="flex shrink-0 items-center gap-1">
                {i > 0 && <ChevronRight aria-hidden className="size-3.5 text-faint" />}
                <button type="button" title={label} aria-current={i === parts.length ? "page" : undefined}
                  ref={(el) => { if (el && i === parts.length) el.scrollIntoView({ block: "nearest", inline: "nearest" }); }}
                  disabled={i === parts.length || !page}
                  className="max-w-48 truncate rounded-md px-1.5 py-1 text-muted hover:enabled:bg-active disabled:font-semibold disabled:text-fg"
                  onClick={() => go(i ? parts.slice(0, i).join("/") + "/" : "")}>{label}</button>
              </span>
            ))}
          </nav>
        </div>
        <div className="flex min-h-0 flex-1 flex-col min-[680px]:flex-row">
          <div ref={grid} className="min-h-0 flex-1 overflow-y-auto p-3" onKeyDown={(e) => {
            if (e.altKey || !grid.current) return;
            if (e.key === " " && item?.ordinal != null) {
              e.preventDefault();
              if (!e.repeat) toggle(item.ordinal);
              return;
            }
            const cells = grid.current.querySelectorAll("button");
            const cols = getComputedStyle(grid.current.firstElementChild!).gridTemplateColumns.split(" ").length;
            const delta = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -cols, ArrowDown: cols }[e.key];
            if (delta || e.key === "Home" || e.key === "End") {
              e.preventDefault();
              cells[e.key === "Home" ? 0 : e.key === "End" ? cells.length - 1 : row + delta!]?.focus();
            }
          }}>
            {!page ? <div role="status" className="p-5 text-muted">{t("palette.browse.loading")}</div>
              : !entries.length ? <div className="p-5 text-muted">{t("palette.browse.empty")}</div>
              : <div className="grid grid-cols-[repeat(auto-fill,minmax(110px,1fr))] gap-2">
                {entries.map((entry, i) => (
                  <div className="relative min-w-0" key={entry.ordinal ?? `dir-${entry.name}`}>
                    <button type="button" title={entry.name}
                      tabIndex={row === i ? 0 : -1} aria-pressed={entry.ordinal === null ? undefined : selected.has(entry.ordinal)}
                      aria-keyshortcuts={entry.ordinal === null ? undefined : "Space"}
                      className={clsx("flex w-full min-w-0 flex-col gap-1.5 rounded-xl p-1.5 text-left hover:bg-hover",
                        entry.ordinal !== null && selected.has(entry.ordinal) && "bg-accent/15",
                        row === i && "bg-active ring-2 ring-accent")}
                      onFocus={() => setRow(i)} onClick={() => {
                        if (entry.ordinal === null) go(folder + entry.name + "/");
                        else setRow(i);
                      }}>
                      <span className="aspect-square w-full overflow-hidden rounded-lg">
                        <Picture session={session.current} item={entry} />
                      </span>
                      <bdi className="w-full truncate px-0.5 text-xs font-medium">{entry.name}</bdi>
                    </button>
                    {entry.ordinal !== null && <input type="checkbox" tabIndex={-1}
                      aria-label={t("palette.extract.select", { name: entry.name })}
                      className="absolute top-3 left-3 size-5 cursor-pointer rounded accent-accent"
                      checked={selected.has(entry.ordinal)}
                      onChange={(e) => {
                        toggle(entry.ordinal!);
                        e.currentTarget.parentElement?.querySelector("button")?.focus();
                      }} />}
                  </div>
                ))}
              </div>}
          </div>
          {item && <aside className="flex min-h-0 flex-[0_0_42%] flex-col gap-3 border-t border-line bg-panel p-4 min-[680px]:border-t-0 min-[680px]:border-l">
            <div className="min-h-0 flex-1 overflow-hidden rounded-xl border border-line">
              {page && item.preview === "document" && item.ordinal !== null ? (
                <Suspense fallback={<p role="status">{t("viewers.text.reading")}</p>}>
                  <ArchiveDocument key={item.ordinal} session={session.current} ordinal={item.ordinal} revision={page.revision}
                    size={item.size} onChanged={changed} visit={(folder, focus) => {
                      const cur = here();
                      visit({ row: 0, scroll: 0, location: { ...cur.location, folder, focus, offset: 0 } },
                        { past: [...history.past.slice(-63), cur], next: [] });
                    }} />
                </Suspense>
              ) : <Picture key={item.ordinal ?? `dir-${item.name}`} session={session.current} item={item} large />}
            </div>
            <div>
              <bdi className="block truncate font-semibold" title={item.name}>{item.name}</bdi>
              <div className="mt-0.5 text-xs text-muted">{item.ordinal === null ? t("palette.browse.folder") : bytes(item.size)}</div>
            </div>
          </aside>}
        </div>
        <div className="flex flex-wrap items-center gap-2 border-t border-line px-4 py-2 text-xs text-muted">
          {page && <>
            {page.total > entries.length && <IconButton label={t("palette.zip.prev")} disabled={!page.offset} onClick={() => go(folder, Math.max(0, page.offset - 48))}><ArrowLeft className="size-4" /></IconButton>}
            <span>{t("palette.browse.range", { start: page.total ? page.offset + 1 : 0, end: page.offset + entries.length, total: page.total })}</span>
            {page.total > entries.length && <IconButton label={t("palette.zip.next")} disabled={page.offset + entries.length >= page.total} onClick={() => go(folder, page.offset + entries.length)}><ArrowRight className="size-4" /></IconButton>}
            {!!page.skipped && <span>{t("palette.zip.skipped", { n: page.skipped })}</span>}
          </>}
          <Button size="sm" className="ml-auto" onClick={showZip}>{t("palette.browse.locate")}</Button>
          {!!selected.size && <Button size="sm" variant="ghost" onClick={() => setSelected(new Set())}>{t("palette.extract.clear")}</Button>}
          <Button ref={reviewButton} size="sm" variant="accent" disabled={!selected.size || !page}
            onClick={() => { reviewScroll.current = grid.current?.scrollTop ?? 0; setReview(true); }}>{t("palette.extract.review", { n: selected.size })}</Button>
        </div>
      </div>
    </Modal>
  );
}
