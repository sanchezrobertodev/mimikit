import { FileBadge } from "lucide-react";
import { useEffect, useState } from "react";
import { api, errorText, type LicenseRecord, type Pack } from "../api";
import { credits, inheritedTags, licenseIndex, renderCredits } from "../lib/credits";
import { t } from "../lib/i18n";
import { useStore } from "../store";
import type { Asset } from "../types";
import { Button, IconButton, Modal } from "./ui";

async function loadRecords() {
  const [packs, records] = await Promise.all([api.listPacks(), api.listLicenses()]);
  return { packs, records };
}

const field = "mt-1 w-full rounded-lg border border-line-strong bg-bg px-3 py-2 text-fg";

export function LicenseButton({ pack, asset }: { pack?: Pack; asset?: Asset }) {
  const [open, setOpen] = useState(false);
  return <>
    {pack ? <IconButton label={t("sidebar.packLicense", { name: pack.title })}
      onClick={() => setOpen(true)} className="size-6"><FileBadge className="size-4" /></IconButton> :
      <Button size="sm" onClick={() => setOpen(true)}>{t("sidebar.assetLicense")}</Button>}
    {open && <LicenseEditor key={asset?.id ?? pack?.id} pack={pack} asset={asset} close={() => setOpen(false)} />}
  </>;
}

function LicenseEditor({ pack, asset, close }: { pack?: Pack; asset?: Asset; close: () => void }) {
  const assets = useStore((s) => s.assets);
  const [record, setRecord] = useState<LicenseRecord>();
  const [existing, setExisting] = useState(false);
  const [parents, setParents] = useState<string[]>([]);
  const [tags, setTags] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const packId = pack?.id ?? null;
  const assetId = asset?.id ?? null;
  useEffect(() => {
    let live = true;
    loadRecords().then(({ packs, records }) => {
      if (!live) return;
      const index = licenseIndex(packs, records);
      const found = records.find((r) => r.packId === packId && r.assetId === assetId);
      setRecord(found ?? { packId, assetId, license: "", tags: "", attribution: "", documentId: null, documentStamp: null, documentSize: null, reviewed: false, stale: false });
      setExisting(!!found);
      if (assetId !== null) {
        setTags(inheritedTags(assetId, index));
        setParents((index.parents.get(assetId) ?? []).map((p) => {
          const r = index.defaults.get(p.id);
          return [p.title, r?.license || t("sidebar.missingLicense"), !r?.reviewed && t("sidebar.needsReview")].filter(Boolean).join(" · ");
        }));
      }
    }, (e) => setError(errorText(e)));
    return () => { live = false; };
  }, [packId, assetId]);

  async function save(clear: boolean) {
    if (!record || busy) return;
    setBusy(true);
    try {
      await api.saveLicense(record, clear);
      useStore.setState((s) => ({ packRevision: s.packRevision + 1 }));
      close();
    } catch (e) {
      setError(errorText(e));
      setBusy(false);
    }
  }
  const docs = assets.filter((a) => a.kind === "text" || a.ext === "pdf" || a.id === record?.documentId || /^(licen[sc]e|copying|readme)/i.test(a.name));
  const change = (delta: Partial<LicenseRecord>) => record && setRecord({ ...record, reviewed: false, ...delta });
  const doc = docs.find((a) => a.id === record?.documentId);
  const stale = record?.stale || (!!record?.documentId &&
    (!doc || (doc.cacheStamp ?? doc.mtime) !== record.documentStamp || doc.size !== record.documentSize));
  return <Modal wide title={t("sidebar.packLicense", { name: pack?.title ?? asset?.name ?? "" })} onClose={() => !busy && close()}
    footer={<>
      {asset && existing && <Button className="mr-auto" disabled={busy} onClick={() => void save(true)}>{t("sidebar.resetLicense")}</Button>}
      <Button disabled={busy} onClick={close}>{t("sidebar.cancel")}</Button>
      <Button disabled={busy || !record || stale} variant="accent" onClick={() => void save(false)}>{t("sidebar.saveLicense")}</Button>
    </>}>
    {record && <div className="flex flex-col gap-3 text-muted">
      {asset && <>
        {parents.map((p, i) => <p key={i} className="break-words text-fg">{p}</p>)}
        {!!tags.length && <p>{t("sidebar.packTags")} · {tags.join(", ")}</p>}
        <p>{t("sidebar.overrideHint")}</p>
      </>}
      {pack && <label>{t("sidebar.packTags")}
        <input className={field} value={record.tags} onChange={(e) => setRecord({ ...record, tags: e.target.value })} />
      </label>}
      <label>{t("sidebar.license")}
        <input className={field} data-autofocus value={record.license} onChange={(e) => change({ license: e.target.value })} />
      </label>
      <label>{t("sidebar.document")}
        <select className={field} value={stale ? "stale" : record.documentId ?? ""} onChange={(e) => {
          const next = docs.find((a) => a.id === Number(e.target.value));
          change({ documentId: next?.id ?? null, documentStamp: next?.cacheStamp ?? next?.mtime ?? null, documentSize: next?.size ?? null, stale: false });
        }}>
          {stale && <option disabled value="stale">{t("sidebar.checkDocument")}</option>}
          <option value="">{t("sidebar.noDocument")}</option>
          {docs.map((a) => <option value={a.id} key={a.id}>{a.path}</option>)}
        </select>
      </label>
      <label>{t("sidebar.attribution")}
        <textarea rows={3} className={field} value={record.attribution} placeholder={pack?.creator}
          onChange={(e) => change({ attribution: e.target.value })} />
      </label>
      <label className="flex items-center gap-2 text-fg">
        <input type="checkbox" disabled={!record.license.trim() || stale || !(record.attribution.trim() || pack?.creator)}
          checked={!stale && record.reviewed} onChange={(e) => change({ reviewed: e.target.checked })} />
        {t("sidebar.reviewed")}
      </label>
    </div>}
    {error && <p role="alert" className="text-danger">{error}</p>}
  </Modal>;
}

