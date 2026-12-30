import { useVirtualizer } from "@tanstack/react-virtual";
import { ArrowUp, Folder, FolderX } from "lucide-react";
import { useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { num } from "../lib/fmt";
import { t } from "../lib/i18n";
import { splitColumns } from "../lib/detailColumns";
import type { Asset, FolderFilter } from "../types";
import type { Gallery } from "./useGallery";
import { InlinePreview } from "./InlinePreview";
import { focusAssets } from "./ui";

const KEY = "mimikit.columns.v1";
type Widths = [number, number];

export function usePaneWidth(ref: RefObject<HTMLElement | null>) {
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => setWidth(el.clientWidth);
    const resize = new ResizeObserver(measure);
    measure();
    resize.observe(el);
    return () => resize.disconnect();
  }, [ref]);
  return width;
}

function FolderColumn({ gallery }: { gallery: Gallery }) {
  const scroll = useRef<HTMLDivElement>(null);
  const [active, setActive] = useState(0);
  const { cards, parent, up, open } = gallery;
  const exited = useRef<FolderFilter | null>(null);
  const ascend = () => {
    if (!up) return;
    exited.current = parent;
    up();
  };
  const v = useVirtualizer({ count: cards.length, getScrollElement: () => scroll.current, estimateSize: () => 34, overscan: 4 });
  const move = (index: number) => {
    const next = Math.max(0, Math.min(index, cards.length - 1));
    setActive(next);
    v.scrollToIndex(next);
    requestAnimationFrame(() => scroll.current?.querySelector<HTMLElement>(`[data-column="${next}"]`)?.focus({ preventScroll: true }));
  };
  useLayoutEffect(() => {
    const previous = exited.current;
    exited.current = null;
    if (previous && cards.length) {
      move(cards.findIndex((c) => c.rootId === previous.rootId && c.path === previous.path));
      return;
    }
    setActive(0);
    v.scrollToOffset(0);
    if (previous) requestAnimationFrame(focusAssets);
    // Restore focus once per navigation. Refreshing previews must not move it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [parent?.rootId, parent?.path, gallery.scope, v]);
  return <div className="flex min-h-0 flex-col rounded-xl border border-line bg-panel" role="group" aria-label={t("browsing.folders")}>
    <button type="button" disabled={!up} onClick={ascend} title={parent?.path || t("browsing.up")}
      className="flex h-[34px] shrink-0 items-center gap-1.5 rounded-t-xl border-b border-line px-2 text-xs enabled:hover:bg-hover">
      {up && <ArrowUp className="size-3.5 shrink-0" aria-label={t("browsing.up")} />}
      <span className="truncate">{parent?.path || t("browsing.folders")}</span>
    </button>
    <div className="min-h-0 flex-1 overflow-y-auto" ref={scroll}>
      <div style={{ height: v.getTotalSize(), position: "relative" }}>
        {v.getVirtualItems().map((row) => {
          const card = cards[row.index];
          const Icon = card.offline ? FolderX : Folder;
          const enter = () => {
            open({ rootId: card.rootId, path: card.path });
            setActive(0);
            requestAnimationFrame(() => {
              if (document.querySelector("[data-assets]")) focusAssets();
              else scroll.current?.querySelector<HTMLElement>("[data-column]")?.focus();
            });
          };
          const focus = v.range && (active < v.range.startIndex || active > v.range.endIndex) ? v.range.startIndex : active;
          return <button type="button" key={card.key} title={card.path || card.name} data-column={row.index}
            style={{ top: row.start, height: row.size }} tabIndex={focus === row.index ? 0 : -1}
            className="absolute inset-x-0 flex items-center gap-2 px-2 text-left -outline-offset-2 hover:bg-hover" onClick={enter}
            onKeyDown={(e) => {
              if (e.key === "ArrowDown" || e.key === "ArrowUp") move(row.index + (e.key === "ArrowDown" ? 1 : -1));
              else if (e.key === "ArrowRight") enter();
              else if (e.key === "ArrowLeft") ascend();
              else if (e.key === "Home" || e.key === "End") move(e.key === "Home" ? 0 : cards.length - 1);
              else return;
              e.stopPropagation();
              e.preventDefault();
            }}>
            <Icon aria-hidden className="size-4 shrink-0 text-muted" />
            <span className="truncate">{card.name}</span><span className="ml-auto font-mono text-xs text-muted">{num(card.count)}</span>
          </button>;
        })}
      </div>
    </div>
  </div>;
}

function Split({ label, value, min, max, resize, reverse }: {
  label: string; value: number; min: number; max: number; resize: (width: number) => void; reverse?: boolean;
}) {
  const start = useRef(0);
  const sign = reverse ? -1 : 1;
  return <div role="separator" tabIndex={0} aria-orientation="vertical" aria-label={t("browsing.width", { name: label })}
    aria-valuemin={min} aria-valuenow={value} aria-valuemax={max}
    className="flex cursor-col-resize touch-none justify-center text-line hover:text-accent focus:text-accent"
    onPointerDown={(e) => {
      start.current = e.clientX - value * sign;
      e.currentTarget.setPointerCapture(e.pointerId);
    }}
    onPointerMove={(e) => {
      if (e.currentTarget.hasPointerCapture(e.pointerId)) resize((e.clientX - start.current) * sign);
    }}
    onKeyDown={(e) => {
      if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
      e.preventDefault();
      e.stopPropagation();
      resize(value + (e.key === "ArrowRight" ? 12 : -12) * sign);
    }}><span className="w-px bg-current" /></div>;
}

export function Columns({ gallery, active, children }: { gallery: Gallery; active?: Asset; children: ReactNode }) {
  const panel = useRef<HTMLDivElement>(null);
  const width = usePaneWidth(panel);
  const [wanted, setWanted] = useState<Widths>(() => {
    try {
      const parsed = JSON.parse(localStorage.getItem(KEY) ?? "[]");
      if (Array.isArray(parsed) && parsed.length === 2 && parsed.every(Number.isFinite)) return parsed as Widths;
    } catch { /* Reset malformed local preferences. */ }
    return [185, 310];
  });
  const { left, right, narrow } = splitColumns(width, wanted);
  // A stacked folder/list view uses Peek on click and Space, just like List.
  const { setInline } = gallery;
  const stacked = width > 0 && narrow;
  useLayoutEffect(() => {
    if (!stacked) return;
    setInline(false);
    return () => setInline(true);
  }, [stacked, setInline]);
  const resize = (next: Widths) => {
    const split = splitColumns(width, next);
    const pair: Widths = [split.left, split.right];
    setWanted(pair);
    try { localStorage.setItem(KEY, JSON.stringify(pair)); } catch { /* Session only. */ }
  };
  return <div className="mx-5 grid h-full min-h-0 pb-3" ref={panel}
    style={narrow ? { gridTemplateRows: children ? "minmax(72px, 30%) minmax(0,1fr)" : "1fr" } :
      { gridTemplateColumns: `${left}px 10px minmax(0, 1fr) 10px ${right}px` }}>
    <FolderColumn gallery={gallery} />
    {!narrow && <Split label={t("browsing.folders")} value={left} min={140} max={Math.min(400, Math.floor(width * 0.33))} resize={(n) => resize([n, right])} />}
    <div className="min-h-0 min-w-0">
      {children || (narrow ? null : <p className="p-2 text-muted">{t("browsing.noMatch")}</p>)}
    </div>
    {!narrow && <>
      <Split label={t("browsing.preview")} reverse value={right} min={252} max={Math.min(Math.floor(width * 0.6), width - left - 268)} resize={(n) => resize([left, n])} />
      <InlinePreview asset={active} />
    </>}
  </div>;
}
