// Pure, dependency-free Drive backup decisions.
//
// Kept in a separate module with no React Native imports so the rules can
// be unit-tested with plain Node (`node --test
// frontend/scripts/drive-backup-policy.test.mjs`):
//   - a failed auto-upload must retry on a timer with backoff, and
//   - a daily backup must only count as done when Drive actually got it.

export const DRIVE_RETRY_INITIAL_MS = 30_000;
export const DRIVE_RETRY_MAX_MS = 300_000;
export const DRIVE_AUTO_BACKUP_MAX_WAIT_MS = 15_000;

/**
 * A change may be debounced briefly so several edits upload together,
 * but repeated cache/API notifications must not keep pushing the
 * 7-second timer forever. Manual backup is immediate; auto backup was
 * often starved by this resetting while the app was busy, then the
 * user backgrounded/killed it before the timer ever fired.
 */
export function nextAutoBackupDelayMs(
  firstPendingAtMs: number | null,
  nowMs: number,
  requestedDelayMs: number,
): number {
  if (!firstPendingAtMs || !Number.isFinite(firstPendingAtMs)) return requestedDelayMs;
  const deadline = firstPendingAtMs + DRIVE_AUTO_BACKUP_MAX_WAIT_MS;
  return Math.max(0, Math.min(requestedDelayMs, deadline - nowMs));
}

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
  "ssm.google-drive.backup-file.v1",
  "ssm.google-drive.single-folder.v1",
  "ssm.google-drive.single-file.v1",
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

// ---------------------------------------------------------------------------
// Drive login / renewal rules (login-expired fix).
//
// What the phone screenshots showed (2026-12-08, 44 changes pending, no
// successful backup ever recorded):
//   - "fetch failed: java.net.UnknownHostException: Unable to resolve
//     host www.googleapis.com" — the phone could not reach Google at all.
//     That is a NETWORK failure, not a login failure.
//   - "Google Drive login has expired. Reconnect Google Drive and try
//     again." — the saved login really was unusable, and reconnecting
//     did not fix it, because reconnecting only saves another 1-hour
//     access token with no refresh token, and the renewal path never
//     restored the native sign-in session (signInSilently was never
//     called), so the next renewal attempt failed the same way.
// A network failure must never be reported as "login expired" and must
// never clear the saved login; an expired login must only be reported
// after every silent renewal path has actually been tried.
// ---------------------------------------------------------------------------

export type DriveErrorKind = "network" | "auth" | "config" | "other";

/** User-facing message for a Drive network failure. The login is kept. */
export function driveNetworkErrorMessage(): string {
  return "Google Drive could not be reached. Check your connection and try again — your Google login is still saved, and the backup will retry when the connection is back.";
}

/** User-facing message for a Drive login that cannot be renewed. */
export function driveLoginExpiredMessage(): string {
  return "Google Drive login has expired. Reconnect Google Drive and try again.";
}

/**
 * User-facing message when Drive sign-in cannot work in this build at
 * all: the Web Client ID the native sign-in needs to renew the login is
 * missing. Saying "login expired" here would send the user around in
 * circles — reconnecting cannot fix a missing build setting.
 */
export function driveNotConfiguredMessage(): string {
  return "Google sign-in is not set up in this build — the Google Web Client ID is missing. Add the Web Client ID from the same Google Cloud project as the Android client, rebuild the app, then reconnect Google Drive.";
}

/**
 * Classify a Drive failure by its message, so callers can tell a
 * transient network failure (retry, keep the login) from an auth
 * failure (renew once, then ask the user to reconnect) and from a
 * build-config failure (reconnecting cannot help).
 */
