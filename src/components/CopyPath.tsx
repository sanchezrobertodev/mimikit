import { ClipboardCopy } from "lucide-react";
import { t } from "../lib/i18n";
import { useStore } from "../store";
import { Button } from "./ui";

export async function copyPaths(paths: string[]) {
  try {
    await navigator.clipboard.writeText(paths.join("\n"));
    useStore.getState().showToast(t(paths.length > 1 ? "peek.pathsCopied" : "peek.pathCopied"));
  } catch {
    useStore.getState().setError(t("peek.copyFailed"));
  }
}

export function CopyPathItem({ paths, close }: { paths: string[]; close: () => void }) {
  return (
    <Button size="sm" variant="ghost" role="menuitem" className="justify-start hover:bg-active"
      onClick={() => { close(); void copyPaths(paths); }}>
      <ClipboardCopy aria-hidden className="size-4" />{t(paths.length > 1 ? "peek.copyPaths" : "peek.copyPath")}
    </Button>
  );
}
