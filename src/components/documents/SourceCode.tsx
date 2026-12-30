import { useDeferredValue, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { t } from "../../lib/i18n";
import { Note, toggleChip } from "../Viewers";
import { ReaderError, type ReaderProps } from "./DocumentView";
import { visibleLines, type CodeLine } from "./parseCode";
import { useParser } from "./useParser";

const worker = () => new Worker(new URL("./code.worker.ts", import.meta.url), { type: "module" });

const styles = {
  comment: "text-muted italic",
  name: "font-semibold text-fg",
  keyword: "font-semibold text-accent",
  string: "text-fg underline decoration-line-strong underline-offset-2",
  number: "text-accent",
};

function highlight({ raw, spans }: CodeLine): ReactNode {
  let from = 0;
  const parts: ReactNode[] = [];
  for (const [start, end, style] of spans) {
    parts.push(raw.slice(from, start), <span key={start} className={styles[style]}>{raw.slice(start, end)}</span>);
    from = end;
  }
  return [...parts, raw.slice(from)];
}

function Code({ lines, search, full, find }: { lines: CodeLine[]; search: string; full: boolean; find?: ReactNode }) {
  const [wrap, setWrap] = useState(!full);
  const [closed, setClosed] = useState<Set<number>>(() => new Set());
  const rows = useMemo(() => visibleLines(lines, closed, search), [lines, closed, search]);
  const scroll = useRef<HTMLDivElement>(null);
  const virtual = useVirtualizer({ count: rows.length, getScrollElement: () => scroll.current,
    estimateSize: () => 22, getItemKey: (i) => rows[i], overscan: 7 });
  useEffect(() => { virtual.measure(); }, [wrap, virtual]);
  useEffect(() => { scroll.current?.scrollTo({ top: 0 }); }, [search]);
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-2 py-1">
        {find}
        <span className="font-mono text-muted">{rows.length} / {lines.length}</span>
        <button type="button" className={toggleChip(wrap)} aria-pressed={wrap} onClick={() => setWrap(!wrap)}>{t("viewers.code.wrap")}</button>
      </div>
      <div tabIndex={0} ref={scroll} className="min-h-0 flex-1 overflow-auto px-2 font-mono">
        {!rows.length && <Note>{t("viewers.data.empty")}</Note>}
        <div style={{ height: virtual.getTotalSize() }} className="relative">
          {virtual.getVirtualItems().map(({ start, index, key }) => {
            const i = rows[index];
            const line = lines[i];
            return (
              <div key={key} ref={virtual.measureElement} data-index={index} className="absolute flex w-full text-xs leading-[22px]" style={{ top: start }}>
                <span className="w-10 shrink-0 text-right text-muted select-none">{i + 1}</span>
                <span className="w-6 shrink-0 text-center select-none">
                  {!search && line.end !== undefined && <button aria-expanded={!closed.has(i)} type="button"
                    aria-label={t("viewers.code.fold", { line: i + 1 })} onClick={() => {
                      const next = new Set(closed);
                      if (next.has(i)) next.delete(i);
                      else next.add(i);
                      setClosed(next);
                    }}>{closed.has(i) ? "▸" : "▾"}</button>}
                </span>
                <code className={wrap ? "min-w-0 flex-1 whitespace-pre-wrap [overflow-wrap:anywhere]" : "whitespace-pre"}>
                  {highlight(line)}{!search && closed.has(i) && " …"}
                </code>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

export default function SourceCode({ text, ext, query, full, find }: ReaderProps & { find?: ReactNode }) {
  const lines = useParser<CodeLine[]>(worker, text, ext);
  const search = useDeferredValue(query.toLowerCase().trim());
  if (lines === undefined) return <Note busy>{t("viewers.text.reading")}</Note>;
  return lines ? <Code lines={lines} search={search} full={full} find={find} /> : <ReaderError text={text} />;
}
