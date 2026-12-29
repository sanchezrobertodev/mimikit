import type { Asset, FolderFilter, Root } from "../types";
import { baseName, folderOf, rootLabel } from "./format.ts";
import { locale } from "./i18n.ts";
import type { FolderState } from "./folderState";

/** A folder in the library, with totals that include everything below it. */
export interface FolderNode {
  /** `${rootId}:${path}`. */
  key: string;
  rootId: number;
  /** "/"-separated path inside the root; "" for the root itself. */
  path: string;
  name: string;
  count: number;
  direct: number;
  bytes: number;
  children: FolderNode[];
}

export const folderKey = (rootId: number, path: string) => `${rootId}:${path}`;

/** Include empty roots. Only indexed files contribute subfolders. */
export function buildTree(assets: Asset[], roots: Root[]): FolderNode[] {
  const collator = new Intl.Collator(locale(), { numeric: true, sensitivity: "base" });
  const nodes = new Map<string, FolderNode>();
  const node = (rootId: number, path: string, name: string) => {
    const key = folderKey(rootId, path);
    let n = nodes.get(key);
    if (!n) {
      n = { key, rootId, path, name, count: 0, direct: 0, bytes: 0, children: [] };
      nodes.set(key, n);
      if (path) {
        const parent = folderOf(path);
        node(rootId, parent, parent ? baseName(parent) : "").children.push(n);
      }
    }
    return n;
  };
  const tops = roots.map((r) => node(r.id, "", rootLabel(roots, r.id)));
  for (const a of assets) {
    const parent = folderOf(a.relPath);
    let path = parent;
    // Count the file in its folder and every folder above it.
    for (;;) {
      const n = node(a.rootId, path, baseName(path));
      n.count++;
      if (path === parent) n.direct++;
      n.bytes += a.size;
      if (!path) break;
      path = folderOf(path);
    }
  }
  const sort = (n: FolderNode) => {
    n.children.sort((a, b) => collator.compare(a.name, b.name));
    n.children.forEach(sort);
  };
  tops.forEach(sort);
  return tops;
}

/** The chain from the root down to `f`, for breadcrumbs. */
export function pathTo(tree: FolderNode[], f: FolderFilter): FolderNode[] {
  const out: FolderNode[] = [];
  let n = tree.find((r) => r.rootId === f.rootId);
  if (!n) return out;
  out.push(n);
  if (!f.path) return out;
  for (const seg of f.path.split("/")) {
    n = n.children.find((c) => c.name === seg);
    if (!n) break;
    out.push(n);
  }
  return out;
}

/** Keys of `f` and every folder above it, so the tree can expand down to it. */
export function ancestorKeys(f: FolderFilter): string[] {
  const keys = [folderKey(f.rootId, "")];
  let acc = "";
  for (const seg of f.path ? f.path.split("/") : []) {
    acc = acc ? `${acc}/${seg}` : seg;
    keys.push(folderKey(f.rootId, acc));
  }
  return keys;
}

export function parentOf(f: FolderFilter): FolderFilter {
  return { rootId: f.rootId, path: folderOf(f.path) };
}

// An empty directory disappears from the asset snapshot as soon as its last
// file leaves. Keep verified saved folders addressable without changing any
// counts. Copy only affected ancestors so the asset-only cache stays intact.
export function includeSavedFolders(tree: FolderNode[], state: FolderState): FolderNode[] {
  let result = tree;
  const collator = new Intl.Collator(locale(), { numeric: true, sensitivity: "base" });
  const copies = new Map<FolderNode, FolderNode>();
  const writable = (node: FolderNode) => {
    if (!copies.has(node)) {
      const copy = { ...node, children: node.children.slice() };
      copies.set(node, copy);
      copies.set(copy, copy);
    }
    return copies.get(node)!;
  };
  for (const folder of state.folders) {
    if (!folder.path || folder.status !== "online") continue;
    const chain = pathTo(result, folder);
    const closest = chain.at(-1);
    if (!closest || closest.path === folder.path) continue;
    if (result === tree) result = tree.slice();
    let parent = writable(chain[0]);
    result[result.indexOf(chain[0])] = parent;
    for (const child of chain.slice(1)) {
      const copy = writable(child);
      parent.children[parent.children.indexOf(child)] = copy;
      parent = copy;
    }
    for (const name of folder.path.split("/").slice(chain.length - 1)) {
      const path = parent.path ? parent.path + "/" + name : name;
      const node: FolderNode = {
        rootId: folder.rootId, path, key: folderKey(folder.rootId, path), name, count: 0, direct: 0, bytes: 0, children: [],
      };
      parent.children.push(node);
      parent.children.sort((a, b) => collator.compare(a.name, b.name));
      parent = node;
    }
  }
  return result;
}

let cache: { assets: WeakRef<Asset[]>; roots: Root[]; language: string; tree: FolderNode[]; saved: WeakMap<FolderState, FolderNode[]> } | null = null;

/** The tree for the current library, rebuilt only when assets or roots change (the sidebar and header share it). */
export function treeFor(assets: Asset[], roots: Root[], state?: FolderState | null): FolderNode[] {
  if (!cache || cache.assets.deref() !== assets || cache.roots !== roots || cache.language !== locale())
    cache = { assets: new WeakRef(assets), roots, language: locale(), tree: buildTree(assets, roots), saved: new WeakMap() };
  if (!state?.folders.length) return cache.tree;
  if (!cache.saved.has(state)) cache.saved.set(state, includeSavedFolders(cache.tree, state));
  return cache.saved.get(state)!;
}
