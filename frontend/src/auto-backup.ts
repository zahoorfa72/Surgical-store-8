import AsyncStorage from "@react-native-async-storage/async-storage";
import { dehydrate } from "@tanstack/react-query";
import { AppState } from "react-native";
import NetInfo from "@react-native-community/netinfo";
import { storage } from "@/src/utils/storage";
import * as FileSystem from "expo-file-system/legacy";
import { checkGoogleDriveConnection, uploadBackupToGoogleDrive } from "@/src/google-drive";
import { queryClient } from "@/src/query-client";
import { readPersistedQueryCache, writePersistedQueryCache, safeGetItem } from "@/src/cache-persistence";
import { collectPhotosForBackup } from "@/src/photo-storage";
import {
  DRIVE_RETRY_INITIAL_MS,
  nextDriveRetryDelayMs,
  shouldMarkDailyBackupComplete,
  driveUserFacingError,
} from "@/src/drive-backup-policy";
import { DRIVE_UPLOAD_ATTEMPT_TIMEOUT_MS } from "@/src/drive-resumable-upload";

const PREFIX = "ssm.";
const WHOLESALE_KEY = "surgical-store.wholesale.v1";
const LAST_AUTO = "ssm.autoBackup.last";
const AUTO_DIR_KEY = "ssm.auto-backup-dir";
const AUTO_DIR = FileSystem.documentDirectory ? FileSystem.documentDirectory + "auto-backups/" : null;
const SESSION_KEYS = new Set(["ssm.token", "ssm.user", "ssm.vault", "ssm.connectionmode.v2"]);
const AUTO_STATUS_KEY = "ssm.auto-drive-backup-status.v1";
const LAST_SUCCESS_KEY = "ssm.last-drive-backup-at";
export type AutoBackupStatus = "idle" | "pending" | "uploading" | "backed_up" | "error";
const CHANGE_COUNT_KEY = "ssm.auto-drive-backup-change-count.v1";
let pendingChangeCount = 0;
let driveDirty = false;
let driveRevision = 0;
// The last time a Drive backup actually succeeded. Kept in memory and
// in AsyncStorage so the popup can show it even after new changes
// arrive (the old popup only showed it while status was "backed_up",
// so it read "Not recorded yet" the moment anything changed).
let lastSuccessfulAt: string | null = null;

function countCachedRows(value: unknown, depth = 0): number {
  if (depth > 12 || value == null) return 0;
  if (Array.isArray(value)) return value.length + value.reduce((sum, item) => sum + countCachedRows(item, depth + 1), 0);
  if (typeof value === "object") return Object.values(value as Record<string, unknown>).reduce((sum, item) => sum + countCachedRows(item, depth + 1), 0);
  return 0;
}

function cacheBusinessRecordCount(raw: string | null): number {
  if (!raw) return 0;
  try {
    const cache = JSON.parse(raw);
    // Count every query that holds data, whatever its fetch status: a query
    // refetching after an invalidate, or erroring while keeping previous
    // data, still holds readable business records.
    return (Array.isArray(cache?.queries) ? cache.queries : []).reduce(
      (sum: number, query: any) => sum + (query?.state?.data !== undefined ? countCachedRows(query.state.data) : 0),
      0,
    );
  } catch {
    return 0;
  }
}

/**
 * Persist a live cache only when it does not erase a previously populated
 * business cache. Empty server responses during startup/outage must never
 * replace the last locally recoverable snapshot.
 */
/** Strip large binary/base64 so offline cache does not grow to tens of MB. */
function stripHeavyFields(value: unknown, depth = 0): unknown {
  if (depth > 14 || value == null) return value;
  if (typeof value === "string") {
    if (value.length > 50_000 && (/^data:|^[A-Za-z0-9+/\n\r]{200,}=*$/.test(value.slice(0, 300)))) {
      return "[omitted-large-payload]";
    }
    return value;
  }
  if (Array.isArray(value)) return value.map((v) => stripHeavyFields(v, depth + 1));
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (/^(image|photo|receipt|attachment|logo|signature)_?(data|base64|uri)?$/i.test(k) && typeof v === "string" && v.length > 8_000) {
        out[k] = "[omitted-large-payload]";
      } else {
        out[k] = stripHeavyFields(v, depth + 1);
      }
    }
    return out;
  }
  return value;
}

