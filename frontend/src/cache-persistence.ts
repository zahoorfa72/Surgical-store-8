import AsyncStorage from "@react-native-async-storage/async-storage";
import * as FileSystem from "expo-file-system/legacy";
import { Platform } from "react-native";

const CACHE_KEY = "ssm.qcache.v1";
const CACHE_FILE = FileSystem.documentDirectory
  ? FileSystem.documentDirectory + "surgical-store-query-cache-v1.json"
  : null;

/**
 * Keep the potentially multi-megabyte React Query snapshot out of Android
 * AsyncStorage's SQLite table. SQLite CursorWindow cannot return a single
 * oversized row; app files do not have that per-row limitation.
 */
export async function readPersistedQueryCache(): Promise<string | null> {
  if (Platform.OS !== "web" && CACHE_FILE) {
    try {
      const info = await FileSystem.getInfoAsync(CACHE_FILE);
      if (info.exists) return await FileSystem.readAsStringAsync(CACHE_FILE, { encoding: FileSystem.EncodingType.UTF8 });
    } catch (error) {
      console.warn("[cache] File cache read failed; checking legacy storage", error);
    }
  }

  try {
    const legacy = await AsyncStorage.getItem(CACHE_KEY);
    if (legacy && Platform.OS !== "web" && CACHE_FILE) {
      // Migrate only after the file write succeeds. Never remove the old copy
      // before a durable replacement exists.
      await FileSystem.writeAsStringAsync(CACHE_FILE, legacy, { encoding: FileSystem.EncodingType.UTF8 });
      await AsyncStorage.removeItem(CACHE_KEY);
    }
    return legacy;
  } catch (error) {
    console.warn("[cache] Legacy cache is unreadable; preserving it until a populated replacement is safely written", error);
    throw new Error("The existing offline cache is too large for Android SQLite to read. Connect online once to rebuild it safely, then retry backup.");
  }
}

export async function writePersistedQueryCache(raw: string): Promise<void> {
  if (Platform.OS !== "web" && CACHE_FILE) {
    await FileSystem.writeAsStringAsync(CACHE_FILE, raw, { encoding: FileSystem.EncodingType.UTF8 });
    // Delete only the legacy row after the complete file has been written.
    try { await AsyncStorage.removeItem(CACHE_KEY); } catch {}
    return;
  }
  await AsyncStorage.setItem(CACHE_KEY, raw);
}

export async function removePersistedQueryCache(): Promise<void> {
  try { await AsyncStorage.removeItem(CACHE_KEY); } catch {}
  if (CACHE_FILE) {
    try { await FileSystem.deleteAsync(CACHE_FILE, { idempotent: true }); } catch {}
  }
}
