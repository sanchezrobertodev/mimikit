import type { FolderNode } from "./folders";

export interface FolderRow {
  node: FolderNode;
  depth: number;
  parent: number;
}

/** Preorder rows retain a pointer to each parent. Scrolling follows only the
 * first visible item's chain instead of searching the tree again. */
export function folderRows(tree: FolderNode[], expanded: ReadonlySet<string> | "all", query: string) {
  const rows: FolderRow[] = [];
  const needle = query.trim().toLocaleLowerCase();
  const visit = (node: FolderNode, depth: number, parent: number) => {
    const index = rows.push({ node, depth, parent }) - 1;
    if (needle || expanded === "all" || expanded.has(node.key)) {
      for (const child of node.children) visit(child, depth + 1, index);
    }
    if (needle && rows.length === index + 1 && !node.name.toLocaleLowerCase().includes(needle)) rows.pop();
  };
  for (const root of tree) visit(root, 0, -1);
  return rows;
}

export const ROW = 31;

export function visibleFolders(rows: FolderRow[], scrollTop: number, height: number) {
  const start = Math.max(0, Math.min(rows.length - 1, Math.floor(scrollTop / ROW)));
  const ancestors: number[] = [];
  for (let parent = rows[start]?.parent; parent >= 0; parent = rows[parent].parent) ancestors.unshift(parent);
  // Always leave at least three rows available for children. The overflow
  // button takes one slot and exposes every collapsed part of the path.
  const capacity = Math.max(1, Math.min(4, Math.floor(height / ROW) - 3));
  const split = ancestors.length > capacity ? ancestors.length - capacity + 1 : 0;
  return {
    start: Math.max(0, start - 4),
    end: Math.min(rows.length, start + Math.ceil(height / ROW) + 4),
    hidden: ancestors.slice(0, split),
    parents: ancestors.slice(split),
  };
}

export const clampSidebar = (width: number, limit = 440) => Math.max(220, Math.min(limit, Math.round(width) || 220));
const storageKey = "mimikit.sidebar.width";
export function readWidth() {
  try { return clampSidebar(Number(localStorage.getItem(storageKey) ?? 264)); }
  catch { return 264; }
}

export function rememberWidth(width: number) {
  try { localStorage.setItem(storageKey, String(clampSidebar(width))); }
  catch { /* Keep the current width when storage is unavailable. */ }
}
