import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { assetFolderKey } from "../lib/folders";
import { t } from "../lib/i18n";
import { useStore } from "../store";
import type { Asset } from "../types";

interface Action {
  label: string;
  run: () => void;
  disabled?: boolean;
}

interface Popup {
  x: number;
  y: number;
  trigger: HTMLElement | null;
  actions: Action[];
}

function assetActions(asset: Asset, order: Asset[]): Action[] {
  const s = useStore.getState();
  const items = s.selected.has(asset.id) ? order.filter((a) => s.selected.has(a.id)) : [asset];
  if (!s.selected.has(asset.id)) s.select(asset.id);
  const actions: Action[] = [];
  for (const hidden of [true, false]) {
    const ids = items.filter((a) => a.hidden !== hidden).map((a) => a.id);
    if (ids.length) actions.push({
      label: t(hidden ? "assetBrowser.hideSelection" : "assetBrowser.unhideSelection", { count: ids.length }),
      run: () => void s.setHidden(ids, hidden),
    });
  }
  return actions;
}

function folderAction(key: string, navigate: boolean): Action {
  const s = useStore.getState();
  const open = s.expandedHidden.has(key);
  const here = s.view === "library" && s.folder && key === `${s.folder.rootId}:${s.folder.path}`;
  const collapse = open && (!navigate || here);
  return {
    label: t(collapse ? "assetBrowser.collapseHidden" : "assetBrowser.expandHidden"),
    disabled: !s.assets.some((a) => a.hidden && assetFolderKey(a) === key),
    run: () => {
      if (navigate && !collapse) {
        const split = key.indexOf(":");
        const folder = { rootId: Number(key.slice(0, split)), path: key.slice(split + 1) };
        s.go("library", { folder });
      }
      s.setHiddenExpanded(key, !collapse);
    },
  };
}

/** One menu for the virtualized asset rows, folder headings, tree and breadcrumbs. */
export function LibraryContextMenu({ order }: { order: Asset[] }) {
  const [popup, setPopup] = useState<Popup | null>(null);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const open = (event: MouseEvent) => {
      const target = event.target;
      if (!(target instanceof HTMLElement || target instanceof SVGElement) || target.closest('[role="dialog"]')) return;
      const folder = target.closest<HTMLElement>("[data-library-folder], [data-browse-folder]");
      const list = target.closest<HTMLElement>("[data-assets]");
      const option = target.closest<HTMLElement>('[role="option"]') ??
        (target === list ? document.getElementById(list.getAttribute("aria-activedescendant") ?? "") : null);
      let actions: Action[];
      if (folder) {
        actions = [folderAction((folder.dataset.libraryFolder ?? folder.dataset.browseFolder)!, folder.hasAttribute("data-library-folder"))];
      } else {
        const asset = list && option && order.find((a) => option.id === `asset-${a.id}`);
        if (!asset) { setPopup(null); return; }
        actions = assetActions(asset, order);
      }
      event.preventDefault();
      const trigger = list ?? target.closest<HTMLElement>("button") ?? folder?.querySelector<HTMLElement>("button") ?? null;
      const rect = (option ?? folder)?.getBoundingClientRect();
      const keyboard = event.clientX === 0 && event.clientY === 0;
      setPopup({ x: keyboard && rect ? rect.left : event.clientX, y: keyboard && rect ? rect.bottom : event.clientY, trigger, actions });
    };
    window.addEventListener("contextmenu", open);
    return () => window.removeEventListener("contextmenu", open);
  }, [order]);

  useLayoutEffect(() => {
    const el = box.current;
    if (!popup || !el) return;
    el.style.left = Math.max(0, Math.min(popup.x, window.innerWidth - el.offsetWidth)) + "px";
    el.style.top = Math.max(0, Math.min(popup.y, window.innerHeight - el.offsetHeight)) + "px";
    (el.querySelector<HTMLElement>("button:enabled") ?? el).focus({ preventScroll: true });
    const dismiss = () => setPopup(null);
    const outside = (e: PointerEvent) => { if (!el.contains(e.target as Node)) dismiss(); };
    window.addEventListener("pointerdown", outside, true);
    window.addEventListener("blur", dismiss);
    window.addEventListener("resize", dismiss);
    window.addEventListener("wheel", dismiss, true);
    return () => {
      window.removeEventListener("pointerdown", outside, true);
      window.removeEventListener("blur", dismiss);
      window.removeEventListener("resize", dismiss);
      window.removeEventListener("wheel", dismiss, true);
    };
  }, [popup]);

  if (!popup) return null;
  const close = () => {
    setPopup(null);
    popup.trigger?.focus({ preventScroll: true });
  };
  return (
    <div ref={box} role="menu" tabIndex={-1} className="fixed z-[95] grid w-max max-w-full gap-0.5 rounded-lg border border-line-x bg-field p-1 shadow-lg"
      onContextMenu={(e) => { e.preventDefault(); e.stopPropagation(); }}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === "Escape" || e.key === "Tab") close();
        if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
        e.preventDefault();
        const items = [...e.currentTarget.querySelectorAll<HTMLButtonElement>("button:enabled")];
        const i = items.indexOf(document.activeElement as HTMLButtonElement);
        items[(i + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length]?.focus();
      }}
    >
      {popup.actions.map((action) => (
        <button key={action.label} role="menuitem" type="button" disabled={action.disabled}
          className="rounded-md px-3 py-1.5 text-left text-sm hover:bg-hover focus:bg-active disabled:text-faint"
          onClick={() => { close(); action.run(); }}
        >{action.label}</button>
      ))}
    </div>
  );
}
