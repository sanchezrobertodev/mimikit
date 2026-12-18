import { folderKey } from "../lib/folders";
import { t } from "../lib/i18n";
import { textureFilter } from "../lib/textureFilter";
import { useStore } from "../store";
import type { Asset } from "../types";

export function useTextureFilter(asset: Asset) {
  return useStore((s) => asset.kind === "image" || asset.kind === "model"
    ? textureFilter(s.textureFilters, asset, s.pixelated)
    : s.pixelated || undefined);
}

export function TextureFilter({ rootId, path, folder = false }: { rootId: number; path: string; folder?: boolean }) {
  const target = folder ? path + "/" : path;
  const rule = useStore((s) => s.textureFilters[folderKey(rootId, target)]);
  const setRule = useStore((s) => s.setTextureFilter);
  return (
    <label className="flex flex-wrap items-center gap-2 text-xs text-muted">
      {t(folder ? "settings.textureFilter.folder" : "settings.textureFilter.file")}
      <select
        className="h-[30px] min-w-0 rounded-lg border border-line-strong bg-field px-1.5 text-fg"
        value={rule === undefined ? "inherit" : rule ? "nearest" : "linear"}
        onChange={(e) => void setRule(rootId, target, e.target.value === "inherit" ? null : e.target.value === "nearest")}
      >
        <option value="inherit">{t("settings.textureFilter.inherit")}</option>
        <option value="nearest">{t("settings.textureFilter.nearest")}</option>
        <option value="linear">{t("settings.textureFilter.linear")}</option>
      </select>
    </label>
  );
}
