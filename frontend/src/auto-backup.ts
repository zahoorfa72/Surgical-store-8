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
    // Drop data-URI / huge base64 strings (receipt photos, attachments).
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
    // Avoid embedding a 10–50MB cache in the Drive JSON (upload + CursorWindow risk).
    // File-based cache on device remains the source of truth for offline restore.
    if (cache !== null && cache.length <= 8_000_000) saved["ssm.qcache.v1"] = cache;
    else if (cache !== null) console.warn("[backup] Omitting oversized query cache from Drive/phone JSON (" + cache.length + " bytes); file cache retained on device");
  } catch (error) {
    console.warn("[backup] Query cache could not be included in automatic backup", error);
  }
  return saved;
}

async function makeBackupJson(): Promise<string> {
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

export async function scheduleAutomaticGoogleDriveBackup(delayMs = 2500) {
  driveDirty = true;
  driveRevision += 1;
  const rev = driveRevision;
  pendingChangeCount += 1;
  try {
    await storage.setItem(CHANGE_COUNT_KEY, pendingChangeCount);
    await storage.setItem(AUTO_STATUS_KEY, { status: "pending", at: new Date().toISOString(), error: null });
  } catch {}
  setTimeout(() => {
    if (rev !== driveRevision) return;
    void runAutomaticGoogleDriveBackup();
  }, delayMs);
}

export async function runAutomaticGoogleDriveBackup() {
  if (!(await hasGoogleDriveConnection())) return;
  const net = await NetInfo.fetch();
  if (!(net.isConnected && net.isInternetReachable !== false)) return;
  try {
    await storage.setItem(AUTO_STATUS_KEY, { status: "uploading", at: new Date().toISOString(), error: null });
    const json = await makeBackupJson();
    await uploadBackupToGoogleDrive(json, "SurgicalStore-Auto-Backup.json");
    markAutomaticBackupCompleted();
    await storage.setItem("ssm.last-drive-backup-at", new Date().toISOString());
    await storage.setItem(AUTO_STATUS_KEY, { status: "backed_up", at: new Date().toISOString(), error: null });
    driveDirty = false;
    pendingChangeCount = 0;
    await storage.setItem(CHANGE_COUNT_KEY, 0);
  } catch (e: any) {
    const msg = e?.message || String(e);
    console.warn("[auto-backup] Drive backup failed", msg);
    try {
      await storage.setItem(AUTO_STATUS_KEY, { status: "error", at: new Date().toISOString(), error: msg });
    } catch {}
  }
}

export function markAutomaticBackupCompleted() {
  driveDirty = false;
}

export async function getAutomaticBackupStatus(): Promise<{ status: AutoBackupStatus; at: string | null; error: string | null }> {
  const value = await storage.getItem<{ status: AutoBackupStatus; at: string; error: string | null }>(AUTO_STATUS_KEY, null as any);
  if (!value) return { status: "idle", at: null, error: null };
  return { status: value.status, at: value.at ?? null, error: value.error ?? null };
}

export function subscribeAutomaticBackupStatus(cb: (status: AutoBackupStatus) => void): () => void {
  let active = true;
  const timer = setInterval(() => {
    void getAutomaticBackupStatus().then((v) => {
      if (active) cb(v.status);
    });
  }, 2000);
  return () => {
    active = false;
    clearInterval(timer);
  };
}

export async function persistLiveQueryCacheOnBackground() {
  AppState.addEventListener("change", (state) => {
    if (state === "background" || state === "inactive") {
      void persistLiveQueryCacheSafely();
    }
  });
}
