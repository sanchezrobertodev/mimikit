import clsx from "clsx";
import { useVirtualizer } from "@tanstack/react-virtual";
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type DragEvent, type MouseEvent } from "react";
import { api, audioUrl, errorText } from "../api";
import type { Group } from "../lib/filter";
import { orderReady } from "../lib/browsing";
import { cardTargets } from "../lib/selection";
import { bytes, duration } from "../lib/fmt";
import { t } from "../lib/i18n";
import { reducedMotion, type SortKey } from "../lib/prefs";
import { thumbnailFor } from "../lib/thumbs";
import { useStore } from "../store";
import type { Asset } from "../types";
import { ChevronRight, Heart, Star } from "lucide-react";
import { Thumb } from "./Thumb";
import { isHtml } from "./documents/paths";
import { AssetActions } from "./AssetActions";
import { FolderGallery } from "./FolderGallery";
import { InlinePreview } from "./InlinePreview";
import { Columns, usePaneWidth } from "./Columns";
import { DetailColumns, FieldValue, fieldLabel, useDetails } from "./Details";
import type { Field } from "../lib/detailColumns";
import { mosaic, mosaicStep, mosaicWindow } from "../lib/mosaic";
import type { Gallery } from "./useGallery";
import { KindPill, ThumbBadges } from "./ui";

const GAP = 16;
const PAD = 28;
const GROUP_GAP = 26;
const HEAD = 30;
const CAPTION = 46;
const ROW = 46;

let dragIcon: Promise<string> | null = null;

/** Native drag of the file(s) out to Explorer/Finder or an engine; copies, never moves. */
async function dragOut(e: DragEvent, asset: Asset, all: Asset[]) {
  e.preventDefault();
  const { selected } = useStore.getState();
  const items = cardTargets(all, selected, asset);
  dragIcon ??= api.dragIcon();
  const icon = (await thumbnailFor(asset)) ?? (await dragIcon);
  try {
    await api.drag(
      items.map((a) => a.id),
      icon,
    );
  } catch (err) {
    useStore.getState().setError(t("assetBrowser.dragFailed", { error: errorText(err) }));
  }
}

// One shared player for hover previews of audio.
const hoverAudio = typeof Audio !== "undefined" ? new Audio() : null;
let hoverTimer: ReturnType<typeof setTimeout> | null = null;
let hovered: Asset | null = null;
function hoverPlay(a: Asset | null) {
  if (hoverTimer) clearTimeout(hoverTimer);
  hovered = a;
  if (!hoverAudio) return;
  hoverAudio.pause();
  // Reduced motion also means no media that starts by itself.
  if (!a || useStore.getState().trayHidden || reducedMotion() || !useStore.getState().hoverSound) return;
  hoverTimer = setTimeout(() => {
    audioUrl(a)
      .then((url) => {
        // An AIFF is converted first: only play if the pointer is still on its card.
        if (hovered !== a) return;
        hoverAudio.src = url;
        hoverAudio.volume = 0.6;
        return hoverAudio.play();
      })
      .catch(() => {});
  }, 350);
}

function useHandlers(assets: Asset[], inline = false) {
  const select = useStore((s) => s.select);
  const setPeek = useStore((s) => s.setPeek);
  const setFull = useStore((s) => s.setFull);
  return (a: Asset) => ({
    onClick: (e: MouseEvent) => {
      const mode = e.shiftKey ? "range" : e.ctrlKey || e.metaKey ? "toggle" : "replace";
      select(a.id, mode, mode === "range" ? assets.map((x) => x.id) : undefined);
      if (mode === "replace" && !inline) setPeek(true);
    },
    onDoubleClick: () => {
      select(a.id);
      if (a.ext === "zip") useStore.getState().browseZip(a.id);
      else setFull(true);
    },
    onDragStart: (e: DragEvent) => void dragOut(e, a, assets),
    onMouseEnter: a.kind === "audio" && !inline ? () => hoverPlay(a) : undefined,
    onMouseLeave: a.kind === "audio" ? () => hoverPlay(null) : undefined,
  });
}

