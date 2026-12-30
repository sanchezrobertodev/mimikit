import { convertFileSrc } from "@tauri-apps/api/core";
import { FileCode2, Monitor, PanelsTopLeft, Play, RotateCcw, Smartphone, Square } from "lucide-react";
import { lazy, Suspense, useEffect, useMemo, useRef, useState } from "react";
import { api, errorText } from "../../api";
import { bytes } from "../../lib/fmt";
import { t } from "../../lib/i18n";
import { openPreviewReference } from "../../lib/previewNavigation";
import { previewImport } from "../../lib/previewRecovery";
import { useStore } from "../../store";
import type { Asset, TextPreview } from "../../types";
import { Note, toggleChip, usePreviewFailure } from "../Viewers";
import { isHtml, markdown } from "./paths";
import { HtmlView, type RunState } from "./HtmlView";
import { supportsRunInput } from "./run/renderer";
import "./documents.css";

export type DocumentLinks = {
  path: string;
  image: (relative: string) => Promise<string>;
  open: (relative: string) => Promise<void>;
};

export type ReaderProps = { text: string; ext: string; full: boolean; query: string; links: DocumentLinks };
const Markdown = lazy(() => previewImport(import("./Markdown")));
const Structured = lazy(() => previewImport(import("./Structured")));
const SourceCode = lazy(() => previewImport(import("./SourceCode")));
const code = new Set([
  "py", "pyw", "js", "jsx", "mjs", "cjs", "ts", "tsx", "cs", "gd", "lua", "rs", "java", "c", "cpp", "h", "hpp",
  "glsl", "hlsl", "hlsli", "frag", "vert", "shader", "gdshader", "wgsl", "cginc", "compute", "comp",
]);

export default function AssetDocument({ asset, full }: { asset: Asset; full: boolean }) {
  const [value, setValue] = useState<TextPreview>();
  const latest = useRef(0);
  const fail = usePreviewFailure();
  useEffect(() => {
    let live = true;
    api.readText(asset.id, asset).then(
      (res) => live && setValue(res),
      (e) => live && fail(errorText(e)),
    );
    return () => { live = false; latest.current++; };
  }, [asset.id, asset.mtime, asset.cacheStamp, asset.path, asset.size, fail]);
  const links: DocumentLinks = useMemo(() => ({
    path: asset.relPath,
    async image(relative) {
      const target = await api.documentReference(asset.id, relative);
      if (!["png", "jpg", "jpeg", "webp", "gif"].includes(target.ext)) throw Error("image");
      return convertFileSrc(await api.preview(target.id));
    },
    async open(relative) {
      const request = ++latest.current;
      const target = await api.documentReference(asset.id, relative);
      if (latest.current === request) openPreviewReference(useStore.getState(), asset.id, target);
    },
  }), [asset.id, asset.relPath]);
  return value ? <DocumentView {...value} asset={asset} full={full} links={links} size={asset.size} ext={asset.ext} /> : <Note busy>{t("viewers.text.reading")}</Note>;
}

export function RawText({ text }: { text: string }) {
  return <pre className="m-0 p-3 font-mono text-xs whitespace-pre-wrap [overflow-wrap:anywhere]">{text}</pre>;
}

export function ReaderError({ text }: { text: string }) {
  return <>
    <p role="status" className="border-b border-line p-3 text-muted">{t("viewers.doc.fallback")}</p>
    <RawText text={text} />
  </>;
}

