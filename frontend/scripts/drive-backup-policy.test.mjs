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

test("record count counts only successful queries", () => {
  const cache = JSON.stringify({
    queries: [
      { state: { status: "success", data: [{ id: 1 }, { id: 2 }] } },
      { state: { status: "success", data: [{ id: 3 }] } },
      { state: { status: "pending", data: [{ id: 4 }, { id: 5 }] } },
      { state: { status: "error", data: [{ id: 6 }] } },
    ],
  });
  // 2 + 1 rows from the successful queries; pending/error rows do not count.
  assert.equal(countRecordsInCache(cache), 3);
});

test("record count is 0 for missing, empty, or unreadable cache", () => {
  assert.equal(countRecordsInCache(null), 0);
  assert.equal(countRecordsInCache(""), 0);
  assert.equal(countRecordsInCache("not json"), 0);
  assert.equal(countRecordsInCache(JSON.stringify({ queries: [] })), 0);
  // A cache with no successful queries is not a real backup (R5 guard).
  assert.equal(
    countRecordsInCache(JSON.stringify({ queries: [{ state: { status: "pending", data: [1, 2] } }] })),
    0,
  );
});
