import { useEffect, useState } from "react";
import { ActivityIndicator, Alert, Platform, Pressable, ScrollView, Text, TextInput, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useRouter } from "expo-router";
import AsyncStorage from "@react-native-async-storage/async-storage";
import * as DocumentPicker from "expo-document-picker";
import * as FileSystem from "expo-file-system/legacy";
import * as Sharing from "expo-sharing";
import { hydrate } from "@tanstack/react-query";
import { MaterialDesignIcons } from "@react-native-vector-icons/material-design-icons";

import { queryClient } from "@/src/query-client";
import { readPersistedQueryCache, writePersistedQueryCache, removePersistedQueryCache, safeGetItem } from "@/src/cache-persistence";
import { collectPhotosForBackup, restorePhotosFromBackup } from "@/src/photo-storage";
import { storage } from "@/src/utils/storage";
import { useToast } from "@/src/ui";
import { makeStyles, useTheme } from "@/src/theme";
import * as AuthSession from "expo-auth-session";
import * as WebBrowser from "expo-web-browser";
import { hasGoogleDriveConnection, saveGoogleDriveToken, clearGoogleDriveConnection, googleDriveClientId, googleDriveWebClientId, googleDriveRedirectUri, connectGoogleDriveNative, verifyGoogleDriveConnection, GOOGLE_DRIVE_SCOPE, listGoogleDriveBackups, downloadGoogleDriveBackup, setGoogleDriveClientId, getStoredGoogleDriveClientId, isValidGoogleDriveClientId, assertAndroidDriveOAuthClientsCompatible, DRIVE_BACKUP_TARGET_LABEL } from "@/src/google-drive";
import { classifyDriveError, driveUserFacingError } from "@/src/drive-backup-policy";
import { setConnectionMode } from "@/src/api";
import { scheduleAutomaticGoogleDriveBackup, subscribeAutomaticBackupStatus, getAutomaticBackupStatus, persistLiveQueryCacheSafely, markDriveUploadStarted, uploadDriveBackupNow, AutoBackupStatus } from "@/src/auto-backup";


WebBrowser.maybeCompleteAuthSession();

const PREFIX = "ssm.";
const WHOLESALE_KEY = "surgical-store.wholesale.v1"
const BACKUP_VERSION = 3;
const MIN_SUPPORTED_BACKUP_VERSION = 2;

// Authentication/session values belong to the current installation, not the
// business-data backup. Keeping them out prevents an old phone session from
// replacing the current login after restore.
const SESSION_KEYS = new Set(["ssm.token", "ssm.user", "ssm.vault", "ssm.connectionmode.v2"]);

type BackupPayload = {
  app: "surgical-store";
  backup_version: number;
  created_at: string;
  storage: Record<string, string>;
};

function countBackupRows(value: unknown, depth = 0): number {
  if (depth > 12 || value == null) return 0;
  if (Array.isArray(value)) return value.length + value.reduce((sum, item) => sum + countBackupRows(item, depth + 1), 0);
  if (typeof value === "object") return Object.values(value as Record<string, unknown>).reduce((sum, item) => sum + countBackupRows(item, depth + 1), 0);
  return 0;
}

function recoverableBusinessDataCount(payload: BackupPayload): number {
  let count = 0;
  try {
    const cache = JSON.parse(payload.storage["ssm.qcache.v1"] || "{}");
    for (const query of Array.isArray(cache?.queries) ? cache.queries : []) {
      if (query?.state?.status === "success") count += countBackupRows(query.state.data);
    }
  } catch {}
  for (const key of ["ssm.outbox.v1", "ssm.writequeue.v1"]) {
    try {
      const queued = JSON.parse(payload.storage[key] || "[]");
      if (Array.isArray(queued)) count += queued.length;
    } catch {}
  }
  return count;
}

