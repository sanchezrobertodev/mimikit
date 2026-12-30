import { Package, Pencil, Plus, GitCompareArrows } from "lucide-react";
import { ComparePacks } from "./ComparePacks";
import { useEffect, useMemo, useState } from "react";
import { api, errorText, type Pack, type PackDetails, type PackOrigin, type PendingImport } from "../api";
import { ImportReviewDialog, PurchaseNote } from "./ImportReviewDialog";
import { folderKey, treeFor, type FolderNode } from "../lib/folders";
import { t } from "../lib/i18n";
import { useStore } from "../store";
import { Thumb } from "./Thumb";
import { LicenseButton } from "./Credits";
import { Button, IconButton, Label, Modal } from "./ui";

export function Packs() {
  const assets = useStore((s) => s.assets);
  const collections = useStore((s) => s.collections);
  const current = useStore((s) => s.shown?.packId);
  const [packs, setPacks] = useState<Pack[]>([]);
  const [compare, setCompare] = useState(false);
  const [editing, setEditing] = useState<Pack | "new" | null>(null);
  const [revision, setRevision] = useState(0);
  const imports = useStore((s) => s.packRevision);
  const [pending, setPending] = useState<PendingImport[]>([]);
  const [batch, setBatch] = useState<string>();
  const byId = useMemo(() => new Map(packs.length ? assets.map((a) => [a.id, a] as const) : []), [assets, packs.length]);

  useEffect(() => {
    let live = true;
    api.listPacks().then((rows) => {
      if (live) setPacks(rows);
    }, useStore.getState().setError);
    return () => { live = false; };
  }, [collections, revision, imports]);

  useEffect(() => {
    let live = true;
    api.pendingImports().then((rows) => { if (live) setPending(rows); }, useStore.getState().setError);
    return () => { live = false; };
  }, [imports]);

  function saved(id: number, details: PackDetails | null) {
    setEditing(null);
    setRevision((r) => r + 1);
    if (current !== id) return;
    if (!details) useStore.getState().clearSimilar();
    else useStore.setState((s) => s.shown ? { shown: { ...s.shown, by: details.title.trim() } } : {});
  }

  return <>
    <div className="flex items-center justify-between px-3 pt-[22px] pb-1.5">
      <div className="mr-auto"><Label>{t("sidebar.packs")}</Label></div>
      <IconButton label={t("sidebar.compareTitle")} disabled={!assets.length} className="size-6" onClick={() => setCompare(true)}>
        <GitCompareArrows className="size-4" />
      </IconButton>
      <IconButton label={t("sidebar.newPack")} disabled={!assets.length} className="size-6" onClick={() => setEditing("new")}>
        <Plus className="size-4" />
      </IconButton>
    </div>
    {pending.map((p) => <button key={p.batch} type="button" onClick={() => setBatch(p.batch)}
      title={p.archive} className="flex min-w-0 items-center gap-2 rounded-lg px-3 py-2 text-left hover:bg-hover">
      <Package className="size-4 shrink-0 text-accent" />
      <span className="min-w-0 truncate"><small className="block text-accent">{t("sidebar.importPack.review")}</small>{p.archive}</span>
    </button>)}
    {batch && <ImportReviewDialog batch={batch} close={() => setBatch(undefined)} />}
    {packs.map((p) => {
      const cover = p.coverId && byId.get(p.coverId);
      const count = p.assetIds.reduce((n, id) => n + Number(byId.has(id)), 0);
      return <div key={p.id} className="group flex items-center rounded-lg hover:bg-hover">
        <button type="button" className="flex min-w-0 flex-1 items-center gap-2 rounded-lg py-1 pr-1 pl-3 text-left aria-[current=page]:bg-active"
          aria-current={current === p.id ? "page" : undefined}
          onClick={() => useStore.getState().showAssets(p.assetIds, p.title, p.id)}>
          {cover ? <Thumb asset={cover} size="row" className="size-6 shrink-0 rounded" /> : <Package className="size-4 shrink-0 text-muted" />}
          <span className="truncate">{p.title}</span>
          <span className="ml-auto font-mono text-[11px] text-faint">{count}</span>
        </button>
        <LicenseButton pack={p} />
        <IconButton label={t("sidebar.editPack", { name: p.title })} className="size-6 opacity-0 group-hover:opacity-100 group-focus-within:opacity-100"
          onClick={() => setEditing(p)}><Pencil className="size-3.5" /></IconButton>
      </div>;
    })}
    {compare && <ComparePacks packs={packs} onClose={() => setCompare(false)} />}
    {editing && <PackEditor pack={editing === "new" ? null : editing} onClose={() => setEditing(null)} saved={saved} />}
  </>;
}

