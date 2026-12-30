import { useEffect, useRef, useState } from "react";
import { ChevronLeft, ChevronRight, Minus, Plus } from "lucide-react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { AnnotationMode, getDocument, PDFWorker, type PDFDocumentLoadingTask, type PDFDocumentProxy, type PDFPageProxy, type RenderTask } from "pdfjs-dist/legacy/build/pdf.mjs";
import workerUrl from "pdfjs-dist/legacy/build/pdf.worker.min.mjs?url";
import { api } from "../../api";
import { t } from "../../lib/i18n";
import type { Asset } from "../../types";
import { IconButton } from "../ui";
import { Note, usePreviewFailure, useViewerKeys } from "../Viewers";
import { pageScale } from "./pdfBounds";

type PageProps = { doc: PDFDocumentProxy; number: number; width: number; zoom?: number; thumbnail?: boolean };

function PageCanvas({ doc, number, width, zoom = 1, thumbnail = false }: PageProps) {
  const ref = useRef<HTMLCanvasElement>(null);
  const [state, set] = useState<"loading" | "ready" | "error">("loading");
  useEffect(() => {
    const canvas = ref.current!;
    let page: PDFPageProxy | undefined;
    let job: RenderTask | undefined;
    let live = true;
    const timeout = window.setTimeout(() => {
      live = false;
      job?.cancel();
      set("error");
    }, 12000);
    async function draw() {
      page = await doc.getPage(number);
      if (!live) return;
      const base = page.getViewport({ scale: 1 });
      const scale = pageScale(base.width, base.height, width, zoom, thumbnail);
      const ratio = Math.min(2, window.devicePixelRatio || 1);
      const viewport = page.getViewport({ scale: pageScale(base.width, base.height, width * ratio, zoom, thumbnail) });
      canvas.width = Math.max(1, Math.floor(viewport.width));
      canvas.height = Math.max(1, Math.floor(viewport.height));
      canvas.style.width = Math.floor(base.width * scale) + "px";
      canvas.style.height = Math.floor(base.height * scale) + "px";
      // Paint only the page. No links, forms, attachments or JavaScript layer.
      job = page.render({ canvas, viewport, annotationMode: AnnotationMode.DISABLE });
      await job.promise;
      if (live) set("ready");
    }
    void draw().catch(() => live && set("error")).finally(() => {
      clearTimeout(timeout);
      page?.cleanup();
    });
    return () => {
      clearTimeout(timeout);
      live = false;
      job?.cancel();
      canvas.width = canvas.height = 0;
    };
  }, [doc, number, width, zoom, thumbnail]);
  return <>
    {state === "error" && <span role="status">{t("viewers.archive.invalid")}</span>}
    {state === "loading" && <span role="status">{t("viewers.text.reading")}</span>}
    <canvas ref={ref} hidden={state !== "ready"} aria-label={t("viewers.pdf.page", { page: number })} className="mx-auto block max-w-none shadow" />
  </>;
}

function Pages({ doc, page, select }: { doc: PDFDocumentProxy; page: number; select: (n: number) => void }) {
  const rail = useRef<HTMLDivElement>(null);
  const list = useVirtualizer({ count: doc.numPages, getScrollElement: () => rail.current, estimateSize: () => 148, overscan: 0 });
  useEffect(() => { list.scrollToIndex(page - 1, { align: "auto" }); }, [list, page]);
  return (
    <div ref={rail} className="w-[124px] shrink-0 overflow-y-auto border-r border-line p-1" tabIndex={0}>
      <div className="relative" style={{ height: list.getTotalSize() }}>
        {list.getVirtualItems().map(({ index, start }) => (
          <button type="button" aria-current={index + 1 === page ? "page" : undefined} key={index}
            className="absolute flex h-[144px] w-full flex-col items-center justify-center gap-1 rounded-xl border border-transparent text-xs hover:bg-active aria-current:border-accent"
            style={{ top: start }} onClick={() => select(index + 1)}>
            <span className="flex h-[112px] items-center overflow-hidden">
              <PageCanvas doc={doc} number={index + 1} width={80} thumbnail />
            </span>
            {index + 1}
          </button>
        ))}
      </div>
    </div>
  );
}