async function makeBackup(): Promise<string> {
  // If the live cache is empty while a populated local cache exists, the
  // safe persistence helper keeps the saved cache in place. Continue backing
  // up that preserved snapshot rather than replacing it with the empty cache.
  await persistLiveQueryCacheSafely();

  const keys = (await AsyncStorage.getAllKeys()).filter((key) =>
    key !== "ssm.qcache.v1"
    && !key.startsWith("ssm.paymentReceipt.")  // photos are files; embedded via collectPhotosForBackup
    && !key.startsWith("ssm.photo.")
    && ((key.startsWith(PREFIX) && !SESSION_KEYS.has(key)) || key === WHOLESALE_KEY));
  const storage: Record<string, string> = {};
  // Read rows one at a time; multiGet can exceed Android SQLite CursorWindow.
  for (const key of keys) {
    try {
      const value = await safeGetItem(key);
      // Skip accidental leftover base64 blobs in AsyncStorage.
      if (value !== null && !(value.startsWith("data:image") && value.length > 8000)) storage[key] = value;
    } catch (error) {
      console.warn("[backup] Skipping storage key " + key, error);
    }
  }
  try {
    const cache = await readPersistedQueryCache();
    // Cap cache size in the JSON; file cache on device remains source of truth.
    if (cache !== null && cache.length <= 8_000_000) storage["ssm.qcache.v1"] = cache;
    else if (cache !== null) console.warn("[backup] Omitting oversized query cache from JSON (" + cache.length + " bytes)");
  } catch (error) {
    console.warn("[backup] Query cache could not be included", error);
  }
  // Photos from mobile storage (not from the offline query cache).
  try {
    const photos = await collectPhotosForBackup();
    Object.assign(storage, photos);
  } catch (error) {
    console.warn("[backup] Photos could not be included", error);
  }
  const payload: BackupPayload = {
    app: "surgical-store",
    backup_version: BACKUP_VERSION,
    created_at: new Date().toISOString(),
    storage,
  };
  return JSON.stringify(payload);
}

function fileName() {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `SurgicalStore-Backup-${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}-${pad(d.getHours())}-${pad(d.getMinutes())}.json`;
}

