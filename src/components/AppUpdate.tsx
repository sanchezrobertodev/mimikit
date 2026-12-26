import { CircleAlert, CircleArrowUp, CircleCheck, LoaderCircle } from "lucide-react";
import type { ReactNode } from "react";
import type { DownloadProgress } from "../api";
import { openUpdates, useAppUpdate } from "../appUpdate";
import { bytes } from "../lib/fmt";
import { formatLocale, t } from "../lib/i18n";
import { Button, Modal, T } from "./ui";

function percent(p: DownloadProgress | null): number | null {
  return p?.total ? Math.min(100, Math.round((p.downloaded / p.total) * 100)) : null;
}

function progressText(p: DownloadProgress | null): string {
  if (!p) return t("appUpdate.starting");
  const pct = percent(p);
  if (pct === 100) return t("appUpdate.installing");
  return p.total
    ? t("appUpdate.downloadingOf", { done: bytes(p.downloaded), total: bytes(p.total), percent: pct ?? 0 })
    : t("appUpdate.downloading", { done: bytes(p.downloaded) });
}

/** `code` and **bold**; links and other Markdown show as plain text. */
function inline(text: string): ReactNode[] {
  return text
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/<\/?kbd>/g, "")
    .split(/(`[^`]+`|\*\*[^*]+\*\*)/g)
    .map((part, i) =>
      part.startsWith("`") && part.endsWith("`") && part.length > 1 ? (
        <code key={i} className="rounded bg-active px-1 font-mono text-[12px]">
          {part.slice(1, -1)}
        </code>
      ) : part.startsWith("**") && part.endsWith("**") && part.length > 3 ? (
        <strong key={i} className="font-semibold text-fg">
          {part.slice(2, -2)}
        </strong>
      ) : (
        part
      ),
    );
}

/** Renders a Keep a Changelog section: headings, bullet lists (with wrapped lines) and paragraphs. */
export function ReleaseNotes({ notes }: { notes: string }) {
  const blocks: ReactNode[] = [];
  let list: string[] = [];
  const flush = () => {
    if (!list.length) return;
    blocks.push(
      <ul key={blocks.length} className="mb-3 list-disc space-y-1 pl-5">
        {list.map((l, i) => (
          <li key={i}>{inline(l)}</li>
        ))}
      </ul>,
    );
    list = [];
  };
  for (const raw of notes.split(/\r?\n/)) {
    const line = raw.trim();
    const bullet = /^[-*]\s+(.*)$/.exec(line);
    const heading = /^#{1,6}\s+(.*)$/.exec(line);
    if (bullet) {
      list.push(bullet[1]);
      continue;
    }
    if (line && list.length && /^\s+/.test(raw)) {
      list[list.length - 1] += ` ${line}`;
      continue;
    }
    flush();
    if (heading)
      blocks.push(
        <h3 key={blocks.length} className="mb-1.5 text-[11px] font-medium tracking-[.06em] text-faint uppercase">
          {inline(heading[1])}
        </h3>,
      );
    else if (line)
      blocks.push(
        <p key={blocks.length} className="mb-3">
          {inline(line)}
        </p>,
      );
  }
  flush();
  return <div className="leading-relaxed text-fg-2">{blocks}</div>;
}

/** Sidebar-footer notice when the launch check found a newer version. */
export function UpdateNotice() {
  const { update, last } = useAppUpdate();
  if (!last?.version) return null;
  return (
    <button
      type="button"
      onClick={openUpdates}
      className="flex items-center gap-2 rounded-lg bg-accent/15 px-2.5 py-2 text-left text-xs text-fg hover:bg-accent/25"
    >
      <CircleArrowUp aria-hidden className="size-4 flex-none text-accent" />
      <span className="min-w-0 flex-1">
        {update ? (
          <T k="appUpdate.notice" vars={{ version: update.version }} tags={[<span className="font-medium" />]} />
        ) : t("appUpdate.cached", { version: last.version })}
      </span>
      <span className="font-semibold text-accent">{t("appUpdate.view")}</span>
    </button>
  );
}

export function UpdateDialog() {
  const { dialogOpen, phase, update, last, installed: version, progress, error, installFailed, check, install, setDialogOpen } = useAppUpdate();
  if (!dialogOpen) return null;
  const close = () => phase !== "installing" && setDialogOpen(false);
  const pct = percent(progress);

  return (
    <Modal
      title={phase === "available" || phase === "installing" ? t("appUpdate.title", { version: update?.version ?? "" }) : t("appUpdate.updates")}
      onClose={close}
      footer={
        phase === "available" ? (
          <>
            <Button onClick={close}>{t("appUpdate.later")}</Button>
            <Button variant="accent" data-autofocus onClick={() => void install()}>
              {t("appUpdate.install")}
            </Button>
          </>
        ) : phase === "error" ? (
          <>
            <Button onClick={close}>{t("appUpdate.close")}</Button>
            <Button variant="invert" data-autofocus onClick={() => void (installFailed ? install() : check())}>
              {t("appUpdate.retry")}
            </Button>
          </>
        ) : phase !== "installing" ? (
          <Button data-autofocus onClick={close}>
            {t("appUpdate.close")}
          </Button>
        ) : undefined
      }
    >
      {last && phase !== "installing" && (
        <div className="mb-3 space-y-1">
          {last.version && !update && (
            <p className="font-medium text-fg">{t("appUpdate.cached", { version: last.version })}</p>
          )}
          <p className="text-xs text-muted">
            {t("appUpdate.lastChecked", { time: new Date(last.checkedAt).toLocaleString(formatLocale(), { dateStyle: "medium", timeStyle: "short" }) })}
          </p>
        </div>
      )}
      {phase === "checking" && (
        <p role="status" className="flex items-center gap-2">
          <LoaderCircle aria-hidden className="size-4 animate-spin" /> {t("appUpdate.checking")}
        </p>
      )}
      {phase === "upToDate" && (
        <p role="status" className="flex items-center gap-2">
          <CircleCheck aria-hidden className="size-4 text-accent" />
          {version ? t("appUpdate.upToDateVersion", { version }) : t("appUpdate.upToDate")}
        </p>
      )}
      {phase === "error" && (
        <p role="alert" className="flex items-start gap-2 text-danger">
          <CircleAlert aria-hidden className="mt-0.5 size-4 flex-none" />
          <span className="wrap-anywhere">
            {!installFailed && error?.includes("error sending request")
              ? t("appUpdate.unreachable")
              : t(installFailed ? "appUpdate.installFailed" : "appUpdate.checkFailed", { error: error ?? "" })}
          </span>
        </p>
      )}
      {(phase === "available" || phase === "installing") && update && (
        <div className="flex flex-col gap-3">
          <p className="text-muted">{t("appUpdate.current", { version: update.currentVersion })}</p>
          {phase === "installing" ? (
            <div role="status" className="flex flex-col gap-2">
              <div
                role="progressbar"
                aria-label={t("appUpdate.progressLabel")}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={pct ?? undefined}
                className="h-1.5 w-full overflow-hidden rounded-full bg-active"
              >
                <div className="h-full rounded-full bg-accent transition-[width] duration-200" style={{ width: `${pct ?? 0}%` }} />
              </div>
              <span className="text-xs text-muted">
                {progressText(progress)} {t("appUpdate.restartNote")}
              </span>
            </div>
          ) : update.notes ? (
            <div className="max-h-[40vh] overflow-y-auto rounded-xl border border-line bg-card px-4 pt-3">
              <ReleaseNotes notes={update.notes} />
            </div>
          ) : null}
        </div>
      )}
    </Modal>
  );
}
