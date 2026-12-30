import { ArrowUp, Folder, FolderX } from "lucide-react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { api } from "../api";
import type { FolderCard } from "../lib/gallery";
import { folderKey } from "../lib/folders";
import { bytes, num } from "../lib/fmt";
import { t } from "../lib/i18n";
import { Thumb } from "./Thumb";
import { focusAssets } from "./ui";
import type { Gallery } from "./useGallery";

function Mosaic({ card, visible }: { card: FolderCard; visible: boolean }) {
  const [found, setFound] = useState<{ card: FolderCard; paths: (string | null)[] }>();
  useEffect(() => {
    if (!visible || !card.previews.length) return;
    let live = true;
    // This lookup only reads existing previews. Scrolling through folders must
    // never launch a model renderer, media decoder or preview generator.
    api.thumbnailLookup(card.previews).then((rows) => {
      if (live) setFound({ card, paths: rows.map((r) => r?.path ?? null) });
    }).catch(() => {});
    return () => { live = false; };
  }, [visible, card]);
  const images = found?.card === card ? found.paths.flatMap((path, i) =>
    path && card.previews[i] ? [<Thumb key={card.previews[i].id} asset={card.previews[i]} saved={path} className="h-full w-full" />] : []) : [];
  const Icon = card.offline ? FolderX : Folder;
  return <div aria-hidden className="relative h-[88px] overflow-hidden rounded-lg bg-active">
    {images.length ? <div className="grid h-full gap-0.5" style={{
      gridTemplateColumns: images.length > 1 ? "repeat(2,minmax(0,1fr))" : "1fr",
      gridTemplateRows: images.length > 2 ? "repeat(2,minmax(0,1fr))" : "1fr",
    }}>{images}</div> : <Icon className="mx-auto h-full w-10 text-muted" strokeWidth={1.3} />}
    {card.zip && <span className="absolute bottom-1 left-1 rounded bg-accent px-1.5 text-[11px] font-semibold text-accent-fg">ZIP</span>}
  </div>;
}

const HEIGHT = 166;

export function FolderGallery({ gallery, children }: { gallery: Gallery; children?: ReactNode }) {
  const { cards, parent, up, open } = gallery;
  const scroller = useRef<HTMLDivElement>(null);
  const [cols, setCols] = useState(1);
  const previous = useRef(new Map<string, string>());
  const location = gallery.scope + "/" + (parent ? folderKey(parent.rootId, parent.path) : "");
  const focusNext = useRef(false);
  const [active, setActive] = useState(0);
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const resize = () => setCols(Math.max(1, Math.floor((el.clientWidth + 12) / 172)));
    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  const v = useVirtualizer({
    count: Math.ceil(cards.length / cols), getScrollElement: () => scroller.current,
    estimateSize: () => HEIGHT, overscan: 1,
  });
  const move = (i: number, focus: boolean) => {
    const item = Math.max(0, Math.min(i, cards.length - 1));
    setActive(item);
    if (!cards.length) {
      if (focus) requestAnimationFrame(focusAssets);
      return;
    }
    v.scrollToIndex(Math.floor(item / cols), { align: "auto" });
    if (focus) requestAnimationFrame(() => scroller.current?.querySelector<HTMLElement>(`[data-folder-index="${item}"]`)?.focus({ preventScroll: true }));
  };
  useLayoutEffect(() => {
    const restore = previous.current.get(location);
    move(restore ? cards.findIndex((c) => c.key === restore) : 0, focusNext.current);
    focusNext.current = false;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [location]);
  const direct = !!children;
  return <div className="flex h-full min-h-0 flex-col gap-2">
    <div className="mx-7 flex flex-none items-center gap-2 text-muted">
      {up && <button type="button" onClick={() => { focusNext.current = true; up(); }}
        className="flex shrink-0 items-center gap-1 rounded-lg border border-line-strong px-2 py-1 hover:bg-hover hover:text-fg">
        <ArrowUp aria-hidden className="size-3.5" />{t("browsing.up")}
      </button>}
      <span className="truncate text-sm font-semibold text-fg">{parent?.path || t("browsing.folders")}</span>
      <span className="font-mono text-xs">{num(cards.length)}</span>
    </div>
    <div ref={scroller} role="group" aria-label={t("browsing.folders")}
      className="relative mx-7 min-h-0 overflow-y-auto"
      style={{ height: cards.length ? v.getTotalSize() : 0, maxHeight: direct ? "44%" : "100%" }}>
      <div style={{ height: v.getTotalSize(), position: "relative" }}>
        {v.getVirtualItems().map((row) => <div key={row.key} className="absolute inset-x-0 grid gap-3 py-1"
          style={{ top: row.start, gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))` }}>
          {cards.slice(row.index * cols, (row.index + 1) * cols).map((card, offset) => {
            const index = row.index * cols + offset;
            return <button type="button" key={card.key} title={card.path || card.name} data-folder-index={index}
              tabIndex={index === (v.range && (Math.floor(active / cols) < v.range.startIndex || Math.floor(active / cols) > v.range.endIndex)
                ? v.range.startIndex * cols : Math.min(active, cards.length - 1)) ? 0 : -1}
              className="min-w-0 rounded-xl border border-line bg-panel p-2 text-left -outline-offset-2 hover:border-line-x hover:bg-hover"
              onClick={() => {
                if (previous.current.size >= 128) previous.current.delete(previous.current.keys().next().value!);
                previous.current.set(location, card.key);
                focusNext.current = true;
                open({ rootId: card.rootId, path: card.path });
              }}
              onKeyDown={(e) => {
                if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
                const to = ({ ArrowRight: index + 1, ArrowLeft: index - 1, ArrowDown: index + cols, ArrowUp: index - cols, Home: 0, End: cards.length - 1 } as Record<string, number>)[e.key];
                if (to === undefined) return;
                e.preventDefault();
                e.stopPropagation();
                move(to, true);
              }}>
              <Mosaic card={card} visible={!!v.range && row.index >= v.range.startIndex && row.index <= v.range.endIndex} />
              <div className="mt-2 flex items-center gap-1.5">
                <Folder aria-hidden className="size-3.5 shrink-0 text-muted" /><strong className="truncate font-medium">{card.name}</strong>
              </div>
              <div className="mt-1 truncate text-xs text-muted">{card.offline && t("browsing.offline") + " · "}{t("assetBrowser.groupInfo", { count: card.count, size: bytes(card.bytes) })}</div>
            </button>;
          })}
        </div>)}
      </div>
    </div>
    {direct ? <div className="flex min-h-0 flex-1 flex-col">
      <h3 className="mx-7 mb-1 text-sm font-semibold">{t("browsing.direct")} · {num(gallery.loose.length)}</h3>
      <div className="min-h-0 flex-1">{children}</div>
    </div> : !cards.length && <p className="mx-7 text-muted">{t("browsing.noMatch")}</p>}
  </div>;
}
