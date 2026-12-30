import { Check, LoaderCircle, RefreshCw, Square, TriangleAlert, X } from "lucide-react";
import { useEffect, useState } from "react";
import { rootLabel } from "../lib/format";
import { t } from "../lib/i18n";
import { scanPhase } from "../lib/startup";
import { useStore } from "../store";
import { Button, IconButton } from "./ui";

// A queued scan or a slow directory can take a while before the first batch.
// Keep this clock local so it never makes the grid render.
function Elapsed() {
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    const started = Date.now();
    const timer = setInterval(() => setSeconds(Math.floor((Date.now() - started) / 1000)), 1000);
    return () => clearInterval(timer);
  }, []);
  return <span aria-hidden className="font-mono text-muted">{Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, "0")}</span>;
}

export function ScanProgress() {
  const { roots, folder, checks, scanning, scanNotice, stopScan, rescan } = useStore();
  const id = scanNotice ?? folder?.rootId;
  const check = id !== undefined ? checks[id] : undefined;
  const phase = check && scanPhase(check);
  const active = id !== undefined && id in scanning;
  const dismiss = () => useStore.setState({ scanNotice: null });
  useEffect(() => {
    if (scanNotice === null || phase !== "complete") return;
    const timer = setTimeout(dismiss, 6000);
    return () => clearTimeout(timer);
  }, [scanNotice, phase]);
  if (id === undefined || !phase || (!active && scanNotice === null)) return null;
  const name = rootLabel(roots, id);
  const count = scanning[id] ?? check?.count ?? 0;
  const stopping = phase === "stopping";
  return (
    <div data-scan-root={id} data-scan-phase={phase}
      className="flex flex-none flex-wrap items-center gap-x-3 gap-y-1 border-b border-line bg-panel px-7 py-1.5 text-xs">
      <div role="status" className="flex min-w-0 grow basis-48 items-center gap-2">
        {active ? <LoaderCircle aria-hidden className="size-4 shrink-0 animate-spin text-accent" /> :
          phase === "complete" ? <Check aria-hidden className="size-4 shrink-0 text-accent" /> :
          <TriangleAlert aria-hidden className="size-4 shrink-0 text-warn-fg" />}
        <span className="shrink-0 font-medium">{t(`app.scan.${phase}`)}</span>
        <span className="truncate text-muted" title={name}>{name}</span>
      </div>
      {phase !== "offline" && <span data-scan-count={count} className="tabular-nums text-fg-2">{t("app.scan.checked", { count })}</span>}
      {active ? <>
        <Elapsed key={id} />
        <Button size="sm" disabled={stopping} onClick={() => void stopScan(id)}>
          <Square aria-hidden className="size-3" />{t("app.scan.stop")}
        </Button>
      </> : <>
        {phase !== "complete" && <Button size="sm" onClick={() => void rescan(id)}>
          <RefreshCw aria-hidden className="size-3" />{t("app.scan.rescan")}
        </Button>}
        <IconButton className="size-7" label={t("app.dismiss")} onClick={dismiss}><X className="size-4" /></IconButton>
      </>}
    </div>
  );
}