export function DocumentView({ text, truncated, links, size, ext, full, asset }: TextPreview & {
  links: DocumentLinks; size: number; ext: string; full: boolean; asset?: Asset;
}) {
  const [source, setSource] = useState(false);
  const [narrow, setNarrow] = useState(false);
  const [query, setQuery] = useState("");
  const [state, status] = useState<RunState | "confirmBrowser" | "browserStarting" | "browser" | "browserFailed">("off");
  const browser = useRef<string | null>(null);
  const [session, restart] = useState(0);
  const html = isHtml(ext);
  const runnable = html && full && asset && !truncated && text.length > 0 && !/[\uFFFD\u0000]/.test(text);
  const active = state === "starting" || state === "running";
  const [interactive, setInteractive] = useState<boolean>();
  useEffect(() => {
    if (runnable) void supportsRunInput().then(setInteractive);
  }, [runnable]);
  const start = () => { restart(n => n + 1); status("starting"); };
  // Browser preview receives just the HTML. Keep picture boards on the indexed-image path.
  const canBrowse = runnable && /^Win/.test(navigator.platform) && /<script\b/i.test(text);
  const advanced = canBrowse && /\b(?:Path2D|createImageData|putImageData|drawImage|ResizeObserver)\b/.test(text);
  function closeBrowser() {
    const id = browser.current;
    browser.current = null;
    if (id) void api.stopBrowser(id).catch(() => status("browserFailed"));
  }
  useEffect(() => () => closeBrowser(), [text, full, asset?.id, asset?.path, asset?.cacheStamp, asset?.mtime, asset?.size]);
  async function openBrowser() {
    if (!asset || !canBrowse || browser.current || state !== "confirmBrowser") return;
    const id = crypto.randomUUID();
    browser.current = id;
    status("browserStarting");
    try {
      await api.runBrowser(asset, text, id, () => {
        if (browser.current === id) status("browser");
      });
      if (browser.current === id) status("off");
    } catch (error) {
      if (browser.current === id) status(error === "changed" ? "runChanged" : "browserFailed");
    } finally {
      if (browser.current === id) browser.current = null;
    }
  }
  const Reader = markdown(ext) ? Markdown
    : ["csv", "tsv", "json", "yml", "yaml"].includes(ext) ? Structured
    : html || code.has(ext) ? SourceCode : null;
  const preview = html && !source && !truncated;
  const rich = Reader && (!source || html) && !truncated;
  const find = <input type="search" className="min-w-16 flex-1 rounded-md border border-line bg-bg px-2 py-1 text-xs"
    placeholder={t("viewers.doc.find")} aria-label={t("viewers.doc.find")} maxLength={128} value={query} onChange={(e) => setQuery(e.target.value)} />;
  return (
    <section className="document-view" aria-label={links.path} onKeyDown={(e) => {
      if (e.key !== "Escape" && !(e.altKey && e.key.startsWith("Arrow"))) e.stopPropagation();
    }}>
      {html && truncated ? (
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 border-b border-line px-3 py-2">
          <span className="flex items-center gap-1.5 font-medium text-fg">
            <FileCode2 aria-hidden className="size-4 text-accent" />{t("viewers.doc.htmlSource")}
          </span>
          <span className="ml-auto text-[11px] text-muted">{t("viewers.doc.scriptsOff")}</span>
        </div>
      ) : Reader && !truncated && (
        <div className="flex flex-wrap items-center gap-1 border-b border-line px-2 py-1.5" onDoubleClick={e => e.stopPropagation()}>
          <button type="button" className={toggleChip(!source)} aria-pressed={!source} onClick={() => setSource(false)}>{t("viewers.doc.preview")}</button>
          <button type="button" className={toggleChip(source)} aria-pressed={source} onClick={() => { closeBrowser(); status("off"); setSource(true); }}>{t("viewers.doc.source")}</button>
          {html ? <>
            {!source && <button type="button" className="rounded-md p-1.5 text-fg-2 hover:bg-active"
              title={t(narrow ? "viewers.doc.desktop" : "viewers.doc.phone")}
              aria-label={t(narrow ? "viewers.doc.desktop" : "viewers.doc.phone")}
              onClick={() => setNarrow(!narrow)}>
              {narrow ? <Monitor className="size-4" /> : <Smartphone className="size-4" />}
            </button>}
            {state === "browser" || state === "browserStarting" ? <>
              <span role="status" className="ml-auto text-[11px] text-accent">{t(state === "browser" ? "viewers.doc.browser" : "viewers.doc.starting")}</span>
              <button type="button" className={toggleChip(true) + " flex items-center gap-1"} onClick={() => { closeBrowser(); status("off"); }}>
                <Square aria-hidden className="size-3" />{t("viewers.doc.stop")}
              </button>
            </> : active ? <>
              <span role="status" className="ml-auto text-[11px] text-accent">{t(state === "running" ? "viewers.doc.running" : "viewers.doc.starting")}</span>
              <button type="button" className={toggleChip(false) + " flex items-center gap-1"} onClick={start} disabled={state === "starting"}>
                <RotateCcw aria-hidden className="size-3" />{t("viewers.doc.restart")}
              </button>
              <button type="button" autoFocus className={toggleChip(true) + " flex items-center gap-1"} onClick={() => status("off")}>
                <Square aria-hidden className="size-3" />{t("viewers.doc.stop")}
              </button>
            </> : <>
              <span className="ml-auto text-[11px] text-muted" title={!full ? t("viewers.doc.runHint") : undefined}>{t("viewers.doc.scriptsOff")}</span>
              {runnable && !source && state !== "confirm" && state !== "confirmBrowser" && <>
                {interactive && <button type="button" className={toggleChip(false) + " flex items-center gap-1"} onClick={() => status("confirm")}>
                  <Play aria-hidden className="size-3 text-accent" />{t("viewers.doc.run")}
                </button>}
                {canBrowse && <button type="button" className={toggleChip(!!advanced || state === "runFailed") + " flex items-center gap-1"} onClick={() => status("confirmBrowser")}>
                  <PanelsTopLeft aria-hidden className="size-3" />{t("viewers.doc.browser")}
                </button>}
              </>}
            </>}
          </> : !source && find}
        </div>
      )}
      {runnable && !source && interactive === false && /<script\b/i.test(text) && (
        <p role="status" className="border-b border-line px-3 py-2 text-muted">{t("viewers.doc.runUnavailable")}</p>
      )}
      {runnable && !source && (state === "confirm" || state === "confirmBrowser") && (
        <div className="flex flex-wrap items-center gap-2 border-b border-line bg-panel px-3 py-2">
          <div className="min-w-48 flex-1">
            <p className="font-semibold text-fg">{t("viewers.doc.runTrust")}</p>
            <p className="text-muted">{t(state === "confirmBrowser" ? "viewers.doc.browserLimits" : "viewers.doc.runLimits")}</p>
          </div>
          <button type="button" className={toggleChip(false)} autoFocus onClick={() => status("off")}>{t("viewers.doc.cancelRun")}</button>
          <button type="button" className={toggleChip(true)} onClick={state === "confirmBrowser" ? openBrowser : start}>
            {t(state === "confirmBrowser" ? "viewers.doc.openBrowser" : "viewers.doc.runOnce")}
          </button>
        </div>
      )}
      {(state === "runFailed" || state === "runBlocked" || state === "runChanged" || state === "browserFailed") &&
        <p role="alert" className="border-b border-line px-3 py-2 text-fg">{t(`viewers.doc.${state}`)}</p>}
      {truncated && <p role="status" className="border-b border-line p-2 text-muted">{t("viewers.text.truncated", { size: bytes(size) })}</p>}
      <div key={String(source)} className="min-h-0 flex-1 overflow-auto select-text" tabIndex={preview ? undefined : 0}>
        {preview ? <HtmlView asset={asset} text={text} narrow={narrow} label={links.path} full={full}
          run={active && runnable && asset ? { asset, session, status } : undefined} /> : rich ? (
          <Suspense fallback={<Note busy>{t("viewers.text.reading")}</Note>}>
            <Reader text={text} ext={ext} links={links} query={query} full={full} find={html ? find : undefined} />
          </Suspense>
        ) : <RawText text={text} />}
      </div>
    </section>
  );
}
