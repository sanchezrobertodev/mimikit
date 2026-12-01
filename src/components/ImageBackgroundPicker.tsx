import clsx from "clsx";
import { Check } from "lucide-react";
import { t } from "../lib/i18n";
import { IMAGE_BACKGROUNDS } from "../lib/prefs";
import { useStore } from "../store";

export function ImageBackgroundPicker() {
  const background = useStore((s) => s.imageBackground);
  const setBackground = useStore((s) => s.setImageBackground);
  const label = t("viewers.background.label");
  return (
    <div role="group" aria-label={label} className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
      <span className="text-xs text-muted">{label}</span>
      <div className="flex items-center gap-1.5">
        {IMAGE_BACKGROUNDS.map((value) => (
          <button
            key={value}
            type="button"
            title={t(`viewers.background.${value}`)}
            aria-label={t(`viewers.background.${value}`)}
            aria-pressed={background === value}
            onClick={() => setBackground(value)}
            data-image-background={value}
            className={clsx(
              "image-backdrop keep-color flex size-6 items-center justify-center rounded-md border border-line-strong",
              value === "white" ? "text-black" : value === "checker" ? "text-fg" : "text-white",
            )}
            style={value === "checker" ? { backgroundSize: "8px 8px" } : undefined}
          >
            {background === value && <Check aria-hidden className="size-3.5" strokeWidth={3} />}
          </button>
        ))}
      </div>
    </div>
  );
}
