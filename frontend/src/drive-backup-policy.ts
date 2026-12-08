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
 * Counts every query that actually holds data, whatever its fetch status
 * is. A query that is refetching after an invalidate, or that errored
 * while keeping its previous data, still holds readable business records;
 * counting only `status === "success"` let a just-invalidated cache read
 * as "no records" and blocked a real upload (R5 follow-up).
 * Returns 0 for missing or unreadable snapshots — never throws.
 */
export function countRecordsInCache(raw: string | null | undefined): number {
  if (!raw) return 0;
  try {
    const cache = JSON.parse(raw);
    let count = 0;
    for (const query of Array.isArray(cache?.queries) ? cache.queries : []) {
      if (query?.state?.data !== undefined) count += countBackupRows(query.state.data);
    }
    return count;
  } catch {
    return 0;
  }
}

// AsyncStorage keys that are session/login/status metadata, not business
// data. A backup whose only content is these keys is genuinely empty.
const NON_BUSINESS_STORAGE_KEYS = new Set([
  "ssm.token",
  "ssm.user",
  "ssm.vault",
  "ssm.connectionmode.v2",
  "ssm.google-drive.token.v2",
  "ssm.google-drive.folder.v2",
  "ssm.google-drive.client-id.v1",
  "ssm.autoBackup.last",
  "ssm.auto-backup-dir",
  "ssm.auto-drive-backup-status.v1",
  "ssm.auto-drive-backup-change-count.v1",
  "ssm.last-drive-backup-at",
  "ssm.last-phone-backup-at",
  "ssm.localseq.v1",
]);

function isMeaningfulStoredValue(value: string): boolean {
  const trimmed = value.trim();
  return trimmed !== "" && trimmed !== "[]" && trimmed !== "{}" && trimmed !== "null";
}

/**
 * Fallback business-record count from the backup payload's raw AsyncStorage
 * entries. Used when the query cache is missing, unreadable, or holds no
 * data-bearing queries but the phone still has business data saved locally
 * (outbox/write-queue are counted separately by the caller). Each stored
 * business key counts, and a stored JSON array also contributes its length,
 * so a phone with saved sales, products, or parties is never blocked as
 * "no readable business records". Returns 0 for an empty payload.
 */
export function countBusinessStorageKeys(storage: Record<string, string> | null | undefined): number {
  if (!storage || typeof storage !== "object") return 0;
  let count = 0;
  for (const [key, value] of Object.entries(storage)) {
    if (key === "ssm.qcache.v1") continue;
    if (NON_BUSINESS_STORAGE_KEYS.has(key)) continue;
    if (!key.startsWith("ssm.") && key !== "surgical-store.wholesale.v1") continue;
    if (typeof value !== "string" || !isMeaningfulStoredValue(value)) continue;
    count += 1;
    try {
      const parsed = JSON.parse(value);
      if (Array.isArray(parsed)) count += parsed.length;
    } catch {
      // A plain string value still counts as one stored record above.
    }
  }
  return count;
}
