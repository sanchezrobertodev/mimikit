import { Check, File, FolderOpen, LoaderCircle, SkipForward } from "lucide-react";
import { useEffect, useState } from "react";
import { api, type ExtractionPlan, type ExtractionResult } from "../api";
import { bytes } from "../lib/fmt";
import { t } from "../lib/i18n";
import { useStore } from "../store";
import { Button, Modal } from "./ui";
import { ImportReviewDialog, refreshPacks } from "./ImportReviewDialog";

function message(error: unknown) {
  switch (error) {
    case "record": return t("sidebar.importPack.record");
    case "space": case "limit": case "destination": case "cancelled": case "changed":
      return t(`palette.extract.${error}`);
    default: return t("palette.extract.failed");
  }
}

export function ArchiveExtraction({ session, assetId, selected, onBack }: {
  session: string; assetId: number; selected: Set<number>; onBack: (completed: number[]) => void;
}) {
  const [dest, setDest] = useState(() => {
    const { assets, roots } = useStore.getState();
    const root = assets.find((a) => a.id === assetId)?.rootId;
    return roots.find((r) => r.id === root)?.path ?? "";
  });
  const [revision, refresh] = useState(0);
  const [plan, setPlan] = useState<ExtractionPlan>();
  const [result, setResult] = useState<ExtractionResult>();
  const [problem, setProblem] = useState("");
  const [running, setRunning] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [review, setReview] = useState(false);
  const [editing, setEditing] = useState(false);

  useEffect(() => {
    let stale = false;
    const timer = window.setTimeout(() => {
      if (!dest) return setProblem(message("destination"));
      void api.archivePlan(session, dest, [...selected]).then(
        (p) => { if (!stale) setPlan(p); },
        (e) => { if (!stale) setProblem(message(e)); },
      );
    }, 0);
    return () => { stale = true; clearTimeout(timer); };
  }, [session, dest, revision, selected]);

  function preview(path: string) {
    setPlan(undefined);
    setProblem("");
    setDest(path);
    refresh((v) => v + 1);
  }
  async function choose() {
    try {
      const path = await api.pickFolder(t("palette.extract.choose"));
      if (path) preview(path);
    } catch { setProblem(message("destination")); }
  }
  async function extract() {
    if (!plan || running) return;
    setRunning(true);
    try {
      const outcome = await api.archiveExtract(session, plan.token, review);
      setResult(outcome);
      if (outcome.batch) refreshPacks();
    } catch (e) {
      setProblem(message(e));
      setPlan(undefined);
    } finally {
      setRunning(false);
      setStopping(false);
    }
  }
  function back() {
    if (!running) return onBack(result?.completed ?? []);
    if (!stopping && plan) {
      setStopping(true);
      void api.cancelCopy(plan.token).catch(() => setStopping(false));
    }
  }

  const count = plan?.rows.filter((r) => !r.skip).length ?? 0;
  const blocked = plan && (plan.total > 2 ** 31 ? "limit" : plan.total > plan.available ? "space" : null);
  const error = problem || (result?.error ? message(result.error) : !result && blocked ? message(blocked) : "");
  const completed = new Set(result?.completed);
  if (editing && result?.batch) return <ImportReviewDialog batch={result.batch} close={(done) => {
    setEditing(false);
    if (done) onBack(result.completed);
  }} />;
  return (
    <Modal title={t(result ? "palette.extract.result" : "palette.extract.title")} pages onClose={back}>
      <div className="flex min-w-0 flex-1 flex-col border-t border-line">
        <div className="flex items-center gap-3 bg-panel px-5 py-3">
          <FolderOpen aria-hidden className="size-5 shrink-0 text-accent" />
          <div className="min-w-0 flex-1">
            <bdi className="block truncate font-medium" title={dest}>{dest}</bdi>
            <div className="text-xs text-muted">{t("palette.extract.hint")}</div>
          </div>
          {!result && <Button size="sm" onClick={choose} disabled={running}>{t("palette.extract.choose")}</Button>}
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2 border-y border-line px-5 py-3" role="status">
          {result ? <strong>{t("palette.extract.done", { n: completed.size, total: count })}</strong>
            : plan ? <>
              <strong>{t("palette.extract.summary", { n: count, size: bytes(plan.total), skipped: plan.rows.length - count })}</strong>
              <span className="text-xs text-muted">{t("palette.extract.free", { size: bytes(plan.available) })}</span>
            </> : !problem && t("palette.extract.checking")}
        </div>
        <ul className="min-h-0 flex-1 divide-y divide-line overflow-y-auto px-5 text-[13px]">
          {plan?.rows.map((r) => {
            const saved = completed.has(r.ordinal);
            const Icon = saved ? Check : r.skip ? SkipForward : File;
            return <li key={r.ordinal} className="flex items-center gap-3 py-3">
              <Icon aria-hidden className={saved ? "size-4 shrink-0 text-accent" : "size-4 shrink-0 text-muted"} />
              <bdi className="min-w-0 flex-1 break-all">{r.path}</bdi>
              <span className="text-xs text-muted">{bytes(r.size)}</span>
              {r.skip || result ? <span className={saved ? "text-accent" : "text-muted"}>
                {t(`palette.extract.${r.skip ?? (saved ? "saved" : "pending")}`)}
              </span> : null}
            </li>;
          })}
        </ul>
        {error && <p role="alert" className="px-5 py-2 text-danger">{error}</p>}
        {plan && !result && !!count && <label className="flex items-center gap-2 px-5 pb-3">
          <input type="checkbox" className="accent-accent" disabled={running} checked={review}
            onChange={(e) => setReview(e.target.checked)} />
          {t("sidebar.importPack.review")}
        </label>}
        <div className="flex flex-wrap items-center justify-end gap-2 border-t border-line px-5 py-3">
          {running && <span role="status" className="mr-auto flex items-center gap-2"><LoaderCircle className="size-4 motion-safe:animate-spin" />
            {t(stopping ? "palette.extract.stopping" : "palette.extract.running")}</span>}
          <Button data-autofocus onClick={back} disabled={stopping}>
            {t(running ? "palette.zip.cancel" : "palette.browse.back")}
          </Button>
          {result?.batch && <Button variant="accent" onClick={() => setEditing(true)}>{t("sidebar.importPack.review")}</Button>}
          {!result && !running && (problem ?
            <Button onClick={() => preview(dest)}>{t("palette.zip.retry")}</Button> :
            <Button variant="accent" disabled={!count || !!blocked} onClick={extract}>{t("palette.extract.confirm", { n: count })}</Button>)}
        </div>
      </div>
    </Modal>
  );
}
