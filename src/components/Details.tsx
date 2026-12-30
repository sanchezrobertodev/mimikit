import { ArrowLeft, ArrowRight, Settings2 } from "lucide-react";
import { useState } from "react";
import type { Asset } from "../types";
import { moveField, readColumns, type Field, type ColumnPrefs } from "../lib/detailColumns";
import { ago, bytes, duration } from "../lib/fmt";
import { t } from "../lib/i18n";
import { folderOf } from "../lib/format";
import { Button, IconButton, KindPill, Modal } from "./ui";

const KEY = "mimikit.details.v1";
export function useDetails() {
  const [settings, set] = useState(() => {
    try { return readColumns(JSON.parse(localStorage.getItem(KEY) ?? "null")); }
    catch { return readColumns(); }
  });
  const update = (next: ColumnPrefs) => {
    set(next);
    try { localStorage.setItem(KEY, JSON.stringify(next)); }
    catch { /* Session only when storage is unavailable. */ }
  };
  return { settings, update };
}

export const fieldLabel = (key: Field) => key === "tags" || key === "format" || key === "rating" || key === "added"
  ? t(`browsing.${key}`) : t(`assetBrowser.columns.${key}`);

export function DetailColumns({ settings, update }: ReturnType<typeof useDetails>) {
  const [open, setOpen] = useState(false);
  const { order, hidden, widths } = settings;
  return <>
    <IconButton label={t("browsing.fields")} onClick={() => setOpen(true)}><Settings2 className="size-4" /></IconButton>
    {open && <Modal title={t("browsing.fields")} onClose={() => setOpen(false)}
      footer={<Button onClick={() => update(readColumns())}>{t("browsing.reset")}</Button>}>
      {order.map((key, i) => {
        const name = fieldLabel(key);
        const off = hidden.includes(key);
        return <div key={key} className="flex flex-wrap items-center gap-2 border-b border-line-soft py-2">
          <label className="mr-auto flex min-w-24 items-center gap-2"><input type="checkbox" checked={!off}
            onChange={() => update({ ...settings, hidden: off ? hidden.filter((k) => k !== key) : [...hidden, key] })} />{name}</label>
          <input type="range" min={72} max={480} step={2} disabled={off} className="w-20" value={widths[key]}
            aria-label={t("browsing.width", { name })} aria-valuetext={widths[key] + " px"}
            onChange={(e) => update({ ...settings, widths: { ...widths, [key]: Number(e.target.value) } })} />
          <span className="w-14 font-mono text-xs text-muted">{widths[key]} px</span>
          <IconButton label={t("browsing.earlier", { name })} disabled={!i} onClick={() => update({ ...settings, order: moveField(order, key, -1) })}>
            <ArrowLeft className="size-4" />
          </IconButton>
          <IconButton label={t("browsing.later", { name })} disabled={i === order.length - 1} onClick={() => update({ ...settings, order: moveField(order, key, 1) })}>
            <ArrowRight className="size-4" />
          </IconButton>
        </div>;
      })}
    </Modal>}
  </>;
}

export function FieldValue({ field, asset: a }: { field: Field; asset: Asset & { firstIndexed?: number | null } }) {
  if (field === "type") return <span className="overflow-hidden">{a.ext === "zip" ? <span className="rounded-md bg-accent px-2 py-0.5 text-xs font-semibold text-accent-fg">ZIP</span> : <KindPill kind={a.kind} />}</span>;
  let value: string;
  switch (field) {
    case "dims": value = a.width && a.height ? `${a.width}×${a.height}` : a.durationMs != null ? duration(a.durationMs) : "—"; break;
    case "size": value = bytes(a.size); break;
    case "folder": value = folderOf(a.relPath) || "/"; break;
    case "modified": value = ago(a.mtime); break;
    case "rating": value = a.rating ? a.rating + " / 5 ★" : "—"; break;
    case "format": value = a.ext ? "." + a.ext : "—"; break;
    case "tags": value = a.tags.map((tag) => "#" + tag).join(" ") || "—"; break;
    case "added": value = a.firstIndexed ? ago(a.firstIndexed) : "—"; break;
  }
  return <span className={"truncate pr-1 " + (field === "size" ? "font-mono text-xs" : "text-muted")} title={value}>{value}</span>;
}