export async function persistLiveQueryCacheSafely(): Promise<boolean> {
  const liveCache = dehydrate(queryClient, { shouldDehydrateQuery: (q) => q.state.status === "success" });
  const nextRaw = JSON.stringify(stripHeavyFields(liveCache));
  let previousRaw: string | null = null;
  let previousUnreadable = false;
  try {
    previousRaw = await readPersistedQueryCache();
  } catch (error) {
    previousUnreadable = true;
    // Never block backup or app flow on an unreadable legacy SQLite row.
    // File-based cache (or an empty live cache) is preferred over crashing.
    console.warn("[backup] Previous cache unreadable (likely CursorWindow); continuing with live cache.", error);
    previousRaw = null;
  }
  if (!previousUnreadable && cacheBusinessRecordCount(previousRaw) > 0 && cacheBusinessRecordCount(nextRaw) === 0) {
    console.warn("[backup] Preserving populated local cache because the live query cache is empty.");
    return false;
  }
  await writePersistedQueryCache(nextRaw);
  return true;
}

async function readBackupStorage(): Promise<Record<string, string>> {
  const keys = (await AsyncStorage.getAllKeys()).filter(
    (k) =>
      k !== "ssm.qcache.v1"
      && !k.startsWith("ssm.paymentReceipt.")
      && !k.startsWith("ssm.photo.")
      && ((k.startsWith(PREFIX) && !SESSION_KEYS.has(k) && !k.startsWith("ssm.form-draft.")) || k === WHOLESALE_KEY),
  );
  const saved: Record<string, string> = {};
  // Read values individually. Oversized single rows still throw CursorWindow;
  // skip those keys so automatic Drive/phone backups can still succeed.
  for (const key of keys) {
    try {
      const value = await safeGetItem(key);
      if (value !== null && !(value.startsWith("data:image") && value.length > 8000)) saved[key] = value;
    } catch (error) {
      console.warn("[backup] Skipping storage key " + key, error);
    }
  }
  try {
    const cache = await readPersistedQueryCache();
    if (cache !== null && cache.length <= 8_000_000) saved["ssm.qcache.v1"] = cache;
    else if (cache !== null) console.warn("[backup] Omitting oversized query cache from backup JSON (" + cache.length + " bytes); file cache kept on device");
  } catch (error) {
    console.warn("[backup] Query cache could not be included in automatic backup", error);
  }
  try {
    Object.assign(saved, await collectPhotosForBackup());
  } catch (error) {
    console.warn("[backup] Photos could not be included in automatic backup", error);
  }
  return saved;
}
void AsyncStorage.getItem(CHANGE_COUNT_KEY).then((raw) => { const n = Number(raw ?? 0); if (Number.isFinite(n) && n > 0) { pendingChangeCount = n; driveDirty = true; } }).catch(() => {});
void AsyncStorage.getItem(LAST_SUCCESS_KEY).then((raw: string | null) => { if (raw) lastSuccessfulAt = raw; }).catch(() => {});

