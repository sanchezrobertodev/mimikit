import { Check, FileText, Package, TriangleAlert } from "lucide-react";
import { useEffect, useState } from "react";
import { api, errorText, type ImportChoice, type ImportReview } from "../api";
import { t } from "../lib/i18n";
import { suggestPack } from "../lib/packImport";
import { useStore } from "../store";
import { Button, Modal } from "./ui";

export const refreshPacks = () => useStore.setState((s) => ({ packRevision: s.packRevision + 1 }));
const field = "h-9 w-full min-w-0 rounded-lg border border-line-strong bg-bg px-2 text-fg";
const label = "grid min-w-0 gap-1 text-xs text-muted";

export function PurchaseNote({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  return <label className={label}>{t("sidebar.importPack.private")}
    <input className={field} value={value} maxLength={1024} onChange={(e) => onChange(e.target.value)} />
    <span>{t("sidebar.importPack.privacy")}</span>
  </label>;
}

function message(e: unknown) {
  if (e === "waiting" || e === "changed") return t(`sidebar.importPack.${e}`);
  return errorText(e);
}

export function ImportReviewDialog({ batch, close }: { batch: string; close: (done: boolean) => void }) {
  const [review, setReview] = useState<ImportReview>();
  const [input, setInput] = useState<ImportChoice>();
  const [conflict, setConflict] = useState(false);
  const [busy, setBusy] = useState(false);
  const [discard, setDiscard] = useState(false);
  const [error, setError] = useState("");
  const [attempt, retry] = useState(0);
  useEffect(() => {
    let live = true;
    setError("");
    setReview(undefined);
    api.reviewImport(batch).then((data) => {
      if (!live) return;
      const { choice, conflict } = suggestPack(data);
      setConflict(conflict);
      setReview(data);
      setInput(choice);
    }, (e) => { if (live) setError(message(e)); });
    return () => { live = false; };
  }, [batch, attempt]);

  async function save() {
    if (busy || (!discard && !input)) return;
    setBusy(true);
    setError("");
    try {
      if (discard) await api.dismissImport(batch);
      else {
        await api.acceptImport(batch, input!);
        useStore.getState().showToast(t("sidebar.importPack.saved"));
      }
      refreshPacks();
      close(true);
    } catch (e) {
      setBusy(false);
      setError(message(e));
    }
  }

  const waiting = review?.items.some((i) => i.id === null);
  const docs = review?.items.filter((i) => review.documents.some((d) => d.ordinal === i.ordinal));
  const back = () => { if (!busy) { if (discard) setDiscard(false); else close(false); } };
  return <Modal pages title={t("sidebar.importPack.review")} onClose={back}>
    <div className="flex min-w-0 flex-1 flex-col border-t border-line">
      {discard ? <p className="flex-1 px-5 py-4">{t("sidebar.importPack.discardHint")}</p>
        : !review || !input || waiting ? <div className="flex-1 p-5" role="status">
          {waiting ? message("waiting") : !error && t("palette.browse.loading")}
          {(waiting || error) && <Button className="ml-3" onClick={() => retry(attempt + 1)}>{t("palette.zip.retry")}</Button>}
        </div> : <div className="grid min-h-0 flex-1 grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)] overflow-y-auto">
          <div className="space-y-3 overflow-y-auto border-r border-line bg-panel p-4">
            <div className="flex items-center gap-2">
              <Package className="size-5 shrink-0 text-accent" />
              <bdi className="truncate font-semibold" title={review.archive}>{review.archive}</bdi>
            </div>
            <div className="break-all font-mono text-xs text-muted" title={review.revision}>
              {review.folder || "/"} · {review.revision.slice(0, 12)}
            </div>
            <details>
              <summary className="cursor-pointer text-sm font-medium">{t("sidebar.importPack.members", { n: review.items.length })}</summary>
              <ul className="max-h-40 overflow-auto text-xs text-muted">
                {review.items.map((i) => <li key={i.ordinal} className="break-all py-1"><bdi>{i.name}</bdi></li>)}
              </ul>
            </details>
            <hr className="border-line" />
            <h3 className="font-medium">{t("sidebar.importPack.evidence")}</h3>
            {(conflict || review.incomplete) && <p className="flex gap-2 text-xs text-warn-fg">
              <TriangleAlert className="size-4 shrink-0" />{t(conflict ? "sidebar.importPack.conflict" : "sidebar.importPack.incomplete")}
            </p>}
            {!review.documents.length && <p className="text-xs text-muted">{t("sidebar.noDocument")}</p>}
            {review.documents.map((doc, i) => <details key={doc.ordinal} open={i === 0}
              className="rounded-lg border border-line-strong bg-field p-3">
              <summary className="cursor-pointer break-all text-xs font-medium">
                <FileText className="mr-1 inline size-4 text-muted" /><bdi>{doc.name}</bdi>
              </summary>
              <pre className="mt-2 max-h-48 overflow-auto text-xs break-words whitespace-pre-wrap text-fg-2">
                {doc.text || t("sidebar.unavailable")}
              </pre>
            </details>)}
          </div>
          <fieldset disabled={busy} className="min-w-0 space-y-3 overflow-y-auto p-4">
            <div className="grid grid-cols-2 gap-3">
              {(["title", "version", "creator", "sourceUrl"] as const).map((k) => <label key={k} className={label}>
                {t(`sidebar.packFields.${k}`)}
                <input className={field} value={input.details[k]} onChange={(e) =>
                  setInput({ ...input, details: { ...input.details, [k]: e.target.value } })} />
              </label>)}
            </div>
            <label className={label}>{t("sidebar.packCover")}
              <select className={field} value={input.details.coverId ?? ""} onChange={(e) =>
                setInput({ ...input, details: { ...input.details, coverId: Number(e.target.value) || null } })}>
                <option value="">{t("sidebar.noCover")}</option>
                {review.items.filter((i) => i.image).map((i) => <option key={i.ordinal} value={i.id!}>{i.name}</option>)}
              </select>
            </label>
            <div className="grid grid-cols-2 gap-3">
              <label className={label}>{t("sidebar.license")}
                <input className={field} value={input.license} onChange={(e) => setInput({ ...input, license: e.target.value })} />
              </label>
              <label className={label}>{t("sidebar.document")}
                <select className={field} value={input.documentId ?? ""} onChange={(e) =>
                  setInput({ ...input, documentId: Number(e.target.value) || null })}>
                  <option value="">{t("sidebar.noDocument")}</option>
                  {docs?.map((i) => <option key={i.ordinal} value={i.id!}>{i.name}</option>)}
                </select>
              </label>
            </div>
            <p className="text-xs text-warn-fg">{t("sidebar.license")} · {t("sidebar.needsReview")}</p>
            <label className={label}>{t("sidebar.attribution")}
              <textarea rows={2} className={field + " h-auto py-2"} value={input.attribution}
                onChange={(e) => setInput({ ...input, attribution: e.target.value })} />
            </label>
            <PurchaseNote value={input.purchase} onChange={(purchase) => setInput({ ...input, purchase })} />
          </fieldset>
        </div>}
      {!!error && <p role="alert" className="px-5 py-2 text-danger">{error}</p>}
      <div className="flex flex-wrap items-center justify-end gap-2 border-t border-line px-4 py-3">
        {!discard && <Button size="sm" variant="ghost" className="mr-auto" disabled={busy}
          onClick={() => setDiscard(true)}>{t("sidebar.importPack.discard")}</Button>}
        <Button data-autofocus size="sm" onClick={back} disabled={busy}>{t(discard ? "sidebar.cancel" : "sidebar.importPack.later")}</Button>
        <Button size="sm" variant={discard ? "danger" : "accent"}
          disabled={busy || (!discard && (!review || waiting || !input?.details.title.trim()))} onClick={save}>
          {!discard && <Check aria-hidden className="size-4" />}
          {t(busy ? "sidebar.working" : discard ? "sidebar.importPack.discard" : "sidebar.savePack")}
        </Button>
      </div>
    </div>
  </Modal>;
}