export function classifyDriveError(error: unknown): DriveErrorKind {
  const message = String(
    error instanceof Error ? error.message : (error ?? ""),
  ).toLowerCase();
  if (
    /web client id|client id is not|oauth client|project mismatch|missing.*google.*client|google sign-in is not set up/.test(
      message,
    )
  ) {
    return "config";
  }
  if (
    /unknownhostexception|unable to resolve host|no address associated with hostname|fetch failed|network request failed|network error|enotfound|econnrefused|econnreset|etimedout|timed out|timeout|abort|dns|socket hang up|connection (was )?reset|offline|no internet/.test(
      message,
    )
  ) {
    return "network";
  }
  if (
    /401|unauthorized|login has expired|login expired|rejected the saved login|still rejects|invalid_grant|invalid_token|token.*expired|token.*revoked|sign-in required|no saved credential/.test(
      message,
    )
  ) {
    return "auth";
  }
  return "other";
}

export function isNetworkDriveError(error: unknown): boolean {
  return classifyDriveError(error) === "network";
}

/**
 * The one user-facing message for ANY Drive failure, whatever threw it.
 *
 * PR #63 classified errors inside driveFetch(), but the resumable PUT
 * (the actual file upload) is a raw fetch() outside driveFetch(), and
 * publishStatus() stored raw exception text verbatim — so a transient
 * DNS failure during the PUT surfaced in the Backup popup as
 * "fetch failed: java.net.UnknownHostException: Unable to resolve
 * host \"www.googleapis.com\"..." even on a build that contained PR #63.
 * Every error that reaches the stored status must go through this
 * function (publishStatus() is the choke point): a network failure is
 * reported as "could not be reached" with the login kept, a config
 * failure as "not set up", an auth failure as "login expired", and
 * anything else keeps its own (already user-facing) message, minus a
 * raw fetch/Java prefix, capped so a stack-ish string never lands in
 * the popup.
 */
export function driveUserFacingError(error: unknown): string {
  const kind = classifyDriveError(error);
  if (kind === "network") return driveNetworkErrorMessage();
  if (kind === "config") return driveNotConfiguredMessage();
  if (kind === "auth") {
    const message = String(error instanceof Error ? error.message : (error ?? ""));
    if (/login has expired|rejected the saved login|still rejects/i.test(message)) {
      return message.slice(0, 300);
    }
    return driveLoginExpiredMessage();
  }
  let message = String(error instanceof Error ? error.message : (error ?? "")).trim();
  if (!message) return "Google Drive upload failed";
  message = message.replace(/^fetch failed:\s*/i, "");
  return message.slice(0, 300);
}

export type DriveTokenLike = {
  accessToken?: string;
  refreshToken?: string;
  expiresIn?: number;
  issuedAt?: number;
};

export type DriveTokenState =
  | "none"
  | "fresh"
  | "expired-refreshable"
  | "expired-unrefreshable";

/**
 * State of a saved Drive login, without touching the network or the
 * native sign-in SDK.
 * - "fresh": the access token is still within its lifetime.
 * - "expired-refreshable": the token is expired, but a silent renewal
 *   path exists — a stored refresh token (web OAuth flow), or, on
 *   Android, a Web Client ID that lets the native SDK restore the
 *   saved Google credential and issue a fresh token.
 * - "expired-unrefreshable": expired and no renewal path exists, so
 *   the user really does have to reconnect.
 * - "none": no usable login is saved at all.
 */
export function driveTokenState(
  token: DriveTokenLike | null | undefined,
  nowSeconds: number,
  platform: string,
  hasWebClientId: boolean,
): DriveTokenState {
  if (!token || (!token.accessToken && !token.refreshToken)) return "none";
  const issuedAt = Number(token.issuedAt ?? 0);
  const expiresIn = Number(token.expiresIn ?? 0);
  const freshUntil = issuedAt + Math.max(0, expiresIn - 300);
  if (!expiresIn || nowSeconds < freshUntil) return "fresh";
  if (token.refreshToken) return "expired-refreshable";
  if (platform === "android" && hasWebClientId) return "expired-refreshable";
  return "expired-unrefreshable";
}
