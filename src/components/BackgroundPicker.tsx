import clsx from "clsx";
import { Check } from "lucide-react";
import { t } from "../lib/i18n";
import { IMAGE_BACKGROUNDS, MODEL_BACKGROUNDS, type ImageBackground, type ModelBackground } from "../lib/prefs";
import { useStore } from "../store";

export function BackgroundPicker({ kind }: { kind: "image" | "model" }) {
  const background = useStore((s) => kind === "model" ? s.modelBackground : s.imageBackground);
  const label = t(kind === "model" ? "viewers.background.modelLabel" : "viewers.background.label");
  const { setImageBackground, setModelBackground } = useStore.getState();

  function swatch<T extends ImageBackground | ModelBackground>(value: T, select: (next: T) => void) {
    const name = t(`viewers.background.${value}`);
    return (
      <button
        key={value}
        type="button"
        title={name}
        aria-label={name}
        aria-pressed={background === value}
        onClick={() => select(value)}
        data-image-background={kind === "image" ? value : undefined}
        data-model-background={kind === "model" ? value : undefined}
        className={clsx(
          "backdrop-swatch keep-color flex size-6 items-center justify-center rounded-md border border-line-strong",
          kind === "model" ? "model-backdrop" : "image-backdrop",
          value === "white" ? "text-black" : value === "checker" || value === "stripes" ? "text-fg" : "text-white",
        )}
      >
        {background === value && <Check aria-hidden className="size-3.5" strokeWidth={3} />}
      </button>
    );
  }

  return (
    <div role="group" aria-label={label} className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-2">
      <span className="text-xs text-muted">{label}</span>
      <div className="flex items-center gap-1.5">
        {kind === "model"
          ? MODEL_BACKGROUNDS.map((value) => swatch(value, setModelBackground))
          : IMAGE_BACKGROUNDS.map((value) => swatch(value, setImageBackground))}
      </div>
    </div>
  );
}
