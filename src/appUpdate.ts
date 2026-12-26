import { create } from "zustand";
import { api, errorText, type AppUpdate, type DownloadProgress } from "./api";
import { startTiming } from "./lib/timings";

const interval = 6 * 60 * 60 * 1000;
const key = "mimikit.update.v1";
type Target = NonNullable<Awaited<ReturnType<typeof api.appUpdateTarget>>>;
type Result = { checkedAt: number; version: string | null };

// Only stable release numbers are displayed from storage. The plugin still decides
// which releases are available. No feed body, URL, signature or handle is persisted.
function newer(version: unknown, installed: string) {
  const stable = /^\d{1,9}\.\d{1,9}\.\d{1,9}$/;
  if (typeof version !== "string" || !stable.test(version) || !stable.test(installed)) return false;
  const current = installed.split(".").map(Number);
  const diff = version.split(".").map((n, i) => Number(n) - current[i]);
  return (diff.find(Boolean) ?? 0) > 0;
}

function readResult(target: Target): Result | null {
  try {
    const value = JSON.parse(localStorage.getItem(key) ?? "null");
    if (value?.installed !== target.installed || value.platform !== target.platform) return null;
    const { checkedAt, version } = value;
    if (!Number.isSafeInteger(checkedAt) || checkedAt <= 0 || checkedAt > Date.now()) return null;
    if (version !== null && !newer(version, target.installed)) return null;
    return { checkedAt, version };
  } catch {
    return null;
  }
}

export type AppUpdatePhase = "idle" | "checking" | "upToDate" | "available" | "installing" | "error";

interface AppUpdateState {
  supported: boolean | null;
  installed: string | null;
  last: Result | null;
  phase: AppUpdatePhase;
  update: AppUpdate | null;
  progress: DownloadProgress | null;
  error: string | null;
  installFailed: boolean;
  dialogOpen: boolean;
  init: (automatic: boolean) => Promise<void>;
  check: (opts?: { quiet?: boolean }) => Promise<void>;
  install: () => Promise<void>;
  setDialogOpen: (open: boolean) => void;
}

/** One scheduler and one discovery request per WebView, independent of library scans. */
export function createAppUpdateStore() {
  return create<AppUpdateState>((set, get) => {
    let automatic = false;
    let target: Target | null = null;
    let init: Promise<void> | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let active: Promise<void> | undefined;
    let attemptedAt = 0;

    function schedule() {
      clearTimeout(timer);
      if (!automatic || !target || active || get().dialogOpen || get().phase === "installing") return;
      const last = attemptedAt || get().last?.checkedAt || 0;
      const delay = Math.max(4000, last + interval - Date.now());
      timer = setTimeout(() => void get().check({ quiet: true }), delay);
    }

    async function discover(quiet: boolean) {
      set({ phase: "checking", update: null, error: null, installFailed: false });
      try {
        const update = await api.checkAppUpdate();
        const last = { checkedAt: Date.now(), version: update?.version ?? null };
        try {
          localStorage.setItem(key, JSON.stringify({ ...target, ...last }));
        } catch { /* A live check works even with storage disabled. */ }
        set({ last, update, phase: update ? "available" : "upToDate" });
      } catch (e) {
        // A manual check may have joined the quiet launch request.
        const hidden = quiet && !get().dialogOpen;
        set({ phase: hidden ? "idle" : "error", error: hidden ? null : errorText(e) });
      }
    }

    return {
      supported: null,
      installed: null,
      last: null,
      phase: "idle",
      update: null,
      progress: null,
      error: null,
      installFailed: false,
      dialogOpen: false,

      init: async (enabled) => {
        automatic = enabled;
        init ??= api.appUpdateTarget().then((result) => {
          target = result;
          set({ supported: !!target, installed: target?.installed ?? null, last: target && readResult(target) });
        }, () => set({ supported: false }));
        await init;
        schedule();
      },

      check: async ({ quiet = false } = {}) => {
        if (!target || get().phase === "installing") return;
        clearTimeout(timer);
        const finish = startTiming(quiet ? "update.background" : "update.manual");
        active ??= discover(quiet).finally(() => {
          attemptedAt = Date.now();
          active = undefined;
          schedule();
        });
        await active;
        finish?.(true);
      },

      install: async () => {
        const { phase, update, installFailed } = get();
        if (!update || !(phase === "available" || (phase === "error" && installFailed))) return;
        clearTimeout(timer);
        set({ phase: "installing", progress: null, error: null, installFailed: false, dialogOpen: true });
        try {
          await api.installAppUpdate((progress) => set({ progress }));
        } catch (e) {
          set({ phase: "error", error: errorText(e), installFailed: true });
        }
      },

      setDialogOpen: (dialogOpen) => {
        set({ dialogOpen });
        schedule();
      },
    };
  });
}

export const useAppUpdate = createAppUpdateStore();

export function openUpdates() {
  const s = useAppUpdate.getState();
  s.setDialogOpen(true);
  void s.check();
}