type Line = { type: "head"; group: Group; first: boolean } | { type: "items"; items: Asset[] };

/** What a screen reader says for a card or row: the name first, then what the card shows. */
export function assetLabel(a: Asset) {
  return [
    a.name,
    a.width && a.height ? `${a.width}×${a.height}` : null,
    a.durationMs !== null ? duration(a.durationMs) : null,
    bytes(a.size),
    a.favorite ? t("assetBrowser.favorite") : null,
    a.rating ? t("assetBrowser.stars", { count: a.rating }) : null,
  ]
    .filter(Boolean)
    .join(", ");
}

/**
 * The asset listbox takes focus itself and points at the active asset (aria-activedescendant); the app's arrow keys
 * move it. Only an asset that is rendered (virtualized lists skip the rest) can be pointed at.
 */
function listboxProps(lines: Line[], rendered: number[], activeId: number | null, cols = 1) {
  const shown = activeId !== null && rendered.some((i) => lines[i].type === "items" && lines[i].items.some((a) => a.id === activeId));
  return {
    role: "listbox",
    "aria-multiselectable": true,
    "aria-label": t("assetBrowser.assets"),
    "data-assets": "",
    // The app's ↑ ↓ keys move by this many cards.
    "data-cols": cols,
    tabIndex: 0,
    "aria-activedescendant": shown ? `asset-${activeId}` : undefined,
    // The ring goes on the active asset; with none, around the whole list.
    className: clsx("group/list", shown ? "focus-visible:outline-none" : "-outline-offset-2"),
  };
}

/** Focus ring on the active asset while the list has keyboard focus. */
const activeRing = "group-focus-visible/list:ring-2 group-focus-visible/list:ring-fg";

/** Flattens groups into virtualizer lines: an optional heading, then rows of `perRow` assets. */
function lines(assets: Asset[], groups: Group[] | null, perRow: number): Line[] {
  const out: Line[] = [];
  const push = (items: Asset[]) => {
    for (let i = 0; i < items.length; i += perRow) out.push({ type: "items", items: items.slice(i, i + perRow) });
  };
  if (!groups) push(assets);
  else
    groups.forEach((g, i) => {
      out.push({ type: "head", group: g, first: i === 0 });
      if (!g.collapsed) push(g.items);
    });
  return out;
}

/** `assets` contains just the visible, expanded groups in display order. */
export const AssetBrowser = memo(function AssetBrowser({ assets, selected, groups, gallery }: { assets: Asset[]; selected: Asset[]; groups: Group[] | null; gallery: Gallery | null }) {
  const layout = useStore((s) => s.layout);
  const activeId = useStore((s) => s.activeId);
  const hidden = useStore((s) => s.trayHidden);
  useEffect(() => () => hoverPlay(null), [layout, hidden]);
  return (
    <AssetActions order={assets} selected={selected}>
      {layout === "masonry" || layout === "contact" ? <Mosaic assets={assets} groups={groups} dense={layout === "contact"} /> :
      layout === "filmstrip" ? <Filmstrip assets={assets} groups={groups} /> :
      gallery && layout === "columns" ? <Columns gallery={gallery} active={assets.find((a) => a.id === activeId)}>
        {gallery.loose.length > 0 && <List assets={assets} groups={groups} compact inline={gallery.inline} />}
      </Columns> : gallery ? <FolderGallery gallery={gallery}>
        {gallery.loose.length > 0 && <Grid assets={assets} groups={groups} />}
      </FolderGallery> : layout === "list" || layout === "details" ? <List assets={assets} groups={groups} details={layout === "details"} /> : <Grid assets={assets} groups={groups} />}
    </AssetActions>
  );
});

