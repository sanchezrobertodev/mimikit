import { useEffect, useRef, useState } from "react";
import { api } from "../api";
import { t } from "../lib/i18n";
import type { Exposure } from "../lib/environment";
import type { Asset } from "../types";
import { usePreviewFailure } from "./Viewers";

const initial: Exposure = { stops: 0, environment: false, angle: 0 };

export default function EnvironmentView({ asset }: { asset: Asset }) {
  const surface = useRef<HTMLCanvasElement>(null);
  const [settings, setSettings] = useState(initial);
  const [ready, setReady] = useState(false);
  const send = useRef<(settings: Exposure) => void>(() => {});
  const fail = usePreviewFailure();
  useEffect(() => {
    const canvas = surface.current!;
    const context = canvas.getContext("2d", { alpha: false });
    if (!context || typeof Worker === "undefined") {
      fail(t("browsing.renderError"));
      return;
    }
    let live = true;
    let worker: Worker | undefined;
    let queued: Exposure | undefined;
    let busy = true;
    const error = () => { if (live) fail(t("browsing.renderError")); };
    send.current = (value) => {
      if (busy) { queued = value; return; }
      busy = true;
      worker?.postMessage({ settings: value });
    };
    api.environmentPixels(asset).then((buffer) => {
      if (!live) return;
      worker = new Worker(new URL("../lib/environment.worker.ts", import.meta.url), { type: "module" });
      worker.onerror = error;
      worker.onmessage = ({ data }) => {
        if (!live) return;
        busy = false;
        if (queued) {
          const value = queued;
          queued = undefined;
          send.current(value);
          return;
        }
        try {
          canvas.width = data.width;
          canvas.height = data.height;
          context.putImageData(new ImageData(data.rgba, data.width, data.height), 0, 0);
          setReady(true);
        } catch { error(); }
      };
      worker.postMessage({ buffer, settings: queued ?? initial }, [buffer]);
      queued = undefined;
    }).catch(error);
    return () => {
      live = false;
      worker?.terminate();
      canvas.width = 0;
      canvas.height = 0;
    };
  }, [asset.id, asset.path, asset.mtime, asset.size, asset.cacheStamp, fail]);
  const change = (patch: Partial<Exposure>) => {
    const next = { ...settings, ...patch };
    setSettings(next);
    send.current(next);
  };
  return <div className="flex h-full w-full min-w-0 flex-col gap-2" onDoubleClick={(e) => e.stopPropagation()}>
    <div className="relative flex min-h-0 flex-1 items-center justify-center overflow-hidden">
      <canvas ref={surface} className="max-h-full max-w-full object-contain" aria-label={asset.name} role="img" />
      {!ready && <span role="status" className="absolute text-muted">…</span>}
    </div>
    <div className="flex flex-wrap items-center justify-center gap-2 text-xs">
      <label className="flex items-center gap-1.5">
        {t("browsing.exposure")}
        <input className="w-20" type="range" min={-10} max={10} step={0.25} value={settings.stops}
          onChange={(e) => change({ stops: Number(e.target.value) })} />
        <span className="font-mono">{settings.stops} EV</span>
      </label>
      <button type="button" className="rounded-md border border-line-strong bg-active px-2 py-1 hover:text-accent"
        aria-pressed={settings.environment} title={t("browsing.projection")}
        onClick={() => change({ environment: !settings.environment })}>{settings.environment ? "✓ " : ""}{t("browsing.environment")}</button>
      {settings.environment && <label className="flex items-center gap-1.5">
        {t("browsing.rotation")}
        <input className="w-24" type="range" min={-180} max={180} value={settings.angle}
          onChange={(e) => change({ angle: Number(e.target.value) })} />
        <span className="font-mono">{settings.angle}°</span>
      </label>}
    </div>
  </div>;
}
