import { useEffect, useMemo, useState } from "react";
import { api, type Pack } from "../api";
import { collapseGroups, groupAssets, packIndex } from "../lib/browsing";
import { useStore } from "../store";
import type { Asset } from "../types";

/** Only request membership for a view that needs it. Ignore results from a previous scope. */
export function usePackRows(enabled: boolean) {
  const collections = useStore((s) => s.collections);
  const revision = useStore((s) => s.packRevision);
  const [result, setResult] = useState<{ collections: typeof collections; revision: number; rows: Pack[] } | null>(null);
  useEffect(() => {
    if (!enabled) return;
    let live = true;
    api.listPacks().then((rows) => {
      if (live) setResult({ collections, revision, rows });
    }, (error) => { if (live) useStore.getState().setError(error); });
    return () => { live = false; };
  }, [enabled, collections, revision]);
  return enabled && result?.collections === collections && result.revision === revision ? result.rows : null;
}

export function useAssetGroups(visible: Asset[], ranked: boolean, browse: boolean) {
  const { groupBy, collapsedGroups, view, roots, folder } = useStore();
  const enabled = (browse || view === "collections") && !ranked;
  const rows = usePackRows(enabled && groupBy === "pack");
  const packs = useMemo(() => rows && packIndex(rows), [rows]);
  const groups = useMemo(() => groupAssets(visible, groupBy, !enabled, { roots, folder: browse ? folder : null, packs }),
    [visible, groupBy, enabled, roots, browse, folder, packs]);
  return useMemo(() => collapseGroups(groups, collapsedGroups), [groups, collapsedGroups]);
}
