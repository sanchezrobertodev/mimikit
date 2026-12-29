import { Layers, Pause, Play } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { api } from "../api";
import { changeVisibility, frameSequence, readSheet, type AnimationTag } from "../lib/layerSheet";
import { t } from "../lib/i18n";
import type { Asset } from "../types";
import { Button, IconButton, Modal } from "./ui";

export default function LayeredView({ asset, children }: { asset: Asset; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return <div className="flex h-full w-full min-w-0 flex-col items-center gap-2">
    <div className="flex min-h-0 w-full flex-1 items-center justify-center">{!open && children}</div>
    <Button size="sm" onClick={() => setOpen(true)}><Layers aria-hidden className="size-4" />{t("browsing.layers")}</Button>
    {open && createPortal(<div onDoubleClick={(e) => e.stopPropagation()}>
      <Modal title={t("browsing.layers") + " · " + asset.name} pages onClose={() => setOpen(false)}>
        <Inspection asset={asset} />
      </Modal>
    </div>, document.body)}
  </div>;
}

type Sheet = ReturnType<typeof readSheet>;

function Inspection({ asset }: { asset: Asset }) {
  const [flips, setFlips] = useState<number[]>([]);
  const [sheet, setSheet] = useState<Sheet>();
  const [busy, setBusy] = useState(true);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let live = true;
    setBusy(true);
    api.inspectLayers(asset, flips).then((buffer) => {
      if (live) setSheet(readSheet(buffer));
    }).catch(() => { if (live) setFailed(true); }).finally(() => { if (live) setBusy(false); });
    return () => { live = false; };
  }, [asset.id, asset.path, asset.mtime, asset.size, asset.cacheStamp, flips]);

  if (failed) return <p role="alert" className="m-auto p-4 text-muted">{t("browsing.layersError")}</p>;
  if (!sheet) return <span role="status" className="m-auto text-muted">…</span>;
  const rows = sheet.layers.map((layer, index) => ({ layer, index }));
  if (asset.ext !== "psd") rows.reverse();
  return <div aria-busy={busy} className="grid min-h-0 w-full grid-cols-[minmax(0,1fr)_minmax(160px,30%)] gap-2 p-3 pt-0 max-sm:grid-cols-1 max-sm:grid-rows-2">
    <Player sheet={sheet} />
    <div className="flex min-h-0 flex-col gap-2">
      <p className="text-xs leading-relaxed text-muted">{t("browsing.effects")}</p>
      <div className="min-h-0 flex-1 overflow-y-auto rounded-lg border border-line bg-panel p-1">
        {rows.map(({ layer, index }) => {
          const name = layer.name || t("browsing.layer", { index: index + 1 });
          return <label key={index} className="flex items-center gap-2 rounded-md px-2 py-2 hover:bg-hover"
            title={name} style={{ paddingLeft: 8 + Math.min(6, layer.depth) * 10 }}>
            <input type="checkbox" checked={layer.visible} disabled={busy || layer.disabled}
              onChange={() => setFlips(changeVisibility(flips, index))} />
            <span className="truncate">{name}</span>
          </label>;
        })}
      </div>
      <Button size="sm" disabled={!flips.length || busy} onClick={() => setFlips([])}>{t("browsing.original")}</Button>
    </div>
  </div>;
}

function Player({ sheet }: { sheet: Sheet }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [tag, setTag] = useState(-1);
  const last = sheet.durations.length - 1;
  const [range, setRange] = useState<AnimationTag>({ name: "", start: 0, end: last, direction: 0, repeat: 0 });
  const [cursor, setCursor] = useState(0);
  const [playing, setPlaying] = useState(false);
  const runs = useRef(0);
  const sequence = useMemo(() => frameSequence(range.start, range.end, range.direction), [range]);
  const frame = sequence[cursor] ?? range.start;
  useEffect(() => {
    const context = canvas.current?.getContext("2d");
    if (!context) return;
    context.putImageData(new ImageData(sheet.frame(frame), sheet.width, sheet.height), 0, 0);
  }, [sheet, frame]);
  useEffect(() => {
    if (!playing) return;
    const timer = setTimeout(() => {
      if (cursor + 1 < sequence.length) setCursor(cursor + 1);
      else if (range.repeat && ++runs.current >= range.repeat) setPlaying(false);
      else setCursor(0);
    }, Math.max(16, sheet.durations[frame]));
    return () => clearTimeout(timer);
  }, [playing, sheet, sequence, frame, cursor, range]);
  const apply = (next: AnimationTag, index = -1) => {
    setPlaying(false);
    setTag(index);
    setRange(next);
    setCursor(0);
    runs.current = 0;
  };
  const custom = (start: number, end: number) =>
    apply({ name: "", start, end, direction: 0, repeat: 0 }, start === 0 && end === last ? -1 : -2);
  const numeric = "w-16 rounded-md border border-line-strong bg-field px-1 py-1";
  return <div className="flex min-h-0 min-w-0 flex-col gap-2">
    <div className="checker flex min-h-0 flex-1 items-center justify-center overflow-hidden rounded-xl">
      <canvas ref={canvas} role="img" aria-label={t("browsing.frame") + " " + (frame + 1)}
        width={sheet.width} height={sheet.height} className={"h-full w-full object-contain " + (last || sheet.width < 256 ? "pixelated" : "")} />
    </div>
    {last > 0 && <>
      <div className="flex items-center gap-2">
        <IconButton label={t(playing ? "browsing.pause" : "browsing.play")} disabled={sequence.length < 2}
          onClick={() => { runs.current = 0; setPlaying(!playing); }}>
          {playing ? <Pause className="size-4" /> : <Play className="size-4" />}
        </IconButton>
        <input type="range" min={range.start} max={range.end} value={frame} className="min-w-0 flex-1"
          aria-label={t("browsing.frame")} onChange={(e) => { setPlaying(false); setCursor(sequence.indexOf(Number(e.target.value))); }} />
        <span className="font-mono text-xs">{frame+1}/{last+1} · {sheet.durations[frame]} ms</span>
      </div>
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <select aria-label={t("browsing.tagRange")} value={tag} className="max-w-40 rounded-lg border border-line-strong bg-field p-1"
          onChange={(e) => {
            const n = Number(e.target.value);
            apply(sheet.tags[n] ?? { name: "", start: 0, end: last, direction: 0, repeat: 0 }, n);
          }}>
          <option value={-1}>{t("browsing.allFrames")}</option>
          {tag === -2 && <option value={-2} disabled>{t("browsing.customRange")}</option>}
          {sheet.tags.map((entry, i) => <option key={i} value={i}>{entry.name} · {entry.start+1}–{entry.end+1}</option>)}
        </select>
        <label>{t("browsing.from")} <input type="number" min={1} max={range.end+1} className={numeric}
          value={range.start+1} onChange={(e) => custom(Math.min(range.end, Math.max(0, Math.trunc(Number(e.target.value))-1)), range.end)} /></label>
        <label>{t("browsing.to")} <input type="number" min={range.start+1} max={last+1} className={numeric}
          value={range.end+1} onChange={(e) => custom(range.start, Math.max(range.start, Math.min(last, Math.trunc(Number(e.target.value))-1)))} /></label>
      </div>
    </>}
  </div>;
}
