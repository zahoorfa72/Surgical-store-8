// Wiring guard test for the Drive upload fix (PR: online writes must
// schedule a Drive backup directly).
// Run with plain Node (no app install needed):
//   node frontend/scripts/drive-upload-wiring.test.mjs [repo-root]
// It reads the source files and asserts the upload wiring invariants.
// Run it against `main` and it FAILS on the online-write gap (proving
// the bug); run it on the fix branch and it passes.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = process.argv[2] ?? join(import.meta.dirname, "..", "..");
const read = (rel) => readFileSync(join(root, rel), "utf8");

test("every successful online write schedules a Drive backup (api.ts)", () => {
  const api = read("frontend/src/api.ts");
  // The generic success path (not just inventory-adjustments /
  // stock-transfers) must persist the cache, which schedules the backup.
  assert.match(
    api,
    /if \(method !== "GET" && !persistedAfterWrite\) \{\s*await persistLiveCache\(\);/s,
    "apiRequest must call persistLiveCache() for every successful non-GET write",
  );
});

test("online sale lands in the cache and schedules a backup (offline.tsx)", () => {
  const offline = read("frontend/src/offline.tsx");
  const saleBlock = offline.slice(
    offline.indexOf("const createSale = useCallback"),
    offline.indexOf("const createPurchase = useCallback"),
  );
  assert.ok(saleBlock.includes('apiRequest<Sale>("/sales"'), "createSale posts online");
  assert.match(
    saleBlock,
    /queryClient\.setQueryData<Sale\[\]>\(qk\.sales/,
    "online sale must be put into the local sales cache",
  );
  assert.ok(
    saleBlock.includes("scheduleAutomaticGoogleDriveBackup(7000)"),
    "online sale must schedule a Drive backup directly",
  );
});

test("online purchase lands in the cache and schedules a backup (offline.tsx)", () => {
  const offline = read("frontend/src/offline.tsx");
  const purchaseBlock = offline.slice(offline.indexOf("const createPurchase = useCallback"));
  assert.ok(purchaseBlock.includes('apiRequest<Purchase>("/purchases"'), "createPurchase posts online");
  assert.match(
    purchaseBlock,
    /queryClient\.setQueryData<Purchase\[\]>\(qk\.purchases/,
    "online purchase must be put into the local purchases cache",
  );
  assert.ok(
    purchaseBlock.includes("scheduleAutomaticGoogleDriveBackup(7000)"),
    "online purchase must schedule a Drive backup directly",
  );
});

test("a backgrounded upload attempt arms a retry instead of being dropped", () => {
  const auto = read("frontend/src/auto-backup.ts");
  const fn = auto.slice(auto.indexOf("async function uploadLatestToDrive"));
  assert.match(
    fn,
    /if \(AppState\.currentState !== "active"\) \{[^}]*armDriveRetryTimer\(\{ allowBackground: true \}\)/s,
    "inactive uploadLatestToDrive must arm a retry timer",
  );
});

test("manual Backup now records a failure and arms a retry", () => {
  const screen = read("frontend/app/backup-restore.tsx");
  assert.ok(
    screen.includes("noteDriveUploadFailed(e)"),
    "manual backup failure must call noteDriveUploadFailed",
  );
});

test("resumable-upload status check sends an Authorization header", () => {
  const drive = read("frontend/src/google-drive.ts");
  const check = drive.slice(drive.indexOf("One status check before giving up"));
  assert.ok(
    check.includes('statusHeaders.Authorization = `Bearer ${statusToken}`'),
    "status check must include the access token",
  );
  assert.ok(check.includes('"Content-Length": "0"'), "status check must send Content-Length: 0");
});

test("record-count gate counts data-bearing queries and stored business data", () => {
  const drive = read("frontend/src/google-drive.ts");
  assert.ok(
    drive.includes("countBusinessStorageKeys(payload.storage)"),
    "gate must fall back to counting stored business records",
  );
  const policy = read("frontend/src/drive-backup-policy.ts");
  assert.match(
    policy,
    /if \(query\?\.state\?\.data !== undefined\) count \+= countBackupRows\(query\.state\.data\)/,
    "cache record count must count any query holding data",
  );
});
