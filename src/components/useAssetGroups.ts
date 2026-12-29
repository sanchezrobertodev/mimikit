import { useEffect, useMemo, useState } from "react";
import { api, type LicenseRecord, type Pack } from "../api";
import { licenseIndex } from "../lib/credits";
import { collapseGroups, groupAssets, packIndex } from "../lib/browsing";
import { useStore } from "../store";
import type { Asset } from "../types";

/** Only request membership for a view that needs it. Ignore results from a previous scope. */
export function usePackRows(enabled: boolean) {
  const collections = useStore((s) => s.collections);
  const revision = useStore((s) => s.packRevision);
  const [result, setResult] = useState<{ collections: typeof collections; revision: number; rows: Pack[] } | null>(null);
  useEffect(() => {
    if (!enabled) { setResult(null); return; }
    let live = true;
    api.listPacks().then((rows) => {
      if (live) setResult({ collections, revision, rows });
    }, (error) => { if (live) useStore.getState().setError(error); });
    return () => { live = false; };
  }, [enabled, collections, revision]);
  return enabled && result?.collections === collections && result.revision === revision ? result.rows : null;
}

function useLicenseRows(enabled: boolean) {
  const assets = useStore((s) => s.assets);
  const revision = useStore((s) => s.packRevision);
  const [result, setResult] = useState<{ assets: Asset[]; revision: number; records: LicenseRecord[] } | null>(null);
  useEffect(() => {
    if (!enabled) { setResult(null); return; }
    let live = true;
    api.listLicenses().then((records) => {
      if (live) setResult({ assets, revision, records });
    }, (error) => { if (live) useStore.getState().setError(error); });
    return () => { live = false; };
  }, [enabled, assets, revision]);
  return enabled && result?.assets === assets && result.revision === revision ? result.records : null;
}

export function useAssetGroups(visible: Asset[], ranked: boolean, browse: boolean) {
  const { groupBy, collapsedGroups, view, roots, folder, analysis, loadPalettes, palettes: colors } = useStore();
  const enabled = (browse || view === "collections") && !ranked;
  const rows = usePackRows(enabled && (groupBy === "pack" || groupBy === "creator" || groupBy === "license"));
  const records = useLicenseRows(enabled && groupBy === "license");
  const packs = useMemo(() => groupBy === "pack" && rows ? packIndex(rows) : null, [rows, groupBy]);
  const licenses = useMemo(() => {
    if (!rows) return null;
    if (groupBy === "creator") return licenseIndex(rows, []);
    return records ? licenseIndex(rows, records) : null;
  }, [rows, groupBy, records]);
  const color = enabled && groupBy === "color";
  useEffect(() => { if (color) void loadPalettes(); }, [color, loadPalettes]);
  const palettes = color ? colors : null;
  const analyzing = color && analysis.running;
  const groups = useMemo(() => groupAssets(visible, groupBy, !enabled, {
    roots, folder: browse ? folder : null, packs, licenses, palettes, analyzing,
  }), [visible, groupBy, enabled, roots, browse, folder, packs, licenses, palettes, analyzing]);
  return useMemo(() => collapseGroups(groups, collapsedGroups), [groups, collapsedGroups]);
}
