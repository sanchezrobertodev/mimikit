import clsx from "clsx";
import { Check, ChevronDown, Search } from "lucide-react";
import { createContext, useContext, useMemo, useRef, useState } from "react";
import { extensionOptions, type ExtensionCounts } from "../lib/extensionOptions";
import { formatLocale, t } from "../lib/i18n";
import { useStore } from "../store";

export const ExtensionSource = createContext<() => ExtensionCounts>(() => new Map());

export function ExtensionFilter() {
  const counts = useContext(ExtensionSource)();
  const selected = useStore((s) => s.filters.exts);
  const setFilters = useStore((s) => s.setFilters);
  const indexing = useStore((s) => Object.keys(s.scanning).length > 0 || !!s.startup);
  const [search, find] = useState("");
  const [expanded, expand] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const options = useMemo(() => extensionOptions(counts, selected, search, expanded), [counts, selected, search, expanded]);
  const nf = new Intl.NumberFormat(formatLocale());
  return (
    <>
      <label className="mb-2 flex h-8 items-center gap-2 rounded-lg border border-line-strong bg-bg px-2.5 focus-within:border-accent">
        <Search aria-hidden className="size-3.5 text-muted" />
        <input ref={input} type="search" value={search} placeholder={t("filterPanel.findExtension")}
          aria-label={t("filterPanel.findExtension")} className="min-w-0 flex-1 bg-transparent text-xs text-fg"
          onKeyDown={(e) => e.stopPropagation()} onChange={(e) => find(e.target.value)} />
        <span className="text-[10px] text-muted">{t("filterPanel.scopeFiles")}</span>
      </label>
      <div className="grid max-h-[min(12rem,28vh)] grid-cols-2 gap-1.5 overflow-y-auto p-0.5">
        {options.items.map((ext) => {
          const on = selected.includes(ext);
          const count = counts.get(ext) ?? 0;
          return (
            <button type="button" key={ext} aria-pressed={on} title={"." + ext}
              aria-label={t("filterPanel.extFiles", { ext, count })}
              className={clsx("flex h-8 min-w-0 items-center gap-1 rounded-lg border px-2 text-xs",
                on ? "border-accent bg-accent/15" : "border-line-strong hover:bg-fg/5")}
              onClick={() => {
                const exts = on ? selected.filter((e) => e !== ext) : [...selected, ext];
                if (on && !extensionOptions(counts, exts, search, expanded).items.includes(ext)) input.current?.focus();
                setFilters({ exts });
              }}>
              {on && <Check aria-hidden className="size-3 shrink-0 text-accent" />}
              <span className="truncate font-mono text-fg">.{ext}</span>
              <span className="ml-auto rounded-md bg-accent/15 px-1.5 py-0.5 font-medium text-fg tabular-nums">{nf.format(count)}</span>
            </button>
          );
        })}
      </div>
      {options.empty && <p role="status" className="mt-1 text-xs text-muted">{t("filterPanel.noExt")}</p>}
      {options.hidden > 0 && <button type="button" aria-expanded={expanded} onClick={() => expand(!expanded)}
        className="mt-1 flex min-h-7 items-center gap-1 text-xs font-medium text-fg-2 hover:text-fg">
        <ChevronDown aria-hidden className={clsx("size-3.5", expanded && "rotate-180")} />
        {expanded ? t("filterPanel.showLess") : t("filterPanel.showMore", { count: options.hidden })}
      </button>}
      {indexing && <p className="text-xs text-muted">{t("filterPanel.counting")}</p>}
    </>
  );
}
