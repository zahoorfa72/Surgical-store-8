// Guard test for the Drive upload retry / daily-complete rules.
// Run with plain Node (no test runner or app install needed):
//   node --test frontend/scripts/drive-backup-policy.test.mjs
// It imports the real policy module, so a regression in the backoff,
// the daily-complete rule, or the record-count gate fails here first.
import test from "node:test";
import assert from "node:assert/strict";
import {
  DRIVE_RETRY_INITIAL_MS,
  DRIVE_RETRY_MAX_MS,
  nextDriveRetryDelayMs,
  DRIVE_AUTO_BACKUP_MAX_WAIT_MS,
  nextAutoBackupDelayMs,
  shouldMarkDailyBackupComplete,
  countRecordsInCache,
  countBusinessStorageKeys,
  classifyDriveError,
  driveTokenState,
  driveNetworkErrorMessage,
  driveLoginExpiredMessage,
  driveNotConfiguredMessage,
  driveUserFacingError,
} from "../src/drive-backup-policy.ts";

test("retry backoff starts at 30s, doubles, and caps at 5 minutes", () => {
  assert.equal(DRIVE_RETRY_INITIAL_MS, 30_000);
  assert.equal(DRIVE_RETRY_MAX_MS, 300_000);
  let delay = DRIVE_RETRY_INITIAL_MS;
  assert.equal(nextDriveRetryDelayMs(delay), 60_000);
  delay = 60_000;
  assert.equal(nextDriveRetryDelayMs(delay), 120_000);
  delay = 240_000;
  assert.equal(nextDriveRetryDelayMs(delay), 300_000);
  // Stays capped, never grows past 5 minutes.
  assert.equal(nextDriveRetryDelayMs(300_000), 300_000);
  assert.equal(nextDriveRetryDelayMs(999_999), 300_000);
});

test("auto-backup debounce cannot be reset forever", () => {
  assert.equal(DRIVE_AUTO_BACKUP_MAX_WAIT_MS, 15_000);
  assert.equal(nextAutoBackupDelayMs(null, 1_000, 7_000), 7_000);
  assert.equal(nextAutoBackupDelayMs(1_000, 2_000, 7_000), 7_000);
  // Repeated notifications at 10s/14s cannot push past first+15s.
  assert.equal(nextAutoBackupDelayMs(1_000, 11_000, 7_000), 5_000);
  assert.equal(nextAutoBackupDelayMs(1_000, 15_000, 7_000), 1_000);
  assert.equal(nextAutoBackupDelayMs(1_000, 20_000, 7_000), 0);
});

test("daily backup is complete only when Drive actually got the upload", () => {
  assert.equal(shouldMarkDailyBackupComplete(true), true);
  // A failed upload must NOT mark the day complete, or it will not
  // retry until tomorrow (R2).
  assert.equal(shouldMarkDailyBackupComplete(false), false);
});

test("record count counts every query that holds data, whatever its status", () => {
  const cache = JSON.stringify({
    queries: [
      { state: { status: "success", data: [{ id: 1 }, { id: 2 }] } },
      { state: { status: "success", data: [{ id: 3 }] } },
      // Refetching after an invalidate, or erroring while keeping
      // previous data, still holds readable business records.
      { state: { status: "pending", data: [{ id: 4 }, { id: 5 }] } },
      { state: { status: "error", data: [{ id: 6 }] } },
      // No data at all: nothing to count.
      { state: { status: "pending" } },
      { state: { status: "error", data: undefined } },
    ],
  });
  // 2 + 1 + 2 + 1 rows from the data-bearing queries.
  assert.equal(countRecordsInCache(cache), 6);
});

test("record count is 0 for missing, empty, or unreadable cache", () => {
  assert.equal(countRecordsInCache(null), 0);
  assert.equal(countRecordsInCache(""), 0);
  assert.equal(countRecordsInCache("not json"), 0);
  assert.equal(countRecordsInCache(JSON.stringify({ queries: [] })), 0);
  // A cache with no data-bearing queries is not a real backup (R5 guard).
  assert.equal(
    countRecordsInCache(JSON.stringify({ queries: [{ state: { status: "pending" } }] })),
    0,
  );
});

test("storage-keys fallback counts saved business data, not session keys", () => {
  // A phone with saved sales/products is never "no records", even when
  // the query cache is missing (e.g. right after an invalidate).
  assert.equal(
    countBusinessStorageKeys({
      "ssm.outbox.v1": JSON.stringify([{ id: 1 }, { id: 2 }]),
      "ssm.auditlog.v1": JSON.stringify([{ id: 1 }]),
      "surgical-store.wholesale.v1": JSON.stringify({ enabled: true }),
    }),
    // outbox key (1) + 2 queued rows + audit key (1) + 1 audit row
    // + wholesale key (1) = 6.
    6,
  );
  // Session / status / Drive keys alone are genuinely empty.
  assert.equal(
    countBusinessStorageKeys({
      "ssm.token": JSON.stringify({ access: "x" }),
      "ssm.user": JSON.stringify({ name: "Admin" }),
      "ssm.autoBackup.last": "2026-12-08",
      "ssm.google-drive.token.v2": JSON.stringify({ accessToken: "x" }),
    }),
    0,
  );
  assert.equal(countBusinessStorageKeys({}), 0);
  assert.equal(countBusinessStorageKeys(null), 0);
  assert.equal(countBusinessStorageKeys({ "ssm.qcache.v1": "{}" }), 0);
  // Empty values do not count.
  assert.equal(countBusinessStorageKeys({ "ssm.outbox.v1": "[]" }), 0);
});

