import AsyncStorage from "@react-native-async-storage/async-storage";
import { dehydrate } from "@tanstack/react-query";
import { AppState } from "react-native";
import NetInfo from "@react-native-community/netinfo";
import { storage } from "@/src/utils/storage";
import * as FileSystem from "expo-file-system/legacy";
import { hasGoogleDriveConnection, uploadBackupToGoogleDrive } from "@/src/google-drive";
import { queryClient } from "@/src/query-client";
import { readPersistedQueryCache, writePersistedQueryCache, safeGetItem } from "@/src/cache-persistence";

const PREFIX = "ssm.";
const WHOLESALE_KEY = "surgical-store.wholesale.v1";
const LAST_AUTO = "ssm.autoBackup.last";
const AUTO_DIR_KEY = "ssm.auto-backup-dir";
const AUTO_DIR = FileSystem.documentDirectory ? FileSystem.documentDirectory + "auto-backups/" : null;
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

/** Strip large binary/base64 fields so offline cache stays under practical size. */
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

/**
 * Persist a live cache only when it does not erase a previously populated
 * business cache. Empty server responses during startup/outage must never
 * replace the last locally recoverable snapshot.
 */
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
    (k) => k !== "ssm.qcache.v1" && ((k.startsWith(PREFIX) && !SESSION_KEYS.has(k) && !k.startsWith("ssm.form-draft.")) || k === WHOLESALE_KEY),
  );
  const saved: Record<string, string> = {};
  // Read values individually. Oversized single rows still throw CursorWindow;
  // skip those keys so automatic Drive/phone backups can still succeed.
  for (const key of keys) {
    try {
      const value = await safeGetItem(key);
      if (value !== null) saved[key] = value;
    } catch (error) {
      console.warn("[backup] Skipping storage key " + key, error);
    }
  }
  try {
    const cache = await readPersistedQueryCache();
    // Never put 10–50MB cache into the Drive/phone JSON (upload fails + CursorWindow risk).
    // The file-based cache on device remains the offline source of truth.
    if (cache !== null && cache.length <= 8_000_000) saved["ssm.qcache.v1"] = cache;
    else if (cache !== null) console.warn("[backup] Omitting oversized query cache from backup JSON (" + cache.length + " bytes); file cache kept on device");
  } catch (error) {
    console.warn("[backup] Query cache could not be included in automatic backup", error);
  }
  return saved;
}

async function writeAutoBackup() {
  if (!AUTO_DIR) return;
  try {
    await FileSystem.makeDirectoryAsync(AUTO_DIR, { intermediates: true });
  } catch {}
  const json = await buildBackupJson();
  const name = `auto-${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
  await FileSystem.writeAsStringAsync(AUTO_DIR + name, json, { encoding: FileSystem.EncodingType.UTF8 });
  await storage.setItem(LAST_AUTO, new Date().toISOString());
  // Keep only the newest few local auto-backups
  try {
    const files = await FileSystem.readDirectoryAsync(AUTO_DIR);
    const autos = files.filter((f) => f.startsWith("auto-") && f.endsWith(".json")).sort();
    for (const old of autos.slice(0, Math.max(0, autos.length - 5))) {
      try { await FileSystem.deleteAsync(AUTO_DIR + old, { idempotent: true }); } catch {}
    }
  } catch {}
}

async function buildBackupJson(): Promise<string> {
  // If the live cache is temporarily empty, persistLiveQueryCacheSafely keeps
  // the previous populated snapshot on disk.
  await persistLiveQueryCacheSafely();
  const storageMap = await readBackupStorage();
  return JSON.stringify(
    {
      app: "surgical-store",
      backup_version: 3,
      created_at: new Date().toISOString(),
      storage: storageMap,
    },
    null,
    2,
  );
}

function publishStatus(status: AutoBackupStatus, error?: string) {
  void storage.setItem(AUTO_STATUS_KEY, {
    status,
    at: new Date().toISOString(),
    error: error ?? null,
  });
}

export function markAutomaticBackupCompleted() {
  driveDirty = false;
  pendingChangeCount = 0;
  void storage.setItem(CHANGE_COUNT_KEY, 0);
  publishStatus("backed_up");
}

const statusListeners = new Set<(status: AutoBackupStatus) => void>();

export function subscribeAutomaticBackupStatus(listener: (status: AutoBackupStatus) => void) {
  statusListeners.add(listener);
  return () => { statusListeners.delete(listener); };
}

function notifyStatus(status: AutoBackupStatus) {
  statusListeners.forEach((l) => {
    try { l(status); } catch {}
  });
}

export async function getAutomaticBackupStatus(): Promise<{ status: AutoBackupStatus; at: string | null; pendingChanges: number; error: string | null }> {
  const value = await storage.getItem<{ status: AutoBackupStatus; at: string; error: string | null }>(AUTO_STATUS_KEY, null as any);
  const pending = (await storage.getItem<number>(CHANGE_COUNT_KEY, 0)) ?? 0;
  if (!value) return { status: "idle", at: null, pendingChanges: pending, error: null };
  return { status: value.status, at: value.at ?? null, pendingChanges: pending, error: value.error ?? null };
}

async function uploadLatestToDrive() {
  if (!(await hasGoogleDriveConnection())) return;
  const net = await NetInfo.fetch();
  if (!(net.isConnected && net.isInternetReachable !== false)) return;
  try {
    publishStatus("uploading");
    notifyStatus("uploading");
    const json = await buildBackupJson();
    await uploadBackupToGoogleDrive(json, "SurgicalStore-Auto-Backup.json");
    markAutomaticBackupCompleted();
    await storage.setItem("ssm.last-drive-backup-at", new Date().toISOString());
    notifyStatus("backed_up");
  } catch (e: any) {
    const msg = e?.message || String(e);
    console.warn("[auto-backup] Drive backup failed", msg);
    publishStatus("error", msg);
    notifyStatus("error");
  }
}

export function scheduleAutomaticGoogleDriveBackup(delayMs = 7000) {
  driveDirty = true;
  driveRevision += 1;
  const rev = driveRevision;
  pendingChangeCount += 1;
  void storage.setItem(CHANGE_COUNT_KEY, pendingChangeCount);
  publishStatus("pending");
  notifyStatus("pending");
  setTimeout(() => {
    if (rev !== driveRevision) return;
    void uploadLatestToDrive();
  }, delayMs);
}

export function retryAutomaticGoogleDriveBackup() {
  void uploadLatestToDrive();
}

export async function runDailyAutoBackup() {
  try {
    await writeAutoBackup();
  } catch (e) {
    console.warn("[auto-backup] daily local backup failed", e);
  }
  try {
    await uploadLatestToDrive();
  } catch (e) {
    console.warn("[auto-backup] daily drive backup failed", e);
  }
}

export function startDailyAutoBackup() {
  const retryIfReady = () => {
    if (driveDirty) void uploadLatestToDrive();
  };
  const timer = setInterval(() => {
    void runDailyAutoBackup();
  }, 1000 * 60 * 60 * 12);
  const appStateSubscription = AppState.addEventListener("change", (state) => {
    if (state === "active") retryIfReady();
    if (state === "background" || state === "inactive") void persistLiveQueryCacheSafely();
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
