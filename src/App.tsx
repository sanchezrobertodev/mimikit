import { getCurrentWindow } from "@tauri-apps/api/window";
import clsx from "clsx";
import { useEffect, useMemo, useRef, useState } from "react";
import { startAgents } from "./agent/bridge";
import { observeGrid } from "./lib/timings";
import { useAppUpdate } from "./appUpdate";
import { api } from "./api";
import { AgentAsk } from "./components/Agents";
import { AiView } from "./components/AiView";
import { UpdateDialog } from "./components/AppUpdate";
import { AssetBrowser } from "./components/AssetBrowser";
import { ArchiveBrowser } from "./components/ArchiveBrowser";
import { CollectionsView } from "./components/CollectionsView";
import { DuplicatesView } from "./components/DuplicatesView";
import { FullView } from "./components/FullView";
import { CloseWindow } from "./components/CloseWindow";
import { ThumbnailsPaused } from "./components/Thumb";
import { BrowseBar, Header } from "./components/Header";
import { HomeView } from "./components/HomeView";
import { useSavedView } from "./components/SavedViews";
import { InsightsView } from "./components/InsightsView";
import { TagsView } from "./components/TagsView";
import { Palette } from "./components/Palette";
import { SuggestTags } from "./components/SuggestTags";
import { Peek } from "./components/Peek";
import { openSettings, SettingsDialog } from "./components/Settings";
import { ShortcutsDialog } from "./components/Shortcuts";
import { Sidebar } from "./components/Sidebar";
import { ScanProgress } from "./components/ScanProgress";
import { SavedLibrary } from "./components/SavedLibrary";
import { rememberPage } from "./lib/startup";
import { useWorkspace } from "./useWorkspace";
import { MissingDialog } from "./components/MissingFiles";
import { Button, focusAssets, Kbd, modalOpen } from "./components/ui";
import { viewerKey } from "./components/Viewers";
import { Welcome } from "./components/Welcome";
import { activeFilterCount, nextSmartExpiry, parseQuery, ruleLooks, rulesWantColors, smartMembers } from "./lib/filter";
import { displayOrder, orderReady } from "./lib/browsing";
import { useAssetGroups } from "./components/useAssetGroups";
import { useGallery } from "./components/useGallery";
import { leaveFilmstrip } from "./components/InlinePreview";
import { ViewCache } from "./lib/viewCache";
import { extensionCountKey, extensionSource } from "./lib/extensionOptions";
import { ExtensionSource } from "./components/ExtensionFilter";
import { parentOf, pathTo, treeFor } from "./lib/folders";
import { list } from "./lib/fmt";
import { baseName, rootLabel } from "./lib/format";
import { rowStep } from "./lib/grid";
import { resolveSelection } from "./lib/selection";
import { t } from "./lib/i18n";
import { applyTheme, onSystemThemeChange, supportsTray } from "./lib/prefs";
import { isMac, shortcut } from "./lib/shortcuts";
import { sidebarRail, useStore } from "./store";
import type { Asset } from "./types";

/** The library's hint bar, in order. */
const HINTS = ["peek", "full", "move", "favorite", "rate", "unrate", "search"].map(shortcut);

function typing(target: EventTarget | null) {
  const el = target as HTMLElement | null;
  return !!el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT" || el.isContentEditable);
}

/** Space and Enter press a focused button, and arrows move inside menus and radio groups, instead of the app shortcuts. */
function ownsKey(target: EventTarget | null, key: string) {
  const el = target instanceof HTMLElement ? target : null;
  if (!el || el === document.body || el.closest("[data-assets]")) return false;
  if (key === " " || key === "Enter")
    return el.matches("button, a[href], summary, [role=button], [role=checkbox], [role=switch], [role=radio], [role=option], [role^=menuitem]");
  return key.startsWith("Arrow") && !!el.closest("[role=radiogroup], [role=menu], [role=listbox], details, button[data-folder-index]");
}

/** The letter of a letter key: the typed one on Latin layouts (Dvorak too), the key's place on others (Cyrillic, Greek). */
function letter(e: KeyboardEvent) {
  return /^[a-z]$/i.test(e.key) ? e.key.toLowerCase() : /^Key[A-Z]$/.test(e.code) ? e.code.slice(3).toLowerCase() : e.key;
}

