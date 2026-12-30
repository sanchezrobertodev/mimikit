import { ArrowLeft, ArrowRight, History, Trash2 } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { api } from "../api";
import { baseName } from "../lib/format";
import { galleryFolder } from "../lib/gallery";
import { t } from "../lib/i18n";
import { closeArchive, emptyTrail, moved, pushLocation, readTrail, restoreVisit, saveTrail, step, visit, type Trail } from "../lib/navigation";
import { useStore } from "../store";
import type { Asset } from "../types";
import { visibleAnchor } from "../useWorkspace";
import { ContextMenu } from "./ContextMenu";
import { focusAssets, IconButton, modalOpen } from "./ui";

type State = ReturnType<typeof useStore.getState>;
function title(s: State) {
  const archive = s.archive && s.assets.find((a) => a.id === s.archive?.assetId);
  if (archive) return [archive.name, s.archive!.folder].filter(Boolean).join(" / ");
  const root = s.folder && s.roots.find((r) => r.id === s.folder?.rootId);
  const label = s.view === "collections" ? s.collections.find((c) => c.id === s.colSel)?.name :
    (s.view === "library" || s.view === "favorites") && root
      ? [baseName(root.path), s.folder?.path].filter(Boolean).join(" / ") : null;
  const child = galleryFolder(s);
  const path = child && (child.path || baseName(s.roots.find((r) => r.id === child.rootId)?.path ?? ""));
  return [s.shown?.by || label || t(`header.titles.${s.view}`), path, s.query].filter(Boolean).join(" · ");
}

function capture(s: State, order: Asset[]) {
  if (s.similar || s.meaningQuery || s.opening) return null;
  return visit(s.workspaceId ?? s.folderState?.libraryId ?? "", s, order, visibleAnchor(), title(s));
}