export function PdfReader({ doc, full }: { doc: PDFDocumentProxy; full: boolean }) {
  const [page, go] = useState(1);
  const [zoom, setZoom] = useState(1);
  const [width, resize] = useState(0);
  const scroll = useRef<HTMLDivElement>(null);
  const step = (delta: number) => go((p) => Math.max(1, Math.min(doc.numPages, p + delta)));
  const scale = (delta: number) => setZoom((z) => Math.min(3, Math.max(0.5, z + delta)));
  useEffect(() => {
    const obs = new ResizeObserver(([entry]) => resize(Math.max(1, Math.floor(entry.contentRect.width))));
    obs.observe(scroll.current!);
    return () => obs.disconnect();
  }, []);
  useEffect(() => { scroll.current?.scrollTo(0, 0); }, [page]);
  useViewerKeys((e) => {
    if (e.altKey || e.ctrlKey || e.metaKey) return false;
    if (e.key === "PageUp") step(-1);
    else if (e.key === "PageDown") step(1);
    else if (e.key === "Home") go(1);
    else if (e.key === "End") go(doc.numPages);
    else if (e.key === "-" || e.key === "+" || e.key === "=") scale(e.key === "-" ? -0.25 : 0.25);
    else return false;
    return true;
  }, full);
  return (
    <section className="flex h-full min-h-0 w-full min-w-0 flex-col overflow-hidden rounded-xl border border-line bg-card">
      <div className="flex flex-wrap items-center justify-center gap-1 border-b border-line p-1 text-xs">
        <IconButton label={t("viewers.pdf.prev")} disabled={page === 1} onClick={() => step(-1)}><ChevronLeft className="size-4" /></IconButton>
        <span aria-live="polite" className="font-mono">{page} / {doc.numPages}</span>
        <IconButton label={t("viewers.pdf.next")} disabled={page === doc.numPages} onClick={() => step(1)}><ChevronRight className="size-4" /></IconButton>
        <IconButton label={t("viewers.pdf.out")} disabled={zoom === 0.5} onClick={() => scale(-0.25)}><Minus className="size-4" /></IconButton>
        <button type="button" className="font-mono" onClick={() => setZoom(1)} title={t("viewers.pdf.fit")}>{zoom * 100}%</button>
        <IconButton label={t("viewers.pdf.in")} disabled={zoom === 3} onClick={() => scale(0.25)}><Plus className="size-4" /></IconButton>
      </div>
      <div className="flex min-h-0 flex-1">
        {full && <Pages doc={doc} page={page} select={go} />}
        <div ref={scroll} className="min-w-0 flex-1 overflow-auto bg-sunken p-2 text-center text-xs" tabIndex={0}>
          {width > 0 && <PageCanvas key={page + "/" + width + "/" + zoom} doc={doc} number={page} width={width} zoom={zoom} />}
        </div>
      </div>
    </section>
  );
}

export default function PdfView({ asset, full }: { asset: Asset; full: boolean }) {
  const [doc, setDoc] = useState<PDFDocumentProxy>();
  const [problem, setProblem] = useState<"password" | "large">();
  const fail = usePreviewFailure();
  useEffect(() => {
    let task: PDFDocumentLoadingTask | undefined;
    let port: Worker | undefined;
    let worker: PDFWorker | undefined;
    let live = true;
    const stop = () => {
      live = false;
      clearTimeout(timeout);
      void task?.destroy().catch(() => {});
      worker?.destroy();
      port?.terminate();
    };
    const timeout = window.setTimeout(() => {
      stop();
      fail(t("viewers.archive.invalid"));
    }, 15000);
    void api.readPdf(asset.id).then(async (buffer) => {
      if (!live) return;
      port = new Worker(workerUrl, { type: "module" });
      worker = PDFWorker.create({ port });
      task = getDocument({
        data: new Uint8Array(buffer), worker, isOffscreenCanvasSupported: false,
        maxImageSize: 8_000_000, canvasMaxAreaInBytes: 32_000_000, enableXfa: false,
        useWasm: false, useWorkerFetch: false, stopAtErrors: true,
      });
      const loaded = await task.promise;
      if (!live) return;
      if (loaded.numPages > 2000) throw Error("large");
      clearTimeout(timeout);
      setDoc(loaded);
    }).catch((e) => {
      if (!live) return;
      stop();
      if (e?.name === "PasswordException") setProblem("password");
      else if (e === "large" || e?.message === "large") setProblem("large");
      else fail(e === "changed" ? e : t("viewers.archive.invalid"));
    });
    return () => { if (live) stop(); };
  }, [asset.id, fail]);
  if (problem) return <Note>{t(`viewers.pdf.${problem}`)}</Note>;
  return doc ? <PdfReader doc={doc} full={full} /> : <Note busy>{t("viewers.text.reading")}</Note>;
}
