import { convertFileSrc } from "@tauri-apps/api/core";
import { ArrowLeftRight, Replace } from "lucide-react";
import { useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import { api, assetUrl } from "../api";
import { previewKey } from "../lib/browsing";
import { constrain, fitBoth, replacements, replaceSide, type Pair, type Side, type Transform } from "../lib/compare";
import { bytes } from "../lib/fmt";
import { t } from "../lib/i18n";
import { useStore } from "../store";
import type { Asset } from "../types";
import { Thumb } from "./Thumb";
import { Button, IconButton, Modal } from "./ui";

function Picture({ asset, view, setView }: { asset: Asset; view: Transform; setView: (v: Transform) => void }) {
  const [src, setSrc] = useState<string | null>();
  const drag = useRef<{ x: number; y: number } | null>(null);
  const pixelated = useStore((s) => s.pixelated);
  useEffect(() => {
    if (asset.kind !== "image") return;
    if (["png", "jpg", "jpeg", "gif", "webp", "bmp", "svg", "ico"].includes(asset.ext)) {
      setSrc(assetUrl(asset));
      return;
    }
    let live = true;
    api.preview(asset.id).then((path) => { if (live) setSrc(convertFileSrc(path)); }, () => { if (live) setSrc(null); });
    return () => { live = false; };
  }, [asset]);
  if (asset.kind !== "image") return <div className="relative min-h-0 flex-1">
    <Thumb asset={asset} visible pixelated={pixelated} className="h-full w-full" />
    <span className="absolute bottom-2 left-2 rounded bg-panel px-2 text-xs">{t("browsing.thumb")}</span>
  </div>;
  return <div className="checker relative flex min-h-0 flex-1 touch-none items-center justify-center overflow-hidden"
    style={{ cursor: view.zoom > 1 ? "grab" : "zoom-in" }}
    onDoubleClick={() => setView(view.zoom === 1 ? { ...fitBoth, zoom: 2 } : fitBoth)}
    onWheel={(e) => setView(constrain({ ...view, zoom: view.zoom * (e.deltaY > 0 ? 0.8 : 1.25) }))}
    onPointerDown={(e) => {
      e.currentTarget.setPointerCapture(e.pointerId);
      drag.current = { x: e.clientX - view.x * e.currentTarget.clientWidth, y: e.clientY - view.y * e.currentTarget.clientHeight };
    }}
    onPointerMove={(e) => {
      if (!drag.current || !e.currentTarget.hasPointerCapture(e.pointerId)) return;
      setView(constrain({ zoom: view.zoom, x: (e.clientX - drag.current.x) / e.currentTarget.clientWidth, y: (e.clientY - drag.current.y) / e.currentTarget.clientHeight }));
    }}>
    {src ? <img src={src} alt={asset.name} draggable={false} onError={() => setSrc(null)}
      className={"h-full w-full object-contain" + (pixelated ? " pixelated" : "")}
      style={{ transform: `translate(${view.x * 100}%, ${view.y * 100}%) scale(${view.zoom})` }} />
      : src === null && <span role="status" className="rounded bg-panel p-2">{t("browsing.unavailable")}</span>}
  </div>;
}

function Chooser({ ids, order, choose, close }: { ids: Pair; order: Asset[]; choose: (id: number) => void; close: () => void }) {
  const [query, setQuery] = useState("");
  const word = useDeferredValue(query);
  const options = useMemo(() => replacements(order, ids, word), [order, ids, word]);
  return <div className="flex min-h-0 flex-1 flex-col gap-2 p-2">
    <input autoFocus type="search" aria-label={t("browsing.find")} placeholder={t("browsing.find")} value={query}
      onChange={(e) => setQuery(e.target.value)} className="min-w-0 rounded-lg border border-line-strong bg-field p-2" />
    <div className="min-h-0 flex-1 overflow-y-auto">
      {options.map((asset) => <button type="button" key={asset.id} title={asset.path} className="flex w-full items-center gap-2 rounded-lg p-2 text-left hover:bg-hover"
        onClick={() => choose(asset.id)}>
        <Thumb asset={asset} size="row" className="size-8 shrink-0 rounded" />
        <span className="min-w-0"><strong className="block truncate font-medium">{asset.name}</strong><span className="block truncate text-xs text-muted">{asset.path}</span></span>
      </button>)}
      {!options.length && <p className="p-2 text-muted">{t("browsing.noMatch")}</p>}
    </div>
    <Button size="sm" onClick={close}>{t("ui.close")}</Button>
  </div>;
}

export function Compare({ order, initial, close }: { order: Asset[]; initial: Pair; close: () => void }) {
  const [ids, setIds] = useState(initial);
  const [view, setView] = useState(fitBoth);
  const [replace, setReplace] = useState<Side | null>(null);
  const roots = useStore((s) => s.roots);
  const pair = useMemo(() => ids.map((id) => order.find((a) => a.id === id)), [order, ids]);
  const images = pair.some((a) => a?.kind === "image");
  return <Modal title={t("browsing.compare")} pages onClose={close}>
    <div className="flex min-w-0 flex-1 flex-col gap-2 p-3 pt-0">
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" onClick={() => { setIds([ids[1], ids[0]]); setReplace(null); }}>
          <ArrowLeftRight aria-hidden className="size-4" />{t("browsing.swap")}
        </Button>
        {images && <>
          <label className="ml-auto flex items-center gap-2 text-xs text-muted">
            {t("browsing.zoom")}
            <input type="range" min={1} max={16} step={0.05} value={view.zoom} className="w-24"
              onChange={(e) => setView(constrain({ ...view, zoom: Number(e.target.value) }))} />
            <span className="w-12 font-mono">{Math.round(view.zoom * 100)}%</span>
          </label>
          <Button size="sm" onClick={() => setView(fitBoth)}>{t("browsing.fit")}</Button>
        </>}
      </div>
      <div className="grid min-h-0 flex-1 grid-cols-2 gap-2">
        {([0, 1] as const).map((side) => {
          const asset = pair[side];
          const name = side === 0 ? "A" : "B";
          const unavailable = !asset || roots.some((r) => r.id === asset.rootId && (r.status === "offline" || r.missing));
          return <section key={side} aria-label={name} className="flex min-w-0 flex-col overflow-hidden rounded-xl border border-line bg-panel">
            <div className="flex items-center gap-2 p-2">
              <strong className="rounded bg-active px-2 py-1">{name}</strong>
              <span className="min-w-0 flex-1 truncate" title={asset?.path}>{asset?.name ?? t("browsing.unavailable")}</span>
              <IconButton label={t("browsing.replace", { side: name })} onClick={() => setReplace(replace === side ? null : side)}>
                <Replace aria-hidden className="size-4" />
              </IconButton>
            </div>
            {replace === side ? <Chooser ids={ids} order={order} close={() => setReplace(null)}
              choose={(id) => { setIds(replaceSide(ids, side, id)); setReplace(null); setView(fitBoth); }} />
              : unavailable ? <p className="m-auto text-muted">{t("browsing.unavailable")}</p>
              : <Picture key={previewKey(asset)} asset={asset} view={view} setView={setView} />}
            {asset && <span className="truncate p-2 text-xs text-muted" title={asset.path}>
              {asset.width && asset.height ? `${asset.width} × ${asset.height} px · ` : ""}{bytes(asset.size)} · {asset.relPath}
            </span>}
          </section>;
        })}
      </div>
    </div>
  </Modal>;
}
