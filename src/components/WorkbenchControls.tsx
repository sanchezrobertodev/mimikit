import { useEffect, useRef, useState } from "react";
import { api } from "../api";
import { t } from "../lib/i18n";
import type { Asset } from "../types";
import { Button } from "./ui";

type Props = {
  asset: Asset;
  revision: string;
  cached: string | null;
  enabled: boolean;
  showing: boolean;
  show: (path: string | null) => void;
};

export function WorkbenchControls({ asset, revision, cached, enabled, showing, show }: Props) {
  const [agree, trust] = useState(false);
  const [path, save] = useState(cached);
  const [busy, setBusy] = useState(false);
  const [message, error] = useState("");
  const request = useRef("");
  const cancel = () => {
    if (!request.current) return;
    void api.cancelBlendPreview(request.current).catch(() => {});
    request.current = "";
  };
  useEffect(() => () => cancel(), []);
  const generate = async () => {
    if (!enabled || !agree || busy) return;
    const id = crypto.randomUUID();
    request.current = id;
    error("");
    setBusy(true);
    trust(false);
    try {
      const next = await api.generateBlendPreview(asset.id, id, revision, agree);
      if (request.current === id) {
        save(next);
        show(next);
      }
    } catch (e) {
      if (request.current !== id || e === "cancelled") return;
      if (e === "changed") error(t("viewers.apps.changed"));
      else if (e === "invalid-app") error(t("viewers.apps.invalid"));
      else if (e === "empty" || e === "large" || e === "unsupported" || e === "timeout" || e === "busy") error(t(`viewers.workbench.${e}`));
      else error(t("viewers.workbench.failed"));
    } finally {
      if (request.current === id) {
        request.current = "";
        setBusy(false);
      }
    }
  };

  return (
    <div className="flex shrink-0 flex-col items-start gap-2" onDoubleClick={(event) => event.stopPropagation()}>
      {path && (
        <Button size="sm" onClick={() => show(showing ? null : path)}>
          {t(showing ? "viewers.blender.back" : "viewers.workbench.cached")}
        </Button>
      )}
      {enabled && !path && (
        <details className="w-full rounded-lg border border-line p-2 text-muted">
          <summary className="cursor-pointer font-medium text-fg">{t("viewers.workbench.create")}</summary>
          <p className="my-2 leading-relaxed">{t("viewers.workbench.explain")}</p>
          {!busy && (
            <label className="mb-2 flex items-center gap-2 break-all">
              <input type="checkbox" checked={agree} onChange={(e) => trust(e.target.checked)} />
              {t("viewers.workbench.trust", { name: asset.name })}
            </label>
          )}
          {busy ? (
            <Button size="sm" onClick={() => { cancel(); setBusy(false); }}>{t("viewers.workbench.cancel")}</Button>
          ) : (
            <Button size="sm" disabled={!agree} variant="accent" onClick={() => void generate()}>{t("viewers.workbench.generate")}</Button>
          )}
          {message && <p className="mt-2" role="status">{message}</p>}
        </details>
      )}
    </div>
  );
}
