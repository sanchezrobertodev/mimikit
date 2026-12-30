import { ChevronDown } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { api } from "../api";
import { t } from "../lib/i18n";
import { useStore } from "../store";
import type { Asset } from "../types";
import { Button, IconButton } from "./ui";

// Match the native policy. Code is readable but a default association could run it.
export function hasDefault(a: Asset) {
  return (a.ext === "pdf" || a.kind !== "other") && !/^(pyw?|[mc]?js|jsx|tsx?|cs|lua|gd|rs|java|c|cpp|h|hpp)$/.test(a.ext);
}

export async function openAsset(a: Asset) {
  try {
    await api.openDefault(a.id);
  } catch (e) {
    useStore.getState().setError(t(String(e).startsWith("The source") ? "viewers.apps.changed" : "viewers.apps.unavailable"));
  }
}

export function PreviewActions({ asset, full = false }: { asset: Asset; full?: boolean }) {
  const [expanded, setExpanded] = useState(false);
  const [program, setProgram] = useState<string | null>();
  const anchor = useRef<HTMLDivElement>(null);
  const offline = useStore((s) => s.missing[asset.rootId]);
  const canDefault = hasDefault(asset);
  const configurable = /^[a-z0-9]{1,32}$/.test(asset.ext);
  const toggle = () => { setProgram(undefined); setExpanded(!expanded); };
  const close = () => {
    setExpanded(false);
    anchor.current?.querySelector<HTMLButtonElement>("button[aria-expanded]")?.focus();
  };

  // Read preferences on demand, never on each selection in a filmstrip.
  useEffect(() => {
    if (!expanded) return;
    let live = true;
    api.previewApp(asset.id, "get").then((p) => live && setProgram(p), () => live && setProgram(null));
    const away = (event: Event) => {
      if (!anchor.current?.contains(event.target as Node)) setExpanded(false);
    };
    document.addEventListener("pointerdown", away);
    document.addEventListener("focusin", away);
    return () => {
      live = false;
      document.removeEventListener("pointerdown", away);
      document.removeEventListener("focusin", away);
    };
  }, [expanded, asset.id]);

  const run = async (action: "choose" | "clear" | "open") => {
    try {
      const result = await api.previewApp(asset.id, action);
      setProgram(result);
      if (action !== "choose") close();
    } catch (e) {
      useStore.getState().setError(t(e === "changed" ? "viewers.apps.changed" : "viewers.apps.invalid"));
    }
  };
  if (!canDefault && !configurable) return null;
  return (
    <div ref={anchor} className="relative flex shrink-0 items-center gap-1" onKeyDown={(e) => {
      if (expanded && e.key === "Escape") {
        e.stopPropagation();
        close();
      }
    }}>
      {canDefault && (
        <Button variant={full ? "accent" : "invert"} onClick={() => void openAsset(asset)} disabled={offline}
          title={t(offline ? "viewers.apps.changed" : "viewers.apps.default")}>
          {t("peek.open")}
        </Button>
      )}
      {configurable && <>
        {canDefault ? (
          <IconButton label={t("viewers.apps.with")} aria-expanded={expanded} bordered onClick={toggle}>
            <ChevronDown className="size-4" />
          </IconButton>
        ) : (
          <Button aria-expanded={expanded} onClick={toggle}>
            {t("viewers.apps.with")} <ChevronDown aria-hidden className="size-4" />
          </Button>
        )}
        {expanded && (
          <div className={"absolute z-40 flex max-h-[60vh] w-[min(265px,80vw)] flex-col gap-2 overflow-auto rounded-xl border border-line bg-card p-3 text-xs shadow-xl " + (full ? "top-full right-0 mt-2" : "bottom-full left-0 mb-2")}
            role="group" aria-label={t("viewers.apps.with")}>
            <span className="font-medium text-fg">{t("viewers.apps.format", { ext: asset.ext })}</span>
            <span className="text-muted">{t("viewers.apps.trust")}</span>
            {program && <>
              <span className="font-mono break-all text-fg-2">{program}</span>
              <Button size="sm" variant="accent" disabled={offline} onClick={() => void run("open")}>{t("viewers.apps.with")}</Button>
              <Button size="sm" onClick={() => void run("clear")}>{t("viewers.apps.clear")}</Button>
            </>}
            <Button size="sm" disabled={program === undefined} onClick={() => void run("choose")}>{t("viewers.apps.choose")}</Button>
          </div>
        )}
      </>}
    </div>
  );
}
