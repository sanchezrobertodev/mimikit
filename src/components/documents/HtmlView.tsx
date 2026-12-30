import { useEffect, useRef, useState, type CSSProperties } from "react";
import { api } from "../../api";
import { t } from "../../lib/i18n";
import type { Asset } from "../../types";
import { Note } from "../Viewers";
import { renderHtml, type HtmlPreview } from "./htmlPreview";
import { connectFrame, emptyFrame } from "./run/renderer";

export type RunState = "off" | "confirm" | "starting" | "running" | "runFailed" | "runChanged" | "runBlocked";
type Run = { asset: Asset; session: number; status: (state: RunState) => void };

function OutputFrame({ run, text, label, style, images }: {
  run: Run; text: string; label: string; style: CSSProperties; images?: ReadonlyMap<string, string>;
}) {
  // AssetDocument is keyed by previewKey. Capture exactly the revision the user confirmed.
  const [{ asset, status }] = useState(run);
  const [frame, loaded] = useState<HTMLIFrameElement>();
  useEffect(() => {
    if (frame) return;
    const timeout = window.setTimeout(() => status("runFailed"), 6000);
    return () => clearTimeout(timeout);
  }, [frame, status]);
  useEffect(() => {
    if (!frame) return;
    let stopped = false;
    let close: (() => void) | undefined;
    const timeout = window.setTimeout(() => status("runChanged"), 6000);
    api.readText(asset.id, asset).then(current => {
      if (stopped) return;
      clearTimeout(timeout);
      if (current.truncated || current.text !== text) return status("runChanged");
      try { close = connectFrame(frame, text, status, images); }
      catch { status("runFailed"); }
    }, () => { if (!stopped) status("runChanged"); });
    return () => { stopped = true; clearTimeout(timeout); close?.(); };
  }, [asset, frame, text, status, images]);
  return <iframe title={label} sandbox="allow-same-origin" referrerPolicy="no-referrer"
    srcDoc={emptyFrame} onLoad={e => loaded(e.currentTarget)} className="absolute top-0 origin-top-left border-0 bg-white" style={style} />;
}

export function HtmlView({ asset, text, narrow, label, full, run }: {
  asset?: Asset; text: string; narrow: boolean; label: string; full: boolean; run?: Run;
}) {
  const host = useRef<HTMLDivElement>(null);
  const [screen, resize] = useState({ width: 0, height: 0 });
  const [revision] = useState(asset);
  const [page, setPage] = useState<HtmlPreview | null>();
  useEffect(() => {
    const job = new AbortController();
    setPage(undefined);
    void renderHtml(text, "page", job.signal, revision).then(result => {
      if (!job.signal.aborted) setPage(result ?? null);
    });
    return () => job.abort();
  }, [text, revision]);
  useEffect(() => {
    const observer = new ResizeObserver(([{ contentRect }]) => {
      resize({ width: contentRect.width, height: contentRect.height });
    });
    observer.observe(host.current!);
    return () => observer.disconnect();
  }, []);
  const width = narrow ? 390 : Math.max(1024, screen.width);
  const scale = Math.min(1, screen.width / width);
  const style: CSSProperties = { pointerEvents: full ? "auto" : "none", width,
    height: scale ? Math.ceil(screen.height / scale) : 0, left: Math.max(0, (screen.width - width) / 2), transform: `scale(${scale})` };
  return <div className="flex h-full flex-col bg-sunken">
    {page?.missing && <p role="status" className="border-b border-line bg-panel px-3 py-1 text-xs text-muted">{t("viewers.doc.missingImages")}</p>}
    <div className="relative min-h-0 flex-1 overflow-hidden" ref={host}>
      {page === undefined ? <Note busy>{t("viewers.text.reading")}</Note>
      : run ? <OutputFrame key={run.session} run={run} label={label} text={text} style={style} images={page?.images} />
      : !page?.content ?
        <div className="h-full px-4"><Note>{t("viewers.doc.noStatic")}</Note></div>
      : scale > 0 && (
        // Keep the compact stage's double-click in Mimikit. In full view Tab can reach the page for scrolling.
        <iframe title={label} sandbox="" referrerPolicy="no-referrer" srcDoc={page.content} tabIndex={full ? 0 : -1}
          className="absolute top-0 origin-top-left border-0 bg-white"
          style={style} />
      )}
    </div>
  </div>;
}
