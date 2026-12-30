import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ButtonHTMLAttributes, type ReactNode } from "react";
import clsx from "clsx";
import { ChevronRight, Ellipsis } from "lucide-react";
import { t } from "../lib/i18n";
import { clampSidebar, readWidth, rememberWidth, ROW, visibleFolders, type FolderRow } from "../lib/folderViewport";
import { useStore } from "../store";
import type { FolderNode } from "../lib/folders";

// One solid guide per level. Rasterizing a repeating gradient in every
// row can block the first frame after selection on a cold GPU process.
const guides = Array.from({ length: 5 }, (_, i) => (
  <span key={i} aria-hidden className="pointer-events-none absolute inset-y-0 w-px bg-line-strong"
    style={{ left: 10 + i * 12 }} />
));

export function SidebarGrip() {
  const [width, setWidth] = useState(readWidth);
  const [max, setMax] = useState(() => clampSidebar(innerWidth * .36));
  const displayed = clampSidebar(width, max);
  useEffect(() => {
    const resize = () => setMax(clampSidebar(innerWidth * .36));
    window.addEventListener("resize", resize);
    return () => window.removeEventListener("resize", resize);
  }, []);
  useLayoutEffect(() => {
    document.documentElement.style.setProperty("--folder-width", displayed + "px");
    const timer = setTimeout(() => rememberWidth(width), 150);
    return () => clearTimeout(timer);
  }, [displayed, width]);
  return (
    <div role="separator" aria-orientation="vertical" aria-label={t("folderUI.resize")}
      aria-valuemin={220} aria-valuemax={max} aria-valuenow={displayed} tabIndex={0}
      className="absolute inset-y-0 -right-1 z-[4] w-2 cursor-col-resize touch-none rounded-sm -outline-offset-2 hover:bg-accent/25 focus-visible:bg-accent/25"
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        event.preventDefault();
        event.currentTarget.focus();
        event.currentTarget.setPointerCapture(event.pointerId);
      }}
      onPointerMove={(event) => {
        if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
        const left = event.currentTarget.parentElement?.getBoundingClientRect().left ?? 0;
        setWidth(clampSidebar(event.clientX - left, max));
      }}
      onDoubleClick={() => setWidth(264)}
      onKeyDown={(event) => {
        const step = event.shiftKey ? 40 : 10;
        const next = { ArrowLeft: displayed-step, ArrowRight: displayed+step, Home: 220, End: max }[event.key];
        if (next === undefined) return;
        event.preventDefault();
        event.stopPropagation();
        setWidth(clampSidebar(next, max));
      }} />
  );
}

