import { useMemo, useState } from "react";
import { useStore } from "../store";
import type { Asset, FolderFilter } from "../types";
import { galleryPage } from "../lib/gallery";
import { usePackRows } from "./useAssetGroups";
import { parentOf } from "../lib/folders";

const noPacks: never[] = [];

export function useGallery(visible: Asset[], ranked: boolean, browse: boolean) {
  const { roots, layout, folder, setFolder, view, shown, colSel } = useStore();
  const enabled = !ranked && (browse || view === "collections") && (layout === "gallery" || layout === "columns");
  const packs = usePackRows(enabled && layout === "gallery");
  // Local paths within a collection or pack must never clear that scope.
  const inside = shown?.packId ? "pack:" + shown.packId : view === "collections" ? "collection:" + colSel : "";
  const [local, setLocal] = useState<{ scope: string; folder: FolderFilter | null }>();
  const destination = inside ? local?.scope === inside ? local.folder : null : folder;
  const onlyRoot = roots.length === 1 ? roots[0].id : null;
  const parent = useMemo(() => destination ?? (onlyRoot === null ? null : { rootId: onlyRoot, path: "" }), [destination, onlyRoot]);
  const page = useMemo(() => enabled ? galleryPage(visible, roots, parent, packs ?? noPacks) : null,
    [enabled, visible, roots, parent, packs]);
  if (!page) return null;
  const open = (target: FolderFilter | null) => inside ? setLocal({ scope: inside, folder: target }) : setFolder(target);
  const up = parent && (parent.path || onlyRoot === null) ? () => open(parent.path ? parentOf(parent) : null) : null;
  return { ...page, parent, up, open, scope: inside || view };
}

export type Gallery = NonNullable<ReturnType<typeof useGallery>>;
