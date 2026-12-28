import { useEffect, useRef, useState } from "react";
import { FolderOpen } from "lucide-react";
import { api, errorText, type CleanupMode, type StorageReport, type StorageReview } from "../api";
import { bytes } from "../lib/fmt";
import { t } from "../lib/i18n";
import { forgetThumbnails } from "../lib/thumbs";
import { Button } from "./ui";

type Action =
  | { kind: "cleanup"; mode: CleanupMode; review: StorageReview }
  | { kind: "move"; parent: string | null }
  | { kind: "compact" };

const MiB = 1024 * 1024;
const parts = [
  ["thumbnails", "bg-accent"], ["previews", "bg-sky-400"],
  ["database", "bg-violet-400"], ["backups", "bg-amber-400"],
] as const;

export function Storage() {
  const [data, setData] = useState<StorageReport>();
  const [action, setAction] = useState<Action>();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const confirm = useRef<HTMLDivElement>(null);
  const budget = useRef<HTMLSelectElement>(null);
  const reviewing = useRef(false);

  const run = async (task: () => Promise<void>) => {
    setBusy(true);
    setMessage("");
    setError("");
    try {
      await task();
    } catch (e) {
      setAction(undefined);
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  const load = () => run(async () => setData(await api.storageReport()));
  useEffect(() => { void load(); }, []);
  useEffect(() => {
    if (busy) return;
    if (action) confirm.current?.focus();
    else if (reviewing.current) budget.current?.focus();
    reviewing.current = !!action;
  }, [action, busy]);

  const review = (mode: CleanupMode) => run(async () => {
    const review = await api.storageReview(mode);
    if (!review.count) setMessage(t("settings.cache.none", { size: bytes(review.protected) }));
    else setAction({ kind: "cleanup", mode, review });
  });
  const apply = () => run(async () => {
    if (!action) return;
    if (action.kind === "move") return api.relocateCache(action.parent);
    const result = action.kind === "compact" ? await api.compactLibrary() : await api.storageApply(action.mode, action.review.token);
    if (action.kind === "cleanup" && action.mode === "clear") forgetThumbnails();
    setData(result);
    setAction(undefined);
    setMessage(t("settings.cache.freed", { size: bytes(result.reclaimed) }));
  });
  const choose = () => run(async () => {
    const parent = await api.pickFolder(t("settings.cache.choose"));
    if (parent) setAction({ kind: "move", parent });
  });
  const usage = data ? data.thumbnails + data.previews : 0;
  const total = data ? usage + data.database + data.backups : 0;
  const locked = busy || !!action;

  return (
    <div className="flex flex-col gap-3 py-1" aria-busy={busy}>
      <div className="flex flex-wrap items-baseline justify-between gap-1">
        <h4 className="font-semibold text-fg">{t("settings.cache.title")}</h4>
        <span className="font-mono text-fg">{data ? bytes(total) : "…"}</span>
      </div>
      {data && <>
        <div aria-hidden className="flex h-2 gap-px overflow-hidden rounded-full bg-active">
          {parts.map(([key, color]) => data[key] > 0 &&
            <div key={key} className={color} style={{ flex: data[key], minWidth: 3 }} />)}
        </div>
        <dl className="grid grid-cols-2 gap-x-6 gap-y-1.5 text-xs">
          {parts.map(([key, color]) => (
            <div key={key} className="flex flex-wrap items-center justify-between gap-1">
              <dt className="flex items-center gap-2"><span className={`size-2 rounded-full ${color}`} />{t(`settings.cache.${key}`)}</dt>
              <dd className="font-mono text-fg">{bytes(data[key])}</dd>
            </div>
          ))}
        </dl>
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line-soft pt-3">
          <label htmlFor="cache-budget" className="text-fg">{t("settings.cache.limit")} <span className="text-xs text-muted">({bytes(usage)})</span></label>
          <select ref={budget} id="cache-budget" value={data.limit / MiB} disabled={locked}
            onChange={(e) => {
              const n = Number(e.target.value);
              void run(async () => setData(await api.storageLimit(n)));
            }}
            className="h-[30px] rounded-lg border border-line-strong bg-field px-2 text-fg">
            {[0, 128, 512, 1024, 4096, 16384].map(n =>
              <option key={n} value={n}>{n ? bytes(n * MiB) : t("settings.cache.unlimited")}</option>)}
          </select>
        </div>
        <p className="-mt-1 text-xs text-muted">{t("settings.cache.hint")}</p>
        <span role="status" className="text-xs text-fg empty:hidden">{busy ? t("settings.cache.busy") : message}</span>
        {!action && <div className="flex flex-wrap gap-2">
          {data.limit > 0 && <Button size="sm" disabled={busy || usage <= data.limit} onClick={() => void review("trim")}>{t("settings.cache.trim")}</Button>}
          <Button size="sm" disabled={busy || !usage} onClick={() => void review("orphans")}>{t("settings.cache.orphans")}</Button>
          <Button size="sm" disabled={busy || !usage} onClick={() => void review("clear")}>{t("settings.cache.clear")}</Button>
        </div>}
        {action && <div ref={confirm} tabIndex={-1} className="rounded-lg border border-line-strong bg-active p-3 [overflow-wrap:anywhere]">
          <p className="font-medium text-fg">{action.kind === "cleanup" ? t(`settings.cache.${action.mode}`) :
            action.kind === "compact" ? t("settings.cache.compact") : t(action.parent ? "settings.cache.move" : "settings.cache.revert")}</p>
          <p className="mt-1 text-xs">{action.kind === "cleanup"
            ? t("settings.cache.review", { count: action.review.count, size: bytes(action.review.bytes), kept: bytes(action.review.protected) })
            : action.kind === "compact" ? t("settings.cache.compactHint", { size: bytes(data.compactable) })
            : action.parent ? t("settings.cache.moveHint", { path: action.parent }) : t("settings.cache.revertHint")}</p>
          <div className="mt-3 flex flex-wrap justify-end gap-2">
            <Button size="sm" disabled={busy} onClick={() => setAction(undefined)}>{t("settings.cancel")}</Button>
            <Button size="sm" variant="invert" disabled={busy} onClick={() => void apply()}>
              {t(action.kind === "move" ? "settings.cache.restart" : action.kind === "cleanup" ? "settings.cache.remove" : "settings.cache.compact")}
            </Button>
          </div>
        </div>}
        {data.fallback && <p role="alert" className="text-xs">{t("settings.cache.fallback")}</p>}
        <div className="flex flex-wrap items-center gap-2 border-t border-line-soft pt-3">
          <span title={data.path} className="min-w-0 flex-1 text-xs text-muted [overflow-wrap:anywhere]">
            {data.custom ? data.path : t("settings.cache.defaultFolder")}
          </span>
          <Button size="sm" disabled={locked} onClick={() => void choose()}><FolderOpen size={14} />{t("settings.cache.move")}</Button>
          {(data.previous || data.fallback) && <Button size="sm" disabled={locked} onClick={() => setAction({ kind: "move", parent: null })}>
            {t("settings.cache.revert")}</Button>}
        </div>
        {data.compactable > 0 && <Button size="sm" className="self-start" disabled={locked}
          onClick={() => setAction({ kind: "compact" })}>{t("settings.cache.compact")}</Button>}
      </>}
      {error && <div role="alert" className="flex items-center justify-between gap-2 text-danger">
        <span className="[overflow-wrap:anywhere]">{error}</span>
        <Button size="sm" disabled={busy} onClick={() => void load()}>{t("settings.cache.retry")}</Button>
      </div>}
    </div>
  );
}