export function NavigationControls({ order }: { order: Asset[] }) {
  const [trail, setTrail] = useState<Trail>(() => readTrail(useStore.getState().workspaceId));
  const [menu, setMenu] = useState<{ x: number; y: number; trigger: HTMLButtonElement } | null>(null);
  const revision = useRef(0);
  const currentOrder = useRef(order);
  const owner = useStore((s) => s.folderState?.libraryId);
  useLayoutEffect(() => { currentOrder.current = order; }, [order]);
  useEffect(() => {
    if (!owner) return;
    // Legacy folder shortcuts used only a root ID. Never reuse them when
    // switching to a different restored library whose numeric IDs overlap.
    try {
      const key = "mimikit.recentFolders.owner";
      const old = localStorage.getItem(key);
      if (old && old !== owner) useStore.setState({ recentFolders: [] });
      localStorage.setItem(key, owner);
    } catch { /* The current session can still navigate. */ }
  }, [owner]);

  useLayoutEffect(() => useStore.subscribe((next, prev) => {
    if (next.workspaceId !== prev.workspaceId || (prev.folderState &&
      next.folderState?.libraryId !== prev.folderState.libraryId)) {
      ++revision.current;
      setTrail(readTrail(next.workspaceId));
      setMenu(null);
      return;
    }
    if (prev.navigationReplay !== next.navigationReplay || prev.opening || next.opening) return;
    if (next.archive && !prev.archive) ++revision.current;
    if (prev.archive && !next.archive) {
      ++revision.current;
      const zip = capture(prev, currentOrder.current);
      setTrail((history) => closeArchive(history, zip));
    } else if (moved(prev, next)) {
      ++revision.current;
      const last = capture(prev, currentOrder.current);
      setTrail((history) => pushLocation(history, last));
    }
  }), []);
  useEffect(() => {
    saveTrail(useStore.getState().workspaceId, trail);
  }, [trail]);

  function closeMenu() {
    menu?.trigger.focus({ preventScroll: true });
    setMenu(null);
  }
  const travel = async (direction: keyof Trail, offset = 1) => {
    const target = trail[direction].at(-offset);
    if (!target) return;
    const ticket = ++revision.current;
    closeMenu();
    let pack: State["shown"] = null;
    if (target.packId) {
      const found = (await api.listPacks().catch(() => [])).find((p) => p.id === target.packId);
      if (ticket !== revision.current) return;
      if (found) pack = { ids: found.assetIds, packId: found.id, by: found.title };
    }
    const s = useStore.getState();
    const location = restoreVisit(target, s.workspaceId ?? s.folderState?.libraryId ?? "",
      s.assets, s.roots, s.collections, s.folderState);
    if (!location || (target.packId && !pack)) {
      setTrail({ ...trail, [direction]: trail[direction].filter((entry) => entry !== target) });
      s.showToast(t("folderUI.locationChanged"));
      return;
    }
    const outgoing = location.archive && !moved(s, { ...s, ...location, shown: pack }) ? null : capture(s, order);
    setTrail(step(trail, direction, outgoing, offset));
    s.replay(location, pack);
    if (!location.archive) requestAnimationFrame(() => focusAssets());
  };
  useEffect(() => {
    const move = (e: KeyboardEvent) => {
      if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || !["ArrowLeft", "ArrowRight"].includes(e.key)) return;
      const s = useStore.getState();
      if (s.archive || s.full || s.palette || s.modal || modalOpen() || menu ||
        (e.target instanceof HTMLElement && e.target.closest('input, select, textarea, [contenteditable]'))) return;
      e.preventDefault();
      e.stopPropagation();
      if (!e.repeat) void travel(e.key === "ArrowLeft" ? "back" : "forward");
    };
    window.addEventListener("keydown", move, true);
    return () => window.removeEventListener("keydown", move, true);
  });
  const recent = (["back", "forward"] as const).flatMap((direction) =>
    trail[direction].slice().reverse().map((location, i) => ({ direction, location, offset: i + 1 })));
  return (
    <nav aria-label={t("folderUI.recent")} className="flex shrink-0 items-center">
      <IconButton className="size-7!" label={t("folderUI.back") + " (Alt+←)"} disabled={!trail.back.length}
        onClick={() => void travel("back")}><ArrowLeft className="size-4" /></IconButton>
      <IconButton className="size-7!" label={t("folderUI.forward") + " (Alt+→)"} disabled={!trail.forward.length}
        onClick={() => void travel("forward")}><ArrowRight className="size-4" /></IconButton>
      <IconButton className="size-7!" label={t("folderUI.recent")} aria-haspopup="menu" aria-expanded={!!menu}
        onClick={(e) => {
          const box = e.currentTarget.getBoundingClientRect();
          setMenu({ x: box.left, y: box.bottom, trigger: e.currentTarget });
        }}><History className="size-4" /></IconButton>
      {menu && <ContextMenu at={menu} close={closeMenu} label={t("folderUI.recent")}>
        <div className="px-2.5 py-1 text-xs text-muted">{t("folderUI.recent")}</div>
        <div className="max-h-[55vh] max-w-[min(360px,85vw)] overflow-y-auto">
          {!recent.length && <p className="px-2.5 py-2 text-sm">{t("folderUI.none")}</p>}
          {recent.map(({ direction, location, offset }) => (
            <button key={direction + offset} type="button" role="menuitem" title={location.title}
              className="flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left -outline-offset-2 hover:bg-active"
              onClick={() => void travel(direction, offset)}>
              {direction === "back" ? <ArrowLeft className="size-3.5 shrink-0" aria-hidden /> :
                <ArrowRight className="size-3.5 shrink-0" aria-hidden />}
              <bdi className="truncate">{location.title}</bdi>
            </button>
          ))}
        </div>
        <button role="menuitem" type="button" className="mt-1 flex items-center gap-2 rounded-md border-t border-line px-2.5 py-2 hover:bg-active"
          onClick={() => {
            ++revision.current;
            closeMenu();
            setTrail(emptyTrail());
            useStore.setState({ recentFolders: [] });
          }}>
          <Trash2 className="size-3.5" aria-hidden />{t("folderUI.clearHistory")}
        </button>
      </ContextMenu>}
    </nav>
  );
}
