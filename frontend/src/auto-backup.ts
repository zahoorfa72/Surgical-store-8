import AsyncStorage from "@react-native-async-storage/async-storage";
import { dehydrate } from "@tanstack/react-query";
import { AppState } from "react-native";
import NetInfo from "@react-native-community/netinfo";
import { storage } from "@/src/utils/storage";
import * as FileSystem from "expo-file-system/legacy";
import { hasGoogleDriveConnection, uploadBackupToGoogleDrive } from "@/src/google-drive";
import { queryClient } from "@/src/query-client";
import { readPersistedQueryCache, writePersistedQueryCache } from "@/src/cache-persistence";

const PREFIX = "ssm.";
const WHOLESALE_KEY = "surgical-store.wholesale.v1";
const LAST_AUTO = "ssm.autoBackup.last";
const AUTO_DIR_KEY = "ssm.auto-backup-dir";
const AUTO_DIR = FileSystem.documentDirectory ? FileSystem.documentDirectory + "auto-backups/" : null;
const RECOVERY_DIR = FileSystem.documentDirectory ? FileSystem.documentDirectory + "recovery-backups/" : null;
const SESSION_KEYS = new Set(["ssm.token", "ssm.user", "ssm.vault", "ssm.connectionmode.v2"]);
const AUTO_STATUS_KEY = "ssm.auto-drive-backup-status.v1";
export type AutoBackupStatus = "idle" | "pending" | "uploading" | "backed_up" | "error";
const CHANGE_COUNT_KEY = "ssm.auto-drive-backup-change-count.v1";
let pendingChangeCount = 0;
let driveDirty = false;
let driveRevision = 0;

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
    return (Array.isArray(cache?.queries) ? cache.queries : []).reduce(
      (sum: number, query: any) => sum + (query?.state?.status === "success" ? countCachedRows(query.state.data) : 0),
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
export async function persistLiveQueryCacheSafely(): Promise<boolean> {
  const liveCache = dehydrate(queryClient, { shouldDehydrateQuery: (q) => q.state.status === "success" });
  const nextRaw = JSON.stringify(liveCache);
  let previousRaw: string | null = null;
  let previousUnreadable = false;
  try {
    previousRaw = await readPersistedQueryCache();
  } catch (error) {
    previousUnreadable = true;
    // An unreadable legacy SQLite row is the only remaining copy on some
    // installations. Never replace or delete it with a partial live cache,
    // even if the live cache contains a few records.
    console.warn("[backup] Refusing to overwrite an unreadable legacy cache.", error);
    throw error;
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
    (k) => k !== "ssm.qcache.v1" && ((k.startsWith(PREFIX) && !SESSION_KEYS.has(k) && !k.startsWith("ssm.form-draft.")) || k === WHOLESALE_KEY),
  );
  const saved: Record<string, string> = {};
  // Read values individually: multiGet can overflow Android SQLite CursorWindow.
  for (const key of keys) {
    try {
      const value = await AsyncStorage.getItem(key);
      if (value !== null) saved[key] = value;
    } catch (error) {
      throw new Error("Backup could not read storage key " + key + ": " + String(error));
    }
  }
  const cache = await readPersistedQueryCache();
  if (cache !== null) saved["ssm.qcache.v1"] = cache;
  return saved;
}
void AsyncStorage.getItem(CHANGE_COUNT_KEY).then((raw) => { const n = Number(raw ?? 0); if (Number.isFinite(n) && n > 0) { pendingChangeCount = n; driveDirty = true; } }).catch(() => {});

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
  const json = JSON.stringify({app:"surgical-store",backup_version:3,created_at:new Date().toISOString(),storage: saved}, null, 2);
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
  try {
    if (await hasGoogleDriveConnection()) {
      await uploadBackupToGoogleDrive(json, `SurgicalStore-Auto-${stamp}.json`);
      markAutomaticBackupCompleted();
    }
  } catch (e) {
    // Local backup remains the source of truth if Drive is unavailable.
    console.warn("[backup] Google Drive upload skipped", e);
  }
  await AsyncStorage.setItem(LAST_AUTO, d.toISOString().slice(0,10));
  // Keep only the newest 7 automatic backups.
  const files = (await FileSystem.readDirectoryAsync(AUTO_DIR)).filter(x => x.endsWith(".json")).sort().reverse();
  for (const old of files.slice(7)) { try { await FileSystem.deleteAsync(AUTO_DIR + old, {idempotent:true}); } catch {} }
}

async function buildBackupJson(): Promise<string> {
  // A false result means the old populated cache was preserved; it is still
  // the correct recovery source to include in this snapshot.
  await persistLiveQueryCacheSafely();
  const saved = await readBackupStorage();
  return JSON.stringify({
    app: "surgical-store",
    backup_version: 3,
    created_at: new Date().toISOString(),
    storage: saved,
  });
}