async function writeAutoBackup() {
  if (!AUTO_DIR) return;
  await FileSystem.makeDirectoryAsync(AUTO_DIR, { intermediates: true });
  // If the live cache is temporarily empty, persistLiveQueryCacheSafely keeps
  // the previous populated snapshot. Back up that preserved snapshot instead.
  await persistLiveQueryCacheSafely();
  const saved = await readBackupStorage();
  const d = new Date();
  const pad=(n:number)=>String(n).padStart(2,"0");
  const stamp = `${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())}-06-00`;
  // Compact JSON (no pretty-print): the pretty-printed backup roughly
  // doubles the upload size, and on H+ every byte is minutes. Restore
  // parses either form, and backup_version is unchanged.
  const json = JSON.stringify({app:"surgical-store",backup_version:3,created_at:new Date().toISOString(),storage: saved});
  const selectedDir = await storage.getItem<string | null>(AUTO_DIR_KEY, null);
  if (selectedDir) {
    try {
      const uri = await FileSystem.StorageAccessFramework.createFileAsync(selectedDir, `SurgicalStore-Auto-${stamp}.json`, "application/json");
      await FileSystem.writeAsStringAsync(uri, json, {encoding: FileSystem.EncodingType.UTF8});
    } catch {
      const file = AUTO_DIR + `SurgicalStore-Auto-${stamp}.json`;
      await FileSystem.writeAsStringAsync(file, json, {encoding: FileSystem.EncodingType.UTF8});
    }
  } else {
    const file = AUTO_DIR + `SurgicalStore-Auto-${stamp}.json`;
    await FileSystem.writeAsStringAsync(file, json, {encoding: FileSystem.EncodingType.UTF8});
  }
  // R2: the day is marked complete ONLY when the Drive upload actually
  // succeeded. A failed upload must retry later the same day via the
  // 60 s daily interval, not wait until tomorrow.
  let driveUploaded = false;
  try {
    const driveCheck = await checkGoogleDriveConnection();
    if (driveCheck.connected) {
      await uploadBackupToGoogleDrive(json, `SurgicalStore-Auto-${stamp}.json`);
      driveUploaded = true;
      markAutomaticBackupCompleted();
    } else {
      // Show the real reason (expired login / not set up / network)
      // instead of looking idle. A plain "not connected" (never
      // connected) keeps the original message.
      publishStatus(
        "error",
        driveCheck.problem ??
          "Google Drive is not connected. Reconnect Google Drive to resume daily backups.",
      );
      driveDirty = true;
    }
  } catch (e) {
    // Local backup remains the source of truth if Drive is unavailable.
    console.warn("[backup] Google Drive upload skipped", e);
    publishStatus("error", e instanceof Error ? e.message : String(e));
  }
  if (shouldMarkDailyBackupComplete(driveUploaded)) {
    await AsyncStorage.setItem(LAST_AUTO, d.toISOString().slice(0,10));
  }
  // Keep only the newest 7 automatic backups.
  const files = (await FileSystem.readDirectoryAsync(AUTO_DIR)).filter(x => x.endsWith(".json")).sort().reverse();
  for (const old of files.slice(7)) { try { await FileSystem.deleteAsync(AUTO_DIR + old, {idempotent:true}); } catch {} }
}

async function buildBackupJson(): Promise<string> {
  // A false result means the old populated cache was preserved; it is still
  // the correct recovery source to include in this snapshot.
  await persistLiveQueryCacheSafely();
  const saved = await readBackupStorage();
  // Compact JSON (no pretty-print) — see writeAutoBackup: roughly
  // halves the upload size on a slow connection.
  return JSON.stringify({
    app: "surgical-store",
    backup_version: 3,
    created_at: new Date().toISOString(),
    storage: saved,
  });
}

let driveTimer: ReturnType<typeof setTimeout> | null = null;
let driveUploading = false;
// When the in-flight attempt started (Date.now()), or null when no
// attempt is in flight. See resetStaleUpload below.
let uploadStartedAt: number | null = null;
// Monotonic id of the in-flight attempt. A hung attempt that settles
// late must not clear a newer attempt's flag in its finally block:
// the finally only clears when its id is still the current one.
let uploadAttemptId = 0;
// R1: backoff for a failed auto-upload. Starts at 30 s, doubles on each
// consecutive failure, capped at 5 min. Reset on a successful upload so
// the next failure starts again at 30 s.
let driveRetryDelayMs = DRIVE_RETRY_INITIAL_MS;

function resetDriveRetryDelay() {
  driveRetryDelayMs = DRIVE_RETRY_INITIAL_MS;
}

/**
 * Stuck-pending watchdog (2026-12-10: "Drive backup pending · 18
 * change(s)", Status: pending, Last update 7:32:53 PM, no error).
 *
 * Root cause: nothing except the chunk PUTs had a timeout. If a folder
 * check, session creation, or token renewal hung on a flaky H+
 * connection, uploadLatestToDrive() never settled, its finally never
 * ran, driveUploading stayed true forever, the retry timer was never
 * armed, and every later attempt — including the Retry button and the
 * AppState/NetInfo recovery paths — early-returned on
 * `if (driveUploading) return;`. One hung fetch stranded the backup
 * permanently, with no error shown and no way to retry from the UI.
 *
 * If an attempt has run longer than the attempt deadline, force the
 * flag clear, publish a timeout error (the login is kept), and arm
 * the retry timer — so a hung promise can never strand the flag.
 * Returns true when it cleared a stale attempt.
 */
export function resetStaleUpload(now = Date.now()): boolean {
  if (!driveUploading || uploadStartedAt === null) return false;
  if (now - uploadStartedAt <= DRIVE_UPLOAD_ATTEMPT_TIMEOUT_MS) return false;
  driveUploading = false;
  uploadStartedAt = null;
  // A late-settling hung attempt must not clear the next attempt's
  // flag when its finally runs: bump the id so its finally no-ops.
  uploadAttemptId += 1;
  driveDirty = true;
  publishStatus(
    "error",
    "Google Drive backup timed out — the connection is too slow to finish the backup. Your login is still saved and the backup will retry.",
  );
  armDriveRetryTimer({ allowBackground: true });
  return true;
}