export default function BackupRestore() {
  const styles = useStyles();
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const [driveConnected, setDriveConnected] = useState(false);
  const [manualClientId, setManualClientId] = useState("");
  const [clientId, setClientId] = useState<string | null>(Platform.OS === "android" ? googleDriveWebClientId() : googleDriveClientId());
  const [autoBackupStatus, setAutoBackupStatus] = useState<AutoBackupStatus>("idle");
  const [lastAutoBackupAt, setLastAutoBackupAt] = useState<string | null>(null);
  const [autoBackupError, setAutoBackupError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    (async () => {
      try {
        const [connected, storedId] = await Promise.all([
          hasGoogleDriveConnection(),
          getStoredGoogleDriveClientId(),
        ]);
        if (!active) return;
        setDriveConnected(connected);
        if (storedId) {
          setManualClientId(storedId);
          if (!clientId) setClientId(storedId);
        }
      } catch {}
    })();
    return () => { active = false; };
  }, []);

  useEffect(() => {
    let active = true;
    const unsubscribe = subscribeAutomaticBackupStatus((status) => {
      if (active) setAutoBackupStatus(status);
    });
    void getAutomaticBackupStatus().then((value) => {
      if (active) {
        setAutoBackupStatus(value.status);
        // Show the last real success whenever one is recorded, not
        // only while status is "backed_up" (2026-12-10: it read "Not
        // recorded yet" the moment a new change arrived).
        setLastAutoBackupAt(value.lastSuccessfulAt);
        setAutoBackupError(value.error);
      }
    });
    const timer = setInterval(() => {
      void getAutomaticBackupStatus().then((value) => {
        if (active) {
          setAutoBackupStatus(value.status);
          if (value.lastSuccessfulAt) setLastAutoBackupAt(value.lastSuccessfulAt);
          setAutoBackupError(value.error);
        }
      });
    }, 2000);
    return () => { active = false; unsubscribe(); clearInterval(timer); };
  }, []);

  const connectGoogleDrive = async () => {
    setBusy(true);
    try {
      const id = (clientId ?? manualClientId.trim() ?? "").trim();
      if (!id) throw new Error("Google Drive OAuth Client ID is not configured.");
      if (!isValidGoogleDriveClientId(id)) throw new Error("Invalid Google Web Client ID. It must look like 123456789012-xxxxxxxx.apps.googleusercontent.com.");
      if (Platform.OS === "android") assertAndroidDriveOAuthClientsCompatible(id);
      await setGoogleDriveClientId(id);
      setClientId(id);

      // Reconnect from a clean slate: drop the old (expired) login and
      // its cached folder first. A cancelled or failed sign-in must not
      // leave a stale token behind that the next upload reports as
      // "login has expired" again. The Drive folder is re-discovered
      // by name on the next successful upload.
      await clearGoogleDriveConnection();

      if (Platform.OS === "android") {
        await connectGoogleDriveNative(id);
      } else {
        const redirectUri = googleDriveRedirectUri();
        const discovery = {
          authorizationEndpoint: "https://accounts.google.com/o/oauth2/v2/auth",
          tokenEndpoint: "https://oauth2.googleapis.com/token",
        };
        const request = await AuthSession.loadAsync(
          {
            clientId: id,
            responseType: AuthSession.ResponseType.Code,
            scopes: [GOOGLE_DRIVE_SCOPE],
            redirectUri,
            usePKCE: true,
            extraParams: { access_type: "offline", prompt: "consent" },
          },
          discovery,
        );
        const result = await request.promptAsync(discovery);
        if (result.type !== "success") {
          toast("Google Drive sign-in was cancelled or not completed.", "error");
          return;
        }
        const code = result.params?.code;
        if (!code || !request.codeVerifier) throw new Error("Google authorization did not return a valid code.");
        const token = await AuthSession.exchangeCodeAsync(
          { clientId: id, code, redirectUri, extraParams: { code_verifier: request.codeVerifier } },
          discovery,
        );
        await saveGoogleDriveToken({
          accessToken: token.accessToken,
          refreshToken: token.refreshToken ?? undefined,
          expiresIn: token.expiresIn,
          issuedAt: token.issuedAt,
          tokenType: token.tokenType,
        });
      }

      // Prove the new login actually works before saying "Connected".
      // The old flow saved the token and reported success without ever
      // calling Drive, so a login that could not upload still looked
      // fine until the first backup failed — an hour later, when the
      // 1-hour token expired and renewal failed.
      try {
        await verifyGoogleDriveConnection();
      } catch (error) {
        if (classifyDriveError(error) === "network") {
          // The login may be fine — Drive just could not be reached
          // right now. Keep it; the backup retry will upload later.
          setDriveConnected(true);
          scheduleAutomaticGoogleDriveBackup(500);
          toast("Google Drive connected, but Drive could not be reached right now. The backup will retry when the connection is back.", "success");
          return;
        }
        // The login itself is no good — do not keep it, or the next
        // upload will fail with "login has expired" again.
        await clearGoogleDriveConnection();
        throw error;
      }
      setDriveConnected(true);
      scheduleAutomaticGoogleDriveBackup(500);
      toast("Google Drive connected.", "success");
    } catch (e: any) {
      toast(e?.message || "Google Drive connection failed", "error");
    } finally {
      setBusy(false);
    }
  };



  const uploadCurrentBackupToDrive = async () => {
    setBusy(true);
    // A fresh attempt starts: clear the old stored error so the popup
    // never shows a stale failure (e.g. the 09:25 DNS error) while
    // this upload is in flight.
    markDriveUploadStarted();
    setAutoBackupError(null);
    try {
      // Same coordinator as auto/daily: if an auto upload is already
      // running, this queues one follow-up instead of starting a
      // second concurrent upload (which could create a second file),
      // and success clears the pending count exactly once.
      await uploadDriveBackupNow(makeBackup, { source: "manual" });
      const completedAt = new Date().toISOString();
      await storage.setItem("ssm.last-drive-backup-at", completedAt);
      setAutoBackupStatus("backed_up");
      setLastAutoBackupAt(completedAt);
      setAutoBackupError(null);
      toast("Backup uploaded to Google Drive", "success");
    } catch (e: any) {
      // The coordinator already published the error and armed the
      // auto-backup retry timer; just surface it here.
      setAutoBackupStatus("error");
      setAutoBackupError(driveUserFacingError(e));
      toast(driveUserFacingError(e), "error");
    }
    finally { setBusy(false); }
  };

  const exportBackup = async (directoryUri?: string) => {
    setBusy(true);
    try {
      const json = await makeBackup();
      const name = fileName();

      if (Platform.OS === "android") {
        const dir = directoryUri ?? await storage.getItem<string | null>("ssm.auto-backup-dir", null);
        if (dir) {
          const uri = await FileSystem.StorageAccessFramework.createFileAsync(dir, name, "application/json");
          await FileSystem.writeAsStringAsync(uri, json, { encoding: FileSystem.EncodingType.UTF8 });
          await storage.setItem("ssm.last-phone-backup-at", new Date().toISOString());
          toast("Backup saved to the selected folder", "success");
          return;
        }
        const permission = await FileSystem.StorageAccessFramework.requestDirectoryPermissionsAsync();
        if (!permission.granted) return;
        await storage.setItem("ssm.auto-backup-dir", permission.directoryUri);
        const uri = await FileSystem.StorageAccessFramework.createFileAsync(permission.directoryUri, name, "application/json");
        await FileSystem.writeAsStringAsync(uri, json, { encoding: FileSystem.EncodingType.UTF8 });
        await storage.setItem("ssm.last-phone-backup-at", new Date().toISOString());
        toast("Backup saved to the selected folder", "success");
        return;
      }

      // iOS/web fallback: create a local file and open the normal share/save sheet.
      const localUri = FileSystem.documentDirectory + name;
      await FileSystem.writeAsStringAsync(localUri, json, { encoding: FileSystem.EncodingType.UTF8 });
      if (await Sharing.isAvailableAsync()) {
        await Sharing.shareAsync(localUri, { mimeType: "application/json", dialogTitle: "Save Surgical Store backup" });
      } else {
        toast("Backup created, but sharing is not available", "error");
      }
    } catch (e: any) {
      toast(e?.message || "Backup failed", "error");
    } finally {
      setBusy(false);
    }
  };

  const applyBackupPayload = async (payload: BackupPayload) => {
    const entries = Object.entries(payload.storage).filter(([key, value]) =>
      key !== "ssm.qcache.v1"
      && !key.startsWith("ssm.photo.")
      && !key.startsWith("ssm.paymentReceipt.")
      && ((key.startsWith(PREFIX) && !SESSION_KEYS.has(key)) || key === WHOLESALE_KEY)
      && !(typeof value === "string" && value.startsWith("data:image") && value.length > 8000),
    );
    if (!entries.length && !payload.storage["ssm.qcache.v1"]) throw new Error("The backup contains no Surgical Store data.");

    // Capture a rollback copy before touching any current data. Never use
    // multiGet here: a large SQLite row can overflow CursorWindow.
    const currentKeys = (await AsyncStorage.getAllKeys()).filter((key) => key.startsWith(PREFIX) || key === WHOLESALE_KEY);
    const currentPairs: [string, string][] = [];
    for (const key of currentKeys) {
      try {
        const value = await safeGetItem(key);
        if (value !== null) currentPairs.push([key, value]);
      } catch (error) {
        console.warn("[backup] Could not snapshot current key for rollback: " + key, error);
      }
    }
    const currentCache = await readPersistedQueryCache();
    const preserved = currentPairs.filter(([key]) => SESSION_KEYS.has(key)
      || (key === WHOLESALE_KEY && !Object.prototype.hasOwnProperty.call(payload.storage, WHOLESALE_KEY)));
    try {
      if (currentKeys.length) await AsyncStorage.multiRemove(currentKeys);
      for (const [key, value] of [...entries, ...preserved]) await AsyncStorage.setItem(key, value);
      const restoredCache = payload.storage["ssm.qcache.v1"];
      if (restoredCache) await writePersistedQueryCache(restoredCache);
      else await removePersistedQueryCache();

      queryClient.clear();
      if (restoredCache) {
        try { hydrate(queryClient, JSON.parse(restoredCache)); } catch {}
      }

      // Rewrite receipt/attachment photos onto the filesystem (not into SQLite).
      try { await restorePhotosFromBackup(payload.storage); } catch (e) { console.warn("[backup] photo restore", e); }

      // A restored backup is a local snapshot. Keep it in offline mode until
      // the user explicitly switches back online.
      await setConnectionMode("offline");
      await queryClient.invalidateQueries();
    } catch (error) {
      try {
        const partialKeys = (await AsyncStorage.getAllKeys()).filter((key) => key.startsWith(PREFIX) || key === WHOLESALE_KEY);
        if (partialKeys.length) await AsyncStorage.multiRemove(partialKeys);
        for (const [key, value] of currentPairs) await AsyncStorage.setItem(key, value);
        if (currentCache !== null) await writePersistedQueryCache(currentCache);
      } catch (rollbackError) {
        console.error("[backup] Restore rollback failed", rollbackError);
      }
      throw error;
    }
  };

  const restoreLatestDriveBackup = async () => {
    setBusy(true);
    try {
      if (!(await hasGoogleDriveConnection())) throw new Error("Google Drive is not connected.");
      const files = await listGoogleDriveBackups();
      if (!files.length) throw new Error("No Surgical Store backup was found in Google Drive.");

      // Newest files may be incomplete snapshots from a damaged/empty phone.
      // Walk backward until we find a valid backup containing actual business
      // records or queued offline transactions.
      let latest: (typeof files)[number] | null = null;
      let payload: BackupPayload | null = null;
      let bestRecordCount = 0;
      for (const file of files) {
        try {
          const raw = await downloadGoogleDriveBackup(file.id);
          const candidate = JSON.parse(raw) as BackupPayload;
          const valid = candidate?.app === "surgical-store"
            && Number(candidate?.backup_version) >= MIN_SUPPORTED_BACKUP_VERSION
            && Number(candidate?.backup_version) <= BACKUP_VERSION
            && !!candidate?.storage
            && typeof candidate.storage === "object";
          const recordCount = valid ? recoverableBusinessDataCount(candidate) : 0;
          // Prefer the snapshot with the most recoverable business records.
          // This avoids restoring a newer partial snapshot over an older,
          // fuller backup. Files are already sorted newest-first for ties.
          if (valid && recordCount > bestRecordCount) {
            latest = file;
            payload = candidate;
            bestRecordCount = recordCount;
          }
        } catch {
          // Ignore a corrupt or incomplete snapshot and inspect the next older one.
        }
      }
      if (!latest || !payload) {
        throw new Error("No recoverable backup with business records was found. Existing Drive files were not changed.");
      }
      const selectedBackup = latest;
      const selectedPayload = payload;

      Alert.alert(
        "Restore Google Drive backup?",
        `Restore the most complete recoverable backup from ${selectedBackup.name}? A safety copy will be created first.`,
        [
          { text: "Cancel", style: "cancel" },
          {
            text: "Restore",
            style: "destructive",
            onPress: async () => {
              try {
                const safety = await makeBackup();
                const dir = await storage.getItem<string | null>("ssm.auto-backup-dir", null);
                if (Platform.OS === "android" && !dir) {
                  throw new Error("First use “Backup to phone” and select a folder. A safety copy is required before restore.");
                }
                if (Platform.OS === "android" && dir) {
                  const uri = await FileSystem.StorageAccessFramework.createFileAsync(
                    dir,
                    `SurgicalStore-Before-Restore-${Date.now()}.json`,
                    "application/json",
                  );
                  await FileSystem.writeAsStringAsync(uri, safety, { encoding: FileSystem.EncodingType.UTF8 });
                } else if (FileSystem.documentDirectory) {
                  const uri = FileSystem.documentDirectory + `SurgicalStore-Before-Restore-${Date.now()}.json`;
                  await FileSystem.writeAsStringAsync(uri, safety, { encoding: FileSystem.EncodingType.UTF8 });
                }
                await applyBackupPayload(selectedPayload);
                toast("Google Drive backup restored. Finance data is now available offline.", "success");
                router.replace("/(tabs)");
              } catch (e: any) {
                toast(e?.message || "Drive restore failed", "error");
              }
            },
          },
        ],
      );
    } catch (e: any) {
      toast(e?.message || "Could not restore from Google Drive", "error");
    } finally {
      setBusy(false);
    }
  };


  const restoreBackup = async () => {
    setBusy(true);
    try {
      const picked = await DocumentPicker.getDocumentAsync({
        type: ["application/json", "text/plain", "*/*"],
        copyToCacheDirectory: true,
        multiple: false,
      });
      if (picked.canceled) return;
      const uri = picked.assets[0]?.uri;
      if (!uri) throw new Error("No backup file was selected.");
      const raw = await FileSystem.readAsStringAsync(uri, { encoding: FileSystem.EncodingType.UTF8 });
      const payload = JSON.parse(raw) as BackupPayload;
      if (payload?.app !== "surgical-store" || Number(payload?.backup_version) < MIN_SUPPORTED_BACKUP_VERSION || Number(payload?.backup_version) > BACKUP_VERSION || !payload?.storage || typeof payload?.storage !== "object") {
        throw new Error("This is not a valid Surgical Store backup.");
      }
      Alert.alert("Restore backup?", "A safety copy will be created before local data is replaced.", [
        { text: "Cancel", style: "cancel" },
        { text: "Restore", style: "destructive", onPress: async () => {
          try {
            const safety = await makeBackup();
            const dir = await storage.getItem<string | null>("ssm.auto-backup-dir", null);
            if (Platform.OS === "android" && !dir) {
              throw new Error("First tap “Backup to phone” and select a folder. A safety backup is required before restore.");
            }
            if (Platform.OS === "android" && dir) {
              const uri2 = await FileSystem.StorageAccessFramework.createFileAsync(dir, `SurgicalStore-Before-Restore-${Date.now()}.json`, "application/json");
              await FileSystem.writeAsStringAsync(uri2, safety, { encoding: FileSystem.EncodingType.UTF8 });
            }
            await applyBackupPayload(payload);
            toast("Backup restored. Finance data is now available offline.", "success");
            router.replace("/(tabs)");
          } catch (e: any) { toast(e?.message || "Restore failed", "error"); }
        }},
      ]);
    } catch (e: any) { toast(e?.message || "Could not read this backup", "error"); }
    finally { setBusy(false); }
  };

  return (
    <View style={styles.root}>
      <View style={[styles.header, { paddingTop: insets.top + 8 }]}>
        <Pressable onPress={() => router.back()} style={styles.back}>
          <MaterialDesignIcons name="arrow-left" size={24} color={colors.onSurface} />
        </Pressable>
        <View style={{ flex: 1 }}>
          <Text style={styles.title}>Backup & Restore</Text>
          <Text style={styles.subtitle}>Keep your store data safe offline</Text>
        </View>
      </View>

      <ScrollView contentContainerStyle={{ padding: 16, paddingBottom: 40, gap: 14 }}>
        <View style={styles.infoCard}>
          <MaterialDesignIcons name="database-lock-outline" size={28} color={colors.brandPrimary} />
          <Text style={styles.infoTitle}>Complete local backup</Text>
          <Text style={styles.infoText}>
            Saves products, sales, purchases, customers, suppliers, expenses, payments, offline pending changes,
            settings, payment receipt photos and the saved offline cache into one JSON backup file. Receipt photos are stored as app data, not temporary cache files.
          </Text>
        </View>

        <Pressable
          style={[styles.action, busy && styles.disabled]}
          onPress={async () => {
            let dir: string | undefined;
            if (Platform.OS === "android") {
              const savedDir = await storage.getItem<string | null>("ssm.auto-backup-dir", null);
              if (savedDir) {
                dir = savedDir;
              } else {
                const p = await FileSystem.StorageAccessFramework.requestDirectoryPermissionsAsync();
                if (!p.granted) return;
                dir = p.directoryUri;
                await storage.setItem("ssm.auto-backup-dir", dir);
              }
            }
            await exportBackup(dir);
          }}
          disabled={busy}
        >
          {busy ? <ActivityIndicator color={colors.onBrandPrimary} /> : <MaterialDesignIcons name="content-save-outline" size={24} color={colors.onBrandPrimary} />}
          <View style={{ flex: 1 }}>
            <Text style={styles.actionTitle}>Backup to phone</Text>
            <Text style={styles.actionSub}>Choose a folder in the phone's file manager</Text>
          </View>
        </Pressable>

        <Pressable style={[styles.action, styles.restore, busy && styles.disabled]} onPress={restoreBackup} disabled={busy}>
          <MaterialDesignIcons name="backup-restore" size={24} color={colors.brandPrimary} />
          <View style={{ flex: 1 }}>
            <Text style={[styles.actionTitle, { color: colors.onSurface }]}>Restore backup</Text>
            <Text style={styles.actionSub}>Select a Surgical Store .json backup file</Text>
          </View>
        </Pressable>

                <View style={styles.driveCard}>
          <MaterialDesignIcons name="google-drive" size={28} color={colors.brandPrimary} />
          <View style={{ flex: 1 }}>
            <Text style={styles.actionTitle}>Google Drive backup</Text>
            <Text style={styles.driveStatus}>{!driveConnected ? "Not connected" :
  autoBackupStatus === "uploading" ? "Uploading latest changes to the single backup file…" :
  autoBackupStatus === "pending" ? "Changes waiting to be backed up…" :
  autoBackupStatus === "error" ? `Backup failed: ${autoBackupError || "Drive upload error"}. It will retry when connection is available.` :
  autoBackupStatus === "backed_up" ? `✓ Backed up ${lastAutoBackupAt ? new Date(lastAutoBackupAt).toLocaleString() : "successfully"}` :
  "Connected — automatic backup is ready"}</Text>
          </View>
        </View>
        {!driveConnected ? (
          <>
            <View style={styles.clientIdBox}>
              <Text style={styles.clientIdLabel}>Google Web Client ID</Text>
              <TextInput
                value={manualClientId}
                onChangeText={setManualClientId}
                placeholder="Paste the Web Client ID from the same Google Cloud project"
                placeholderTextColor={colors.muted}
                autoCapitalize="none"
                autoCorrect={false}
                style={styles.clientIdInput}
              />
              <Pressable
                style={[styles.action, (!manualClientId.trim() && !clientId) || busy ? styles.disabled : null]}
                disabled={(!manualClientId.trim() && !clientId) || busy}
                onPress={async () => {
                  try {
                    const id = manualClientId.trim();
                    if (!id) return;
                    if (!isValidGoogleDriveClientId(id)) throw new Error("Invalid Google Web Client ID. Use the Web client from the same Google Cloud project as the Android client.");
                    if (Platform.OS === "android") assertAndroidDriveOAuthClientsCompatible(id);
                    await setGoogleDriveClientId(id);
                    setClientId(id);
                    toast("Client ID saved on this phone.", "success");
                  } catch (e: any) {
                    toast(e?.message || "Could not save Client ID", "error");
                  }
                }}
              >
                <MaterialDesignIcons name="content-save-outline" size={24} color={colors.brandPrimary} />
                <View style={{ flex: 1 }}>
                  <Text style={[styles.actionTitle, { color: colors.onSurface }]}>Save Client ID</Text>
                  <Text style={styles.actionSub}>Stored securely on this phone</Text>
                </View>
              </Pressable>
            </View>
            <Pressable
              style={[styles.action, ((!manualClientId.trim() && !clientId) || busy) && styles.disabled]}
              onPress={connectGoogleDrive}
              disabled={(!manualClientId.trim() && !clientId) || busy}
            >
              <MaterialDesignIcons name="google-drive" size={24} color={colors.brandPrimary} />
              <View style={{ flex: 1 }}>
                <Text style={[styles.actionTitle, { color: colors.onSurface }]}>Connect Google Drive</Text>
                <Text style={styles.actionSub}>{clientId || manualClientId.trim() ? "Sign in with your Google account" : "Save the Client ID first"}</Text>
              </View>
            </Pressable>
          </>
        ) : (
          <>
            <Pressable style={[styles.action, styles.restore, busy && styles.disabled]} onPress={uploadCurrentBackupToDrive} disabled={busy}>
              <MaterialDesignIcons name="cloud-upload-outline" size={24} color={colors.brandPrimary} />
              <View style={{ flex: 1 }}><Text style={[styles.actionTitle, { color: colors.onSurface }]}>Backup now to Google Drive</Text><Text style={styles.actionSub}>Updates the one Drive backup file: {DRIVE_BACKUP_TARGET_LABEL}</Text></View>
            </Pressable>
            <Pressable style={[styles.action, styles.restore, busy && styles.disabled]} onPress={restoreLatestDriveBackup} disabled={busy}>
              <MaterialDesignIcons name="cloud-download-outline" size={24} color={colors.brandPrimary} />
              <View style={{ flex: 1 }}><Text style={[styles.actionTitle, { color: colors.onSurface }]}>Restore from Google Drive</Text><Text style={styles.actionSub}>Restore the latest cloud backup</Text></View>
            </Pressable>
            <Pressable style={[styles.linkButton, busy && styles.disabled]} onPress={async () => { await clearGoogleDriveConnection(); setDriveConnected(false); toast("Google Drive disconnected", "success"); }} disabled={busy}>
              <Text style={styles.linkText}>Disconnect Google Drive</Text>
            </Pressable>
          </>
        )}

        <Text style={styles.note}>Automatic and manual backup update the same single Google Drive file ({DRIVE_BACKUP_TARGET_LABEL}); they never create a new dated Drive file. The app shows “Backed up” after a successful upload and “Changes waiting to be backed up” if Drive is unavailable. The 6:00 AM check remains as an additional safety backup. On Android, select the backup folder once above so automatic backups can be written there.
          Offline changes remain on this phone until the server is available again. Restoring a backup does not delete
          anything from the online server.
        </Text>
      </ScrollView>
    </View>
  );
}

