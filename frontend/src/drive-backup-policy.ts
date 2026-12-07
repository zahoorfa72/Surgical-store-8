// Pure, dependency-free Drive backup decisions.
//
// Kept in a separate module with no React Native imports so the rules can
// be unit-tested with plain Node (`node --test
// frontend/scripts/drive-backup-policy.test.mjs`):
//   - a failed auto-upload must retry on a timer with backoff, and
//   - a daily backup must only count as done when Drive actually got it.

export const DRIVE_RETRY_INITIAL_MS = 30_000;
export const DRIVE_RETRY_MAX_MS = 300_000;

/** Next retry delay after one more failure: double, capped at 5 minutes. */
export function nextDriveRetryDelayMs(currentDelayMs: number): number {
  return Math.min(currentDelayMs * 2, DRIVE_RETRY_MAX_MS);
}

/**
 * The daily backup marks the day complete only when the Drive upload
 * actually succeeded. A failed (or skipped) upload must retry later
 * the same day, not wait until tomorrow.
 */
export function shouldMarkDailyBackupComplete(driveUploaded: boolean): boolean {
  return driveUploaded;
}

function countBackupRows(value: unknown, depth = 0): number {
  if (depth > 12 || value == null) return 0;
  if (Array.isArray(value)) {
    return value.length + value.reduce<number>((sum, item) => sum + countBackupRows(item, depth + 1), 0);
  }
  if (typeof value === "object") {
    return Object.values(value as Record<string, unknown>).reduce<number>((sum, item) => sum + countBackupRows(item, depth + 1), 0);
  }
  return 0;
}

/**
 * Business-record count in a persisted React Query cache snapshot.
 * Only queries with `state.status === "success"` count. Returns 0 for
 * missing or unreadable snapshots — never throws.
 */
export function countRecordsInCache(raw: string | null | undefined): number {
  if (!raw) return 0;
  try {
    const cache = JSON.parse(raw);
    let count = 0;
    for (const query of Array.isArray(cache?.queries) ? cache.queries : []) {
      if (query?.state?.status === "success") count += countBackupRows(query.state.data);
    }
    return count;
  } catch {
    return 0;
  }
}