function GroupHead({ group }: { group: Group }) {
  const toggle = useStore((s) => s.toggleGroup);
  return (
    <button type="button" aria-expanded={!group.collapsed} title={group.label}
      onClick={() => toggle(group.key)}
      onKeyDown={(e) => { if (e.key === " " || e.key === "Enter") e.stopPropagation(); }}
      className="flex h-[30px] max-w-full items-center gap-2 rounded-md px-1.5 text-left hover:bg-hover">
      <ChevronRight aria-hidden className={clsx("size-3.5 flex-none text-muted", !group.collapsed && "rotate-90")} />
      <span className="truncate text-sm font-semibold">{group.label}</span>
      <span className="flex-none font-mono text-[11px] text-muted">{t("assetBrowser.groupInfo", { count: group.items.length, size: bytes(group.bytes) })}</span>
    </button>
  );
}

/**
 * Scrolls the active asset into view when it changes, and once `ready` (the grid knows its width, so its lines). A new
 * search by meaning or Find related starts at its closest match instead: the list's scroll position would otherwise
 * land on its weakest ones, and Find related leaves out the active image.
 */
function useActiveScroll(order: Asset[], lineOf: (index: number) => number, scrollTo: (line: number, top?: number) => void, ready = true) {
  const activeId = useStore((s) => s.activeId);
  const restoring = useStore((s) => s.resume !== null);
  const groupBy = useStore((s) => s.groupBy);
  const sort = useStore((s) => s.sort);
  useEffect(() => {
    if (!ready || restoring) return;
    const anchor = useStore.getState().resumeScroll;
    if (anchor) useStore.setState({ resumeScroll: null });
    const i = order.findIndex((a) => a.id === (anchor?.id ?? activeId));
    if (i >= 0) scrollTo(lineOf(i), anchor?.top);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeId, ready, restoring, groupBy, sort]);
  useRankedReset(ready, () => scrollTo(0));
}

/** Jump to the strongest match once per query, without jumping on background score updates. */
function useRankedReset(ready: boolean, reset: () => void) {
  const ranked = useStore((s) => s.meaningQuery?.id ?? s.meaningQuery?.text);
  useEffect(() => {
    if (ready && ranked !== undefined) reset();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ranked, ready]);
}

function Filmstrip({ assets, groups }: { assets: Asset[]; groups: Group[] | null }) {
  const rail = useRef<HTMLDivElement>(null);
  const { activeId, selected, pixelated, select } = useStore();
  const handlers = useHandlers(assets, true);
  const items = useMemo(() => lines(assets, groups, 1), [assets, groups]);
  const active = assets.find((a) => a.id === activeId);
  const v = useVirtualizer({
    horizontal: true,
    count: items.length,
    getScrollElement: () => rail.current,
    estimateSize: (i) => items[i].type === "head" ? 208 : 108,
    overscan: 3,
  });
  useLayoutEffect(() => v.measure(), [items, v]);
  useActiveScroll(assets, (i) => items.findIndex((l) => l.type === "items" && l.items[0].id === assets[i].id),
    (line) => { if (line >= 0) v.scrollToIndex(line, { align: "auto" }); }, orderReady(groups));
  const lb = listboxProps(items, v.getVirtualItems().map((r) => r.index), activeId);
  return <div className="flex h-full min-h-0 flex-col gap-2 px-7 pb-4">
    <div className="min-h-0 flex-1"><InlinePreview asset={active} strip /></div>
    <div ref={rail} {...lb} aria-orientation="horizontal" className={clsx("h-[132px] max-h-[42%] shrink-0 overflow-x-auto", lb.className)}
      onKeyDown={(e) => {
        if (assets.length && (e.key === "Home" || e.key === "End")) {
          e.preventDefault();
          select(assets[e.key === "Home" ? 0 : assets.length - 1].id);
        }
      }}>
      <div className="relative h-full" style={{ width: v.getTotalSize() }}>
        {v.getVirtualItems().map((r) => {
          const l = items[r.index];
          const style = { left: r.start, width: r.size };
          if (l.type === "head") return <div key={l.group.key} style={style}
            className="absolute inset-y-0 flex items-center justify-center border-l border-line-soft">
            <GroupHead group={l.group} />
          </div>;
          const a = l.items[0];
          return <div key={a.id} id={`asset-${a.id}`} style={style} role="option" draggable
            aria-selected={selected.has(a.id)} aria-label={assetLabel(a)} title={a.relPath}
            {...handlers(a)}
            className="absolute inset-y-0 flex cursor-pointer flex-col gap-1 p-1.5">
            <div className={clsx("min-h-0 flex-1 overflow-hidden rounded-lg outline-offset-2",
              selected.has(a.id) && "outline-2 outline-accent", activeId === a.id && "ring-2 ring-fg")}>
              <Thumb asset={a} pixelated={pixelated} className="h-full w-full"
                visible={!!v.range && r.index >= v.range.startIndex && r.index <= v.range.endIndex} />
            </div>
            <span className="truncate text-xs">{a.name}</span>
          </div>;
        })}
      </div>
    </div>
  </div>;
}

