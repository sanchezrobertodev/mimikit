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
