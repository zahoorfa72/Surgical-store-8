import AsyncStorage from "@react-native-async-storage/async-storage";
import * as FileSystem from "expo-file-system/legacy";
import { Platform } from "react-native";

const CACHE_KEY = "ssm.qcache.v1";
const CACHE_FILE = FileSystem.documentDirectory
  ? FileSystem.documentDirectory + "surgical-store-query-cache-v1.json"
  : null;

function isCursorWindowError(error: unknown): boolean {
  const msg = String((error as any)?.message ?? error ?? "");
  return /CursorWindow|Row too big|SQLiteBlobTooBig/i.test(msg);
}

/**
 * Keep the potentially multi-megabyte React Query snapshot out of Android
 * AsyncStorage's SQLite table. SQLite CursorWindow cannot return a single
 * oversized row; app files do not have that per-row limitation.
 */
export async function readPersistedQueryCache(): Promise<string | null> {
  if (Platform.OS !== "web" && CACHE_FILE) {
    try {
      const info = await FileSystem.getInfoAsync(CACHE_FILE);
      if (info.exists) {
        return await FileSystem.readAsStringAsync(CACHE_FILE, {
          encoding: FileSystem.EncodingType.UTF8,
        });
      }
    } catch (error) {
      console.warn("[cache] File cache read failed; checking legacy storage", error);
    }
  }

  try {
    const legacy = await AsyncStorage.getItem(CACHE_KEY);
    if (legacy && Platform.OS !== "web" && CACHE_FILE) {
      // Migrate only after the file write succeeds. Never remove the old copy
      // before a durable replacement exists.
      await FileSystem.writeAsStringAsync(CACHE_FILE, legacy, {
        encoding: FileSystem.EncodingType.UTF8,
      });
      try {
        await AsyncStorage.removeItem(CACHE_KEY);
      } catch {}
    }
    return legacy;
  } catch (error) {
    // Oversized legacy SQLite row: do not crash backup/startup. Leave the
    // unreadable row alone until a populated file-based cache replaces it.
    if (isCursorWindowError(error)) {
      console.warn(
        "[cache] Legacy cache is too large for Android SQLite CursorWindow; using file cache only",
        error,
      );
      return null;
    }
    console.warn(
      "[cache] Legacy cache is unreadable; preserving it until a populated replacement is safely written",
      error,
    );
    return null;
  }
}

export async function writePersistedQueryCache(raw: string): Promise<void> {
  if (Platform.OS !== "web" && CACHE_FILE) {
    await FileSystem.writeAsStringAsync(CACHE_FILE, raw, {
      encoding: FileSystem.EncodingType.UTF8,
    });
    // Delete only the legacy row after the complete file has been written.
    // Removal can itself throw CursorWindow on some Android builds when the
    // row is oversized; never fail the write because of that.
    try {
      await AsyncStorage.removeItem(CACHE_KEY);
    } catch (error) {
      console.warn("[cache] Could not remove oversized legacy SQLite cache row", error);
    }
    return;
  }
  // Web / no file system: avoid writing multi-MB payloads into AsyncStorage.
  if (raw.length > 1_500_000) {
    console.warn(
      "[cache] Skipping AsyncStorage write for oversized query cache (" +
        raw.length +
        " bytes)",
    );
    return;
  }
  await AsyncStorage.setItem(CACHE_KEY, raw);
}

export async function removePersistedQueryCache(): Promise<void> {
  try {
    await AsyncStorage.removeItem(CACHE_KEY);
  } catch {}
  if (CACHE_FILE) {
    try {
      await FileSystem.deleteAsync(CACHE_FILE, { idempotent: true });
    } catch {}
  }
}

/**
 * Safely read one AsyncStorage key. On Android CursorWindow overflow, return
 * null instead of throwing so backup/restore can continue with other keys.
 */
export async function safeGetItem(key: string): Promise<string | null> {
  try {
    return await AsyncStorage.getItem(key);
  } catch (error) {
    if (isCursorWindowError(error)) {
      console.warn("[storage] Skipping oversized AsyncStorage key:", key, error);
      return null;
    }
    throw error;
  }
}