/**
 * 0–5 from the number row or keypad, also where the row types symbols without Shift (French AZERTY). Only the number
 * row falls back to the key's place: with Num Lock off the keypad sends End, Insert and so on, which aren't ratings.
 */
function digit(e: KeyboardEvent) {
  return /^[0-5]$/.test(e.key) ? Number(e.key) : /^Digit[0-5]$/.test(e.code) ? Number(e.code.slice(-1)) : null;
}

function Toast() {
  const { toast, dismissToast, holdToast, undo } = useStore();
  // Always mounted, so screen readers announce each message as it appears.
  return (
    <div aria-live={toast?.error ? "assertive" : "polite"} className="pointer-events-none absolute inset-x-0 bottom-[72px] z-[80] flex justify-center">
      {toast && (
        <div
          key={toast.id}
          // The timer waits while the pointer or focus is on the toast, so there's time to reach its button.
          onMouseEnter={() => holdToast(true)}
          onMouseLeave={(e) => holdToast(e.currentTarget.contains(document.activeElement))}
          onFocus={() => holdToast(true)}
          onBlur={(e) => holdToast(e.currentTarget.matches(":hover") || e.currentTarget.contains(e.relatedTarget))}
          className={clsx(
            "pointer-events-auto flex max-w-[min(720px,90%)] items-center gap-3.5 rounded-[11px] bg-invert-bg py-2.5 pr-3 pl-4 text-invert-fg shadow-[0_16px_40px_-12px_rgba(0,0,0,.6)]",
            toast.error && "border-l-4 border-danger",
          )}
        >
          <span className="font-medium">{toast.message}</span>
          {toast.undo && (
            <button
              type="button"
              onClick={() => undo(toast.undo)}
              className="h-7 rounded-[7px] bg-bg px-2.5 font-semibold whitespace-nowrap text-fg"
            >
              {toast.action ?? t("app.undo")}
            </button>
          )}
          {toast.error && (
            <button type="button" onClick={dismissToast} className="h-7 rounded-[7px] px-2 font-semibold opacity-70 hover:opacity-100">
              {t("app.dismiss")}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

/** Tells screen readers when a scan starts and ends, without reading every count update. */
function ScanStatus() {
  const { scanning, roots, scanNotice, folder } = useStore();
  const shown = scanNotice ?? folder?.rootId;
  const names = list(Object.keys(scanning).map(Number).filter(id => id !== shown).map(id => rootLabel(roots, id)));
  const [message, setMessage] = useState("");
  useEffect(
    () =>
      setMessage((prev) =>
        names ? t("app.scanning", { names }) : prev && scanNotice === null && !Object.keys(scanning).length
          ? t("app.scanFinished", { count: useStore.getState().assets.length }) : "",
      ),
    [names],
  );
  return (
    <p role="status" className="sr-only">
      {message}
    </p>
  );
}

function Empty({ title, body, action }: { title: string; body: string; action?: React.ReactNode }) {
  return (
    <div className="flex flex-col items-center gap-2 px-6 py-20 text-center text-muted">
      <span className="text-[15px] font-medium text-fg">{title}</span>
      <span>{body}</span>
      {action && <div className="mt-3">{action}</div>}
    </div>
  );
}

export default function App() {
  const hidden = useStore((s) => s.trayHidden);
  // Keep one close listener (and any open prompt) across startup, failure and library handoff.
  return (
    <>
      <ThumbnailsPaused.Provider value={hidden}>
        <LibraryWindow />
      </ThumbnailsPaused.Provider>
      {supportsTray && <CloseWindow />}
      <Toast />
    </>
  );
}

function LibraryWindow() {
  const s = useStore();
  // Keep the replay counter alive on pages without a filter toolbar, including Home.
  useSavedView();

  useEffect(observeGrid, []);
  const visibleRoot = s.folder?.rootId ?? null;
  useEffect(() => {
    void api.prioritizeRoot(visibleRoot).catch(useStore.getState().setError);
  }, [visibleRoot]);
  useEffect(() => {
    void useAppUpdate.getState().init(s.checkUpdates);
  }, [s.checkUpdates]);

  useEffect(() => {
    void useStore.getState().init();
    const off = onSystemThemeChange(() => applyTheme(useStore.getState().theme, useStore.getState().accent));
    // The OS can leave or enter full screen too (macOS's green button), so the window says which it is.
    const win = getCurrentWindow();
    const sync = () => void win.isFullscreen().then((fullscreen) => useStore.setState({ fullscreen }), () => {});
    sync();
    const unlisten = win.onResized(sync);
    return () => {
      off();
      void unlisten.then((f) => f());
    };
  }, []);

  const collection = s.collections.find((c) => c.id === s.colSel) ?? null;
  // "Find similar" results, or the assets an agent showed: only these, in their order.
  const similar = s.similar?.ids ?? (s.shown?.packId ? null : s.shown?.ids ?? null);
  // Pack membership filters results without overriding the library's sort or grouping.
  const within = useMemo(() => {
    if (!s.shown?.packId) return undefined;
    const ids = new Set(s.shown.ids);
    return (asset: Asset) => ids.has(asset.id);
  }, [s.shown]);
  // Search by meaning or Find related: only scored images, best first.
  const meaning = s.meaningQuery?.scores ?? null;
  const related = s.meaningQuery?.id !== undefined;
  // The sidebar, Home, collection cards and open collection share one pass per saved search.
  const colorRules = useMemo(() => rulesWantColors(s.collections), [s.collections]);
  const lookRules = useMemo(() => ruleLooks(s.collections), [s.collections]);
  const rulePalettes = colorRules ? s.palettes : null;
  const ruleScores = lookRules.length ? s.looks : null;
  const [dateRevision, refreshDates] = useState(0);
  const smart = useMemo(
    () => smartMembers(s.collections, s.assets, s.notes, rulePalettes, ruleScores, s.tagGroups),
    [s.collections, s.assets, s.notes, rulePalettes, ruleScores, s.tagGroups, dateRevision],
  );
  useEffect(() => {
    const expiry = nextSmartExpiry(s.collections, smart);
    if (expiry === null) return;
    // Long windows can exceed the browser's signed 32-bit timer limit.
    const timer = window.setTimeout(() => refreshDates((n) => n + 1), Math.min(expiry - Date.now(), 2_147_483_647));
    return () => window.clearTimeout(timer);
  }, [s.collections, smart]);
  const wantsColors = !!s.filters.color || parseQuery(s.query).colors.length > 0 || colorRules;
  // Colours only matter to a colour filter; otherwise their updates during an analysis pass mustn't re-sort the list.
  const palettes = wantsColors ? s.palettes : null;
  // `looks:` words in the search and in smart collections (the sidebar counts them all), scored once each.
  const looksKey = JSON.stringify([...parseQuery(s.query).looks, ...lookRules]);
  const meaningOn = s.meaning.on && s.meaning.installed;
  useEffect(() => {
    const st = useStore.getState();
    st.resolveLooks("window", JSON.parse(looksKey)).catch(st.setError);
  }, [looksKey, meaningOn]);
  const looks = looksKey !== "[]" ? s.looks : null;
  const browse = s.view === "library" || s.view === "favorites";
  const navigable = browse || s.view === "collections";
  const showResults = browse || (s.view === "collections" && !!collection) || s.view === "duplicates";
  const members = s.view === "collections" && collection ? smart.get(collection.id) : undefined;
  const scope = useMemo(
    () => ({ view: s.view, kinds: s.kinds, folder: s.folder, subfolders: s.subfolders, query: s.query, collection, members,
      notes: s.notes, similar, within, meaning, related, palettes, looks, groups: s.tagGroups }),
    [s.view, s.kinds, s.folder, s.subfolders, s.query, collection, members, s.notes, similar, within, meaning, related, palettes, looks, s.tagGroups],
  );
  // Sort values already participate in each cache key. A restored view
  // creates a fresh sort object even when the order hasn't changed.
  const views = useMemo(() => new ViewCache(), [s.language, s.roots]);
  const visible = useMemo(
    () => showResults ? views.read(s.assets, { ...scope, filters: s.filters }, navigable ? s.sort : null) : [],
    [views, s.assets, scope, s.filters, showResults, navigable, s.sort],
  );
  // The panel counts all extensions in scope. Changing only the selection
  // must update the grid without scanning the entire library again.
  const countKey = useMemo(() => extensionCountKey(s.filters, visible), [s.filters, visible]);
  const extensions = useMemo(
    () => extensionSource(s.assets, { ...scope, filters: s.filters }, visible),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [views, s.assets, scope, countKey, showResults],
  );
  // Same scope without the type chips, so each chip can show its count. Only counted, so not sorted.
  const scopeAssets = useMemo(
    () => !showResults ? [] : !scope.kinds.length ? visible : views.read(s.assets, { ...scope, filters: s.filters, kinds: [] }, null),
    [views, visible, s.assets, scope, s.filters, showResults],
  );
  useEffect(() => {
    if (wantsColors) void useStore.getState().loadPalettes();
  }, [wantsColors]);
  // `looks:` words in the search, or in the open smart collection's, rank like search by meaning.
  const ranked = !!similar || !!meaning || parseQuery(s.query).looks.length > 0 || (s.view === "collections" && !!collection?.rule && parseQuery(collection.rule.query).looks.length > 0);
  const gallery = useGallery(visible, ranked, browse);
  const displayed = gallery?.loose ?? visible;
  const groups = useAssetGroups(displayed, ranked, browse);
  // In Duplicates, full screen steps through the copies of the open group.
  const copies = useMemo(() => {
    const g = s.view === "duplicates" ? s.dups?.find((d) => d.hash === s.dupSel) : null;
    return g ? g.ids.map((id) => s.assets.find((a) => a.id === id)).filter((a): a is Asset => !!a) : null;
  }, [s.view, s.dups, s.dupSel, s.assets]);
  const order = useMemo(() => copies ?? displayOrder(displayed, groups), [copies, groups, displayed]);
  useWorkspace(s, order, orderReady(groups));
  const selection = useMemo(() => resolveSelection(order, s.selected, s.activeId), [order, s.selected, s.activeId]);
  const active = selection.active;
  const details = selection.targets.find((a) => a.id === s.activeId) ?? selection.targets[0];
  useEffect(() => {
    if (s.full && !active) s.setFull(false);
  }, [s.full, active, s.setFull]);
  // Where a Shift+arrow selection started, so each press extends the same range.
  const anchor = useRef<number | null>(null);
  const inline = s.layout === "filmstrip" || (s.layout === "columns" && !!gallery?.inline);
  const peekOn = !inline && s.peek && !!details && (navigable || s.full);

  // A link to another view (Insights rows, the duplicate banner, search actions) goes away with the old view: land on the new one.
  const lastView = useRef(s.view);
  useEffect(() => {
    if (lastView.current !== s.view && document.activeElement === document.body) focusAssets();
    lastView.current = s.view;
  }, [s.view]);

  // The window fills the screen from anywhere: F11, or ⌃⌘F on macOS. Capture phase, so fields that keep their keys
  // to themselves (search, tags, notes) and dialogs still let it through.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "F11" && !(isMac && e.ctrlKey && e.metaKey && letter(e) === "f")) return;
      e.preventDefault();
      e.stopPropagation();
      const st = useStore.getState();
      if (!e.repeat) st.setFullscreen(!st.fullscreen);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const st = useStore.getState();
      // A dialog handles its own keys (Escape closes it).
      if (st.opening || st.modal || modalOpen()) return;
      if ((e.metaKey || e.ctrlKey) && letter(e) === "k") {
        e.preventDefault();
        st.setPalette(!st.palette);
        return;
      }
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && letter(e) === "b") {
        e.preventDefault();
        if (!e.repeat) st.toggleSidebar();
        return;
      }
      if (st.palette) return;
      if (typing(e.target)) {
        // Esc leaves the field for the asset list, where the shortcuts work again.
        if (e.key === "Escape") focusAssets();
        return;
      }
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && letter(e) === "z") {
        e.preventDefault();
        st.undo();
        return;
      }
      if (e.key === "?") {
        e.preventDefault();
        st.setModal("shortcuts");
        return;
      }
      if (e.key === "/") {
        e.preventDefault();
        st.setPalette(true);
        return;
      }
      if (e.altKey && !e.ctrlKey && !e.shiftKey && !e.metaKey && e.key === "ArrowUp") {
        if (gallery?.up) {
          e.preventDefault();
          gallery.up();
        } else if (!gallery && st.folder?.path && (st.view === "library" || st.view === "favorites")) {
          e.preventDefault();
          st.setFolder(parentOf(st.folder));
        }
        return;
      }
      if (e.key === "Escape") {
        if (st.full) st.setFull(false);
        else if (navigable && st.layout === "filmstrip") leaveFilmstrip();
        else if (st.peek) st.setPeek(false);
        else if (st.selected.size) st.setSelected([]);
        else if (st.meaningQuery) st.clearMeaning();
        else if (st.fullscreen) st.setFullscreen(false);
        return;
      }
      if (viewerKey(e, letter(e))) {
        e.preventDefault();
        return;
      }
      if ((!navigable && !st.full) || ownsKey(e.target, e.key)) return;
      const i = order.findIndex((a) => a.id === st.activeId);
      const selectFirstIfEmpty = () => {
        // A filtered-out selection is still a selection. Never replace it to open a preview.
        if (st.selected.size || !order.length) return false;
        if (i < 0) st.select(order[0].id);
        return true;
      };
      if (e.key === " " && (e.ctrlKey || e.metaKey) && !st.full) {
        e.preventDefault();
        if (i < 0 || st.activeId === null) selectFirstIfEmpty();
        else st.select(st.activeId, "toggle");
      } else if (e.key === " ") {
        e.preventDefault();
        if (st.full) st.setFull(false);
        else if (details || selectFirstIfEmpty()) {
          if (details && !active) useStore.setState({ activeId: details.id });
          if (inline) st.setFull(true);
          else st.setPeek(!peekOn);
        }
      } else if (e.key === "Enter") {
        e.preventDefault();
        if (details?.ext === "zip") st.browseZip(details.id);
        else if (details) st.setFull(true, details.id);
        else if (selectFirstIfEmpty()) {
          const first = order[Math.max(i, 0)];
          if (first.ext === "zip") st.browseZip(first.id);
          else st.setFull(true);
        }
      } else if (["ArrowRight", "ArrowDown", "ArrowLeft", "ArrowUp"].includes(e.key) && order.length) {
        e.preventDefault();
        const d = e.key === "ArrowRight" || e.key === "ArrowDown" ? 1 : -1;
        // ↑ ↓ go a row in the grid (the list has one column); full screen steps through one at a time.
        const grid = document.querySelector<HTMLElement>("[data-assets]")?.dataset;
        const cols = Number(grid?.cols ?? 1);
        const adjacent = Number(d === 1 ? grid?.below : grid?.above);
        const sizes = groups ? groups.map((g) => g.collapsed ? 0 : g.items.length) : [order.length];
        const to = i < 0 ? 0 : (e.key === "ArrowDown" || e.key === "ArrowUp") && !st.full
          ? Number.isInteger(adjacent) && adjacent >= 0 && adjacent < order.length ? adjacent : rowStep(sizes, cols, i, d)
          : (i + d + order.length) % order.length;
        const next = order[to].id;
        if (e.shiftKey && !st.full) {
          // Shift selects everything from where it started to here; the active asset moves along.
          if (anchor.current === null || !st.selected.has(anchor.current)) anchor.current = st.activeId ?? next;
          const from = order.findIndex((a) => a.id === anchor.current);
          const [lo, hi] = from < 0 ? [to, to] : from < to ? [from, to] : [to, from];
          useStore.setState({ selected: new Set(order.slice(lo, hi + 1).map((a) => a.id)), activeId: next });
        } else if ((e.ctrlKey || e.metaKey) && !st.full) {
          // Moves without changing the selection, to pick assets one by one with Ctrl+Space.
          useStore.setState({ activeId: next });
        } else {
          anchor.current = null;
          st.select(next);
        }
      } else if (letter(e) === "f" && !e.ctrlKey && !e.metaKey) {
        const items = st.full && active ? [active] : selection.targets;
        if (items.length) void st.setFavorite(items.map((a) => a.id), !items.every((a) => a.favorite));
      } else if (digit(e) !== null && !e.ctrlKey && !e.metaKey && !e.altKey) {
        const ids = st.full && active ? [active.id] : selection.targets.map((a) => a.id);
        if (ids.length) void st.setRating(ids, digit(e)!);
      } else if (letter(e) === "a" && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        st.setSelected(order.map((a) => a.id));
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [order, groups, navigable, selection, active, details, peekOn, inline, gallery]);

  const scanning = Object.keys(s.scanning).length > 0;
  const checkingFolder = s.view === "library" && s.folder && s.scanning[s.folder.rootId] !== undefined;
  // A slow or empty scan has nothing to preview yet. Don't interrupt a different view or replace an Undo.
  useEffect(() => {
    if (s.firstImportRoot === null) return;
    const here = s.view === "library" && s.folder?.rootId === s.firstImportRoot;
    if (here && !visible.length) return;
    useStore.setState({ firstImportRoot: null });
    if (here && visible.length && !useStore.getState().toast) s.showToast(t("store.firstImport"));
  }, [s.firstImportRoot, s.folder, s.view, visible.length, s.showToast]);

  const filtered = s.query || s.kinds.length > 0 || s.folder !== null || activeFilterCount(s.filters) > 0 || !!similar || !!within || !!meaning;
  // Whether the open folder holds any files itself, before any filter; decides which empty state fits.
  const hasDirectFiles = useMemo(
    () => {
      if (!s.folder) return false;
      const node = pathTo(treeFor(s.assets, s.roots, s.folderState), s.folder).at(-1);
      return node?.path === s.folder.path && node.direct > 0;
    },
    [s.assets, s.roots, s.folder, s.language],
  );

  useEffect(() => {
    if (!s.opening && s.view === "library" && !filtered) rememberPage(order);
  }, [s.opening, s.view, filtered, order]);

  useEffect(() => {
    // Agent calls read the library, so the bridge starts once it's loaded.
    if (!s.opening) void startAgents();
  }, [s.opening]);

  useEffect(() => {
    if (s.opening) return;
    // Let the saved grid paint before the archive worker starts opening ZIPs.
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => void api.archiveAction("start").catch(console.error));
    });
    return () => cancelAnimationFrame(frame);
  }, [s.opening]);

  if (s.opening) return <SavedLibrary />;

  return (
    <div
      className="relative grid h-full grid-cols-[var(--sidebar-w)_minmax(0,1fr)] overflow-hidden bg-bg text-fg"
      style={{ "--sidebar-w": sidebarRail(s) ? "56px" : "var(--folder-width, 264px)" } as React.CSSProperties}
    >
      <button
        type="button"
        onClick={focusAssets}
        className="absolute top-2 left-2 z-[90] -translate-y-[200%] rounded-[9px] bg-invert-bg px-3 py-2 font-semibold text-invert-fg focus:translate-y-0"
      >
        {t("app.skipToAssets")}
      </button>
      <Sidebar smart={smart} />
      <div className="grid min-h-0 min-w-0 grid-cols-[minmax(0,1fr)_auto]">
        <ExtensionSource.Provider value={extensions}>
        <main tabIndex={-1} className="flex min-h-0 min-w-0 flex-col focus-visible:outline-none">
          <Header order={order} />
          <ScanProgress />
          {navigable && selection.hidden > 0 && (
            <div className="flex items-center gap-3 border-b border-line px-7 py-1 text-xs text-muted">
              <span role="status">{t("assetBrowser.hidden", { count: selection.hidden })}</span>
              <Button size="sm" variant="ghost" onClick={() => {
                s.setSelected(selection.items.map((a) => a.id));
                focusAssets();
              }}>{t("assetBrowser.clearHidden")}</Button>
            </div>
          )}
          {(browse || s.view === "home" || s.view === "insights" || s.view === "tags" || s.view === "ai" || s.view === "duplicates") && !s.roots.length && (
            <div className="min-h-0 flex-1">
              <Welcome />
            </div>
          )}
          {browse && s.roots.length > 0 && (
            <>
              <BrowseBar count={visible.length} folders={groups?.length ?? 0} scopeAssets={scopeAssets} />
              <div className="min-h-0 flex-1">
                {visible.length ? (
                  <AssetBrowser assets={order} selected={selection.items} groups={groups} gallery={gallery} />
                ) : checkingFolder || (scanning && !s.assets.length) ? (
                  <Empty title={t("app.empty.scanningTitle")} body={t("app.empty.scanningBody")} />
                ) : s.view === "library" && !s.assets.length && !s.roots.some((root) => s.missing[root.id]) ? (
                  <Empty
                    title={t("app.empty.noAssetsTitle")}
                    body={t("app.empty.noAssetsBody")}
                    action={<Button onClick={() => openSettings("help")}>{t("settings.help.guide")}</Button>}
                  />
                ) : s.folder && !s.subfolders && !hasDirectFiles ? (
                  <Empty
                    title={s.folder.path ? t("app.empty.noDirectFilesIn", { name: baseName(s.folder.path) }) : t("app.empty.noDirectFilesHere")}
                    body={t("app.empty.inSubfolders")}
                    action={<Button onClick={() => s.setSubfolders(true)}>{t("app.empty.includeSubfolders")}</Button>}
                  />
                ) : s.similar && s.view === "library" ? (
                  <Empty
                    title={t("app.empty.noSimilarTitle", { name: s.similar.name })}
                    body={t("app.empty.noSimilarBody", { count: s.similar.max })}
                    action={<Button onClick={s.clearSimilar}>{t("app.empty.backToLibrary")}</Button>}
                  />
                ) : s.view === "favorites" && !filtered ? (
                  <Empty title={t("app.empty.noFavoritesTitle")} body={t("app.empty.noFavoritesBody", { key: shortcut("favorite").keys })} />
                ) : (
                  <Empty
                    title={t("app.empty.noMatchesTitle")}
                    body={t("app.empty.noMatchesBody")}
                    action={<Button onClick={s.clearFilters}>{t("app.empty.clearFilters")}</Button>}
                  />
                )}
              </div>
            </>
          )}
          {s.view === "collections" && <CollectionsView smart={smart} items={order} selected={selection.items} groups={groups} scopeAssets={scopeAssets} gallery={gallery} matchCount={visible.length} />}
          {s.view === "duplicates" && s.roots.length > 0 && <DuplicatesView visible={visible} scopeAssets={scopeAssets} />}
          {s.view === "home" && s.roots.length > 0 && <HomeView smart={smart} />}
          {s.view === "insights" && s.roots.length > 0 && <InsightsView />}
          {s.view === "tags" && s.roots.length > 0 && <TagsView />}
          {s.view === "ai" && s.ai.on && s.roots.length > 0 && <AiView />}
          {navigable && !inline && !peekOn && !s.palette && !s.full && order.length > 0 && !selection.items.length && (
            // One line: hints that don't fit drop out whole, and the way to the full list comes first so it never does.
            <div className="pointer-events-none absolute bottom-3.5 left-[calc(var(--sidebar-w)+16px)] z-[5] flex h-[30px] max-w-[calc(100%-var(--sidebar-w)-32px)] flex-wrap content-start items-center gap-x-3.5 gap-y-4 overflow-hidden rounded-[9px] border border-line-soft bg-bg/90 px-3 py-1.5 text-xs whitespace-nowrap text-faint">
              <span>
                <Kbd>{shortcut("help").keys}</Kbd> {t("app.allShortcuts")}
              </span>
              {HINTS.map((h) => (
                <span key={h.id}>
                  <Kbd>{h.keys}</Kbd> {h.hint}
                </span>
              ))}
            </div>
          )}
          <ScanStatus />
        </main>
        </ExtensionSource.Provider>
        {peekOn && <Peek list={order} selectedAssets={selection.items} asset={details} />}
      </div>

      {s.full && active && <FullView list={order} />}
      {s.palette && <Palette shown={browse || s.view === "collections" ? visible : undefined} />}
      {s.archive && <ArchiveBrowser initial={s.archive} />}
      {s.suggestFor && <SuggestTags ids={s.suggestFor} />}
      {s.modal === "shortcuts" && <ShortcutsDialog />}
      {s.modal === "settings" && <SettingsDialog />}
      {s.modal === "missing" && <MissingDialog />}
      <UpdateDialog />
      <AgentAsk />
    </div>
  );
}
