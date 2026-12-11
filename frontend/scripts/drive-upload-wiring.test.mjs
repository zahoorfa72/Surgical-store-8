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

test("auto backup is not dropped just because the app backgrounded", () => {
  const auto = read("frontend/src/auto-backup.ts");
  const fn = auto.slice(auto.indexOf("async function uploadLatestToDrive"), auto.indexOf("export function scheduleAutomaticGoogleDriveBackup"));
  assert.ok(!fn.includes('AppState.currentState !== "active"'), "auto upload must not bail solely on AppState (manual/daily already upload in background)");
  assert.ok(auto.includes("armDriveRetryTimer({ allowBackground: true })"), "a failed background attempt must arm a retry");
});

test("manual Backup now uses the shared coordinator (failure publishes + retries there)", () => {
  const screen = read("frontend/app/backup-restore.tsx");
  assert.ok(screen.includes('uploadDriveBackupNow(makeBackup, { source: "manual" })'), "manual must use the one coordinator, not bypass the lock");
  assert.ok(!screen.includes("uploadBackupToGoogleDrive("), "manual must not call the Drive uploader directly");
});

test("resumable-upload status check sends an Authorization header", () => {
  // The status query now lives in the chunked uploader
  // (frontend/src/drive-resumable-upload.ts): it is a real Drive
  // request, so it must send the access token and an explicit zero
  // Content-Length, as Google's resumable-upload status query
  // requires; without them it cannot succeed.
  const upload = read("frontend/src/drive-resumable-upload.ts");
  const check = upload.slice(upload.indexOf("export async function queryResumableStatus"));
  assert.ok(
    check.includes('Authorization: `Bearer ${token}`'),
    "status check must include the access token",
  );
  assert.ok(check.includes('"Content-Length": "0"'), "status check must send Content-Length: 0");
  assert.ok(
    check.includes('"Content-Range": `bytes */${total}`'),
    "status check must query with an empty byte range",
  );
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

test("chunked upload classifies network errors instead of leaking the raw fetch error", () => {
  // The 09:25 screenshot showed the raw text in the popup:
  // "fetch failed: java.net.UnknownHostException: Unable to resolve
  // host www.googleapis.com". PR #63 classified errors inside
  // driveFetch(), PR #64 classified the single-shot PUT, and now
  // the upload goes in chunks — a network failure during a chunk
  // must still be reported as "could not be reached", never raw.
  // The uploader re-throws the raw error and google-drive.ts maps
  // it at the upload boundary, where publishStatus() sanitises it.
  const drive = read("frontend/src/google-drive.ts");
  const uploadFn = drive.slice(drive.indexOf("async function uploadBackupToGoogleDriveOnce"));
  assert.match(
    uploadFn,
    /classifyDriveError\(error\) === "network"/,
    "uploadBackupToGoogleDrive must classify the chunked upload error",
  );
  assert.ok(
    uploadFn.includes("driveNetworkErrorMessage()"),
    "a network failure during the chunked upload must report that Drive could not be reached",
  );
  const upload = read("frontend/src/drive-resumable-upload.ts");
  assert.ok(
    upload.includes("queryResumableStatus(fetchImpl, uploadUrl, total, getToken, attemptController.signal)"),
    "a dropped chunk must ask Drive what it already has before retrying",
  );
});

test("stored backup error is sanitised at the choke point, never raw (auto-backup.ts)", () => {
  const auto = read("frontend/src/auto-backup.ts");
  const publishFn = auto.slice(
    auto.indexOf("function publishStatus"),
    auto.indexOf("export function markAutomaticBackupCompleted"),
  );
  assert.ok(
    publishFn.includes("driveUserFacingError"),
    "publishStatus must sanitise the stored error so raw java.net text can never be stored",
  );
  // The manual path must clear a stale error when a fresh attempt starts.
  assert.ok(
    auto.includes("export function markDriveUploadStarted"),
    "a markDriveUploadStarted helper must exist",
  );
  const screen = read("frontend/app/backup-restore.tsx");
  const manual = screen.slice(screen.indexOf("const uploadCurrentBackupToDrive"));
  assert.ok(
    manual.includes("markDriveUploadStarted()"),
    "manual Backup now must clear the old error before starting",
  );
  assert.ok(
    manual.includes("driveUserFacingError(e)"),
    "manual Backup now must show the sanitised error, not e.message",
  );
});

test("Drive popup shows when the stored error was recorded (offline.tsx)", () => {
  // Without a time, a stored 09:25 error looks current forever after
  // a rebuild. The popup must show the last status-change time.
  const offline = read("frontend/src/offline.tsx");
  const dotBlock = offline.slice(offline.indexOf("function DriveBackupDot"));
  assert.match(dotBlock, /Last update:/, "Drive popup must show a last-update time");
  assert.ok(
    dotBlock.includes("if (value.at) setLastAt(value.at)"),
    "the last-update time must be kept for error/pending/uploading, not only backed_up",
  );
});

test("stuck-pending watchdog: a hung upload is cleared and retried, never stranded (auto-backup.ts)", () => {
  // 2026-12-10: "Drive backup pending · 18 change(s)", Status:
  // pending, Last update 7:32:53 PM, no error. One hung fetch (the
  // folder check / session creation / token renewal had NO timeout)
  // left driveUploading true forever, and every later attempt
  // early-returned on `if (driveUploading) return;` — including the
  // Retry button and the AppState/NetInfo recovery paths.
  const auto = read("frontend/src/auto-backup.ts");
  // The watchdog exists and uses the 10-minute attempt deadline.
  assert.ok(auto.includes("export function resetStaleUpload"), "a resetStaleUpload watchdog must exist");
  assert.match(
    auto,
    /now - uploadStartedAt <= DRIVE_UPLOAD_ATTEMPT_TIMEOUT_MS/,
    "the watchdog must compare the attempt age against the deadline",
  );
  assert.ok(
    auto.includes("uploadStartedAt = Date.now()"),
    "the attempt start time must be recorded when an upload starts",
  );
  // Clearing a stale attempt must publish a timeout error and arm a retry.
  const watchdog = auto.slice(auto.indexOf("export function resetStaleUpload"));
  assert.ok(watchdog.includes('publishStatus(\n    "error"'), "the watchdog must publish a timeout error");
  assert.match(watchdog, /armDriveRetryTimer\(\{ allowBackground: true \}\)/, "the watchdog must arm a retry");
  // A late-settling hung attempt must not clear a newer attempt's flag.
  assert.ok(auto.includes("uploadAttemptId"), "attempts must carry an id so a late finally cannot clobber a new attempt");
  assert.match(
    auto,
    /if \(uploadAttemptId === myAttempt\) \{\s*driveUploading = false;/s,
    "the upload finally must only clear the flag for its own attempt",
  );
  // The watchdog must be called from every path that can hit the
  // stranded flag: the upload early-return, the retry timer armer,
  // the AppState/NetInfo recovery path, and a periodic check.
  const uploadFn = auto.slice(auto.indexOf("async function uploadLatestToDrive"));
  assert.ok(auto.includes("if (!resetStaleUpload()) return;"), "the upload early-return must clear a stale attempt first");
  assert.ok(auto.includes("resetStaleUpload();\n  // A timer armed"), "armDriveRetryTimer must clear a stale flag before deciding");
  assert.ok(auto.includes("const watchdogTimer = setInterval"), "a periodic watchdog must run while changes are pending");
  assert.match(auto, /setInterval\(\(\) => \{\s*if \(driveDirty \|\| driveUploading\) resetStaleUpload\(\);\s*\}, 60_000\)/s, "the watchdog must check every 60 s");
  assert.ok(auto.includes("clearInterval(watchdogTimer)"), "the watchdog timer must be cleared on cleanup");
});

test("Retry backup always forces a fresh attempt when anything is pending (auto-backup.ts)", () => {
  // The old retry did nothing unless the in-memory driveDirty flag
  // was true — and that flag is restored asynchronously at module
  // load, so tapping Retry right after launch could no-op.
  const auto = read("frontend/src/auto-backup.ts");
  const retryFn = auto.slice(auto.indexOf("export function retryAutomaticGoogleDriveBackup"));
  assert.ok(!retryFn.includes("if (driveDirty) scheduleAutomaticGoogleDriveBackup"), "retry must not no-op on a false in-memory dirty flag");
  assert.ok(retryFn.includes("resetStaleUpload()"), "retry must clear a stale in-flight flag first");
  assert.ok(retryFn.includes("AsyncStorage.getItem(CHANGE_COUNT_KEY)"), "retry must re-read the persisted pending count");
  assert.ok(retryFn.includes("void uploadLatestToDrive()"), "retry must call the upload directly, not the 7 s debounce");
  // But reconnecting with nothing pending must not upload a duplicate.
  assert.ok(retryFn.includes('if (!driveDirty && !driveUploading) return;'), "retry with nothing pending must still do nothing");
});

test("a new change must not overwrite 'uploading' with 'pending' (auto-backup.ts)", () => {
  const auto = read("frontend/src/auto-backup.ts");
  const scheduleFn = auto.slice(auto.indexOf("export function scheduleAutomaticGoogleDriveBackup"));
  assert.match(
    scheduleFn,
    /if \(!driveUploading\) publishStatus\("pending"\)/,
    "schedule must not publish pending while an upload is in flight",
  );
});

test("last successful backup survives later changes (auto-backup.ts, offline.tsx)", () => {
  // The old popup only showed the success time while status was
  // "backed_up", so it read "Not recorded yet" the moment a new
  // change arrived — even if a backup had succeeded an hour earlier.
  const auto = read("frontend/src/auto-backup.ts");
  assert.ok(auto.includes('const LAST_SUCCESS_KEY = "ssm.last-drive-backup-at"'), "the success time must have a stored key");
  assert.ok(auto.includes("lastSuccessfulAt"), "the status record must carry the last success time");
  assert.match(auto, /publishStatus\("backed_up"\)/, "a success must publish backed_up");
  const completed = auto.slice(auto.indexOf("export function markAutomaticBackupCompleted"));
  assert.ok(completed.includes("AsyncStorage.setItem(LAST_SUCCESS_KEY, lastSuccessfulAt)"), "completing a backup must persist the success time");
  const status = auto.slice(auto.indexOf("export async function getAutomaticBackupStatus"));
  assert.ok(status.includes("lastSuccessfulAt"), "getAutomaticBackupStatus must return the last success time");
  assert.ok(status.includes("uploadStale"), "getAutomaticBackupStatus must report whether the in-flight upload is stale");
  const offline = read("frontend/src/offline.tsx");
  const dotBlock = offline.slice(offline.indexOf("function DriveBackupDot"));
  assert.match(
    dotBlock,
    /Last successful backup: \{lastSuccessfulAt \?/,
    "the popup must show the stored success time whenever one exists, not only when backed_up",
  );
  // Retry stays enabled for a stale upload, disabled only for a fresh one.
  assert.ok(dotBlock.includes("(status === \"uploading\" && !uploadStale)"), "the Retry button must stay enabled for a stale upload");
});

test("Drive calls and token renewal are time-boxed, never hung forever (google-drive.ts)", () => {
  // driveFetch (folder check / create, session creation) and the
  // native token renewal had no timeout at all — one hung call
  // stranded the whole backup with no error and no retry.
  const drive = read("frontend/src/google-drive.ts");
  assert.ok(drive.includes("DRIVE_FETCH_TIMEOUT_MS"), "Drive calls must have a timeout constant");
  assert.match(drive, /fetch\(url, \{ \.\.\.init, headers, signal: fetchController\.signal \}\)/, "driveFetch must abort its fetch on timeout");
  assert.ok(drive.includes("withTimeout("), "token renewal must race against a timeout");
  assert.match(drive, /withTimeout\(\s*refreshNativeAccessToken\(/s, "native token renewal must be time-boxed");
  assert.match(drive, /withTimeout(?:<[^>]+>)?\(\s*AuthSession\.refreshAsync\(/s, "OAuth refresh must be time-boxed");
});

test("backup JSON is compact, not pretty-printed (auto-backup.ts)", () => {
  // Pretty-printing roughly doubles the upload size; on H+ every byte
  // is minutes. Restore parses either form; backup_version is unchanged.
  const auto = read("frontend/src/auto-backup.ts");
  assert.ok(!auto.includes("}, null, 2)"), "no backup JSON must be pretty-printed");
  assert.ok(auto.includes('backup_version:3') || auto.includes("backup_version: 3"), "backup_version must be unchanged");
});

test("a chunk Drive never confirms is reported as not accepted (drive-resumable-upload.ts)", () => {
  const upload = read("frontend/src/drive-resumable-upload.ts");
  assert.ok(upload.includes("did not accept the backup chunk"), "a 308 with no Range three times must surface as chunk-not-accepted, not a generic stall");
  assert.ok(upload.includes("DRIVE_UPLOAD_ATTEMPT_TIMEOUT_MS"), "the uploader must have an attempt-level deadline");
  assert.match(upload, /attemptTimeoutMs = DRIVE_UPLOAD_ATTEMPT_TIMEOUT_MS/, "the attempt deadline must default to 10 minutes");
});

test("single-file backup: one folder, one file, updated in place (google-drive.ts)", () => {
  // 2026-12-11: the user's Drive had 13 separate "Surgical Store
  // Backups" folders (Sep 28, Oct 18, Oct 20, Oct 27, Nov 4, Nov 22,
  // Nov 24, Nov 25, Nov 28, Nov 30, Dec 3, Dec 4, Dec 8), each with
  // its own backup file, because every upload created a new
  // timestamped file — and the folder could be re-created too. The
  // user confirmed: "one file — update the same file every time".
  // From now on there is ONE folder and ONE file, updated in place.
  const drive = read("frontend/src/google-drive.ts");

  // The canonical file has one fixed name — no timestamp, no suffix.
  assert.ok(
    drive.includes('export const DRIVE_BACKUP_FILE_NAME = "SurgicalStore-Single-Backup.json"'),
    "the canonical backup file must have one fixed name",
  );
  const uploadFn = drive.slice(drive.indexOf("async function uploadBackupToGoogleDriveOnce"));
  assert.ok(
    !uploadFn.includes("uniqueName"),
    "the upload must never build a timestamped unique file name again",
  );
  assert.ok(
    !uploadFn.includes("Date.now()"),
    "the upload must never stamp a new file name per attempt",
  );

  // An existing file is UPDATED, not re-created: the Drive API's
  // resumable-update path is PATCH on the file id. A missing file is
  // created once, with POST on the collection URL.
  assert.ok(
    uploadFn.includes('method: isUpdate ? "PATCH" : "POST"'),
    "an existing file must be updated with PATCH, a missing file created with POST",
  );
  assert.ok(
    uploadFn.includes("upload/drive/v3/files/${encodeURIComponent(existingFileId"),
    "the update session must address the existing file id",
  );
  assert.ok(
    uploadFn.includes("getOrCreateBackupFile(folderId)"),
    "the upload must resolve the canonical file before starting a session",
  );
  assert.ok(
    uploadFn.includes("SecureStore.setItemAsync(FILE_KEY, fileId)"),
    "the canonical file id must be persisted after a successful upload",
  );
  // The chunked uploader is unchanged: a failed mid-upload update
  // leaves the previous revision intact, because Drive only commits
  // a new revision when the final chunk returns 200/201.
  assert.ok(
    uploadFn.includes("uploadResumableBytes("),
    "the update must still go through the chunked resumable uploader",
  );

  // Folder lookup: deterministic pick (most recently modified), and a
  // failed search must NEVER fall through to creating a folder — that
  // is how the 13 duplicates were made.
  const findFolder = drive.slice(
    drive.indexOf("async function findExistingBackupFolder"),
    drive.indexOf("async function getOrCreateBackupFolder"),
  );
  assert.ok(findFolder.includes("orderBy=modifiedTime desc"), "the folder pick must be the most recently modified folder");
  assert.ok(findFolder.includes("pageSize=100"), "the folder search must page widely enough to see all duplicates");
  assert.ok(!findFolder.includes("} catch {") && !findFolder.includes("} catch ("), "a failed folder search must throw, not be caught and return null to trigger a create");
  assert.ok(findFolder.includes("backup folder search failed"), "a failed folder search must name the real failure");

  // File lookup: persisted id first, then exact-name search in the
  // folder, then Drive-wide — and never a second file while the first
  // still exists.
  assert.ok(
    drive.includes("async function getOrCreateBackupFile"),
    "a canonical-file resolver must exist",
  );
  const fileFn = drive.slice(drive.indexOf("async function getOrCreateBackupFile"));
  assert.ok(
    drive.includes("name = '${DRIVE_BACKUP_FILE_NAME}'"),
    "the file must be found by exact name, never by a timestamp pattern",
  );
  assert.ok(fileFn.includes("return cached"), "a verified persisted file id must be reused");
  assert.ok(fileFn.includes("return inFolder"), "a file found in the folder must be reused");
  assert.ok(!drive.includes("findBackupFileAnywhere"), "must not adopt a file from an old duplicate folder");
  assert.ok(fileFn.includes("data.parents.includes(folderId)"), "cached file must live in the new single folder");
  assert.match(
    fileFn,
    /catch \{\s*return cached;\s*\}/,
    "a failed file-id check must keep the cached file id, not delete it",
  );
  assert.ok(
    fileFn.includes("await SecureStore.deleteItemAsync(FILE_KEY)"),
    "only a Drive response showing the file is gone may drop the cached file id",
  );
  // First run (no file anywhere) and deleted file/folder: exactly one
  // create, via the upload session — the resolver returns null and
  // the upload creates it once.
  assert.ok(fileFn.includes("return null;"), "no file anywhere must resolve to null so the upload creates it exactly once");
  assert.ok(
    drive.includes("await SecureStore.deleteItemAsync(FILE_KEY)"),
    "disconnecting must clear the cached file id so a reconnect re-discovers it",
  );

  // Restore must try the single file first: it is updated in place,
  // so its createdTime stays at its first creation while its
  // modifiedTime is always the latest backup.
  const listFn = drive.slice(drive.indexOf("export async function listGoogleDriveBackups"));
  assert.ok(listFn.includes("orderBy=modifiedTime desc"), "the backup list must order by modified time so the updated single file is tried first");
});

test("backup uploads in chunks with resume, never one PUT with a whole-file timeout (google-drive.ts)", () => {
  // 2026-12-10: "uploading then says not upload retry". The old code
  // sent the whole JSON in one PUT with a 120 s abort; the JSON embeds
  // every receipt photo as base64, so on a slow connection it took
  // longer than 120 s, was aborted, and the retry restarted from byte
  // 0 — a backup needing more than 120 s could never finish. A 308
  // from the status check was also treated as a failure and the
  // session thrown away. The upload must go in chunks with resume.
  const drive = read("frontend/src/google-drive.ts");
  assert.ok(
    drive.includes("uploadResumableBytes("),
    "uploadBackupToGoogleDrive must use the chunked resumable uploader",
  );
  assert.ok(
    !drive.includes("120_000"),
    "there must be no whole-upload 120 s abort left: a slow upload must not be killed at 120 s",
  );
  assert.ok(
    drive.includes('"X-Upload-Content-Length"'),
    "session creation must declare the total size up front",
  );
  // A dead session (404) must get ONE fresh session and one more try,
  // not fail the backup outright.
  assert.match(
    drive,
    /session-dead[\s\S]{0,400}sessionAttempt === 0/s,
    "a dead session must be retried once with a fresh session",
  );
  // The folder check must not drop the cached folder id on a thrown
  // (network/auth) error — that created a duplicate "Surgical Store
  // Backups" folder on every flaky attempt.
  const folderFn = drive.slice(drive.indexOf("async function getOrCreateBackupFolder"));
  assert.match(
    folderFn,
    /catch \{\s*return cached;\s*\}/,
    "a failed folder check must keep the cached folder id, not delete it",
  );
});

test("one NEW folder/file, every path serialized through one coordinator", () => {
  const drive = read("frontend/src/google-drive.ts");
  const auto = read("frontend/src/auto-backup.ts");
  const screen = read("frontend/app/backup-restore.tsx");
  const offline = read("frontend/src/offline.tsx");
  // Distinct names cannot collide with the 13 old folders/files.
  assert.ok(drive.includes('export const DRIVE_BACKUP_FOLDER_NAME = "Surgical Store Single Backup"'));
  assert.ok(drive.includes('export const DRIVE_BACKUP_FILE_NAME = "SurgicalStore-Single-Backup.json"'));
  assert.ok(drive.includes('"ssm.google-drive.single-folder.v1"'), "new folder id key forces a fresh folder after this fix");
  assert.ok(drive.includes('"ssm.google-drive.single-file.v1"'), "new file id key forces a fresh file after this fix");
  assert.ok(!drive.includes('const BACKUP_FOLDER_NAME = "Surgical Store Backups"'), "must not reuse an old duplicate folder");
  // Drive-level queue: overlapping callers can never both create.
  assert.ok(drive.includes("let driveUploadQueue"), "Drive uploads must be serialized");
  assert.ok(drive.includes("driveUploadQueue.then(run, run)"), "second upload must wait for the first");
  // Only auto-backup coordinator calls the Drive uploader.
  assert.equal((auto.match(/uploadBackupToGoogleDrive\(/g) || []).length, 1, "exactly one upload call site, inside the coordinator");
  assert.ok(auto.includes("export function uploadDriveBackupNow"), "shared coordinator must exist");
  assert.ok(auto.includes('uploadDriveBackupNow(async () => json, { source: "daily" })'), "daily must use coordinator");
  assert.ok(screen.includes('uploadDriveBackupNow(makeBackup, { source: "manual" })'), "manual must use coordinator");
  assert.ok(!screen.includes("Creates a new dated backup"), "screen must not promise a new dated file");
  // Auto reliability: capped debounce, no preflight abort, daily guard.
  assert.ok(auto.includes("nextAutoBackupDelayMs(firstPendingAt, now, delayMs)"), "debounce must be capped from first pending change");
  assert.ok(auto.includes("STILL attempt the upload"), "auto must not abort on preflight problem while manual succeeds");
  assert.ok(auto.includes("if (dailyBackupRunning) return dailyBackupRunning;"), "daily must be single-flight");
  assert.ok(auto.includes("DAILY_RETRY_MIN_INTERVAL_MS"), "failed daily must not rerun every minute");
  assert.ok(auto.includes("const today = localDateStamp(now);"), "daily date must be local, not UTC");
  // Popup proves which target/build is running.
  assert.ok(offline.includes("Drive file: {backupTarget}"), "popup must show exact Drive folder/file");
  assert.ok(auto.includes("backupBuild: DRIVE_BACKUP_BUILD_MARKER"), "status must carry build marker");
});
