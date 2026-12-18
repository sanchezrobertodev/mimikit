import type { Asset } from "../types";
import { folderKey } from "./folders.ts";
import { folderOf } from "./format.ts";

/** A trailing slash marks a folder rule, including "/" for the library root. */
export type TextureFilters = Record<string, boolean>;

export function textureFilter(rules: TextureFilters, asset: Pick<Asset, "rootId" | "relPath">, pixelated: boolean): boolean | undefined {
  const { rootId, relPath } = asset;
  const file = rules[folderKey(rootId, relPath)];
  if (file !== undefined) return file;
  let folder = folderOf(relPath);
  for (;;) {
    const rule = rules[folderKey(rootId, folder + "/")];
    if (rule !== undefined) return rule;
    if (!folder) break;
    folder = folderOf(folder);
  }
  // With no override, models keep their authored sampler and small images keep their automatic sharp scaling.
  return pixelated || undefined;
}