const useStyles = makeStyles((colors) => ({
  root: { flex: 1, backgroundColor: colors.surface },
  header: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    paddingHorizontal: 16,
    paddingBottom: 14,
    borderBottomWidth: 1,
    borderBottomColor: colors.divider,
  },
  back: { width: 42, height: 42, borderRadius: 12, alignItems: "center", justifyContent: "center", backgroundColor: colors.surfaceTertiary },
  title: { fontSize: 20, fontWeight: "800", color: colors.onSurface },
  subtitle: { fontSize: 13, color: colors.muted, marginTop: 2 },
  infoCard: { backgroundColor: colors.brandTertiary, borderWidth: 1, borderColor: colors.brandSecondary, borderRadius: 16, padding: 16, gap: 8 },
  infoTitle: { fontSize: 16, fontWeight: "800", color: colors.onSurface },
  infoText: { fontSize: 13, lineHeight: 19, color: colors.onSurfaceSecondary },
  action: { flexDirection: "row", alignItems: "center", gap: 12, minHeight: 76, padding: 16, borderRadius: 16, backgroundColor: colors.brandPrimary },
  restore: { backgroundColor: colors.surfaceSecondary, borderWidth: 1, borderColor: colors.border },
  actionTitle: { fontSize: 16, fontWeight: "800", color: colors.onBrandPrimary },
  actionSub: { fontSize: 12, color: colors.muted, marginTop: 3 },
  disabled: { opacity: 0.55 },
  driveCard: { flexDirection: "row", alignItems: "center", gap: 12, padding: 16, borderRadius: 16, backgroundColor: colors.brandTertiary, borderWidth: 1, borderColor: colors.brandSecondary },
  driveStatus: { fontSize: 12, color: colors.muted, marginTop: 3 },
  linkButton: { alignItems: "center", paddingVertical: 10 },
  linkText: { color: colors.error, fontSize: 13, fontWeight: "700" },
  clientIdBox: { gap: 10, padding: 14, borderRadius: 16, backgroundColor: colors.surfaceSecondary, borderWidth: 1, borderColor: colors.border },
  clientIdLabel: { fontSize: 14, fontWeight: "800", color: colors.onSurface },
  clientIdInput: { minHeight: 48, borderWidth: 1, borderColor: colors.border, borderRadius: 12, paddingHorizontal: 12, color: colors.onSurface, backgroundColor: colors.surface },
  note: { fontSize: 12, lineHeight: 18, color: colors.muted, paddingHorizontal: 4 },
}));