function PackEditor({ pack, saved, onClose }: {
  pack: Pack | null;
  saved: (id: number, details: PackDetails | null) => void;
  onClose: () => void;
}) {
  const s = useStore();
  const folders = useMemo(() => {
    const out: { key: string; rootId: number; path: string; label: string; name: string }[] = [];
    function add(node: FolderNode, root: string) {
      if (!node.count) return;
      out.push({ ...node, label: node.path ? root + " / " + node.path : root });
      for (const child of node.children) add(child, root);
    }
    if (!pack) for (const root of treeFor(s.assets, s.roots)) add(root, root.name);
    return out;
  }, [s.assets, s.roots, pack]);
  const selected = s.folder && folderKey(s.folder.rootId, s.folder.path);
  const initial = folders.find((n) => n.key === selected) ?? folders[0];
  const [key, setKey] = useState(initial?.key);
  const folder = folders.find((n) => n.key === key);
  const [details, setDetails] = useState<PackDetails>(() => ({
    title: pack?.title ?? initial?.name ?? "", creator: pack?.creator ?? "", sourceUrl: pack?.sourceUrl ?? "",
    version: pack?.version ?? "", coverId: pack?.coverId ?? null,
  }));
  const [removing, setRemoving] = useState(false);
  const [origin, setOrigin] = useState<PackOrigin | null>(null);
  useEffect(() => {
    let live = true;
    if (pack) api.packOrigin(pack.id).then((o) => { if (live) setOrigin(o); }, useStore.getState().setError);
    return () => { live = false; };
  }, [pack?.id]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const images = useMemo(() => {
    const ids = new Set(pack?.assetIds);
    return s.assets.filter((a) => a.kind === "image" && (pack ? ids.has(a.id) :
      folder && a.rootId === folder.rootId && (!folder.path || a.relPath.startsWith(folder.path + "/"))));
  }, [pack, s.assets, folder]);
  const cover = images.find((a) => a.id === details.coverId);
  const ready = pack || (folder && !s.missing[folder.rootId] && s.scanning[folder.rootId] === undefined);

  async function apply() {
    if (busy) return;
    setBusy(true);
    try {
      if (pack && removing) {
        await api.deletePack(pack.id);
        saved(pack.id, null);
      } else if (pack) {
        await api.updatePack(pack.id, details, origin?.purchase);
        saved(pack.id, details);
      } else if (folder && ready) {
        saved(await api.createPack(folder.rootId, folder.path, details), details);
      }
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  const field = "h-9 w-full min-w-0 rounded-lg border border-line-strong bg-bg px-2 text-fg";
  return <Modal title={pack ? t("sidebar.editPack", { name: pack.title }) : t("sidebar.newPack")} onClose={() => !busy && onClose()}
    footer={<>
      {pack && !removing && <Button variant="ghost" className="mr-auto text-danger" disabled={busy} onClick={() => setRemoving(true)}>{t("sidebar.deletePack")}</Button>}
      <Button disabled={busy} onClick={removing ? () => setRemoving(false) : onClose}>{t("sidebar.cancel")}</Button>
      <Button variant={removing ? "danger" : "accent"} disabled={busy || (!removing && (!ready || !details.title.trim()))} onClick={() => void apply()}>
        {t(removing ? "sidebar.deletePack" : "sidebar.savePack")}
      </Button>
    </>}>
    {removing ? <p>{t("sidebar.deletePackHint")}</p> : <div className="flex flex-col gap-3">
      {!pack && <label className="grid gap-1 text-muted">{t("sidebar.packFolder")}
        <select className={field} value={key} onChange={(e) => {
          const next = folders.find((n) => n.key === e.target.value);
          setKey(e.target.value);
          setDetails({ ...details, title: details.title === folder?.name ? next?.name ?? "" : details.title, coverId: null });
        }}>
          {folders.map((f) => <option key={f.key} value={f.key}>{f.label}</option>)}
        </select>
      </label>}
      {(["title", "creator", "sourceUrl", "version"] as const).map((k) => (
        <label className="grid gap-1 text-muted" key={k}>{t(`sidebar.packFields.${k}` as const)}
          <input data-autofocus={k === "title" || undefined} className={field} value={details[k]}
            onChange={(e) => setDetails({ ...details, [k]: e.target.value })} />
        </label>
      ))}
      {origin && <>
        <p className="truncate text-xs text-muted" title={origin.revision}>{origin.archive} · {origin.revision.slice(0, 12)}</p>
        <PurchaseNote value={origin.purchase} onChange={(purchase) => setOrigin({ ...origin, purchase })} />
      </>}
      <div className="flex items-end gap-3">
        {cover && <Thumb asset={cover} className="size-14 shrink-0 rounded-lg" />}
        <label className="grid min-w-0 flex-1 gap-1 text-muted">{t("sidebar.packCover")}
          <select className={field} value={details.coverId ?? ""} onChange={(e) => setDetails({ ...details, coverId: Number(e.target.value) || null })}>
            <option value="">{t("sidebar.noCover")}</option>
            {details.coverId && !cover && <option value={details.coverId}>{t("sidebar.missingFiles")}</option>}
            {images.map((a) => <option key={a.id} value={a.id}>{a.relPath}</option>)}
          </select>
        </label>
      </div>
    </div>}
    {error && <p role="alert" className="mt-3 text-danger">{error}</p>}
  </Modal>;
}