function armDriveRetryTimer(options?: { allowBackground?: boolean }) {
  // A stale in-flight flag must never block a retry: clear it first.
  resetStaleUpload();
  // A timer armed in the background still fires when the app returns to
  // the foreground; the upload itself re-checks AppState and re-arms if
  // the app is still backgrounded, so a backgrounded attempt is never
  // silently dropped. Without allowBackground, only arm while active.
  if (driveTimer || driveUploading) return;
  if (AppState.currentState !== "active" && !options?.allowBackground) return;
  const delay = driveRetryDelayMs;
  driveRetryDelayMs = nextDriveRetryDelayMs(driveRetryDelayMs);
  driveTimer = setTimeout(() => {
    driveTimer = null;
    void uploadLatestToDrive();
  }, delay);
}

/**
 * Record a failed Drive upload from any caller (auto-upload, daily
 * backup, or the manual "Backup now" button): mark changes pending,
 * show the error on the Backup screen, and arm the retry timer so the
 * upload retries on its own instead of waiting for another edit.
 */
export function noteDriveUploadFailed(error: unknown) {
  driveDirty = true;
  publishStatus("error", error instanceof Error ? error.message : String(error));
  armDriveRetryTimer({ allowBackground: true });
}

const statusListeners = new Set<(status: AutoBackupStatus) => void>();

function publishStatus(status: AutoBackupStatus, error?: string) {
  const at = new Date().toISOString();
  // Single choke point for the stored error: never store a raw
  // exception (e.g. a Java UnknownHostException from a fetch outside
  // driveFetch) as the user-facing error. driveUserFacingError maps
  // it to "could not be reached" / "not set up" / "login expired",
  // and keeps informative messages (e.g. the record-count block).
  const userError =
    status === "error" ? driveUserFacingError(error ?? "Google Drive upload failed") : null;
  // The last successful backup time rides in every status record, so
  // the popup can show it even after new changes arrive (the old
  // popup only showed it while status was "backed_up", so it read
  // "Not recorded yet" the moment anything changed).
  void AsyncStorage.setItem(AUTO_STATUS_KEY, JSON.stringify({ status, at, pendingChanges: pendingChangeCount, error: userError, lastSuccessfulAt }));
  statusListeners.forEach((listener) => listener(status));
}

/**
 * A fresh upload attempt (e.g. manual "Backup now") has started: clear
 * any stored error so the popup never shows an old failure while a new
 * upload is in flight. Previously the manual path never published
 * "uploading", so a stale error from hours earlier stayed on screen
 * until the attempt finished.
 */
export function markDriveUploadStarted() {
  publishStatus("uploading");
}

export function markAutomaticBackupCompleted() {
  // Do not mark the backup healthy if another edit arrived during the upload.
  if (driveDirty) {
    publishStatus("pending");
    if (!driveTimer && !driveUploading) {
      driveTimer = setTimeout(() => {
        driveTimer = null;
        void uploadLatestToDrive();
      }, 1200);
    }
    return;
  }
  pendingChangeCount = 0;
  resetDriveRetryDelay();
  if (driveTimer) clearTimeout(driveTimer);
  driveTimer = null;
  void AsyncStorage.setItem(CHANGE_COUNT_KEY, "0");
  // Record the success where the popup can read it later: the auto
  // path never wrote ssm.last-drive-backup-at before (only the manual
  // path did), so the popup could never show a past success.
  lastSuccessfulAt = new Date().toISOString();
  void AsyncStorage.setItem(LAST_SUCCESS_KEY, lastSuccessfulAt);
  publishStatus("backed_up");
}

export function subscribeAutomaticBackupStatus(listener: (status: AutoBackupStatus) => void) {
  statusListeners.add(listener);
  void AsyncStorage.getItem(AUTO_STATUS_KEY).then((raw) => {
    try { listener((JSON.parse(raw || "{}")?.status as AutoBackupStatus) || "idle"); } catch { listener("idle"); }
  });
  return () => statusListeners.delete(listener);
}

