import AsyncStorage from "@react-native-async-storage/async-storage";
import * as FileSystem from "expo-file-system/legacy";
import { Platform } from "react-native";
import { requireNativeModule } from "expo-modules-core";

const CACHE_KEY = "ssm.qcache.v1";
const CACHE_FILE = FileSystem.documentDirectory
  ? FileSystem.documentDirectory + "surgical-store-query-cache-v1.json"
  : null;
const CACHE_PREVIOUS_FILE = CACHE_FILE ? CACHE_FILE + ".previous" : null;
const CACHE_TEMP_FILE = CACHE_FILE ? CACHE_FILE + ".recovering" : null;

type LegacyRecoveryModule = {
  copyValueToFile(key: string, destinationPath: string): Promise<number>;
};

function getLegacyRecoveryModule(): LegacyRecoveryModule | null {
  if (Platform.OS !== "android") return null;
  try {
    return requireNativeModule<LegacyRecoveryModule>("LegacyStorageRecovery");
  } catch (error) {
    console.warn("[cache] Native legacy SQLite recovery module is unavailable", error);
    return null;
  }
}

async function writeCacheFileSafely(raw: string, preserveCurrent = true): Promise<void> {
  if (!CACHE_FILE || !CACHE_TEMP_FILE || !CACHE_PREVIOUS_FILE) {
    throw new Error("Private cache file storage is unavailable.");
  }

  const current = await FileSystem.getInfoAsync(CACHE_FILE);
  if (current.exists && preserveCurrent) {
    // The current file remains intact if rotating the previous copy fails.
    const previousInfo = await FileSystem.getInfoAsync(CACHE_PREVIOUS_FILE);
    if (previousInfo.exists) await FileSystem.deleteAsync(CACHE_PREVIOUS_FILE, { idempotent: true });
    await FileSystem.copyAsync({ from: CACHE_FILE, to: CACHE_PREVIOUS_FILE });
  }

  await FileSystem.writeAsStringAsync(CACHE_TEMP_FILE, raw, {
    encoding: FileSystem.EncodingType.UTF8,
  });
  const verify = await FileSystem.readAsStringAsync(CACHE_TEMP_FILE, {
    encoding: FileSystem.EncodingType.UTF8,
  });
  if (verify !== raw) {
    throw new Error("The new offline cache failed its write verification; the previous copy was kept.");
  }

  if (current.exists) await FileSystem.deleteAsync(CACHE_FILE, { idempotent: true });
  await FileSystem.moveAsync({ from: CACHE_TEMP_FILE, to: CACHE_FILE });
}

async function readCacheFile(path: string): Promise<string | null> {
  try {
    const info = await FileSystem.getInfoAsync(path);
    if (!info.exists) return null;
    const raw = await FileSystem.readAsStringAsync(path, {
      encoding: FileSystem.EncodingType.UTF8,
    });
    // A truncated/corrupt cache must never be hydrated or copied over a good one.
    JSON.parse(raw);
    return raw;
  } catch (error) {
    console.warn("[cache] Could not read a cache file", path, error);
    return null;
  }
}

function isCursorWindowError(error: unknown): boolean {
  const msg = String((error as any)?.message ?? error ?? "");
  return /CursorWindow|Row too big|SQLiteBlobTooBig/i.test(msg);
}

/**
 * Keep the potentially multi-megabyte React Query snapshot out of Android
 * AsyncStorage's SQLite table. Recover old oversized rows using SQL substr()
 * chunks so no individual CursorWindow result is larger than 64K characters.
 */
export async function readPersistedQueryCache(): Promise<string | null> {
  if (Platform.OS !== "web" && CACHE_FILE) {
    const current = await readCacheFile(CACHE_FILE);
    if (current !== null) return current;

    const previous = CACHE_PREVIOUS_FILE ? await readCacheFile(CACHE_PREVIOUS_FILE) : null;
    if (previous !== null) {
      // Restore the verified previous snapshot without discarding it.
      await writeCacheFileSafely(previous, false);
      return previous;
    }

    // This is the critical migration for devices whose old cache row is too
    // large for AsyncStorage.getItem()/CursorWindow to return.
    const nativeRecovery = getLegacyRecoveryModule();
    if (nativeRecovery && CACHE_TEMP_FILE && CACHE_PREVIOUS_FILE) {
      try {
        await nativeRecovery.copyValueToFile(CACHE_KEY, CACHE_TEMP_FILE);
        const recovered = await readCacheFile(CACHE_TEMP_FILE);
        if (recovered === null) throw new Error("The recovered legacy cache is not valid JSON.");
        const damagedFile = await FileSystem.getInfoAsync(CACHE_FILE);
        if (damagedFile.exists) {
          await FileSystem.copyAsync({ from: CACHE_FILE, to: CACHE_FILE + ".corrupt" });
          await FileSystem.deleteAsync(CACHE_FILE, { idempotent: true });
        }
        await FileSystem.moveAsync({ from: CACHE_TEMP_FILE, to: CACHE_FILE });
        // Keep two verified file copies before deleting the oversized SQLite
        // row. Deleting by key does not read the value through CursorWindow.
        const oldPrevious = await FileSystem.getInfoAsync(CACHE_PREVIOUS_FILE);
        if (oldPrevious.exists) await FileSystem.deleteAsync(CACHE_PREVIOUS_FILE, { idempotent: true });
        await FileSystem.copyAsync({ from: CACHE_FILE, to: CACHE_PREVIOUS_FILE });
        const verifiedPrevious = await readCacheFile(CACHE_PREVIOUS_FILE);
        if (verifiedPrevious !== recovered) {
          throw new Error("The second recovery copy failed verification; the original SQLite row was retained.");
        }
        try { await AsyncStorage.removeItem(CACHE_KEY); } catch (error) {
          // The two verified files are now authoritative; a failed cleanup
          // must not make a successful recovery look like data loss.
          console.warn("[cache] Recovered cache is safe, but the old SQLite row could not be removed", error);
        }
        return recovered;
      } catch (error) {
        console.warn("[cache] Chunked SQLite cache recovery failed; preserving the original row unless both file copies were verified", error);
      }
    }
  }

  try {
    const legacy = await AsyncStorage.getItem(CACHE_KEY);
    if (legacy && Platform.OS !== "web" && CACHE_FILE) {
      await writeCacheFileSafely(legacy);
      // Remove only after AsyncStorage returned the full value and the file
      // copy was read back and verified successfully.
      try { await AsyncStorage.removeItem(CACHE_KEY); } catch (error) {
        console.warn("[cache] Migrated cache file is verified, but the legacy row could not be removed", error);
      }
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
    JSON.parse(raw);
    await writeCacheFileSafely(raw);
    // Do not delete the legacy SQLite key here: it remains a recovery
    // source until readPersistedQueryCache verifies two file copies.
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
  // Retain the legacy SQLite key as a recovery source. The restore workflow
  // must not clear a cache simply because an imported backup lacks one.
  if (CACHE_FILE) {
    try {
      await FileSystem.deleteAsync(CACHE_FILE, { idempotent: true });
    } catch {}
  }
  if (CACHE_PREVIOUS_FILE) {
    try { await FileSystem.deleteAsync(CACHE_PREVIOUS_FILE, { idempotent: true }); } catch {}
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
