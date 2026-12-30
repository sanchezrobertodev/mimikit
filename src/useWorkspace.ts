import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { focusAssets } from "./components/ui";
import { parseQuery, rulesWantColors } from "./lib/filter";
import { pathTo, treeFor } from "./lib/folders";
import { t } from "./lib/i18n";
import { cursorLooks, resolveCursor, saveWorkspace, waitingForLooks } from "./lib/workspace";
import { useStore } from "./store";
import type { Asset, FolderFilter } from "./types";

export function visibleAnchor() {
  const list = document.querySelector<HTMLElement>("[data-assets]");
  if (!list) return null;
  const bounds = list.getBoundingClientRect();
  for (const item of list.querySelectorAll<HTMLElement>('[role="option"][id^="asset-"]')) {
    const box = item.getBoundingClientRect();
    if (box.bottom > bounds.top && box.top < bounds.bottom)
      return { id: Number(item.id.slice(6)), top: Math.round(box.top - bounds.top) };
  }
  return null;
}

export function useWorkspace(s: ReturnType<typeof useStore.getState>, order: Asset[], ready: boolean) {
  const restoredFolder = useRef<FolderFilter | null>(null);
  const [triedColors, setTriedColors] = useState(false);
  const [failedLooks, setFailedLooks] = useState(false);
  const phrases = s.resume ? cursorLooks(s) : [];
  const enabled = s.meaningReady ? s.meaning.on && s.meaning.installed : null;
  const waiting = waitingForLooks(phrases, s.looks, enabled, failedLooks);
  const request = waiting && enabled ? JSON.stringify(phrases) : null;
  useEffect(() => {
    if (!request) return;
    let live = true;
    // Shares in-flight scores with the window. On failure use the rows available.
    void s.resolveLooks("resume", JSON.parse(request)).catch(() => { if (live) setFailedLooks(true); });
    return () => {
      live = false;
      void s.resolveLooks("resume", []);
    };
  }, [request, s.resolveLooks]);
  useLayoutEffect(() => {
    if (!s.resume || s.opening) return;
    if (s.activeId !== null) {
      useStore.setState({ resume: null });
      return;
    }
    if (waiting || !ready) return;
    // A color search has no matches until the first palette read finishes.
    if (!s.palettes && !triedColors && (s.filters.color || parseQuery(s.query).colors.length ||
      (s.view === "collections" && rulesWantColors(s.collections.filter((c) => c.id === s.colSel))))) {
      void s.loadPalettes().finally(() => setTriedColors(true));
      return;
    }
    restoredFolder.current = s.folder;
    const { selected, activeId, scroll } = resolveCursor(s.resume, order);
    if (s.navigationReplay && (selected.size < s.resume.selected.length || (s.resume.active && activeId === null))) {
      s.showToast(t("folderUI.selectionChanged"));
    }
    useStore.setState({ resume: null, selected, activeId, resumeScroll: scroll });
    if (document.activeElement === document.body && document.querySelector("[data-assets]")) focusAssets();
  }, [s.resume, s.opening, s.activeId, waiting, s.palettes, triedColors, order, ready]);

  useEffect(() => {
    // The first background scan can remove the last row of a saved subfolder.
    if (s.folder !== restoredFolder.current) restoredFolder.current = null;
    if (restoredFolder.current && s.folder &&
      pathTo(treeFor(s.assets, s.roots, s.folderState), s.folder).at(-1)?.path !== s.folder.path) {
      restoredFolder.current = null;
      s.setFolder(null);
    }
  }, [s.assets, s.roots, s.folder]);

  const temporary = !!(s.meaningQuery || s.similar || s.shown);
  useEffect(() => {
    if (!s.workspaceId || s.opening || s.resume || temporary || !ready) return;
    let timer: ReturnType<typeof setTimeout>;
    const save = () => {
      clearTimeout(timer);
      const current = useStore.getState();
      if (current.startView === "resume" && current.workspaceId && !current.resumeScroll)
        saveWorkspace(current.workspaceId, current, order, visibleAnchor());
    };
    const schedule = () => {
      clearTimeout(timer);
      timer = setTimeout(save, 180);
    };
    const scroll = (event: Event) => {
      if (event.target instanceof Element && event.target.matches("[data-assets]")) schedule();
    };
    schedule();
    document.addEventListener("scroll", scroll, true);
    window.addEventListener("pagehide", save);
    window.addEventListener("beforeunload", save);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("scroll", scroll, true);
      window.removeEventListener("pagehide", save);
      window.removeEventListener("beforeunload", save);
    };
  }, [s.workspaceId, s.opening, s.resume, s.view, s.folder, s.colSel, s.query, s.kinds, s.filters,
    s.sort, s.selected, s.activeId, s.roots, s.archive, temporary, order, ready]);
}
