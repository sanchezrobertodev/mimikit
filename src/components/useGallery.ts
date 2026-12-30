import { useMemo, useState } from "react";
import { useStore } from "../store";
import type { Asset, FolderFilter } from "../types";
import { galleryFolder, galleryPage, galleryScope } from "../lib/gallery";
import { usePackRows } from "./useAssetGroups";
import { parentOf } from "../lib/folders";

const noPacks: never[] = [];

export function useGallery(visible: Asset[], ranked: boolean, browse: boolean) {
  const s = useStore();
  const { roots, layout, folder, setFolder, view } = s;
  const enabled = !ranked && (browse || view === "collections") && (layout === "gallery" || layout === "columns");
  const packs = usePackRows(enabled && layout === "gallery");
  const [inline, setInline] = useState(true);
  const inside = galleryScope(s);
  const destination = inside ? galleryFolder(s) : folder;
  const onlyRoot = roots.length === 1 ? roots[0].id : null;
  const parent = useMemo(() => destination ?? (onlyRoot === null ? null : { rootId: onlyRoot, path: "" }), [destination, onlyRoot]);
  const page = useMemo(() => enabled ? galleryPage(visible, roots, parent, packs ?? noPacks) : null,
    [enabled, visible, roots, parent, packs]);
  if (!page) return null;
  const open = (target: FolderFilter | null) => {
    if (!inside) return setFolder(target);
    // With one root, its top level is already the scope's starting location.
    const top = target?.rootId === onlyRoot && !target.path;
    useStore.setState({ galleryLocation: target && !top ? { scope: inside, folder: target } : null });
  };
  const up = parent && (parent.path || onlyRoot === null) ? () => open(parent.path ? parentOf(parent) : null) : null;
  return { ...page, parent, up, open, scope: inside || view, inline, setInline };
}

export type Gallery = NonNullable<ReturnType<typeof useGallery>>;
