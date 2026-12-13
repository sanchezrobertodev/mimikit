import { useEffect, useState } from "react";
import { api, errorText, type Project, type ProjectItem } from "../api";
import { t } from "../lib/i18n";
import { Button } from "./ui";

function GodotReferences({ project }: { project: Project }) {
  const [result, setResult] = useState<Awaited<ReturnType<typeof api.checkGodot>>>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const run = async () => {
    setError("");
    setResult(undefined);
    setBusy(true);
    try {
      setResult(await api.checkGodot(project.id));
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="space-y-2 text-xs text-muted" aria-live="polite">
      <Button size="sm" disabled={busy} onClick={() => void run()}>{t("sidebar.checkGodot")}{busy && "…"}</Button>
      <p>{t("sidebar.godotHint")}</p>
      {error && <p role="alert" className="text-danger">{error}</p>}
      {result && (!result.godot ? <p>{t("sidebar.noGodot")}</p> : <>
        <p className="font-medium text-fg">{t("sidebar.checkedGodot", {
          files: result.checked, paths: Object.keys(result.references).length,
        })}</p>
        {result.partial && <p className="text-warn-fg">{t("sidebar.partialGodot")}</p>}
        <ul className="max-h-36 space-y-2 overflow-auto break-all">
          {Object.entries(result.references).map(([path, files]) => (
            <li key={path}><span className="text-fg">{path}</span> ← {files.join(", ")}</li>
          ))}
        </ul>
      </>)}
    </div>
  );
}

export function ProjectList({ project, exports, revision, review, copy, refresh }: {
  project: Project;
  exports: boolean;
  revision: number;
  review: (items: ProjectItem[]) => void;
  copy: (items: ProjectItem[]) => void;
  refresh: () => void;
}) {
  const [items, setItems] = useState<ProjectItem[]>([]);
  const [excluded, setExcluded] = useState<Set<number>>(new Set());
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(true);
  useEffect(() => {
    let live = true;
    setBusy(true);
    setError("");
    api.projectItems(project.id, exports).then((rows) => {
      if (!live) return;
      setItems(rows);
      setExcluded(new Set());
      setBusy(false);
    }, (e) => { if (live) { setError(errorText(e)); setBusy(false); } });
    return () => { live = false; };
  }, [project.id, exports, revision]);
  const chosen = items.filter((_, i) => !excluded.has(i));
  const remove = async () => {
    setBusy(true);
    try {
      await api.setShortlist(project.id, chosen.flatMap((a) => a.assetId === null ? [] : [a.assetId]), false);
      refresh();
    } catch (e) {
      setError(errorText(e));
      setBusy(false);
    }
  };
  return (
    <section className="space-y-3">
      {error && <p role="alert" className="text-danger">{error}</p>}
      {busy && <p role="status">…</p>}
      {!busy && !error && !items.length && <p>{t(exports ? "sidebar.emptyHistory" : "sidebar.emptyShortlist")}</p>}
      {!!items.length && <>
        {exports && <GodotReferences key={project.path} project={project} />}
        <label className="flex items-center gap-2 text-fg">
          <input type="checkbox" checked={chosen.length === items.length}
            onChange={(e) => setExcluded(e.target.checked ? new Set() : new Set(items.map((_, i) => i)))} />
          {t("peek.selected", { count: chosen.length })} / {items.length}
        </label>
        <div className="max-h-[27vh] divide-y divide-line-soft overflow-auto rounded-lg border border-line px-3">
          {items.map((item, i) => (
            <label key={i} className="flex items-center gap-2 py-2">
              <input type="checkbox" checked={!excluded.has(i)} onChange={() => {
                const next = new Set(excluded);
                if (!next.delete(i)) next.add(i);
                setExcluded(next);
              }} />
              <span className="min-w-0 grow break-all">{item.path}</span>
              {item.missing && <span className="text-xs text-warn-fg">{t("sidebar.lostSource")}</span>}
            </label>
          ))}
        </div>
        <div className="flex flex-wrap gap-2">
          <Button disabled={busy || !chosen.length} onClick={() => review(chosen)}>{t("sidebar.credits")}</Button>
          {!exports && <>
            <Button variant="accent" disabled={busy || !chosen.length || chosen.some((i) => i.missing)}
              onClick={() => copy(chosen)}>{t("collectionsView.copyToFolder")}</Button>
            <Button disabled={busy || !chosen.length} onClick={() => void remove()}>{t("sidebar.removeShortlist")}</Button>
          </>}
        </div>
      </>}
    </section>
  );
}
