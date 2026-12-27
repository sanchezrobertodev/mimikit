import { Folder, LoaderCircle } from "lucide-react";
import { useEffect, useRef } from "react";
import logo from "../../icon/24.png";
import { bytes, num } from "../lib/fmt";
import { rootLabel } from "../lib/format";
import { t } from "../lib/i18n";
import { useStore } from "../store";
import { Thumb } from "./Thumb";
import { focusAssets, KindPill } from "./ui";

/** No shortcuts, drag handlers, live previews or search over this partial page. */
export function SavedLibrary() {
  const { roots, startup, openingError, checks, activeId, select, thumbSize, pixelated } = useStore();
  const grid = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = grid.current;
    return () => {
      if (el && useStore.getState().activeId !== null) requestAnimationFrame(() => {
        if (document.activeElement === document.body) focusAssets();
      });
    };
  }, [startup]);
  const loading = <div role="status" className="flex items-center gap-2 text-sm text-muted">
    <LoaderCircle className="size-4 animate-spin" aria-hidden />{t("sidebar.loadingLibrary")}
  </div>;
  if (openingError) return (
    <main className="grid h-full place-content-center justify-items-center gap-4 bg-bg p-8 text-fg">
      <div role="alert">{openingError}</div>
      <button className="rounded-lg border border-line px-4 py-2" onClick={() => location.reload()}>{t("appUpdate.retry")}</button>
    </main>
  );
  if (!startup) return <main className="grid h-full place-items-center bg-bg">{loading}</main>;
  return (
    <div className="grid h-full grid-cols-[220px_minmax(0,1fr)] overflow-hidden bg-bg text-fg">
      <aside className="overflow-auto border-r border-line px-5">
        <div className="flex h-[60px] items-center gap-2.5 font-semibold"><img src={logo} className="size-6" alt="" />Mimikit</div>
        <h2 className="my-4 text-xs font-medium uppercase tracking-wide text-faint">{t("sidebar.folders")}</h2>
        {roots.map((r) => (
          <div key={r.id} className="mb-4 flex items-start gap-2">
            <Folder className="mt-0.5 size-4 flex-none text-muted" aria-hidden />
            <div className="min-w-0 flex-1">
              <div className="truncate font-medium">{rootLabel(roots, r.id)}</div>
              <div className="text-xs text-muted">{t(`sidebar.availability.${checks[r.id]?.status ?? "pending"}`)}</div>
            </div>
            <span className="font-mono text-xs text-muted">{num(startup.counts[r.id] ?? 0)}</span>
          </div>
        ))}
      </aside>
      <main className="flex min-h-0 flex-col">
        <div className="flex h-[60px] shrink-0 items-center justify-between gap-4 border-b border-line px-7">
          <h1 className="text-base font-semibold">{t("sidebar.savedLibrary")}</h1>{loading}
        </div>
        <div ref={grid} role="listbox" aria-label={t("sidebar.savedLibrary")} data-assets
          className="grid content-start gap-4 overflow-auto p-7" style={{ gridTemplateColumns: `repeat(auto-fill,minmax(${thumbSize}px,1fr))` }}>
          {startup.assets.map((a, i) => (
            <button type="button" key={a.id} id={`asset-${a.id}`} role="option" aria-selected={a.id === activeId}
              aria-label={a.name} tabIndex={a.id === activeId || (!activeId && !i) ? 0 : -1}
              className="min-w-0 rounded-xl text-left" onClick={() => select(a.id)}
              onKeyDown={(e) => {
                const el = e.currentTarget;
                const cols = Math.max(1, Math.round((grid.current!.clientWidth - 40) / (el.offsetWidth + 16)));
                const steps: Record<string, number> = { ArrowRight: 1, ArrowLeft: -1, ArrowDown: cols, ArrowUp: -cols, Home: -i, End: startup.assets.length - i - 1 };
                if (!(e.key in steps)) return;
                e.preventDefault();
                const next = startup.assets[i + steps[e.key]];
                if (next) {
                  select(next.id);
                  document.getElementById(`asset-${next.id}`)?.focus();
                }
              }}>
              <div className={`relative aspect-square rounded-xl outline-offset-2 ${a.id === activeId ? "outline-2 outline-accent" : ""}`}>
                <Thumb asset={a} saved={startup.thumbnails[a.id] ?? null} pixelated={pixelated} className="size-full rounded-xl" />
                <KindPill kind={a.kind} className="absolute bottom-2 left-2 px-[7px] py-0.5 text-[11px]" />
              </div>
              <div className="mt-2 truncate font-medium">{a.name}</div>
              <div className="font-mono text-[11px] text-muted">{bytes(a.size)}</div>
            </button>
          ))}
        </div>
      </main>
    </div>
  );
}
