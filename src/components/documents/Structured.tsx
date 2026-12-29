import { useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { t } from "../../lib/i18n";
import { Note } from "../Viewers";
import { ReaderError, type ReaderProps } from "./DocumentView";
import { tableRows, treeRows, type Sort } from "./dataView";
import type { DataResult, TreeItem } from "./parseData";
import { useParser } from "./useParser";

const worker = () => new Worker(new URL("./data.worker.ts", import.meta.url), { type: "module" });

function useRows(count: number, search: string) {
  const scroll = useRef<HTMLDivElement>(null);
  const virtual = useVirtualizer({ count, getScrollElement: () => scroll.current, estimateSize: () => 30, overscan: 5 });
  useEffect(() => { if (scroll.current) scroll.current.scrollTop = 0; }, [search]);
  return { scroll, height: virtual.getTotalSize(), rows: virtual.getVirtualItems() };
}

function Tree({ root, search }: { root: TreeItem; search: string }) {
  const [closed, setClosed] = useState<Set<number>>(() => new Set());
  const list = useMemo(() => treeRows(root, closed, search), [root, closed, search]);
  const { scroll, height, rows } = useRows(list.length, search);
  const toggle = (id: number) => {
    const next = new Set(closed);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setClosed(next);
  };
  return (
    <div ref={scroll} className="h-full overflow-auto font-mono text-xs" tabIndex={0}>
      {!list.length && <Note>{t("viewers.data.empty")}</Note>}
      <div style={{ height }} className="relative">
        {rows.map(({ index, start }) => {
          const { depth, item } = list[index];
          const expanded = !!search || !closed.has(item.path);
          const label = <><b className="font-medium text-fg">{item.key}</b> <span className="text-muted">{item.value}</span></>;
          return (
            <div key={item.path} className="absolute flex h-[30px] w-max min-w-full items-center border-b border-line-soft px-2 whitespace-nowrap"
              style={{ top: start, paddingLeft: depth * 14 + 8 }}>
              {item.children?.length ? <button type="button" disabled={!!search} aria-expanded={expanded} onClick={() => toggle(item.path)}>
                {expanded ? "▾ " : "▸ "}{label}
              </button> : <span className="pl-3">{label}</span>}
            </div>
          );
        })}
      </div>
    </div>
  );
}

function Table({ table, search }: { table: string[][]; search: string }) {
  const [sort, setSort] = useState<Sort>();
  const [widths, setWidths] = useState<Record<number, number>>({});
  const drag = useRef({ x: 0, width: 0 });
  const list = useMemo(() => tableRows(table, search, sort), [table, search, sort]);
  const columns = useMemo(() => Array.from({ length: table.reduce((n, row) => Math.max(n, row.length), 0) },
    (_, i) => table[0][i] || "#" + (i + 1)), [table]);
  const { scroll, height, rows } = useRows(list.length, search);
  const template = { gridTemplateColumns: columns.map((_, i) => (widths[i] ?? 144) + "px").join(" ") };
  const resize = (i: number, w: number) => setWidths((old) => ({ ...old, [i]: Math.min(720, Math.max(64, Math.round(w))) }));
  return (
    <div ref={scroll} role="table" aria-rowcount={list.length + 1} aria-colcount={columns.length}
      className="h-full overflow-auto text-xs" tabIndex={0}>
      <div role="row" aria-rowindex={1} className="sticky top-0 z-10 grid h-8 w-max min-w-full bg-active" style={template}>
        {columns.map((name, i) => {
          const direction = sort?.column === i ? sort.ascending ? "ascending" : "descending" : "none";
          return (
            <div role="columnheader" aria-sort={direction} key={i} className="relative flex border-r border-line">
              <button className="flex-1 truncate px-2 text-left font-medium text-fg" title={name} type="button" onClick={() => {
                setSort(direction === "descending" ? undefined : { column: i, ascending: direction !== "ascending" });
                scroll.current?.scrollTo({ top: 0 });
              }}>{name} {direction === "ascending" ? "↑" : direction === "descending" ? "↓" : "↕"}</button>
              <span role="separator" aria-orientation="vertical" aria-label={t("viewers.data.resize", { name })}
                tabIndex={0} aria-valuenow={widths[i] ?? 144} aria-valuemin={64} aria-valuemax={720}
                className="absolute inset-y-0 right-0 w-2 touch-none cursor-col-resize hover:bg-accent"
                onKeyDown={(e) => {
                  if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
                    e.preventDefault();
                    resize(i, (widths[i] ?? 144) + (e.key === "ArrowRight" ? 16 : -16));
                  }
                }}
                onPointerDown={(e) => {
                  e.currentTarget.setPointerCapture(e.pointerId);
                  drag.current = { x: e.clientX, width: widths[i] ?? 144 };
                }}
                onPointerMove={(e) => {
                  if (e.currentTarget.hasPointerCapture(e.pointerId)) resize(i, drag.current.width + e.clientX - drag.current.x);
                }}
              />
            </div>
          );
        })}
      </div>
      {!list.length && <p className="p-3 text-muted">{t("viewers.data.empty")}</p>}
      <div style={{ height }} role="rowgroup" className="relative">
        {rows.map(({ index, start }) => (
          <div role="row" aria-rowindex={index + 2} key={index} style={{ ...template, top: start }}
            className="absolute grid h-[30px] w-max min-w-full border-b border-line-soft hover:bg-active">
            {columns.map((_, i) => <span key={i} role="cell" title={list[index][i]} className="truncate border-r border-line-soft px-2 leading-[30px]">{list[index][i]}</span>)}
          </div>
        ))}
      </div>
    </div>
  );
}

export default function Structured({ text, ext, query }: ReaderProps) {
  const result = useParser<DataResult>(worker, text, ext);
  const search = useDeferredValue(query.toLowerCase().trim());
  if (result === undefined) return <Note busy>{t("viewers.text.reading")}</Note>;
  if (!result) return <ReaderError text={text} />;
  return "table" in result ? <Table table={result.table} search={search} /> : <Tree root={result.tree} search={search} />;
}
