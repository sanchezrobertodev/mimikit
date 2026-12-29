import { lazy, Suspense, useEffect, useMemo, useRef, useState } from "react";
import { convertFileSrc } from "@tauri-apps/api/core";
import { api, errorText } from "../api";
import { t } from "../lib/i18n";
import { openPreviewReference } from "../lib/previewNavigation";
import { previewImport } from "../lib/previewRecovery";
import { useStore } from "../store";
import type { Asset } from "../types";
import { Note, usePreviewFailure } from "./Viewers";
import { PreviewBoundary } from "./Peek";
import { Button } from "./ui";
import { WorkbenchControls } from "./WorkbenchControls";

const ModelView = lazy(() => previewImport(import("./ModelView")));

type Details = Awaited<ReturnType<typeof api.blendInfo>>;
const isBlender = (s: string | null) => !!s && /[/\\]blender(?:\.app|\.exe)?$/i.test(s);
const stamp = (a: Asset) => a.cacheStamp ?? a.mtime;

export default function BlendView({ asset, full }: { asset: Asset; full: boolean }) {
  const [details, setDetails] = useState<Details>();
  const [image, setImage] = useState<string | null>();
  const [generated, setGenerated] = useState<string | null>(null);
  const [dimensions, setDimensions] = useState("");
  const [linked, link] = useState<Asset>();
  const [handler, setHandler] = useState(false);
  const [changed, setChanged] = useState(false);
  const latest = useRef(0);
  const fail = usePreviewFailure();
  const assets = useStore((s) => s.assets);
  const chosen = useMemo(() => linked && assets.find((a) => a.id === linked.id), [assets, linked]);
  const stale = !!linked && (!chosen || stamp(chosen) !== stamp(linked) || chosen.path !== linked.path);

  useEffect(() => {
    let live = true;
    api.previewApp(asset.id, "get").then((p) => live && setHandler(isBlender(p)), () => {});
    api.blendInfo(asset.id).then((value) => {
      if (!live) return;
      setDetails(value);
      api.preview(asset.id).then(
        (path) => live && setImage(convertFileSrc(path)),
        (e) => {
          if (!live) return;
          if (String(e).includes("no saved preview")) setImage(null);
          else fail(errorText(e));
        },
      );
    }, (e) => live && fail(errorText(e)));
    return () => {
      live = false;
      latest.current++;
    };
  }, [asset.id, fail]);

  const open = async () => {
    try {
      // Choosing an application never launches it. A second click opens Blender.
      if (!handler) {
        const program = await api.previewApp(asset.id, "choose-blender");
        if (!program) return;
        if (!isBlender(program)) throw Error("invalid-app");
        setHandler(true);
      } else {
        await api.previewApp(asset.id, "blender");
      }
    } catch {
      setHandler(false);
      useStore.getState().setError(t("viewers.apps.invalid"));
    }
  };
  const inspect = async (item: Asset) => {
    const request = ++latest.current;
    setChanged(false);
    try {
      const current = await api.blendCompanion(asset.id, item.id);
      if (request !== latest.current) return;
      if (current.path !== item.path || stamp(current) !== stamp(item)) throw Error("changed");
      if (current.ext === "glb") link(current);
      else openPreviewReference(useStore.getState(), asset.id, current);
    } catch {
      if (request === latest.current) setChanged(true);
    }
  };
  if (!details || image === undefined) return <Note busy>{t("viewers.image.decoding")}</Note>;
  const exports = details.related.filter((a) => a.ext === "glb");
  const others = details.related.filter((a) => a.ext !== "glb");
  return (
    <section className="flex h-full min-h-0 w-full max-w-[1000px] flex-col gap-2 overflow-auto text-xs">
      <div className="flex flex-wrap items-center justify-between gap-1">
        <span className="font-medium text-fg">Blender {details.version}</span>
        <Button size="sm" onClick={() => void open()}>{t(handler ? "viewers.blender.open" : "viewers.blender.choose")}</Button>
      </div>
      {linked ? <>
        <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" onClick={() => { latest.current++; link(undefined); }}>{t("viewers.blender.back")}</Button>
          <span className="min-w-0 break-all text-fg">{t("viewers.blender.linked", { name: linked.relPath })}</span>
        </div>
        <div className="min-h-[145px] flex-1">
          {stale ? <Note>{t("viewers.apps.changed")}</Note> : (
            <PreviewBoundary key={linked.id} asset={linked}>
              <Suspense fallback={<Note busy>{t("viewers.loadingModel")}</Note>}>
                <ModelView key={linked.id} asset={linked} full={full} />
              </Suspense>
            </PreviewBoundary>
          )}
        </div>
      </> : (
        <figure className="flex min-h-[96px] flex-1 flex-col items-center justify-center gap-2 rounded-xl bg-card p-2">
          {generated || image ? <>
            <img src={generated ? convertFileSrc(generated) : image!} alt={asset.name} draggable={false}
              onError={() => generated ? setGenerated(null) : fail(t("viewers.image.cantDisplay"))}
              className={generated ? "min-h-0 max-w-full flex-1 object-contain" : "min-h-0 w-64 max-w-full flex-1 object-contain"}
              onLoad={(e) => setDimensions(e.currentTarget.naturalWidth + " × " + e.currentTarget.naturalHeight)} />
            <figcaption className="text-center text-muted">{t(generated ? "viewers.workbench.cached" : "viewers.blendPreview")} · {dimensions}</figcaption>
          </> : (
            <figcaption className="max-w-sm text-center text-muted">{t("viewers.blendNoPreview")} {t("viewers.blender.save")}</figcaption>
          )}
        </figure>
      )}
      {changed && <p role="status" className="text-muted">{t("viewers.apps.changed")}</p>}
      {!linked && details.workbench && <WorkbenchControls asset={asset} revision={details.workbench.revision}
        cached={details.workbench.cached} enabled={handler} showing={!!generated} show={(path) => {
          setGenerated(path);
          if (path && details.workbench) setDetails({ ...details, workbench: { ...details.workbench, cached: path } });
        }} />}
      {!linked && handler && !details.workbench && <p className="text-muted">{t("viewers.workbench.unavailable")}</p>}
      {!!details.related.length && (
        <div className="max-h-44 shrink-0 overflow-auto">
          <p className="mb-1 text-muted">{t("viewers.blender.related")}</p>
          {[...exports, ...others].map((a) => (
            <button type="button" key={a.id} className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left hover:bg-active"
              title={a.relPath} onClick={() => void inspect(a)}>
              <span className="shrink-0 font-mono text-muted">{a.ext === "glb" ? "3D" : a.ext}</span>
              <span className="min-w-0 flex-1 truncate text-fg">{a.relPath}</span>
              {a.ext === "glb" && a.mtime < asset.mtime && <span className="text-muted">{t("viewers.blender.older")}</span>}
            </button>
          ))}
        </div>
      )}
    </section>
  );
}
