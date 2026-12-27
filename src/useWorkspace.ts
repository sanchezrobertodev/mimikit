import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { focusAssets } from "./components/ui";
import { parseQuery, rulesWantColors } from "./lib/filter";
import { pathTo, treeFor } from "./lib/folders";
import { resolveCursor, saveWorkspace } from "./lib/workspace";
import { useStore } from "./store";
import type { Asset, FolderFilter } from "./types";

function visibleAnchor() {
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

export function useWorkspace(s: ReturnType<typeof useStore.getState>, order: Asset[]) {
  const restoredFolder = useRef<FolderFilter | null>(null);
  const [triedColors, setTriedColors] = useState(false);
  useLayoutEffect(() => {
    if (!s.resume || s.opening) return;
    // A color search has no matches until the first palette read finishes.
    if (!s.palettes && !triedColors && (s.filters.color || parseQuery(s.query).colors.length ||
      (s.view === "collections" && rulesWantColors(s.collections.filter((c) => c.id === s.colSel))))) {
      void s.loadPalettes().finally(() => setTriedColors(true));
      return;
    }
    restoredFolder.current = s.folder;
    const { selected, activeId, scroll } = resolveCursor(s.resume, order);
    useStore.setState({ resume: null, selected, activeId, resumeScroll: scroll });
    if (document.activeElement === document.body && document.querySelector("[data-assets]")) focusAssets();
  }, [s.resume, s.opening, s.palettes, triedColors, order]);

  useEffect(() => {
    // The first background scan can remove the last row of a saved subfolder.
    if (s.folder !== restoredFolder.current) restoredFolder.current = null;
    if (restoredFolder.current && s.folder &&
      pathTo(treeFor(s.assets, s.roots), s.folder).at(-1)?.path !== s.folder.path) {
      restoredFolder.current = null;
      s.setFolder(null);
    }
  }, [s.assets, s.roots, s.folder]);

  const temporary = !!(s.meaningQuery || s.similar || s.shown);
  useEffect(() => {
    if (!s.workspaceId || s.opening || s.resume || temporary) return;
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
    s.sort, s.selected, s.activeId, s.roots, temporary, order]);
}
