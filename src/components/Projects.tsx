import { useEffect, useState } from "react";
import { FolderPlus, ShieldCheck } from "lucide-react";
import { api, errorText, type Project, type ProjectItem, type ProjectReceipt } from "../api";
import type { Asset } from "../types";
import { useStore } from "../store";
import { CopyDialog } from "./CopyDialog";
import { Preview } from "./Credits";
import { ProjectList } from "./ProjectList";
import { baseName } from "../lib/format";
import { t } from "../lib/i18n";
import { Button, Modal } from "./ui";

function Compare({ project, receipt }: { project: number; receipt: number }) {
  const [comparison, setComparison] = useState<Awaited<ReturnType<typeof api.compareExport>>>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const check = async () => {
    setBusy(true);
    setError("");
    setComparison(undefined);
    try {
      setComparison(await api.compareExport(project, receipt));
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="mt-2 space-y-2 text-fg-2" aria-live="polite">
      <Button disabled={busy} onClick={() => void check()}>{t("sidebar.checkFiles")}{busy && "…"}</Button>
      {error && <p role="alert" className="text-danger">{error}</p>}
      {comparison && <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
        <dt>{t("sidebar.originalFile")}</dt>
        <dd className={comparison.source === "changed" ? "text-warn-fg" : ""}>{t(`sidebar.${comparison.source}`)}</dd>
        <dt>{t("sidebar.exportedFile")}</dt>
        <dd className={comparison.destination === "changed" ? "text-warn-fg" : ""}>{t(`sidebar.${comparison.destination}`)}</dd>
      </dl>}
    </div>
  );
}

function History({ project }: { project: Project }) {
  const [rows, setRows] = useState<ProjectReceipt[]>([]);
  const [before, setBefore] = useState<number>();
  const [more, setMore] = useState(false);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    let active = true;
    api.projectHistory(project.id, before).then((page) => {
      if (!active) return;
      setRows((prev) => before ? [...prev, ...page] : page);
      setMore(page.length === 50);
      setLoading(false);
    }, (e) => {
      if (active) { setError(errorText(e)); setLoading(false); }
    });
    return () => { active = false; };
  }, [project.id, before]);
  return (
    <section className="space-y-3 border-t border-line pt-4">
      <h3 className="font-medium text-fg">{t("sidebar.exportHistory")}</h3>
      {error && <p role="alert" className="text-danger">{error}</p>}
      {!error && !rows.length && !loading && <p>{t("sidebar.emptyHistory")}</p>}
      <ol className="divide-y divide-line-soft">
        {rows.map((row) => (
          <li key={row.id} className="py-2">
            <div className="flex items-baseline justify-between gap-3">
              <span className="break-all text-fg">{row.relativePath}</span>
              <time className="shrink-0 text-xs text-muted">{new Date(row.copiedAt * 1000).toLocaleString()}</time>
            </div>
            <details className="mt-1 text-xs text-muted">
              <summary className="cursor-pointer break-all">#{row.sourceId} · {baseName(row.sourcePath)} · BLAKE3 {row.fingerprint.slice(0, 10)}…</summary>
              <p className="mt-1 select-text break-all">{row.sourcePath} → {row.destination}</p>
              <code className="select-text break-all">{row.fingerprint}</code>
              <Compare project={project.id} receipt={row.id} />
            </details>
          </li>
        ))}
      </ol>
      {loading && <p role="status">…</p>}
      {more && !loading && !error && <Button onClick={() => { setLoading(true); setBefore(rows.at(-1)?.id); }}>{t("assetBrowser.more")}</Button>}
    </section>
  );
}