test("Drive errors are classified: network is not login-expired", () => {
  // The 09:25 screenshot: DNS failure reaching Google. That is a
  // network failure — the login must be kept and the backup retried,
  // never reported as "login has expired".
  assert.equal(
    classifyDriveError(
      new Error(
        'fetch failed: java.net.UnknownHostException: Unable to resolve host "www.googleapis.com": No address associated with hostname',
      ),
    ),
    "network",
  );
  assert.equal(classifyDriveError(new Error("Network request failed")), "network");
  assert.equal(classifyDriveError(new Error("fetch failed")), "network");
  assert.equal(classifyDriveError(new Error("request timed out")), "network");
  // The 11:39 screenshot: the login really was unusable.
  assert.equal(
    classifyDriveError(new Error("Google Drive login has expired. Reconnect Google Drive and try again.")),
    "auth",
  );
  assert.equal(classifyDriveError(new Error("Google Drive rejected the saved login (401).")), "auth");
  assert.equal(classifyDriveError(new Error("Request failed with status 401")), "auth");
  // A missing build setting is neither: reconnecting cannot fix it.
  assert.equal(
    classifyDriveError(new Error("Google sign-in is not set up in this build — the Google Web Client ID is missing.")),
    "config",
  );
  assert.equal(classifyDriveError(new Error("Google Drive upload session failed (500)")), "other");
  assert.equal(classifyDriveError(new Error("something else broke")), "other");
});

test("Drive error messages say the right thing", () => {
  // A network failure must say the login is still saved.
  assert.match(driveNetworkErrorMessage(), /login is still saved/);
  assert.match(driveNetworkErrorMessage(), /could not be reached/);
  // An expired login must ask for a reconnect.
  assert.match(driveLoginExpiredMessage(), /login has expired/);
  assert.match(driveLoginExpiredMessage(), /Reconnect/);
  // A missing Web Client ID must say so, not "login expired".
  assert.match(driveNotConfiguredMessage(), /Web Client ID/);
  assert.match(driveNotConfiguredMessage(), /not set up/);
});

test("Drive token state: fresh, expired-refreshable, expired-unrefreshable", () => {
  const now = 1_800_000_000;
  const fresh = { accessToken: "a", issuedAt: now - 100, expiresIn: 3600 };
  const expired = { accessToken: "a", issuedAt: now - 7200, expiresIn: 3600 };
  const expiredWithRefresh = { ...expired, refreshToken: "r" };
  assert.equal(driveTokenState(fresh, now, "android", true), "fresh");
  assert.equal(driveTokenState(expired, now, "android", true), "expired-refreshable");
  // A stored refresh token (web OAuth flow) can always renew.
  assert.equal(driveTokenState(expiredWithRefresh, now, "android", false), "expired-refreshable");
  assert.equal(driveTokenState(expiredWithRefresh, now, "ios", false), "expired-refreshable");
  // Expired on Android with no Web Client ID: the native SDK cannot
  // renew it, so it is genuinely dead — this is the "reconnect does
  // not help" case, and it must be reported as a setup problem.
  assert.equal(driveTokenState(expired, now, "android", false), "expired-unrefreshable");
  assert.equal(driveTokenState(expired, now, "ios", false), "expired-unrefreshable");
  // No login at all.
  assert.equal(driveTokenState(null, now, "android", true), "none");
  assert.equal(driveTokenState({}, now, "android", true), "none");
  // A token with no expiry recorded is treated as fresh (old behaviour).
  assert.equal(
    driveTokenState({ accessToken: "a" }, now, "android", false),
    "fresh",
  );
});

test("driveUserFacingError: a raw DNS failure never reaches the popup verbatim", () => {
  // The exact 09:25 screenshot text. Before the fix this raw Java
  // exception was stored in AsyncStorage and shown in the Drive popup
  // even on builds containing PR #63, because the resumable PUT is a
  // raw fetch() outside driveFetch().
  const raw = new Error(
    'fetch failed: java.net.UnknownHostException: Unable to resolve host "www.googleapis.com": No address associated with hostname',
  );
  const message = driveUserFacingError(raw);
  assert.match(message, /could not be reached/);
  assert.match(message, /login is still saved/);
  assert.doesNotMatch(message, /UnknownHostException/);
  assert.doesNotMatch(message, /googleapis\.com/);
  // A plain string error (publishStatus receives e.message) behaves the same.
  assert.equal(
    driveUserFacingError('fetch failed: java.net.UnknownHostException: Unable to resolve host "www.googleapis.com"'),
    driveNetworkErrorMessage(),
  );
  assert.equal(driveUserFacingError(new Error("Network request failed")), driveNetworkErrorMessage());
  assert.equal(driveUserFacingError(new Error("request timed out")), driveNetworkErrorMessage());
});

test("driveUserFacingError: auth/config/other messages keep their meaning", () => {
  // A genuinely expired login still asks for a reconnect.
  assert.equal(
    driveUserFacingError(new Error("Google Drive login has expired. Reconnect Google Drive and try again.")),
    driveLoginExpiredMessage(),
  );
  assert.match(
    driveUserFacingError(new Error("Google Drive rejected the saved login (401).")),
    /rejected the saved login/,
  );
  // A missing build setting is reported as setup, not login expired.
  assert.equal(
    driveUserFacingError(new Error("Google sign-in is not set up in this build — the Google Web Client ID is missing.")),
    driveNotConfiguredMessage(),
  );
  // Informative non-network messages are preserved (minus a raw fetch prefix).
  assert.match(
    driveUserFacingError(new Error("Google Drive backup blocked: this phone currently has no readable business records.")),
    /no readable business records/,
  );
  assert.equal(
    driveUserFacingError(new Error("something else broke")),
    "something else broke",
  );
  assert.equal(driveUserFacingError(null), "Google Drive upload failed");
  assert.equal(driveUserFacingError(undefined), "Google Drive upload failed");
});
