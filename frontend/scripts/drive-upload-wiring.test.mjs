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

test("expired Drive login is renewed silently, not just re-read (google-drive.ts)", () => {
  const drive = read("frontend/src/google-drive.ts");
  // The renewal must restore the saved native credential first:
  // getTokens() alone on a fresh SDK instance throws after an app
  // restart, which is why every login "expired" after an hour.
  assert.ok(
    drive.includes("signInSilently()"),
    "renewal must restore the saved Google credential with signInSilently()",
  );
  assert.ok(
    drive.includes("hasPreviousSignIn()"),
    "renewal must check for a previous sign-in before restoring it",
  );
  // A forced refresh (after a 401) must drop the rejected token from
  // the SDK cache first, or getTokens() hands the same token back.
  assert.ok(
    drive.includes("clearCachedAccessToken(options.oldAccessToken)"),
    "forced refresh must clear the rejected token from the SDK cache",
  );
  // The old code reported "Connected" for an expired token whenever a
  // Web Client ID existed, on the assumption renewal worked. That
  // assumption must be gone: connection is only reported after a
  // renewal actually returns a token.
  assert.ok(
    !drive.includes("return !!webClientId"),
    "must not report Connected for an expired token just because a Web Client ID exists",
  );
  assert.ok(
    drive.includes("checkGoogleDriveConnection"),
    "a real connection check must exist",
  );
});

test("Drive fetch tells network failures from login failures (google-drive.ts)", () => {
  const drive = read("frontend/src/google-drive.ts");
  assert.ok(
    drive.includes("classifyDriveError(error)"),
    "Drive errors must be classified before they are reported",
  );
  assert.ok(
    drive.includes("driveNetworkErrorMessage()"),
    "a network failure must report that Drive could not be reached",
  );
  // A missing Web Client ID must be reported as a setup problem, not
  // as "login expired" — reconnecting cannot fix a missing setting.
  assert.ok(
    drive.includes("driveNotConfiguredMessage()"),
    "a missing Web Client ID must report the setup problem",
  );
  // "login has expired" must only be thrown when no usable login
  // remains after every silent renewal path was tried.
  assert.ok(
    drive.includes("driveLoginExpiredMessage()"),
    "login-expired must use the shared message",
  );
});

test("reconnect clears the stale login and proves the new one (backup-restore.tsx)", () => {
  const screen = read("frontend/app/backup-restore.tsx");
  const connect = screen.slice(screen.indexOf("const connectGoogleDrive = async"));
  // A failed or cancelled reconnect must not leave the old expired
  // token behind to fail the next upload as "login expired" again.
  assert.ok(
    connect.indexOf("clearGoogleDriveConnection()") <
      connect.indexOf("connectGoogleDriveNative(id)"),
    "reconnect must clear the stale login before signing in again",
  );
  // The new login must be proven with a real Drive call before the
  // screen says "Connected".
  assert.ok(
    connect.includes("verifyGoogleDriveConnection()"),
    "reconnect must verify the new login with a real Drive call",
  );
  assert.ok(
    screen.includes("verifyGoogleDriveConnection"),
    "verifyGoogleDriveConnection must be wired into the screen",
  );
});

test("auto-backup reports the real Drive problem, not just 'waiting' (auto-backup.ts)", () => {
  const auto = read("frontend/src/auto-backup.ts");
  assert.ok(
    auto.includes("checkGoogleDriveConnection()"),
    "auto-backup gates must use the real connection check",
  );
  assert.ok(
    auto.includes("driveCheck.problem"),
    "auto-backup must surface the check's reason (expired / not set up / network)",
  );
});
