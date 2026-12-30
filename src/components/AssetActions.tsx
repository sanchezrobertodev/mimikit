import { Columns2, Copy, Bookmark, FolderOpen, Heart, Layers, Tags, X } from "lucide-react";
import { useLayoutEffect, useState, type ReactNode } from "react";
import { bytes } from "../lib/fmt";
import { t } from "../lib/i18n";
import { resolveSelection } from "../lib/selection";
import { useStore } from "../store";
import type { Asset } from "../types";
import { CollectionChecks, revealAsset, TagEditor } from "./Peek";
import { CopyDialog } from "./CopyDialog";
import { CopyPathItem } from "./CopyPath";
import { ContextMenu } from "./ContextMenu";
import { Projects } from "./Projects";
import { Compare } from "./Compare";
import type { Pair } from "../lib/compare";
import { Button, focusAssets, IconButton, Modal } from "./ui";

type Position = { x: number; y: number };
type Editor = "tags" | "collections" | "copy" | "project";

export function AssetActions({ order, selected, children }: { order: Asset[]; selected: Asset[]; children: ReactNode }) {
  const [menu, setMenu] = useState<Position | null>(null);
  const [editor, setEditor] = useState<Editor | null>(null);
  const [comparison, setComparison] = useState<Pair | null>(null);
  // A filter or rescan can remove the last target while an editor is open.
  useLayoutEffect(() => {
    if (!selected.length) {
      setMenu(null);
      setEditor((current) => current === "copy" ? current : null);
    }
  }, [selected.length]);
  const close = () => { setMenu(null); focusAssets(); };
  const show = (card: Asset, at: Position) => {
    const s = useStore.getState();
    if (!s.selected.has(card.id)) s.select(card.id);
    setMenu(at);
  };
  const ids = selected.map((a) => a.id);
  const all = selected.every((a) => a.favorite);
  const mixed = !all && selected.some((a) => a.favorite);
  const count = t("peek.selected", { count: ids.length });
  const actions = [
    ...(ids.length === 2 ? [{ icon: Columns2, label: t("browsing.compare"), run: () => setComparison([ids[0], ids[1]]) }] : []),
    { icon: Heart, label: t(all ? "assetBrowser.unfavoriteAction" : "assetBrowser.favoriteAction"),
      run: () => void useStore.getState().setFavorite(ids, !all) },
    { icon: Tags, label: t("peek.tags.label"), run: () => setEditor("tags") },
    { icon: Layers, label: t("peek.collections.label"), run: () => setEditor("collections") },
    { icon: Bookmark, label: t("sidebar.shortlist"), run: () => setEditor("project") },
    { icon: Copy, label: t("assetBrowser.copy"), run: () => setEditor("copy") },
  ];
  const buttons = (popup: boolean) => actions.map(({ icon: Icon, label, run }) => (
    <Button key={label} size="sm" variant="ghost" role={popup ? "menuitem" : undefined} title={label} aria-label={label}
      aria-pressed={Icon === Heart && !popup ? (mixed ? "mixed" : all) : undefined}
      className={popup ? "justify-start hover:bg-active" : "gap-1.5 px-2 hover:bg-active"}
      onClick={() => { if (popup) close(); run(); }}>
      <Icon aria-hidden className={Icon === Heart && (all || mixed) ? "size-4 text-fav" : "size-4"} fill={Icon === Heart && all ? "currentColor" : "none"} />
      <span className={popup ? "" : "hidden @[660px]:inline"}>{label}</span>
    </Button>
  ));

  return (
    <div className="@container flex h-full min-h-0 flex-col"
      onContextMenu={(e) => {
        const row = (e.target as HTMLElement).closest<HTMLElement>('[role="option"]');
        const card = row && order.find((a) => row.id === "asset-" + a.id);
        if (!card) return;
        e.preventDefault();
        show(card, { x: e.clientX, y: e.clientY });
      }}
      onKeyDown={(e) => {
        if (!(e.target as HTMLElement).matches("[data-assets]") || !(e.key === "ContextMenu" || (e.shiftKey && e.key === "F10"))) return;
        e.preventDefault();
        e.stopPropagation();
        const s = useStore.getState();
        const card = resolveSelection(order, s.selected, s.activeId).active ?? selected[0] ?? order[0];
        if (!card) return;
        const box = (document.getElementById("asset-" + card.id) ?? e.currentTarget).getBoundingClientRect();
        show(card, { x: box.left + 20, y: box.top + 24 });
      }}>
      <div className="min-h-0 flex-1">{children}</div>
      {ids.length > 0 && (
        <div role="group" aria-label={count} className="mx-auto mb-3 flex max-w-[98%] flex-wrap items-center gap-0.5 rounded-xl border border-line-x bg-panel p-1 shadow-lg">
          <span className="px-2 font-medium">{count}</span>
          <span className="mr-1 hidden border-r border-line-x pr-3 font-mono text-xs text-muted @[480px]:inline">
            {bytes(selected.reduce((n, a) => n + a.size, 0))}
          </span>
          {buttons(false)}
          <IconButton label={t("assetBrowser.clearSelection")} onClick={() => {
            const s = useStore.getState();
            s.setPeek(false);
            s.setSelected([]);
            focusAssets();
          }}><X className="size-4" /></IconButton>
        </div>
      )}
      {menu && ids.length > 0 && (
        <ContextMenu at={menu} label={t("assetBrowser.assets")} close={close}>
          <span className="px-2.5 py-1 text-xs text-muted">{count}</span>
          {buttons(true)}
          <CopyPathItem paths={selected.map((a) => a.path)} close={close} />
          {ids.length === 1 && <Button size="sm" variant="ghost" role="menuitem" className="justify-start hover:bg-active"
            onClick={() => { close(); void revealAsset(selected[0]); }}>
            <FolderOpen className="size-4" />{t("peek.showInFolder")}
          </Button>}
        </ContextMenu>
      )}
      {editor === "copy" && <CopyDialog selected={selected} close={() => setEditor(null)} />}
      {comparison && <Compare initial={comparison} order={order} close={() => setComparison(null)} />}
      {editor === "project" && <Projects selection={selected} close={() => setEditor(null)} />}
      {editor && editor !== "project" && editor !== "copy" && ids.length > 0 && (
        <Modal title={count} onClose={() => setEditor(null)}>
          {editor === "tags" ? <TagEditor items={selected} /> : <CollectionChecks items={selected} />}
        </Modal>
      )}
    </div>
  );
}