export function FolderViewport({ rows, renderRow, presentation, stickyMenu, request, search }: {
  rows: FolderRow[];
  renderRow: (node: FolderNode, depth: number) => ReactNode;
  presentation: (node: FolderNode) => { active: boolean; backgroundColor?: string; icon: ReactNode };
  stickyMenu: (node: FolderNode) => ButtonHTMLAttributes<HTMLButtonElement>;
  request: { key: string } | null;
  search: string;
}) {
  const container = useRef<HTMLDivElement>(null);
  const viewport = useRef<HTMLDivElement>(null);
  const [height, setHeight] = useState(240);
  const [top, setTop] = useState(0);
  const { start, end, parents, hidden } = useMemo(() => visibleFolders(rows, top, height), [rows, top, height]);
  const overflow = hidden.at(-1);
  const sticky = overflow === undefined ? parents : [overflow, ...parents];
  const handled = useRef<typeof request>(null);

  useLayoutEffect(() => {
    const observer = new ResizeObserver(([entry]) => setHeight(entry.contentRect.height));
    observer.observe(container.current!);
    return () => observer.disconnect();
  }, []);
  useLayoutEffect(() => {
    if (viewport.current) viewport.current.scrollTop = 0;
    setTop(0);
  }, [search]);

  const focusRow = (index: number) => {
    const scroll = viewport.current;
    if (!scroll || !rows[index]) return;
    const y = index * ROW;
    const bottom = y + ROW;
    if (y < scroll.scrollTop || bottom > scroll.scrollTop + scroll.clientHeight) {
      scroll.scrollTop = Math.max(0, y - ROW);
      setTop(scroll.scrollTop);
    }
    const id = "folder-" + rows[index].node.key;
    requestAnimationFrame(() => {
      const button = document.getElementById(id);
      button?.focus({ preventScroll: true });
      button?.scrollIntoView({ block: "nearest" });
    });
  };

  useLayoutEffect(() => {
    if (!request || request === handled.current) return;
    handled.current = request;
    focusRow(rows.findIndex((r) => r.node.key === request.key));
  });

  return (
    <div className="flex min-h-0 flex-col" ref={container}
      style={{ height: `min(${rows.length * ROW}px, clamp(140px, 40vh, 420px))` }}>
      {sticky.length > 0 && (
        <div className="flex shrink-0 flex-col gap-px border-b border-line-strong bg-bg">
          {sticky.map((index, i) => {
            const node = rows[index].node;
            const { active, backgroundColor, icon } = presentation(node);
            const style = { backgroundColor, paddingLeft: 12 * i };
            const className = clsx("relative flex h-[30px] w-full items-center gap-1.5 rounded-lg pr-3 text-left -outline-offset-2",
              active ? "bg-active font-medium text-fg" : "hover:bg-hover",
              !node.path ? "font-medium text-fg" : !active && "text-fg-2",
              index === overflow && "focus-within:outline-2 focus-within:outline-accent");
            const content = <>
              {active && <span aria-hidden className="absolute inset-y-1 left-0 w-[3px] rounded-full bg-accent" />}
              <span className="-mr-0.5 flex w-6 flex-none justify-center text-muted">
                {index === overflow ? <Ellipsis className="size-4" aria-hidden /> : <ChevronRight className="size-3.5 rotate-90" aria-hidden />}
              </span>
              {icon}
              <bdi className="truncate">{node.name}</bdi>
            </>;
            return index === overflow ? (
              <label key={node.key} className={className} style={style}>
                {content}
                <select className="absolute inset-0 w-full cursor-pointer opacity-0" value=""
                  aria-label={t("folderUI.parents")} onChange={(e) => focusRow(Number(e.currentTarget.value))}>
                  <option value="" disabled>{t("folderUI.parents")}</option>
                  {hidden.map((parent) => <option key={parent} value={parent}>{rows[parent].node.name}</option>)}
                </select>
              </label>
            ) : (
              <button type="button" key={node.key} onClick={() => focusRow(index)} {...stickyMenu(node)}
                title={node.path || node.name} className={className} style={style}>
                {content}
              </button>
            );
          })}
        </div>
      )}
      <div ref={viewport} role="list" aria-label={t("sidebar.folders")} className="min-h-0 flex-1 overflow-y-auto [overflow-anchor:none]"
        onScroll={(e) => setTop(e.currentTarget.scrollTop)}
        onKeyDown={(e) => {
          const button = e.target as HTMLButtonElement;
          if (!button.id.startsWith("folder-") || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
          const index = Number(button.closest<HTMLElement>("[data-folder-index]")?.dataset.folderIndex);
          const row = rows[index];
          if (!row) return;
          const state = useStore.getState();
          const expanded = !!search.trim() || state.expanded.has(row.node.key);
          switch (e.key) {
            case "Home": focusRow(0); break;
            case "End": focusRow(rows.length - 1); break;
            case "ArrowDown": focusRow(index + 1); break;
            case "ArrowUp": focusRow(index - 1); break;
            case "ArrowLeft":
              if (!search.trim() && expanded && row.node.children.length) state.toggleExpanded(row.node.key);
              else focusRow(row.parent);
              break;
            case "ArrowRight":
              if (expanded && rows[index+1]?.parent === index) focusRow(index + 1);
              else if (!expanded && row.node.children.length) state.toggleExpanded(row.node.key);
              break;
            default: return;
          }
          e.preventDefault();
          e.stopPropagation();
        }}>
        <div role="presentation" className="relative" style={{ height: rows.length * ROW }}>
          {rows.slice(start, end).map(({ node, depth }, i) => {
            const indent = Math.min(5, depth);
            return <div key={node.key} data-folder-index={start+i} className="absolute inset-x-0" role="presentation"
              style={{ height: ROW, top: (start+i) * ROW }}>
              {guides.slice(0, indent)}
              {renderRow(node, indent)}
            </div>;
          })}
        </div>
      </div>
    </div>
  );
}
