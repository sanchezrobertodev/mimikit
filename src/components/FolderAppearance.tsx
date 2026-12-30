import { useState } from "react";
import clsx from "clsx";
import {
  AudioLines, Box, Castle, Check, CircleSlash, CodeXml, Flame, Flag, Flower2, Folder, FolderOpen, Gamepad2, Gem,
  Image, Mountain, PanelTop, PersonStanding, Pipette, RotateCcw, Snowflake, Sprout, Star, Sun, TreePine, Trees, Waves,
} from "lucide-react";
import { Button, Modal } from "./ui";
import { folderColors, type FolderAppearance } from "../lib/folderState";
import { t } from "../lib/i18n";
import { num } from "../lib/fmt";
import { useStore } from "../store";
import type { FolderNode } from "../lib/folders";

const icons = {
  folder: Folder, trees: Trees, pine: TreePine, mountain: Mountain, sprout: Sprout, flower: Flower2, water: Waves,
  snow: Snowflake, sun: Sun, fire: Flame, castle: Castle, cube: Box, gem: Gem, panel: PanelTop,
  image: Image, audio: AudioLines, game: Gamepad2, person: PersonStanding, code: CodeXml, star: Star, flag: Flag,
};
const swatches = ["#ff8576", "#ffb153", "#f4d266", "#70df97", "#58d5d5", "#78baff", "#b99bff"];
const defaults = { icon: null, iconColor: null, tint: null };
export const folderBackground = () => getComputedStyle(document.documentElement).getPropertyValue("--bg").trim();

export function folderIcon(icon: string | null | undefined, active = false) {
  return icon && Object.hasOwn(icons, icon) ? icons[icon as keyof typeof icons] : active ? FolderOpen : Folder;
}

function Colors({ label, value, onChange }: { label: string; value: string | null; onChange: (color: string | null) => void }) {
  const custom = value && !swatches.includes(value);
  return (
    <fieldset>
      <legend className="mb-2 flex w-full items-center justify-between gap-1 font-medium">
        {label}<span className="font-mono text-[11px] text-muted">{value?.toUpperCase()}</span>
      </legend>
      <div className="flex flex-wrap items-center justify-between gap-2">
        {[null, ...swatches].map((color) => (
          <button type="button" key={color ?? "default"} title={color ?? t("folderUI.clear")}
            aria-label={color ?? t("folderUI.clear")} aria-pressed={color === value}
            style={{ backgroundColor: color ?? undefined }} onClick={() => onChange(color)}
            className="grid size-6 place-items-center rounded-full border border-line-x aria-pressed:ring-2 aria-pressed:ring-fg aria-pressed:ring-offset-2 aria-pressed:ring-offset-panel">
            {!color ? <CircleSlash className="size-3.5" /> : value === color && <Check className="size-4 text-black" />}
          </button>
        ))}
        <label title={t("folderUI.custom")}
          className={clsx("relative grid size-6 cursor-pointer place-items-center rounded-full border border-line-x focus-within:outline-2 focus-within:outline-accent", custom && "ring-2 ring-fg ring-offset-2 ring-offset-panel")}
          style={{ background: custom ? value : "conic-gradient(#ff8576, #f4d266, #70df97, #78baff, #b99bff, #ff8576)" }}>
          <Pipette className="size-3.5 text-white drop-shadow" aria-hidden />
          <input type="color" aria-label={label + " · " + t("folderUI.custom")} value={value ?? "#70df97"}
            onChange={(e) => onChange(e.currentTarget.value)}
            className="absolute inset-0 size-full cursor-pointer opacity-0" />
        </label>
      </div>
    </fieldset>
  );
}

export function AppearanceDialog({ node, initial, close }: { node: FolderNode; initial?: FolderAppearance; close: () => void }) {
  const [value, set] = useState<FolderAppearance>(() => initial
    ? { icon: initial.icon, tint: initial.tint, iconColor: initial.iconColor } : defaults);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const Icon = folderIcon(value.icon);
  const colors = folderColors(value, folderBackground());
  const save = async () => {
    setSaving(true);
    try {
      await useStore.getState().editFolder(node, { type: "customize", ...value });
      close();
    } catch {
      setSaving(false);
      setFailed(true);
    }
  };
  return (
    <Modal title={t("folderUI.title")} onClose={() => { if (!saving) close(); }}
      footer={<>
        <Button variant="ghost" className="mr-auto" disabled={saving} onClick={() => set(defaults)}>
          <RotateCcw className="size-3.5" aria-hidden />{t("folderUI.reset")}
        </Button>
        <Button variant="ghost" disabled={saving} onClick={close}>{t("sidebar.cancel")}</Button>
        <Button variant="accent" disabled={saving} onClick={() => void save()}>{t("folderUI.save")}</Button>
      </>}>
      <div className="space-y-5">
        <div className="rounded-xl border border-line-strong bg-bg p-1.5">
          <div style={{ backgroundColor: colors.backgroundColor }} className="flex h-9 items-center gap-2 rounded-lg px-2">
            <Icon className="size-4 shrink-0" style={{ color: colors.iconColor }} aria-hidden />
            <bdi className="min-w-0 flex-1 truncate">{node.name}</bdi>
            <span className="font-mono text-[11px] text-muted">{num(node.count)}</span>
          </div>
        </div>
        <Colors label={t("folderUI.row")} value={value.tint} onChange={(tint) => set({ ...value, tint })} />
        <fieldset>
          <legend className="mb-2 font-medium">{t("folderUI.icon")}</legend>
          <div className="grid grid-cols-7 gap-1.5">
            {(Object.keys(icons) as (keyof typeof icons)[]).map((key) => {
              const Symbol = icons[key];
              const label = t(`folderUI.${key}`);
              const selected = (value.icon ?? "folder") === key;
              return <button key={key} type="button" title={label} aria-label={label} aria-pressed={selected}
                className="grid h-8 place-items-center rounded-lg border border-line-strong bg-hover hover:bg-active aria-pressed:border-accent aria-pressed:bg-active aria-pressed:text-accent"
                onClick={() => set({ ...value, icon: key === "folder" ? null : key })}>
                <Symbol className="size-4" aria-hidden />
              </button>;
            })}
          </div>
        </fieldset>
        <Colors label={t("folderUI.iconColor")} value={value.iconColor} onChange={(iconColor) => set({ ...value, iconColor })} />
        {failed && <p role="alert" className="text-warn-fg">{t("folderUI.unavailableHint")}</p>}
      </div>
    </Modal>
  );
}