async function writeLocalRecoverySnapshot(json: string): Promise<void> {
  if (!RECOVERY_DIR) throw new Error("Private local recovery storage is unavailable.");
  await FileSystem.makeDirectoryAsync(RECOVERY_DIR, { intermediates: true });
  const latest = RECOVERY_DIR + "SurgicalStore-Recovery-Latest.json";
  const previous = RECOVERY_DIR + "SurgicalStore-Recovery-Previous.json";
  const temp = RECOVERY_DIR + "SurgicalStore-Recovery-Writing.tmp";

  const latestInfo = await FileSystem.getInfoAsync(latest);
  if (latestInfo.exists) {
    const previousInfo = await FileSystem.getInfoAsync(previous);
    if (previousInfo.exists) await FileSystem.deleteAsync(previous, { idempotent: true });
    await FileSystem.copyAsync({ from: latest, to: previous });
  }

  await FileSystem.writeAsStringAsync(temp, json, { encoding: FileSystem.EncodingType.UTF8 });
  const verified = await FileSystem.readAsStringAsync(temp, { encoding: FileSystem.EncodingType.UTF8 });
  if (verified !== json) {
    throw new Error("Local recovery snapshot verification failed; the previous snapshot was retained.");
  }
  if (latestInfo.exists) await FileSystem.deleteAsync(latest, { idempotent: true });
  await FileSystem.moveAsync({ from: temp, to: latest });
}

let driveTimer: ReturnType<typeof setTimeout> | null = null;
let driveUploading = false;
const statusListeners = new Set<(status: AutoBackupStatus) => void>();

function publishStatus(status: AutoBackupStatus, error?: string) {
  const at = new Date().toISOString();
  void AsyncStorage.setItem(AUTO_STATUS_KEY, JSON.stringify({ status, at, pendingChanges: pendingChangeCount, error: error ?? null }));
  statusListeners.forEach((listener) => listener(status));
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
  if (driveTimer) clearTimeout(driveTimer);
  driveTimer = null;
  void AsyncStorage.setItem(CHANGE_COUNT_KEY, "0");
  publishStatus("backed_up");
}

export function subscribeAutomaticBackupStatus(listener: (status: AutoBackupStatus) => void) {
  statusListeners.add(listener);
  void AsyncStorage.getItem(AUTO_STATUS_KEY).then((raw) => {
    try { listener((JSON.parse(raw || "{}")?.status as AutoBackupStatus) || "idle"); } catch { listener("idle"); }
  });
  return () => statusListeners.delete(listener);
}

export async function getAutomaticBackupStatus(): Promise<{ status: AutoBackupStatus; at: string | null; pendingChanges: number; error: string | null }> {
  try {
    const raw = await AsyncStorage.getItem(AUTO_STATUS_KEY);
    const value = JSON.parse(raw || "{}");
    return {
      status: (value?.status as AutoBackupStatus) || "idle",
      at: value?.at || null,
      pendingChanges: Number(value?.pendingChanges ?? pendingChangeCount) || 0,
      error: typeof value?.error === "string" ? value.error : null,
    };
  } catch { return { status: "idle", at: null, pendingChanges: pendingChangeCount, error: null }; }
}

async function uploadLatestToDrive() {
  if (AppState.currentState !== "active") {
    driveDirty = true;
    publishStatus("pending");
    return;
  }
  if (driveUploading) return;
  driveUploading = true;
  const revisionAtStart = driveRevision;
  publishStatus("uploading");
  try {
    // Write a verified private recovery copy before attempting any cloud upload.
    // This protects locally queued/offline data even when Drive is disconnected.
    const json = await buildBackupJson();
    await writeLocalRecoverySnapshot(json);
    if (!(await hasGoogleDriveConnection())) { driveDirty = true; publishStatus("pending"); return; }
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
      markAutomaticBackupCompleted();
    }
  } catch (error) {
    driveDirty = true;
    publishStatus("error", error instanceof Error ? error.message : String(error));
  } finally {
    driveUploading = false;
  }
}

export function scheduleAutomaticGoogleDriveBackup(delayMs = 7000) {
  driveDirty = true;
  driveRevision += 1;
  pendingChangeCount += 1;
  void AsyncStorage.setItem(CHANGE_COUNT_KEY, String(pendingChangeCount));
  publishStatus("pending");
  if (driveTimer) clearTimeout(driveTimer);
  driveTimer = setTimeout(() => {
    driveTimer = null;
    void uploadLatestToDrive();
  }, delayMs);
}

export function retryAutomaticGoogleDriveBackup() {
  if (driveDirty) scheduleAutomaticGoogleDriveBackup(7000);
}

export async function runDailyAutoBackup() {
  if (AppState.currentState !== "active") return;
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
  const timer = setInterval(() => void runDailyAutoBackup(), 60_000);
  const retryIfReady = () => {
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
    appStateSubscription.remove();
    networkSubscription();
  };
}
