import type { FolderFilter } from "../types";

export interface FolderAppearance {
  icon: string | null;
  iconColor: string | null;
  tint: string | null;
}

export interface FolderPreference extends FolderFilter, FolderAppearance {
  id: string;
  /** Higher numbers come first. Pins are shortcuts and never affect asset totals. */
  pinned: number | null;
  status: "online" | "offline" | "missing" | "changed";
}

export interface FolderState {
  libraryId: string;
  folders: FolderPreference[];
}

export type FolderEdit =
  | { type: "remember" | "pin" }
  | { type: "unpin"; id: string }
  | ({ type: "customize" } & FolderAppearance);

export const isSameFolder = (a: FolderFilter, b: FolderFilter) => a.rootId === b.rootId && a.path === b.path;

export function mergePreference(state: FolderState, updated: FolderPreference, edit: FolderEdit): FolderState {
  const index = state.folders.findIndex((f) => f.id === updated.id || isSameFolder(f, updated));
  const folders = state.folders.slice();
  if (index === -1) folders.push(updated);
  else folders[index] = edit.type === "unpin" ? { ...folders[index], pinned: null } : updated;
  return { ...state, folders };
}

export function orderedPins(state: FolderState | null): FolderPreference[] {
  return (state?.folders ?? []).filter((f) => f.pinned != null).sort((a, b) => b.pinned! - a.pinned!);
}

const rgb = (s: string) => [1, 3, 5].map((i) => parseInt(s.slice(i, i+2), 16));
const hex = (channels: number[]) => "#" + channels.map((v) => Math.round(v).toString(16).padStart(2, "0")).join("");
const blend = (from: number[], to: number[], amount: number) => from.map((v, i) => Math.round(v + (to[i] - v) * amount));
const luminance = (channels: number[]) => channels.reduce((sum, v, i) => {
  const c = v / 255;
  return sum + [0.2126, 0.7152, 0.0722][i] * (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
}, 0);
const color = (s: string | null | undefined): s is string => !!s && /^#[0-9a-f]{6}$/i.test(s);

/** Keep the requested hue, but shift its brightness until the icon contrasts with the row. */
export function folderColors(appearance: FolderAppearance | undefined, background: string) {
  if (!appearance) return {};
  // The production CSS optimizer shortens theme backgrounds such as #000000 to #000.
  if (/^#[0-9a-f]{3}$/i.test(background)) background = background.replace(/[0-9a-f]/gi, "$&$&");
  if (!color(background)) return {};
  const base = rgb(background);
  const row = color(appearance.tint) ? blend(base, rgb(appearance.tint), 0.15) : base;
  const backgroundColor = row === base ? undefined : hex(row);
  if (!color(appearance.iconColor)) return { backgroundColor };
  const icon = rgb(appearance.iconColor);
  const level = luminance(row) + .05;
  const target = level > .23 ? [0, 0, 0] : [255, 255, 255];
  for (let i = 0; i <= 10; i++) {
    const adjusted = blend(icon, target, i / 10);
    const ratio = (luminance(adjusted) + .05) / level;
    if (ratio >= 3 || ratio <= 1/3) return { backgroundColor, iconColor: hex(adjusted) };
  }
  return { backgroundColor };
}
