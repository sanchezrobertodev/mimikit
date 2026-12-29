import { useEffect, useState } from "react";
import { api, assetUrl } from "../api";
import { t } from "../lib/i18n";
import type { Asset, TextPreview } from "../types";

export default function SvgView({ asset }: { asset: Asset }) {
  const [background, setBackground] = useState("transparent");
  const [zoom, setZoom] = useState(1);
  const [source, setSource] = useState(false);
  const [text, setText] = useState<TextPreview | null>();
  const [failed, setFailed] = useState(asset.size > 16 * 1024 * 1024);
  useEffect(() => {
    if (!source || text !== undefined) return;
    let live = true;
    api.readText(asset.id).then((value) => { if (live) setText(value); }, () => { if (live) setText(null); });
    return () => { live = false; };
  }, [source, asset.id, text]);
  return <div className="flex h-full w-full min-w-0 flex-col gap-2" onDoubleClick={(e) => e.stopPropagation()}>
    {/* SVG is always an inert image or escaped text. Never insert its markup into the app document. */}
    {source ? <div className="min-h-0 flex-1 overflow-auto rounded-lg bg-panel p-2 select-text">
      {text === null ? <span role="alert">{t("browsing.unavailable")}</span> : text === undefined ? "…" : <>
        {text.truncated && <p role="status" className="text-muted">{t("browsing.truncated")}</p>}
        <pre className="font-mono text-xs whitespace-pre-wrap [overflow-wrap:anywhere]">{text.text}</pre>
      </>}
    </div> : failed ? <p role="alert" className="m-auto text-muted">{t("browsing.renderError")}</p> :
      <div className={"min-h-0 flex-1 overflow-auto rounded-lg " + (background === "transparent" ? "checker" : background === "light" ? "bg-white" : "bg-black")}>
        <img src={assetUrl(asset)} draggable={false} alt={asset.name} onError={() => setFailed(true)}
          className="max-w-none object-contain" style={{ height: 100 * zoom + "%", width: 100 * zoom + "%" }} />
      </div>}
    <div className="flex flex-wrap items-center justify-center gap-2 text-xs">
      <button type="button" className="rounded-md border border-line-strong bg-active px-2 py-1" onClick={() => setSource(!source)}>
        {t(source ? "browsing.preview" : "browsing.source")}
      </button>
      {!source && !failed && <>
        <select aria-label={t("browsing.background")} className="max-w-28 rounded-md border border-line-strong bg-field p-1"
          value={background} onChange={(e) => setBackground(e.target.value)}>
          {(["transparent", "light", "dark"] as const).map((key) => <option key={key} value={key}>{t(`browsing.${key}`)}</option>)}
        </select>
        <label className="flex items-center gap-2"><input aria-label={t("browsing.magnify")} className="w-24" type="range" min={1} max={12} step={0.25}
          value={zoom} onChange={(e) => setZoom(Number(e.target.value))} />{Math.round(zoom * 100)}%</label>
      </>}
    </div>
  </div>;
}
