import type { useStore } from "../store";
import type { Asset } from "../types";
import { noFilters } from "./filter.ts";
import { folderOf } from "./format.ts";

type Browser = Pick<ReturnType<typeof useStore.getState>,
  "activeId" | "assets" | "full" | "go" | "setFilters" | "select" | "setPeek" | "setFull">;

/** A selection only opens a preview when it's visible in the current result set. */
export function openPreviewReference(browser: Browser, sourceId: number, target: Asset) {
  if (browser.activeId !== sourceId) return;
  const current = browser.assets.find((a) => a.id === target.id);
  if (!current || current.path !== target.path ||
      (current.cacheStamp ?? current.mtime) !== (target.cacheStamp ?? target.mtime)) throw Error("changed");

  const folder = { rootId: target.rootId, path: folderOf(target.relPath) };
  const full = browser.full;
  browser.go("library", { folder, kinds: [], query: "" });
  browser.setFilters(noFilters);
  browser.select(target.id);
  if (full) browser.setFull(true, target.id);
  else browser.setPeek(true);
}
