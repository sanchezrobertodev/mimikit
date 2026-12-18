import clsx from "clsx";
import { api } from "../api";
import { bytes } from "../lib/fmt";
import { t } from "../lib/i18n";
import { useStore } from "../store";
import type { Asset } from "../types";
import { BackgroundPicker } from "./BackgroundPicker";
import { PreviewBoundary, revealAsset } from "./Peek";
import { Button, KindPill, Modal } from "./ui";
import { Viewer } from "./Viewers";

/** Listen before draining the cold-start queue. Keep consecutive launches in order, even during a scan. */
export async function startExplorer() {
  let pending = Promise.resolve();
  const wake = () => {
    pending = pending.then(async () => {
      for (;;) {
        const action = await api.nextExplorerAction();
        if (!action) return;
        const s = useStore.getState();
        if (action.type === "error") s.setError(action.message);
        if (action.type === "folder" && s.explorerMenus.folders) await s.importFolder(action.path);
        if (action.type === "preview" && s.explorerMenus.previews) useStore.setState({ explorerPreview: action.asset });
      }
    }).catch(useStore.getState().setError);
  };
  const off = await api.onExplorerRequest(wake);
  wake();
  return off;
}

/** Keep the user's view, search, selection and library intact behind the temporary viewer. */
export function ExplorerPreview({ asset }: { asset: Asset }) {
  return (
    <Modal
      stage
      title={t("fullView.label", { name: asset.name })}
      onClose={() => useStore.setState({ explorerPreview: null })}
      footer={
        <div className="flex min-w-0 flex-1 items-center gap-3">
          <KindPill kind={asset.kind} />
          <span className="shrink-0 text-xs text-muted">{bytes(asset.size)}</span>
          <span dir="rtl" title={asset.path} className="min-w-0 flex-1 truncate text-left text-xs text-muted select-text">
            <bdi>{asset.path}</bdi>
          </span>
          {(asset.kind === "image" || asset.kind === "model") && <BackgroundPicker kind={asset.kind} />}
          <Button onClick={() => void revealAsset(asset)}>{t("fullView.showInFolder")}</Button>
        </div>
      }
    >
      <div className={clsx(
        "flex min-h-0 flex-1 items-center justify-center overflow-hidden",
        asset.kind !== "model" && "px-6 py-4",
        asset.kind === "image" ? "image-backdrop" : "bg-sunken",
      )}>
        <PreviewBoundary asset={asset}>
          <Viewer asset={asset} full />
        </PreviewBoundary>
      </div>
    </Modal>
  );
}
