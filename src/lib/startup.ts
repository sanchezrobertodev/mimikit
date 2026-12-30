import type { Asset, Availability, Root, ScanProgress } from "../types";

// Ordering hints only. The optional saved workspace uses separate storage.
const key = "mimikit.firstPage.v1";
const limit = 96;

export function startupIds(): number[] {
  try {
    const raw = localStorage.getItem(key);
    if (!raw || raw.length > 2048) return [];
    const ids = JSON.parse(raw);
    return Array.isArray(ids) && ids.length === limit && new Set(ids).size === limit &&
      ids.every((id) => Number.isSafeInteger(id) && id > 0) ? ids : [];
  } catch {
    return [];
  }
}

export function rememberPage(order: Asset[]) {
  if (order.length < 10_000) return;
  try {
    const value = JSON.stringify(order.slice(0, limit).map((a) => a.id));
    if (localStorage.getItem(key) !== value) localStorage.setItem(key, value);
  } catch {
    // A blocked or full WebView store just gives us the SQLite fallback.
  }
}

export type Check = { status: Availability; phase?: ScanProgress["phase"]; stopping?: boolean; enqueuing?: boolean; count?: number };
export type Checks = Record<number, Check>;

export function scanPhase(check: Check) {
  if (check.status === "pending") return check.stopping ? "stopping" : check.phase ?? "queued";
  if (check.phase === "stopped") return "stopped";
  if (check.status === "offline" || check.status === "incomplete") return check.status;
  return "complete";
}

/** Keep progress delivered while the snapshot was in flight, even if a
 * rescan went pending and completed with the same status as the last one. */
export function rootChecks(roots: Root[], previous: Checks, current: Checks, counts: Record<number, number>) {
  const checks: Checks = {};
  const scanning: Record<number, number> = {};
  const missing: Record<number, boolean> = {};
  for (const r of roots) {
    const status = r.status ?? (r.missing ? "offline" : "pending");
    const recent = current[r.id];
    const check = recent && (recent.enqueuing || recent !== previous[r.id] || recent.status === status) ? recent : { status };
    checks[r.id] = check;
    if (check.status === "pending") scanning[r.id] = counts[r.id] ?? 0;
    missing[r.id] = check.status === "offline";
  }
  return { checks, scanning, missing };
}