export async function getAutomaticBackupStatus(): Promise<{ status: AutoBackupStatus; at: string | null; pendingChanges: number; error: string | null; lastSuccessfulAt: string | null; uploadStale: boolean }> {
  try {
    const raw = await AsyncStorage.getItem(AUTO_STATUS_KEY);
    const value = JSON.parse(raw || "{}");
    return {
      status: (value?.status as AutoBackupStatus) || "idle",
      at: value?.at || null,
      pendingChanges: Number(value?.pendingChanges ?? pendingChangeCount) || 0,
      error: typeof value?.error === "string" ? value.error : null,
      lastSuccessfulAt:
        typeof value?.lastSuccessfulAt === "string" ? value.lastSuccessfulAt : lastSuccessfulAt,
      // True only when an attempt has been in flight longer than the
      // attempt deadline: the Retry button uses this to stay enabled
      // for a stale upload while staying disabled for a fresh one.
      uploadStale:
        driveUploading &&
        uploadStartedAt !== null &&
        Date.now() - uploadStartedAt > DRIVE_UPLOAD_ATTEMPT_TIMEOUT_MS,
    };
  } catch { return { status: "idle", at: null, pendingChanges: pendingChangeCount, error: null, lastSuccessfulAt, uploadStale: false }; }
}

async function uploadLatestToDrive() {
  if (AppState.currentState !== "active") {
    // Do not drop this attempt: the 7 s timer fired while the app was
    // backgrounded. Keep the change pending and arm a retry timer, so
    // the upload runs when the app is active again instead of waiting
    // for another edit or an AppState change that may never come.
    driveDirty = true;
    publishStatus("pending");
    armDriveRetryTimer({ allowBackground: true });
    return;
  }
  if (driveUploading) {
    // A stale attempt (hung fetch, see resetStaleUpload) must not
    // block this one: clear it and fall through to start fresh. A
    // genuinely fresh upload still returns here, untouched.
    if (!resetStaleUpload()) return;
  }
  driveUploading = true;
  uploadStartedAt = Date.now();
  const myAttempt = ++uploadAttemptId;
  const revisionAtStart = driveRevision;
  publishStatus("uploading");
  try {
    const driveCheck = await checkGoogleDriveConnection();
    if (!driveCheck.connected) {
      driveDirty = true;
      // A real problem (expired login, missing setup, network) is an
      // error the user can act on; simply never having connected Drive
      // is just "waiting".
      if (driveCheck.problem) publishStatus("error", driveCheck.problem);
      else publishStatus("pending");
      return;
    }
    const json = await buildBackupJson();
    await uploadBackupToGoogleDrive(json, "SurgicalStore-Auto-Backup.json");
    if (driveRevision !== revisionAtStart) {
      driveDirty = true;
      publishStatus("pending");
      if (driveTimer) clearTimeout(driveTimer);
      driveTimer = setTimeout(() => {
        driveTimer = null;
        void uploadLatestToDrive();
      }, 1200);
    } else {
      driveDirty = false;
      resetDriveRetryDelay();
      markAutomaticBackupCompleted();
    }
  } catch (error) {
    driveDirty = true;
    publishStatus("error", error instanceof Error ? error.message : String(error));
  } finally {
    // Only clear the flag if this attempt is still the current one:
    // a hung attempt that settles after the watchdog cleared it (and
    // a newer attempt started) must not clobber the new attempt.
    if (uploadAttemptId === myAttempt) {
      driveUploading = false;
      uploadStartedAt = null;
    }
    // R1: a failed upload (or no Drive connection) retries on a timer
    // with backoff, without needing a new edit. Successful uploads
    // clear driveDirty above, so this is a no-op for them. If another
    // timer is already armed (e.g. the 1.2 s follow-up timer),
    // armDriveRetryTimer() leaves it alone. Allow background arming so
    // a failure that happens as the app backgrounds is not dropped.
    if (driveDirty) armDriveRetryTimer({ allowBackground: true });
  }
}

export function scheduleAutomaticGoogleDriveBackup(delayMs = 7000) {
  // A stale in-flight flag must never block this change's upload.
  resetStaleUpload();
  driveDirty = true;
  driveRevision += 1;
  pendingChangeCount += 1;
  void AsyncStorage.setItem(CHANGE_COUNT_KEY, String(pendingChangeCount));
  // Do not publish "pending" while an upload is in flight: the old
  // code overwrote "uploading" in the UI, so a change arriving during
  // an upload made the popup read "pending" and look stuck.
  if (!driveUploading) publishStatus("pending");
  if (driveTimer) clearTimeout(driveTimer);
  driveTimer = setTimeout(() => {
    driveTimer = null;
    void uploadLatestToDrive();
  }, delayMs);
}

