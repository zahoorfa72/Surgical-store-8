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
  shouldMarkDailyBackupComplete,
  countRecordsInCache,
  countBusinessStorageKeys,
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
