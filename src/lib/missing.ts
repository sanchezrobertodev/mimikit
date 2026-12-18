import type { MissingAsset } from "../api";
import type { FolderFilter, Root } from "../types";
import { folderOf } from "./format.ts";

/** Scope by root ID and whole path components. Text search only narrows this set, never defines a subtree. */
export function missingIn(files: MissingAsset[], folder: FolderFilter | null, recursive: boolean, query: string) {
  const needle = query.trim().replaceAll("\\", "/").toLowerCase();
  return files.filter((file) => {
    if (folder) {
      if (file.rootId !== folder.rootId) return false;
      if (recursive) {
        if (folder.path && !file.relPath.startsWith(folder.path + "/")) return false;
      } else if (folderOf(file.relPath) !== folder.path) return false;
    }
    return !needle || file.path.replaceAll("\\", "/").toLowerCase().includes(needle);
  });
}

export function originalFolder(roots: Root[], folder: FolderFilter) {
  const root = roots.find((r) => r.id === folder.rootId)?.path ?? "";
  if (!folder.path) return root;
  const slash = root.includes("\\") ? "\\" : "/";
  return root.replace(/[\\/]+$/, "") + slash + folder.path.replaceAll("/", slash);
}
