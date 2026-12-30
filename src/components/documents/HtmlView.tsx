import { useEffect, useRef, useState } from "react";
import { t } from "../../lib/i18n";
import { Note } from "../Viewers";
import { renderHtml } from "./htmlPreview";

export function HtmlView({ text, narrow, label, full }: { text: string; narrow: boolean; label: string; full: boolean }) {
  const host = useRef<HTMLDivElement>(null);
  const [screen, resize] = useState({ width: 0, height: 0 });
  const [page, setPage] = useState<string | null>();
  useEffect(() => {
    const job = new AbortController();
    setPage(undefined);
    void renderHtml(text, "page", job.signal).then(result => {
      if (!job.signal.aborted) setPage(result ?? null);
    });
    return () => job.abort();
  }, [text]);
  useEffect(() => {
    const observer = new ResizeObserver(([{ contentRect }]) => {
      resize({ width: contentRect.width, height: contentRect.height });
    });
    observer.observe(host.current!);
    return () => observer.disconnect();
  }, []);
  const width = narrow ? 390 : Math.max(1024, screen.width);
  const scale = Math.min(1, screen.width / width);
  return <div className="relative h-full overflow-hidden bg-sunken" ref={host}>
    {page === undefined ? <Note busy>{t("viewers.text.reading")}</Note> : !page ?
      <div className="h-full px-4"><Note>{t("viewers.doc.noStatic")}</Note></div>
    : scale > 0 && (
      // Keep the compact stage's double-click in Mimikit. In full view Tab can reach the page for scrolling.
      <iframe title={label} sandbox="" referrerPolicy="no-referrer" srcDoc={page} tabIndex={full ? 0 : -1}
        className="absolute top-0 origin-top-left border-0 bg-white"
        style={{ pointerEvents: full ? "auto" : "none", width, height: Math.ceil(screen.height / scale), left: Math.max(0, (screen.width - width) / 2),
          transform: `scale(${scale})` }} />
    )}
  </div>;
}