export function Projects({ selection, close }: { selection?: Asset[]; close: () => void }) {
  const [mergePath, setMergePath] = useState("");
  const [targets] = useState(() => selection?.map((a) => a.id) ?? []);
  const [section, setSection] = useState<"history" | "shortlist" | "reviewExports">(targets.length ? "shortlist" : "history");
  const [revision, setRevision] = useState(0);
  const refresh = () => setRevision((n) => n + 1);
  const [preview, setPreview] = useState<ProjectItem[]>();
  const [copying, setCopying] = useState<Asset[]>();
  const [items, setItems] = useState<Project[]>([]);
  const [selected, setSelected] = useState<number>();
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState("");
  const current = items.find((p) => p.id === selected) ?? items[0];
  useEffect(() => {
    let active = true;
    api.listProjects().then(
      (projects) => { if (active) { setItems(projects); setBusy(false); } },
      (e) => { if (active) { setError(errorText(e)); setBusy(false); } },
    );
    return () => { active = false; };
  }, []);
  const update = async (action: "add" | "forget" | "move" | "shortlist") => {
    setBusy(true);
    setError("");
    try {
      if (action === "forget") await api.forgetProject(current.id);
      else if (action === "shortlist") {
        await api.setShortlist(current.id, targets, true);
        setSection("shortlist");
        refresh();
      } else {
        const path = await api.pickFolder(t(action === "add" ? "sidebar.addProject" : "sidebar.moveProject"));
        if (!path) return;
        if (action === "add") setSelected(await api.registerProject(path));
        else if (!await api.relinkProject(current.id, path)) setMergePath(path);
      }
      setItems(await api.listProjects());
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  if (mergePath && current) return (
    <Modal title={t("sidebar.moveProject")} onClose={() => !busy && setMergePath("")}
      footer={<>
        <Button data-autofocus disabled={busy} onClick={() => setMergePath("")}>{t("sidebar.cancel")}</Button>
        <Button variant="accent" disabled={busy} onClick={async () => {
          setBusy(true);
          try {
            await api.relinkProject(current.id, mergePath, true);
            setItems(await api.listProjects());
          } catch (e) {
            setError(errorText(e));
          } finally {
            setBusy(false);
            setMergePath("");
          }
        }}>{t("sidebar.mergeProjects")}</Button>
      </>}>
      <p>{t("sidebar.mergeProjectHint")}</p>
      <p className="mt-2 break-all">{current.path} → {mergePath}</p>
    </Modal>
  );
  if (preview) return <Preview items={preview.map((item) => ({
    id: item.assetId ?? -1, relPath: item.path.replaceAll("\\", "/"),
  }))} close={() => setPreview(undefined)} />;
  if (copying && current) return <CopyDialog selected={copying} destination={current.path}
    close={() => { setCopying(undefined); setSection("history"); }} />;
  return (
    <Modal wide title={t("sidebar.projects")} onClose={() => !busy && close()}>
      <div className="space-y-4">
        <p className="leading-relaxed">{t("sidebar.projectHint")}</p>
        <Button data-autofocus variant={current ? "outline" : "accent"} disabled={busy} onClick={() => void update("add")}>
          <FolderPlus className="size-4" />{t("sidebar.addProject")}
        </Button>
        {error && <p role="alert" className="text-danger">{error}</p>}
        {current && <>
          <div className="space-y-1">
            {items.map((project) => (
              <button key={project.id} disabled={busy} aria-pressed={project.id === current.id} onClick={() => setSelected(project.id)}
                className="flex w-full items-center gap-3 rounded-lg border border-line p-3 text-left hover:bg-hover aria-pressed:bg-active">
                <ShieldCheck className="size-4 shrink-0 text-accent" />
                <span className="min-w-0"><span className="font-medium text-fg">{baseName(project.path)}</span>
                  <span className="block break-all text-xs text-muted">{project.path}</span>
                </span>
              </button>
            ))}
          </div>
          <div className="flex flex-wrap gap-2">
            {!!targets.length && <Button variant="accent" disabled={busy} onClick={() => void update("shortlist")}>
              {t("sidebar.addShortlist")} · {targets.length}
            </Button>}
            <Button size="sm" disabled={busy} onClick={() => void update("move")}>{t("sidebar.moveProject")}</Button>
            <Button size="sm" disabled={busy} onClick={() => void update("forget")}>{t("sidebar.forgetProject", {name:baseName(current.path)})}</Button>
          </div>
          <div className="flex flex-wrap gap-1 border-t border-line pt-3">
            {(["history", "shortlist", "reviewExports"] as const).map((tab) =>
              <Button key={tab} size="sm" variant={section === tab ? "invert" : "ghost"} aria-pressed={section === tab}
                onClick={() => setSection(tab)}>{t(`sidebar.${tab}`)}</Button>)}
          </div>
          {section === "history" ? <History key={current.path} project={current} /> :
            <ProjectList key={current.id + section} project={current} exports={section === "reviewExports"} revision={revision}
              refresh={refresh} review={setPreview} copy={(rows) => {
                const ids = new Set(rows.map((r) => r.assetId));
                const assets = useStore.getState().assets.filter((a) => ids.has(a.id));
                if (assets.length !== ids.size) return setError(t("sidebar.lostSource"));
                setCopying(assets);
              }} />}
        </>}
      </div>
    </Modal>
  );
}
