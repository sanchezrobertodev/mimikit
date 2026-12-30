import clsx from "clsx";
import { ArrowLeft, Maximize2 } from "lucide-react";
import { t } from "../lib/i18n";
import { bytes } from "../lib/fmt";
import { previewKey } from "../lib/browsing";
import { useStore } from "../store";
import type { Asset } from "../types";
import { PreviewBoundary } from "./Peek";
import { IconButton, focusAssets } from "./ui";
import { Viewer } from "./Viewers";
import { PreviewActions } from "./PreviewActions";

export function leaveFilmstrip() {
  const state = useStore.getState();
  state.setPeek(false);
  state.setLayout(state.beforeFilmstrip);
  requestAnimationFrame(focusAssets);
}

/** The inline stage owns one viewer. Opening another stage tears down old playback and async decoders. */
export function InlinePreview({ asset, strip = false }: { asset?: Asset; strip?: boolean }) {
  const { full, archive, pixelated, setFull, browseZip } = useStore();
  const expand = () => {
    if (!asset) return;
    if (asset.ext === "zip") browseZip(asset.id);
    else setFull(true, asset.id);
  };
  return <div className="flex h-full min-h-0 min-w-0 flex-col overflow-hidden rounded-xl border border-line bg-panel">
    <div className="flex h-10 shrink-0 items-center gap-2 border-b border-line-soft px-2">
      {strip && <IconButton label={t("browsing.leave")} onClick={leaveFilmstrip}><ArrowLeft className="size-4" /></IconButton>}
      {asset && <>
        <span className="truncate font-medium" title={asset.relPath}>{asset.name}</span>
        <span className="ml-auto shrink-0 font-mono text-xs text-muted">{bytes(asset.size)}</span>
        {strip && <PreviewActions asset={asset} full />}
        <IconButton label={t("fullView.label", { name: asset.name })} onClick={expand}><Maximize2 className="size-4" /></IconButton>
      </>}
    </div>
    <div className={clsx("relative flex min-h-0 flex-1 items-center justify-center overflow-hidden p-2", asset?.kind === "image" ? "checker" : "bg-sunken")}>
      {asset ? !full && !archive && <PreviewBoundary key={previewKey(asset)} asset={asset}>
        <Viewer asset={asset} pixelated={pixelated} full={strip} />
      </PreviewBoundary> : <p className="p-2 text-center text-muted">{t("browsing.choose")}</p>}
    </div>
  </div>;
}