function Grid({ assets, groups }: { assets: Asset[]; groups: Group[] | null }) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  const thumbSize = useStore((s) => s.thumbSize);
  const selected = useStore((s) => s.selected);
  const activeId = useStore((s) => s.activeId);
  const peek = useStore((s) => s.peek);
  const pixelated = useStore((s) => s.pixelated);
  const handlers = useHandlers(assets);
  // Where the active asset sat on screen before a reflow (the side panel opening, the size slider), so it stays there.
  const anchor = useRef<{ id: number; top: number } | null>(null);

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    // Runs before React re-renders, so the cards still sit where the old layout put them.
    const capture = () => {
      const id = useStore.getState().activeId;
      const card = id === null ? null : document.getElementById(`asset-${id}`);
      const box = card?.getBoundingClientRect();
      const top = box ? box.top - el.getBoundingClientRect().top : 0;
      anchor.current = box && top < el.clientHeight && top + box.height > 0 ? { id: id!, top } : null;
    };
    const ro = new ResizeObserver(() => {
      capture();
      setWidth(el.clientWidth);
    });
    setWidth(el.clientWidth);
    ro.observe(el);
    const unsub = useStore.subscribe((s, prev) => s.thumbSize !== prev.thumbSize && capture());
    return () => {
      ro.disconnect();
      unsub();
    };
  }, []);

  const inner = Math.max(0, width - PAD * 2);
  const cols = Math.max(1, Math.floor((inner + GAP) / (thumbSize + GAP)));
  const cardW = (inner - GAP * (cols - 1)) / cols;
  const rowH = cardW + CAPTION + GAP;
  const items = useMemo(() => lines(assets, groups, cols), [assets, groups, cols]);
  const order = assets;

  const v = useVirtualizer({
    count: items.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: (i) => {
      const l = items[i];
      return l.type === "head" ? HEAD + 12 + (l.first ? 0 : GROUP_GAP) : rowH;
    },
    overscan: 3,
    paddingStart: 4,
    paddingEnd: 60,
    // Keeps the active card clear of the shortcut hint bar along the bottom.
    scrollPaddingEnd: 56,
  });
  useEffect(() => v.measure(), [rowH, items, v]);
  useLayoutEffect(() => {
    const a = anchor.current;
    anchor.current = null;
    const line = a ? items.findIndex((l) => l.type === "items" && l.items.some((x) => x.id === a.id)) : -1;
    if (line < 0) return;
    v.measure();
    v.getTotalSize(); // recomputes measurementsCache for the new column count
    v.scrollToOffset(v.measurementsCache[line].start - a!.top);
  }, [width, thumbSize]); // eslint-disable-line react-hooks/exhaustive-deps
  useActiveScroll(
    order,
    (i) => {
      const id = order[i].id;
      return items.findIndex((l) => l.type === "items" && l.items.some((a) => a.id === id));
    },
    (line, top) => {
      if (line < 0) return;
      if (top === undefined) v.scrollToIndex(line, { align: "auto" });
      else {
        v.getTotalSize();
        v.scrollToOffset(v.measurementsCache[line].start - top);
      }
    },
    // Until the first measure the grid has one column of zero width, so a line number would land elsewhere.
    width > 0 && orderReady(groups),
  );
  const lb = listboxProps(items, v.getVirtualItems().map((r) => r.index), activeId, cols);

  return (
    <div ref={scrollRef} {...lb} className={clsx("h-full overflow-y-auto", lb.className)}>
      <div style={{ height: v.getTotalSize(), position: "relative" }}>
        {v.getVirtualItems().map((row) => {
          const l = items[row.index];
          return (
            <div key={l.type === "head" ? l.group.key : l.items[0].id} className="absolute left-0 w-full" style={{ top: row.start, paddingLeft: PAD, paddingRight: PAD }}>
              {l.type === "head" ? (
                <div style={{ paddingTop: l.first ? 0 : GROUP_GAP }}>
                  <GroupHead group={l.group} />
                </div>
              ) : (
                <div className="flex" style={{ gap: GAP }}>
                  {l.items.map((a) => {
                    const isSel = selected.has(a.id) || (!selected.size && a.id === activeId && peek);
                    return (
                      <div
                        key={a.id}
                        id={`asset-${a.id}`}
                        role="option"
                        aria-selected={isSel}
                        aria-label={assetLabel(a)}
                        draggable
                        title={a.relPath}
                        {...handlers(a)}
                        style={{ width: cardW }}
                        className="flex min-w-0 cursor-pointer flex-col gap-[7px] select-none"
                      >
                        <div
                          className={clsx(
                            "relative aspect-square overflow-hidden rounded-xl outline-offset-2",
                            isSel ? "outline-2 outline-accent" : "outline-0",
                            a.id === activeId && activeRing,
                          )}
                        >
                          <Thumb asset={a} visible={width > 0 && !!v.range && row.index >= v.range.startIndex && row.index <= v.range.endIndex}
                            pixelated={pixelated} className="h-full w-full rounded-xl" />
                          <ThumbBadges asset={a} className="top-2 right-2" />
                          {a.ext === "zip" ? <span className="absolute bottom-2 left-2 rounded-md bg-accent px-2 py-0.5 text-[11px] font-semibold text-accent-fg">ZIP</span>
                            : <KindPill kind={a.kind} className="absolute bottom-2 left-2 px-[7px] py-0.5 text-[11px]" />}
                        </div>
                        <span className="truncate font-medium">{a.name}</span>
                        <span className="-mt-[3px] truncate font-mono text-[11px] text-muted">
                          {a.width && a.height ? `${a.width}×${a.height} · ` : ""}
                          {a.durationMs !== null ? `${duration(a.durationMs)} · ` : ""}
                          {bytes(a.size)}
                        </span>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

function Mosaic({ assets, groups, dense }: { assets: Asset[]; groups: Group[] | null; dense: boolean }) {
  const scroll = useRef<HTMLDivElement>(null);
  const { thumbSize, selected, activeId, pixelated, peek, groupBy, sort } = useStore();
  const handlers = useHandlers(assets);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [offset, setOffset] = useState(0);
  const restoring = useStore((s) => s.resume !== null);
  useLayoutEffect(() => {
    const el = scroll.current!;
    const update = () => setSize({ width: el.clientWidth, height: el.clientHeight });
    const resize = new ResizeObserver(update);
    update();
    resize.observe(el);
    return () => resize.disconnect();
  }, []);
  const layout = useMemo(() => mosaic(assets, groups, Math.max(0, size.width - PAD * 2), thumbSize, dense),
    [assets, groups, size.width, thumbSize, dense]);
  const active = useMemo(() => activeId === null ? -1 : assets.findIndex((a) => a.id === activeId), [assets, activeId]);
  const previous = useRef<{ layout: typeof layout; assets: Asset[]; offset: number; active: number; height: number } | null>(null);
  useLayoutEffect(() => {
    const prev = previous.current;
    if (!size.width) return;
    const el = scroll.current!;
    // Preserve the active tile's screen position. When it is offscreen, pin the first shown tile.
    if (prev && prev.layout !== layout && prev.assets === assets) {
      const i = prev.active;
      const pin = i >= 0 && prev.layout.top[i] + prev.layout.height[i] >= prev.offset && prev.layout.top[i] < prev.offset + prev.height
        ? i : mosaicWindow(prev.layout, prev.offset, prev.offset + prev.height).items[0];
      if (pin !== undefined && pin >= 0 && pin < assets.length) {
        el.scrollTop = layout.top[pin] - prev.layout.top[pin] + prev.offset;
        setOffset(el.scrollTop);
      }
    }
    previous.current = { layout, assets, offset: el.scrollTop, active, height: size.height };
  }, [layout, assets, active, size]);
  const ready = size.width > 0 && orderReady(groups);
  useLayoutEffect(() => {
    if (restoring || !ready) return;
    const el = scroll.current!;
    const anchor = useStore.getState().resumeScroll;
    if (anchor) useStore.setState({ resumeScroll: null });
    const index = anchor ? assets.findIndex((a) => a.id === anchor.id) : active;
    if (index < 0) return;
    const top = layout.top[index];
    const end = top + layout.height[index] + 48;
    if (anchor) el.scrollTop = top - anchor.top;
    else if (top < el.scrollTop || layout.height[index] > el.clientHeight) el.scrollTop = top;
    else if (end > el.scrollTop + el.clientHeight) el.scrollTop = end - el.clientHeight;
    setOffset(el.scrollTop);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, activeId, restoring, groupBy, sort]);
  useRankedReset(ready, () => {
    if (scroll.current) scroll.current.scrollTop = 0;
    setOffset(0);
  });

  const viewport = mosaicWindow(layout, offset - 100, offset + size.height + 100);
  const focused = active >= 0 && viewport.items.includes(active);
  return <div ref={scroll} role="listbox" data-assets="" data-cols={layout.lanes.length} tabIndex={0}
    data-above={mosaicStep(layout, active, -1)} data-below={mosaicStep(layout, active, 1)}
    aria-multiselectable aria-label={t("assetBrowser.assets")}
    aria-activedescendant={focused ? `asset-${activeId}` : undefined}
    // Keep the column count stable when a filter removes the scrollbar and then restores it.
    style={{ scrollbarGutter: "stable" }}
    className={clsx("group/list h-full overflow-y-auto", focused && "focus-visible:outline-none")}
    onScroll={(e) => {
      if (previous.current) previous.current.offset = e.currentTarget.scrollTop;
      setOffset(e.currentTarget.scrollTop);
    }}>
    <div className="relative" style={{ height: layout.total }}>
      {viewport.heads.map(({ group, top }) =>
        <div key={group.key} className="absolute inset-x-7" style={{ top }}><GroupHead group={group} /></div>)}
      {viewport.items.map((i) => {
        const a = assets[i];
        const chosen = selected.has(a.id) || (!selected.size && i === active && peek);
        return <div key={a.id} id={`asset-${a.id}`} role="option" aria-selected={chosen} aria-label={assetLabel(a)}
          draggable {...handlers(a)} title={a.relPath}
          className="group/tile absolute flex cursor-pointer flex-col select-none"
          style={{ top: layout.top[i], left: PAD + layout.lane[i] * (layout.cardWidth + layout.gap), width: layout.cardWidth, height: layout.height[i] }}>
          <div className={clsx("relative min-h-0 flex-1 overflow-hidden outline-offset-1", dense ? "rounded-md" : "rounded-xl",
            chosen && "outline-2 outline-accent", i === active && activeRing)}>
            <Thumb asset={a} pixelated={pixelated} className="h-full w-full"
              visible={ready && layout.top[i] + layout.height[i] > offset && layout.top[i] < offset + size.height} />
            {!dense && <ThumbBadges asset={a} className="top-2 right-2" />}
          </div>
          <span className={clsx("truncate", dense ? "absolute inset-x-0 bottom-0 rounded-b-md bg-panel px-1 py-0.5 text-xs" : "h-[26px] pt-1 font-medium",
            dense && !isHtml(a.ext) && "opacity-0 group-hover/tile:opacity-100",
            dense && i === active && "group-focus/list:opacity-100")}>{a.name}</span>
        </div>;
      })}
    </div>
  </div>;
}

const NORMAL_FIELDS: Field[] = ["type", "dims", "size", "folder", "modified"];
const COMPACT_FIELDS: Field[] = ["size"];

/** A list column header that sorts by its column; clicking the sorted one flips the direction, like the Sort menu. */
function SortHead({ col, by }: { col: "name" | "type" | "size" | "folder" | "modified"; by: SortKey }) {
  const sort = useStore((s) => s.sort);
  const setSort = useStore((s) => s.setSort);
  const on = sort.key === by;
  return (
    <span role="columnheader" aria-sort={on ? (sort.desc ? "descending" : "ascending") : undefined} className="min-w-0">
      <button type="button" onClick={() => setSort(by)} className={clsx("flex max-w-full items-center gap-1 hover:text-fg", on && "text-fg")}>
        <span className="truncate">{t(`assetBrowser.columns.${col}`)}</span>
        {on && (
          <span aria-hidden className="font-mono">
            {sort.desc ? "↓" : "↑"}
          </span>
        )}
      </button>
    </span>
  );
}

function List({ assets, groups, details = false, compact = false, inline = false }: { assets: Asset[]; groups: Group[] | null; details?: boolean; compact?: boolean; inline?: boolean }) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const header = useRef<HTMLDivElement>(null);
  const width = usePaneWidth(scrollRef);
  const prefs = useDetails();
  const { order: columns, hidden, widths } = prefs.settings;
  const small = compact || width < 670;
  const fields = small ? COMPACT_FIELDS : details ? columns.filter((k) => !hidden.includes(k)) : NORMAL_FIELDS;
  const minWidth = details && !small ? 260 + fields.reduce((sum, key) => sum + widths[key], 0) : undefined;
  const gridTemplateColumns = small ? "42px minmax(0,1fr) 72px" : details
    ? "48px minmax(0,1fr) " + fields.map((k) => widths[k] + "px").join(" ")
    : "48px minmax(0,1.6fr) 120px 90px 80px minmax(0,1fr) 96px";
  const selected = useStore((s) => s.selected);
  const activeId = useStore((s) => s.activeId);
  const peek = useStore((s) => s.peek);
  const pixelated = useStore((s) => s.pixelated);
  const handlers = useHandlers(assets, inline);
  const items = useMemo(() => lines(assets, groups, 1), [assets, groups]);
  const order = assets;
  const v = useVirtualizer({
    count: items.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: (i) => {
      const l = items[i];
      return l.type === "head" ? HEAD + 10 + (l.first ? 0 : GROUP_GAP) : ROW;
    },
    overscan: 12,
    paddingEnd: 60,
    scrollPaddingEnd: 56,
  });
  useEffect(() => v.measure(), [items, v]);
  useActiveScroll(
    order,
    (i) => items.findIndex((l) => l.type === "items" && l.items[0].id === order[i].id),
    (line, top) => {
      if (line < 0) return;
      if (top === undefined) v.scrollToIndex(line, { align: "auto" });
      else {
        v.getTotalSize();
        v.scrollToOffset(v.measurementsCache[line].start - top);
      }
    },
    orderReady(groups),
  );
  const lb = listboxProps(items, v.getVirtualItems().map((r) => r.index), activeId);

  return (
    <div className={clsx("flex h-full flex-col", !compact && "px-7")}>
      {/* A one-row table, so the column headers can say how the list is sorted (aria-sort needs a columnheader). */}
      <div role="table" ref={header} aria-label={t("header.sort.label")} className="flex-none overflow-hidden" style={{ width: width || undefined }}>
        <div
          role="row"
          className="grid h-[34px] flex-none items-center rounded-t-xl border border-line bg-panel px-2.5 text-[11.5px] font-medium text-faint"
          style={{ gridTemplateColumns, minWidth }}
        >
          {details && !small ? <DetailColumns {...prefs} /> : <span title={(details || compact) && small ? t("browsing.narrow") : undefined} />}
          <SortHead col="name" by="name" />
          {fields.map((key) => key === "type" || key === "modified" || key === "folder" || key === "size"
            ? <SortHead key={key} col={key} by={key === "type" ? "kind" : key === "modified" ? "mtime" : key} />
            : <span key={key} role="columnheader" className="truncate pr-1">{fieldLabel(key)}</span>)}
        </div>
      </div>
      <div ref={scrollRef} {...lb} className={clsx("min-h-0 flex-1 overflow-auto", lb.className)}
        onScroll={(e) => { if (header.current) header.current.scrollLeft = e.currentTarget.scrollLeft; }}>
        <div style={{ height: v.getTotalSize(), position: "relative", minWidth }}>
          {v.getVirtualItems().map((row) => {
            const l = items[row.index];
            if (l.type === "head")
              return (
                <div key={l.group.key} className="absolute left-0 w-full px-1" style={{ top: row.start, paddingTop: l.first ? 10 : GROUP_GAP + 10 }}>
                  <GroupHead group={l.group} />
                </div>
              );
            const a = l.items[0];
            const isSel = selected.has(a.id) || (!selected.size && a.id === activeId && peek);
            return (
              <div
                key={a.id}
                id={`asset-${a.id}`}
                role="option"
                aria-selected={isSel}
                aria-label={assetLabel(a)}
                draggable
                {...handlers(a)}
                style={{ top: row.start, height: ROW, gridTemplateColumns }}
                title={a.relPath}
                className={clsx(
                  "absolute left-0 grid w-full cursor-pointer items-center border-b border-line-soft px-2.5 select-none",
                  isSel ? "bg-sel-row inset-ring-2 inset-ring-accent" : "hover:bg-hover",
                  a.id === activeId && "group-focus-visible/list:inset-ring-2 group-focus-visible/list:inset-ring-fg",
                )}
              >
                <Thumb asset={a} visible={!!v.range && row.index >= v.range.startIndex && row.index <= v.range.endIndex}
                  size="row" pixelated={pixelated} className="size-8 rounded-[7px]" />
                <span className="flex min-w-0 items-center gap-2 overflow-hidden pr-1">
                  <span className="truncate font-medium">{a.name}</span>
                  {!small && !details && a.tags.slice(0, 3).map((tag) => (
                    <span key={tag} className="rounded-[5px] bg-active px-[7px] py-px text-[11px] whitespace-nowrap text-fg-2">
                      #{tag}
                    </span>
                  ))}
                  {!details && a.rating > 0 && (
                    <span aria-hidden className="flex flex-none items-center gap-0.5 font-mono text-[11px] text-muted">
                      <Star className="size-3 fill-current text-star" />
                      {a.rating}
                    </span>
                  )}
                  {a.favorite && <Heart aria-hidden className="size-3.5 flex-none fill-current text-fav" />}
                </span>
                {fields.map((field) => <FieldValue key={field} asset={a} field={field} />)}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