function creditLabels() {
  return {
    credits: t("sidebar.credits"), unresolved: t("sidebar.unresolved"), needsReview: t("sidebar.needsReview"),
    missingLicense: t("sidebar.missingLicense"), conflict: t("sidebar.conflict"), checkDocument: t("sidebar.checkDocument"),
  };
}

export async function bundleCredits(items: Pick<Asset, "id" | "relPath">[]) {
  const { packs, records } = await loadRecords();
  return renderCredits(credits(items, packs, records), true, creditLabels());
}

export function CreditsButton({ items, collection }: { items: Asset[]; collection?: boolean }) {
  const [open, setOpen] = useState(false);
  return <>
    <Button disabled={!items.length} size={collection ? "md" : "sm"} onClick={() => setOpen(true)}>
      {t(collection ? "sidebar.collectionCredits" : "sidebar.credits")}
    </Button>
    {open && <Preview items={items} close={() => setOpen(false)} />}
  </>;
}

export function Preview({ items, close }: { items: Pick<Asset, "id" | "relPath">[]; close: () => void }) {
  const [data, setData] = useState<Awaited<ReturnType<typeof loadRecords>>>();
  const [markdown, setMarkdown] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => { loadRecords().then(setData, (e) => setError(errorText(e))); }, []);
  const labels = creditLabels();
  const render = (d: NonNullable<typeof data>) => renderCredits(credits(items, d.packs, d.records), markdown, labels);
  const text = data ? render(data) : "";
  async function exportTo(clipboard: boolean) {
    if (busy || !data) return;
    setBusy(true);
    try {
      const dir = clipboard ? null : await api.pickFolder(t("sidebar.saveCredits"));
      if (!clipboard && !dir) return;
      const latest = await loadRecords();
      if (render(latest) !== text) {
        setData(latest);
        setError(t("sidebar.changedCredits"));
        return;
      }
      if (dir) useStore.getState().showToast(await api.writeCredits(dir, markdown, text));
      else await navigator.clipboard.writeText(text);
      close();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }
  const disabled = !data || busy || !items.length;
  return <Modal wide title={t("sidebar.credits") + " · " + items.length} onClose={() => !busy && close()}
    footer={<>
      <Button disabled={disabled} onClick={() => void exportTo(true)}>{t("sidebar.copyCredits")}</Button>
      <Button variant="accent" disabled={disabled} onClick={() => void exportTo(false)}>{t("sidebar.saveCredits")}</Button>
    </>}>
    <div className="flex gap-2">
      <Button size="sm" aria-pressed={markdown} variant={markdown ? "invert" : "outline"} onClick={() => setMarkdown(true)}>Markdown</Button>
      <Button size="sm" aria-pressed={!markdown} variant={!markdown ? "invert" : "outline"} onClick={() => setMarkdown(false)}>{t("sidebar.plainText")}</Button>
    </div>
    <pre className="mt-3 max-h-[42vh] overflow-auto rounded-lg bg-bg p-4 text-xs break-words whitespace-pre-wrap">{text}</pre>
    {error && <p role="alert" className="text-danger">{error}</p>}
  </Modal>;
}