export function retryAutomaticGoogleDriveBackup() {
  // 2026-12-10: retry was a silent no-op in exactly the stuck case —
  // it did nothing unless the in-memory driveDirty flag was true, and
  // that flag is restored asynchronously at module load, so tapping
  // Retry right after launch could no-op. Retry must always force a
  // fresh attempt when there is anything to upload: clear a stale
  // in-flight flag, re-read the persisted pending count (the
  // in-memory flag may not be restored yet), reset the backoff, and
  // call the upload directly instead of the 7 s debounce. If a
  // genuinely fresh upload is in flight, uploadLatestToDrive returns
  // early and nothing is disturbed. If nothing is pending and no
  // upload is stuck, it still does nothing — reconnecting must not
  // upload a duplicate backup.
  const wasStale = resetStaleUpload();
  if (driveTimer) clearTimeout(driveTimer);
  driveTimer = null;
  void AsyncStorage.getItem(CHANGE_COUNT_KEY)
    .then((raw: string | null) => {
      const n = Number(raw ?? 0);
      if (Number.isFinite(n) && n > 0) {
        pendingChangeCount = n;
        driveDirty = true;
      }
      if (!driveDirty && !driveUploading) return;
      resetDriveRetryDelay();
      void uploadLatestToDrive();
    })
    .catch(() => {
      if (driveDirty || wasStale) {
        resetDriveRetryDelay();
        void uploadLatestToDrive();
      }
    });
}

export async function runDailyAutoBackup(options?: { fromBackground?: boolean }) {
  // R4: the background daily task runs while the app is backgrounded, so
  // it must not bail out on AppState !== "active". Foreground callers
  // (startup + the 60 s interval) keep the old behaviour.
  if (AppState.currentState !== "active" && !options?.fromBackground) return;
  try {
    const now = new Date();
    if (now.getHours() < 6) return;
    const today = now.toISOString().slice(0,10);
    const last = await AsyncStorage.getItem(LAST_AUTO);
    if (last === today) return;
    await writeAutoBackup();
  } catch {
    // Automatic backup must never block or crash the app.
  }
}

export function startDailyAutoBackup() {
  void runDailyAutoBackup();
  // R3: a cold start with pending changes must trigger an upload. The
  // pending count is restored from storage asynchronously at module
  // load, so re-read it here instead of trusting the in-memory flag,
  // which may not have been restored yet when _layout mounts.
  void (async () => {
    try {
      const raw = await AsyncStorage.getItem(CHANGE_COUNT_KEY);
      const n = Number(raw ?? 0);
      if (Number.isFinite(n) && n > 0) {
        pendingChangeCount = n;
        driveDirty = true;
        if (AppState.currentState === "active" && !driveTimer && !driveUploading) {
          driveTimer = setTimeout(() => {
            driveTimer = null;
            void uploadLatestToDrive();
          }, 2000);
        } else {
          publishStatus("pending");
        }
      }
    } catch {
      // Never block startup on the pending-count read.
    }
  })();
  const timer = setInterval(() => void runDailyAutoBackup(), 60_000);
  // Stuck-pending watchdog: every 60 s, while changes are pending,
  // check whether an upload attempt has been in flight longer than
  // the attempt deadline. A hung fetch strands driveUploading forever
  // (its finally never runs), so without this periodic check the only
  // recovery would be another edit, an AppState change, or an app
  // restart — none of which the user can rely on.
  const watchdogTimer = setInterval(() => {
    if (driveDirty) resetStaleUpload();
  }, 60_000);
  const retryIfReady = () => {
    // A stale in-flight flag must never block this recovery path.
    resetStaleUpload();
    if (AppState.currentState !== "active" || !driveDirty || driveUploading) return;
    if (driveTimer) clearTimeout(driveTimer);
    driveTimer = setTimeout(() => {
      driveTimer = null;
      void uploadLatestToDrive();
    }, 1500);
  };
  const appStateSubscription = AppState.addEventListener("change", (state) => {
    if (state === "active") retryIfReady();
  });
  const networkSubscription = NetInfo.addEventListener((state) => {
    if (state.isConnected && state.isInternetReachable !== false) retryIfReady();
  });
  return () => {
    clearInterval(timer);
    clearInterval(watchdogTimer);
    appStateSubscription.remove();
    networkSubscription();
  };
}
