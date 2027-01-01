import clsx from "clsx";
import { convertFileSrc } from "@tauri-apps/api/core";
import { FileCode2 } from "lucide-react";
import { createContext, useContext, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { assetUrl } from "../api";
import { previewKey } from "../lib/browsing";
import { holdFont } from "../lib/fonts";
import { t } from "../lib/i18n";
import { watchOnScreen } from "../lib/onScreen";
import { linkedVersion, requestHtmlThumbnail, requestThumbnail, subscribeLinked } from "../lib/thumbs";
import type { Asset } from "../types";
import { isHtml } from "./documents/paths";

const stable = () => 0;
const noop = () => () => {};

// Even long, non-virtualized lists share one subscription to the store.
export const ThumbnailsPaused = createContext(false);

/** Sprites this small are pixel art: scale them up crisp instead of blurry. */
export const isTiny = (a: Asset) => !!a.width && !!a.height && a.width <= 64 && a.height <= 64;

/** Label sizes for the design's placeholder tiles: card, list row, filmstrip. A row has no extension: it'd be too small to read. */
const sizes: Record<"card" | "row" | "strip", { font: string; ext?: string }> = {
  card: { font: "text-[38px]", ext: "text-[11px]" },
  row: { font: "text-[15px]" },
  strip: { font: "text-[22px]", ext: "text-[10px]" },
};

function HtmlCard({ asset, size }: { asset: Asset; size: keyof typeof sizes }) {
  const [image, setImage] = useState<string | null>(null);
  useEffect(() => size !== "row" ? requestHtmlThumbnail(asset, setImage) : undefined, [asset, size]);
  if (image) return <img alt="" draggable={false} src={image} onError={() => setImage(null)}
    className="h-full w-full bg-white object-contain object-top" />;
  if (size === "row") return <FileCode2 className="size-4 text-muted" />;
  return <div className="flex min-w-0 flex-col items-center gap-2 px-2 text-center">
    <FileCode2 className="size-6 text-accent" />
    {size === "card" && <span className="line-clamp-2 break-all text-xs font-medium text-fg-2">{asset.name.slice(0, -asset.ext.length - 1)}</span>}
  </div>;
}

/**
 * Square preview: the real thumbnail on a checkerboard for images, models and videos, "Aa" in the font itself for fonts,
 * and the design's striped tile with the extension for everything else. Decorative: every use sits next to the
 * asset's name, so screen readers skip it.
 */
export function Thumb({
  asset,
  pixelated,
  saved,
  visible,
  size = "card",
  className,
}: {
  asset: Asset;
  pixelated?: boolean;
  /** Startup supplies a cached path or null. Never read a source in that mode. */
  saved?: string | null;
  /** Virtual rows already know their range and can skip another observer and lazy-load cycle. */
  visible?: boolean;
  size?: keyof typeof sizes;
  className?: string;
}) {
  const [src, setSrc] = useState<string | null>(null);
  const [family, setFamily] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [observed, setObserved] = useState(false);
  const hidden = useContext(ThumbnailsPaused);
  const onScreen = !hidden && (visible ?? observed);
  const box = useRef<HTMLDivElement>(null);
  const model = asset.kind === "model" && asset.ext !== "blend" && onScreen;
  const linked = model || (onScreen && size !== "row" && isHtml(asset.ext));
  const revision = useSyncExternalStore(linked ? subscribeLinked : noop, linked ? linkedVersion : stable);

  useEffect(() => (saved === undefined && visible === undefined && box.current
    ? watchOnScreen(box.current, setObserved) : undefined), [saved, visible]);

  useEffect(() => {
    setSrc(saved !== undefined ? (saved ? convertFileSrc(saved) : null) :
      asset.kind === "image" && asset.ext === "svg" ? assetUrl(asset) : null);
    setFamily(null);
    setFailed(false);
  }, [asset.id, asset.mtime, asset.cacheStamp, asset.size, asset.kind, asset.ext, asset.path, saved]);

  // Ask only while the card is on screen (or about to be), and withdraw when it leaves: a fast scroll or a long
  // non-virtualized list (collections, duplicates, filmstrip) then costs only the thumbnails you can actually see.
  useEffect(() => {
    if (saved !== undefined || (asset.kind === "image" && asset.ext === "svg")) return;
    if (!onScreen) {
      setSrc(null);
      setFamily(null);
      return;
    }
    setFailed(false);
    let live = true;
    let withdraw = () => {};
    if (asset.kind === "image" || asset.kind === "model" || asset.kind === "video")
      withdraw = requestThumbnail(asset, (p) => live && (p ? setSrc(convertFileSrc(p) + (model ? "?v=" + revision : "")) : setFailed(true)));
    else if (asset.kind === "font")
      withdraw = holdFont(asset, assetUrl(asset), (f) => (f ? setFamily(f) : setFailed(true)));
    return () => {
      live = false;
      withdraw();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [saved, onScreen, revision, asset.id, asset.mtime, asset.cacheStamp, asset.size, asset.kind, asset.ext, asset.path]);

  const picture = !hidden && src && !failed;
  const html = saved === undefined && onScreen && isHtml(asset.ext);
  return (
    <div
      ref={box}
      aria-hidden
      data-kind={asset.kind}
      className={clsx(
        "flex items-center justify-center overflow-hidden",
        html ? "bg-card" : picture || asset.kind === "image" ? "checker" : "stripes",
        className,
      )}
    >
      {html ? <HtmlCard key={previewKey(asset) + ":" + revision} asset={asset} size={size} /> : picture ? (
        <img
          src={src}
          alt=""
          draggable={false}
          loading={visible ? "eager" : "lazy"}
          onError={() => setFailed(true)}
          className={clsx("h-full w-full object-contain", (pixelated || isTiny(asset)) && "pixelated")}
        />
      ) : failed && asset.ext === "glb" && size === "card" ? (
        <div className="flex flex-col items-center gap-1 px-2 text-center">
          <span className="font-mono text-[11px] text-muted">GLB</span>
          <span className="line-clamp-2 text-xs text-fg-2">{t("thumb.openToPreview")}</span>
        </div>
      ) : asset.kind === "font" ? (
        <span style={family ? { fontFamily: family } : undefined} className={clsx("leading-none text-fg", sizes[size].font)}>
          {t("thumb.fontSample")}
        </span>
      ) : (
        sizes[size].ext && (
          <span className={clsx("k-text font-mono tracking-[.04em] uppercase", sizes[size].ext)}>{asset.ext || t("thumb.noExt")}</span>
        )
      )}
    </div>
  );
}
