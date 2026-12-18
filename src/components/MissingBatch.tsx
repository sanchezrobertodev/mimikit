import clsx from "clsx";
import { ArrowRight, FolderOpen, LoaderCircle } from "lucide-react";
import { useMemo, useState } from "react";
import { api, errorText, type FolderRelinkPreview, type MissingAsset, type RecoveryStatus } from "../api";
import { bytes, num } from "../lib/fmt";
import { t } from "../lib/i18n";
import type { FolderFilter } from "../types";
import { Button, Modal, Segmented } from "./ui";

export type Batch = { files: MissingAsset[]; path: string } & (
  | { kind: "ignore" | "restore" }
  | { kind: "forget"; scope: string }
  | { kind: "relink"; folder: FolderFilter }
);

const PAGE = 100;
const matches = (status?: RecoveryStatus) => status === "matched" || status === "verified";
const completed = {
  ignore: "sidebar.recovery.didIgnore",
  restore: "sidebar.recovery.didRestore",
  forget: "sidebar.recovery.didForget",
  relink: "sidebar.recovery.relinked",
} as const;

/** A review is a snapshot. Scans may change the live list without adding rows to this confirmation. */
export function MissingBatch({ batch, back, done }: {
  batch: Batch;
  back: () => void;
  done: (message: string) => Promise<void>;
}) {
  const [directory, setDirectory] = useState("");
  const [plan, setPlan] = useState<FolderRelinkPreview | null>(null);
  // Forget is permanent. Require an explicit selection, even for a single page.
  const [selected, setSelected] = useState(() => new Set(
    batch.kind === "ignore" || batch.kind === "restore" ? batch.files.map((a) => a.id) : [],
  ));
  const [skipped, setSkipped] = useState(false);
  const [limit, setLimit] = useState(PAGE);
  const [busy, setBusy] = useState<"preview" | "apply" | null>(null);
  const [error, setError] = useState("");
  const title = t(`sidebar.recovery.${batch.kind}Batch`);
  const results = useMemo(() => {
    const statuses = new Map(plan?.rows.map((r) => [r.id, r.status]));
    const ready: MissingAsset[] = [];
    const blocked: MissingAsset[] = [];
    for (const file of batch.files) {
      if (batch.kind !== "relink" || matches(statuses.get(file.id))) ready.push(file);
      else blocked.push(file);
    }
    return { ready, blocked, statuses };
  }, [batch, plan]);
  const reviewing = batch.kind !== "relink" || !!plan;
  const visible = skipped ? results.blocked : results.ready;
  const all = selected.size > 0 && selected.size === results.ready.length;
  const submit = batch.kind === "relink"
    ? t(plan?.addsRoot ? "sidebar.recovery.importAndRelink" : "sidebar.connectFile")
    : batch.kind === "forget" ? t("sidebar.forget") : t(`sidebar.recovery.${batch.kind}`);
  function choose(path: string) {
    setDirectory(path);
    setPlan(null);
    setError("");
    setSelected(new Set());
    setSkipped(false);
    setLimit(PAGE);
  }

  function cancel() {
    if (busy === "apply") return;
    if (batch.kind === "relink") void api.cancelFolderRelink().catch(() => {});
    back();
  }

  async function browse() {
    try {
      const path = await api.pickFolder(t("sidebar.recovery.destination"));
      if (path) choose(path);
    } catch (e) {
      setError(errorText(e));
    }
  }

  async function preview() {
    if (batch.kind !== "relink" || busy || !directory.trim()) return;
    // A new request invalidates the previous ticket, even if the new path cannot be read.
    choose(directory);
    setBusy("preview");
    try {
      const path = directory.trim().replace(/^"(.*)"$/, "$1");
      const result = await api.previewFolderRelink(batch.folder.rootId, batch.folder.path, path, batch.files);
      const ready = result.rows.filter((r) => matches(r.status));
      setSelected(new Set(ready.map((r) => r.id)));
      setDirectory(result.directory);
      setSkipped(!ready.length);
      setLimit(PAGE);
      setPlan(result);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(null);
    }
  }

  async function apply() {
    if (!selected.size || busy || !reviewing) return;
    setBusy("apply");
    setError("");
    try {
      let changed: number;
      if (batch.kind === "relink") {
        if (!plan) return;
        changed = await api.applyFolderRelink(plan.ticket, [...selected]);
      } else {
        const files = batch.files.filter((file) => selected.has(file.id));
        changed = batch.kind === "forget"
          ? await api.forgetMissing(files)
          : await api.setMissingIgnored(files, batch.kind === "ignore");
      }
      const message = t(completed[batch.kind], { total: changed });
      const remaining = batch.files.length - changed;
      await done(remaining ? message + " " + t("sidebar.recovery.skipped", { total: remaining }) : message);
    } catch (e) {
      if (batch.kind === "relink") choose(directory);
      setError(errorText(e));
    } finally {
      setBusy(null);
    }
  }

  return (
    <Modal pages title={title} onClose={cancel} footer={
      <div className="flex w-full flex-wrap items-center justify-end gap-2">
        {reviewing && <span className="mr-auto text-xs text-muted" role="status">
          {t("sidebar.recovery.selected", { selected: selected.size, total: batch.files.length })}
        </span>}
        <Button disabled={busy === "apply"} onClick={cancel}>{t("sidebar.cancel")}</Button>
        {reviewing ? (
          <Button variant={batch.kind === "forget" ? "danger" : "accent"} disabled={!!busy || !selected.size} onClick={() => void apply()}>
            {busy && <LoaderCircle aria-hidden className="size-4 animate-spin" />}{submit} ({num(selected.size)})
          </Button>
        ) : (
          <Button variant="accent" disabled={!!busy || !directory.trim()} onClick={() => void preview()}>
            {busy && <LoaderCircle aria-hidden className="size-4 animate-spin" />}{t("sidebar.recovery.preview")}
          </Button>
        )}
      </div>
    }>
      <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-3 px-5 pb-2">
        <div className="grid grid-cols-[auto_minmax(0,1fr)] items-center gap-x-4 gap-y-2 rounded-xl border border-line-soft bg-panel p-3">
          <span className="text-xs text-muted">{t("sidebar.recovery.original")}</span>
          <span title={batch.path} dir="rtl" className="truncate text-left font-medium"><bdi>{batch.path}</bdi></span>
          {batch.kind === "forget" && (
            <span className="col-start-2 truncate text-xs text-muted" title={batch.scope}>{batch.scope}</span>
          )}
          {batch.kind === "relink" && <>
            <span className="text-xs text-muted">{t("sidebar.recovery.destination")}</span>
            <div className="flex items-center gap-2">
              <input data-autofocus value={directory} aria-label={t("sidebar.recovery.destination")} placeholder={t("sidebar.recovery.paste")}
                disabled={!!busy} className="h-8 min-w-0 flex-1 rounded-lg border border-line-strong bg-bg px-2.5"
                onChange={(e) => choose(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter" && !plan) void preview(); }} />
              <Button size="sm" disabled={!!busy} onClick={() => void browse()}><FolderOpen aria-hidden className="size-4" />{t("sidebar.recovery.browse")}</Button>
            </div>
          </>}
        </div>
        <p className={clsx("text-sm", batch.kind === "forget" ? "rounded-lg bg-warn-bg px-3 py-2 text-warn-fg" : "text-muted")}>
          {t(`sidebar.recovery.${batch.kind}Hint`)}
        </p>
        {plan?.addsRoot && results.ready.length > 0 && <p className="rounded-lg bg-warn-bg px-3 py-2 text-sm text-warn-fg">{t("sidebar.recovery.newRoot")}</p>}
        {error && <p role="alert" className="break-all text-sm text-danger">{error}</p>}
        {plan && (
          <div className="flex flex-wrap items-center gap-3">
            <Segmented label={t("sidebar.recovery.preview")} value={skipped ? "blocked" : "ready"}
              onChange={(v) => { setSkipped(v === "blocked"); setLimit(PAGE); }}
              options={[
                { value: "ready", label: `${t("sidebar.recovery.matched")} ${num(results.ready.length)}` },
                { value: "blocked", label: `${t("sidebar.recovery.unmatched")} ${num(results.blocked.length)}` },
              ]} />
            <Button variant="ghost" size="sm" disabled={!!busy} onClick={() => void preview()}>{t("sidebar.recovery.preview")}</Button>
          </div>
        )}
        {reviewing && !skipped && results.ready.length > 0 && (
          <label className="flex w-fit cursor-pointer items-center gap-2 text-xs">
            <input type="checkbox" disabled={!!busy} checked={all} ref={(e) => { if (e) e.indeterminate = !!selected.size && !all; }}
              onChange={() => setSelected(new Set(all ? [] : results.ready.map((a) => a.id)))} />
            {t("sidebar.recovery.selectAll", { total: results.ready.length })}
          </label>
        )}
        <div key={String(skipped) + (plan?.ticket ?? "")} className="min-h-0 flex-1 divide-y divide-line-soft overflow-y-auto border-y border-line-soft">
          {(reviewing ? visible : batch.files).slice(0, limit).map((a) => {
            const status: RecoveryStatus | undefined = results.statuses.get(a.id);
            const enabled = reviewing && !skipped;
            const suffix = batch.kind === "relink" && batch.folder.path ? a.relPath.slice(batch.folder.path.length + 1) : a.relPath;
            return (
              <label key={a.id} className={clsx("flex items-center gap-3 py-2.5 pr-2", enabled && "cursor-pointer hover:bg-hover")}>
                {enabled && <input type="checkbox" disabled={!!busy} checked={selected.has(a.id)} onChange={() => setSelected((prev) => {
                  const next = new Set(prev);
                  if (next.has(a.id)) next.delete(a.id); else next.add(a.id);
                  return next;
                })} />}
                <span className="min-w-0 flex-1 break-all" title={a.path}>
                  {batch.kind === "relink" ? suffix : a.path}
                </span>
                <span className="shrink-0 text-xs text-muted">{bytes(a.size)}</span>
                {status && (
                  <span className={clsx("flex max-w-[35%] items-center gap-1 text-xs", skipped ? "text-warn-fg" : "text-accent")}>
                    {!skipped && <ArrowRight aria-hidden className="size-3 shrink-0" />}
                    {t(status === "matched" ? "sidebar.recovery.pathSize" : `sidebar.recovery.${status}`)}
                  </span>
                )}
              </label>
            );
          })}
          {(reviewing ? visible.length : batch.files.length) > limit && <Button className="my-2" onClick={() => setLimit(limit + PAGE)}>{t("assetBrowser.more")}</Button>}
          {reviewing && !visible.length && <p className="py-10 text-center text-muted">{t("sidebar.recovery.empty")}</p>}
        </div>
      </div>
    </Modal>
  );
}
