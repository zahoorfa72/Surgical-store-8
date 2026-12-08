import * as AuthSession from "expo-auth-session";
import * as SecureStore from "expo-secure-store";
import { Platform } from "react-native";
import { readPersistedQueryCache } from "@/src/cache-persistence";
import { countRecordsInCache, countBusinessStorageKeys } from "@/src/drive-backup-policy";

export const GOOGLE_DRIVE_SCOPE = "https://www.googleapis.com/auth/drive.file";
const TOKEN_KEY = "ssm.google-drive.token.v2";
const FOLDER_KEY = "ssm.google-drive.folder.v2";
const BACKUP_NAME_PREFIX = "SurgicalStore-";
const CLIENT_ID_KEY = "ssm.google-drive.client-id.v1";

const discovery = {
  authorizationEndpoint: "https://accounts.google.com/o/oauth2/v2/auth",
  tokenEndpoint: "https://oauth2.googleapis.com/token",
  revocationEndpoint: "https://oauth2.googleapis.com/revoke",
};

export type GoogleDriveToken = {
  accessToken: string;
  refreshToken?: string;
  expiresIn?: number;
  issuedAt?: number;
  tokenType?: string;
};

export function isValidGoogleDriveClientId(clientId: string | null | undefined): boolean {
  return !!clientId && /^\d+-[A-Za-z0-9._-]+\.apps\.googleusercontent\.com$/.test(clientId.trim());
}

export function googleOAuthProjectNumber(clientId: string | null | undefined): string | null {
  const match = clientId?.trim().match(/^(\d+)-/);
  return match?.[1] ?? null;
}

export function areGoogleOAuthClientsInSameProject(
  androidClientId: string | null | undefined,
  webClientId: string | null | undefined,
): boolean {
  const androidProject = googleOAuthProjectNumber(androidClientId);
  const webProject = googleOAuthProjectNumber(webClientId);
  return !!androidProject && !!webProject && androidProject === webProject;
}

export function assertAndroidDriveOAuthClientsCompatible(webClientId: string): void {
  const androidClientId = process.env.EXPO_PUBLIC_GOOGLE_ANDROID_CLIENT_ID?.trim() || null;
  if (!isValidGoogleDriveClientId(androidClientId)) {
    throw new Error("This Android build is missing its Google Android OAuth Client ID.");
  }
  if (!isValidGoogleDriveClientId(webClientId)) {
    throw new Error("Invalid Google Web Client ID.");
  }
  if (!areGoogleOAuthClientsInSameProject(androidClientId, webClientId)) {
    const androidProject = googleOAuthProjectNumber(androidClientId) ?? "unknown";
    const webProject = googleOAuthProjectNumber(webClientId) ?? "unknown";
    throw new Error(
      `Google OAuth project mismatch. Android client belongs to project ${androidProject}, but the Web client belongs to project ${webProject}. Create/use the Web client in the same Google Cloud project as the Android client.`,
    );
  }
}

export function googleDriveClientId(): string | null {
  const id =
    Platform.OS === "android"
      ? process.env.EXPO_PUBLIC_GOOGLE_ANDROID_CLIENT_ID
      : Platform.OS === "ios"
        ? process.env.EXPO_PUBLIC_GOOGLE_IOS_CLIENT_ID
        : process.env.EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID;
  return id?.trim() || null;
}

export function googleDriveWebClientId(): string | null {
  return process.env.EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID?.trim() || null;
}

async function getNativeGoogleSignIn() {
  if (Platform.OS !== "android") {
    throw new Error("Native Google Drive sign-in is only used on Android.");
  }
  return import("@react-native-google-signin/google-signin");
}

export async function connectGoogleDriveNative(webClientId: string): Promise<void> {
  if (Platform.OS !== "android") throw new Error("Native Google Drive sign-in is only available on Android.");
  if (!isValidGoogleDriveClientId(webClientId)) throw new Error("Invalid Google Web Client ID.");
  const { GoogleSignin } = await getNativeGoogleSignIn();
  GoogleSignin.configure({
    webClientId,
    scopes: [GOOGLE_DRIVE_SCOPE],
  });
  await GoogleSignin.hasPlayServices({ showPlayServicesUpdateDialog: true });
  const response = await GoogleSignin.signIn();

  if (response.type !== "success") {
    throw new Error("Google Drive sign-in was cancelled.");
  }

  // Android separates account authentication from authorization for
  // additional Google API scopes. Explicitly request Drive access before
  // taking the access token used by the Drive REST API.
  try {
    await GoogleSignin.addScopes({ scopes: [GOOGLE_DRIVE_SCOPE] });
  } catch (error: any) {
    const message = String(error?.message ?? "");
    if (!/already|granted|authorized/i.test(message)) throw error;
  }

  const token = await GoogleSignin.getTokens();
  await saveGoogleDriveToken({
    accessToken: token.accessToken,
    issuedAt: Math.floor(Date.now() / 1000),
    expiresIn: 3600,
    tokenType: "Bearer",
  });
}

async function getEffectiveGoogleDriveClientId(): Promise<string | null> {
  const envId = googleDriveClientId();
  if (envId) return envId;
  try {
    const stored = await SecureStore.getItemAsync(CLIENT_ID_KEY);
    return stored?.trim() || null;
  } catch {
    return null;
  }
}

export async function getStoredGoogleDriveClientId(): Promise<string | null> {
  try {
    const id = await SecureStore.getItemAsync(CLIENT_ID_KEY);
    return id?.trim() || null;
  } catch {
    return null;
  }
}

export async function setGoogleDriveClientId(clientId: string): Promise<void> {
  const id = clientId.trim();
  if (!id) throw new Error("Google OAuth Client ID cannot be empty.");
  await SecureStore.setItemAsync(CLIENT_ID_KEY, id);
}

export async function clearGoogleDriveClientId(): Promise<void> {
  await SecureStore.deleteItemAsync(CLIENT_ID_KEY);
}

export function googleDriveRedirectUri(): string {
  // Android uses the native Google Sign-In SDK and never uses a browser
  // redirect here. This helper remains only for the existing iOS/web flow.
  const nativeRedirect =
    Platform.OS === "ios"
      ? "com.emergent.offlinesync.vbbelt:/oauthredirect"
      : undefined;
  return AuthSession.makeRedirectUri(nativeRedirect ? { native: nativeRedirect } : {});
}

export async function saveGoogleDriveToken(token: GoogleDriveToken): Promise<void> {
  await SecureStore.setItemAsync(TOKEN_KEY, JSON.stringify(token));
}

export async function clearGoogleDriveConnection(): Promise<void> {
  await SecureStore.deleteItemAsync(TOKEN_KEY);
  await SecureStore.deleteItemAsync(FOLDER_KEY);
}

export async function hasGoogleDriveConnection(): Promise<boolean> {
  const token = await readToken();
  if (!token?.accessToken && !token?.refreshToken) return false;
  if (token.refreshToken) return true;
  // No refresh token (Android native sign-in): a still-fresh access token
  // counts, and an expired one still counts on Android only if the
  // native SDK can refresh it — i.e. a Web client ID is configured.
  // An expired token with no way to refresh it is NOT a connection (R6);
  // reporting "Connected" for it used to hide the stale-token loop.
  const issuedAt = Number(token.issuedAt ?? 0);
  const expiresIn = Number(token.expiresIn ?? 0);
  const now = Math.floor(Date.now() / 1000);
  if (!expiresIn || now < issuedAt + Math.max(0, expiresIn - 300)) return true;
  if (Platform.OS === "android") {
    const webClientId = googleDriveWebClientId() ?? (await getStoredGoogleDriveClientId());
    return !!webClientId;
  }
  return false;
}

async function readToken(): Promise<GoogleDriveToken | null> {
  const raw = await SecureStore.getItemAsync(TOKEN_KEY);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as GoogleDriveToken;
  } catch {
    await SecureStore.deleteItemAsync(TOKEN_KEY);
    return null;
  }
}

async function getAccessToken(forceRefresh = false): Promise<string | null> {
  const token = await readToken();
  if (!token) return null;

  const issuedAt = Number(token.issuedAt ?? 0);
  const expiresIn = Number(token.expiresIn ?? 0);
  const now = Math.floor(Date.now() / 1000);
  const freshUntil = issuedAt + Math.max(0, expiresIn - 300);

  if (!forceRefresh && token.accessToken && (!expiresIn || now < freshUntil)) return token.accessToken;

  // Android uses Google's native SDK to refresh the access token. This avoids
  // the browser OAuth custom-URI redirect that can be rejected by Google.
  if (Platform.OS === "android") {
    const webClientId = googleDriveWebClientId() ?? (await getStoredGoogleDriveClientId());
    // R6: without a Web client ID the native SDK cannot refresh the
    // token. Returning the expired token anyway made driveFetch() 401,
    // "refresh" to the same stale token, and 401 again. Return null so
    // the caller reports a clear "reconnect Drive" error instead.
    if (!webClientId) return null;
    try {
      const { GoogleSignin } = await getNativeGoogleSignIn();
      GoogleSignin.configure({ webClientId, scopes: [GOOGLE_DRIVE_SCOPE] });
      const refreshed = await GoogleSignin.getTokens();
      const next: GoogleDriveToken = {
        accessToken: refreshed.accessToken,
        issuedAt: Math.floor(Date.now() / 1000),
        expiresIn: 3600,
        tokenType: "Bearer",
      };
      await saveGoogleDriveToken(next);
      return next.accessToken;
    } catch {
      return null;
    }
  }

  if (!token.refreshToken) return forceRefresh ? null : token.accessToken ?? null;
  const clientId = await getEffectiveGoogleDriveClientId();
  if (!clientId) return null;

  try {
    const refreshed = await AuthSession.refreshAsync(
      {
        clientId,
        refreshToken: token.refreshToken,
        scopes: [GOOGLE_DRIVE_SCOPE],
      },
      discovery,
    );
    const next: GoogleDriveToken = {
      accessToken: refreshed.accessToken,
      refreshToken: refreshed.refreshToken ?? token.refreshToken,
      expiresIn: refreshed.expiresIn,
      issuedAt: refreshed.issuedAt,
      tokenType: refreshed.tokenType,
    };
    await saveGoogleDriveToken(next);
    return next.accessToken;
  } catch {
    return null;
  }
}

async function driveFetch(url: string, init: RequestInit = {}): Promise<Response> {
  let accessToken = await getAccessToken();
  if (!accessToken) {
    throw new Error("Google Drive login has expired. Reconnect Google Drive and try again.");
  }

  const request = (token: string) => {
    const headers = new Headers(init.headers);
    headers.set("Authorization", `Bearer ${token}`);
    return fetch(url, { ...init, headers });
  };

  let response = await request(accessToken);
  if (response.status !== 401) return response;

  // Google may revoke/expire an access token before the locally stored
  // expiry time. Force the native SDK / OAuth refresh once, then retry the
  // exact Drive request. Never continue folder creation with a rejected token.
  if (Platform.OS === "android") {
    try {
      const webClientId = googleDriveWebClientId() ?? (await getStoredGoogleDriveClientId());
      if (webClientId) {
        const { GoogleSignin } = await getNativeGoogleSignIn();
        GoogleSignin.configure({ webClientId, scopes: [GOOGLE_DRIVE_SCOPE] });
        await GoogleSignin.clearCachedAccessToken(accessToken);
      }
    } catch {
      // getAccessToken below will provide the final authentication error.
    }
  }

  accessToken = await getAccessToken(true);
  if (!accessToken) {
    throw new Error("Google Drive rejected the saved login (401). Reconnect Google Drive to grant Drive access again.");
  }

  response = await request(accessToken);
  if (response.status === 401) {
    throw new Error("Google Drive still rejects the refreshed login (401). Disconnect and reconnect Google Drive, then retry. Existing Drive backups have not been changed.");
  }
  return response;
}

const BACKUP_FOLDER_NAME = "Surgical Store Backups";

async function findExistingBackupFolder(): Promise<string | null> {
  try {
    const q = encodeURIComponent(`name = '${BACKUP_FOLDER_NAME}' and mimeType = 'application/vnd.google-apps.folder' and trashed = false`);
    const res = await driveFetch(
      `https://www.googleapis.com/drive/v3/files?q=${q}&orderBy=createdTime desc&fields=files(id,name,createdTime)&pageSize=20`,
    );
    if (!res.ok) return null;
    const data = await res.json();
    return Array.isArray(data?.files) && data.files.length ? String(data.files[0]?.id ?? "") || null : null;
  } catch {
    return null;
  }
}

async function getOrCreateBackupFolder(): Promise<string> {
  const cached = await SecureStore.getItemAsync(FOLDER_KEY);
  if (cached) {
    try {
      const check = await driveFetch(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(cached)}?fields=id,name,mimeType,trashed`);
      if (check.ok) {
        const data = await check.json();
        if (data?.id && data?.mimeType === "application/vnd.google-apps.folder" && !data?.trashed) return cached;
      }
    } catch {}
    await SecureStore.deleteItemAsync(FOLDER_KEY);
  }

  // App data can be cleared while the Google Drive folder remains. Discover
  // the original app-created folder before creating another one, so backups
  // remain recoverable after reinstall / clear-data / fresh login.
  const discovered = await findExistingBackupFolder();
  if (discovered) {
    await SecureStore.setItemAsync(FOLDER_KEY, discovered);
    return discovered;
  }

  const create = await driveFetch("https://www.googleapis.com/drive/v3/files?fields=id,name", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      name: BACKUP_FOLDER_NAME,
      mimeType: "application/vnd.google-apps.folder",
    }),
  });
  if (!create.ok) {
    const detail = await create.text().catch(() => "");
    let message = "";
    try {
      const parsed = JSON.parse(detail);
      message = String(parsed?.error?.message ?? parsed?.error_description ?? "");
    } catch {
      message = detail;
    }
    throw new Error(
      `Google Drive folder creation failed (${create.status})${message ? `:${" " + message.slice(0, 300)}` : ""}`,
    );
  }
  const folder = await create.json();
  if (!folder?.id) throw new Error("Google Drive did not return a backup folder ID.");
  await SecureStore.setItemAsync(FOLDER_KEY, folder.id);
  return folder.id;
}

async function getBackupBusinessRecordCount(json: string): Promise<number> {
  const payload = JSON.parse(json) as { app?: string; storage?: Record<string, string> };
  if (payload?.app !== "surgical-store" || !payload.storage || typeof payload.storage !== "object") {
    throw new Error("Refusing to upload an invalid Surgical Store backup.");
  }
  let count = countRecordsInCache(payload.storage["ssm.qcache.v1"]);
  if (count === 0) {
    // R5: readBackupStorage() omits the query cache from the JSON when it
    // exceeds 8,000,000 chars, so a large store with an empty outbox
    // used to read as "no records" and was blocked. Count the persisted
    // cache file directly as well — it is the same cache, just not
    // embedded in this payload.
    try {
      count += countRecordsInCache(await readPersistedQueryCache());
    } catch {
      // Fall through with the count from the payload alone.
    }
  }
  for (const key of ["ssm.outbox.v1", "ssm.writequeue.v1"]) {
    try {
      const queued = JSON.parse(payload.storage[key] || "[]");
      if (Array.isArray(queued)) count += queued.length;
    } catch {}
  }
  if (count === 0) {
    // Last resort: the query cache may be missing, unreadable, or hold
    // no data-bearing queries (e.g. right after an invalidate), while
    // the phone still has business data saved in AsyncStorage. Count
    // those stored business records so a real phone is never blocked
    // as "no readable business records". A genuinely empty backup —
    // only session/status keys — still counts 0 and stays blocked.
    count += countBusinessStorageKeys(payload.storage);
  }
  return count;
}

export async function uploadBackupToGoogleDrive(json: string, filename: string): Promise<string> {
  const recordCount = await getBackupBusinessRecordCount(json);
  if (recordCount <= 0) {
    throw new Error("Google Drive backup blocked: this phone currently has no readable business records or pending transactions. Your existing Drive backups were left untouched.");
  }

  const folderId = await getOrCreateBackupFolder();
  // Resumable upload avoids the small multipart-upload ceiling and is the
  // supported Drive API path for large backup snapshots.
  const cleanName = filename.replace(/\.json$/i, "").replace(/[^a-zA-Z0-9._-]/g, "-");
  const uniqueName = `${cleanName}-${new Date().toISOString().replace(/[:.]/g, "-")}-${Date.now()}.json`;
  const metadata = {
    name: uniqueName,
    mimeType: "application/json",
    parents: [folderId],
  };

  const session = await driveFetch(
    "https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id,name,webViewLink",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json; charset=UTF-8",
        "X-Upload-Content-Type": "application/json",
      },
      body: JSON.stringify(metadata),
    },
  );
  if (!session.ok) {
    const detail = await session.text().catch(() => "");
    throw new Error(`Google Drive upload session failed (${session.status})${detail ? `: ${detail.slice(0, 300)}` : ""}`);
  }
  const uploadUrl = session.headers.get("Location");
  if (!uploadUrl) throw new Error("Google Drive did not return a resumable upload URL.");

  // Hardening: send the exact byte length and bound the upload with a
  // 120 s timeout, so a stalled PUT cannot hang the backup forever.
  // Byte length (not string length) matters for multi-byte characters.
  let byteLength: number;
  try {
    byteLength = new TextEncoder().encode(json).length;
  } catch {
    byteLength = unescape(encodeURIComponent(json)).length;
  }
  const controller = new AbortController();
  const uploadTimeout = setTimeout(() => {
    try {
      controller.abort();
    } catch {}
  }, 120_000);
  let uploaded: Response;
  try {
    uploaded = await fetch(uploadUrl, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "Content-Length": String(byteLength) },
      body: json,
      signal: controller.signal,
    });
  } finally {
    clearTimeout(uploadTimeout);
  }
  if (!uploaded.ok) {
    // One status check before giving up: the PUT may have completed on
    // Drive even though its response was lost. A 200 here means the
    // file is already there — do not report a failure for it. The
    // status query is a real Drive request: send the access token and
    // an explicit zero Content-Length, as Google's resumable-upload
    // status query requires; without them it cannot succeed.
    try {
      const statusToken = await getAccessToken();
      const statusHeaders: Record<string, string> = {
        "Content-Range": `bytes */${byteLength}`,
        "Content-Length": "0",
      };
      if (statusToken) statusHeaders.Authorization = `Bearer ${statusToken}`;
      const statusCheck = await fetch(uploadUrl, {
        method: "PUT",
        headers: statusHeaders,
      });
      if (statusCheck.ok) {
        const recovered = await statusCheck.json().catch(() => null);
        if (recovered?.id) return recovered.id as string;
      }
    } catch {
      // Fall through to the original upload error below.
    }
    const detail = await uploaded.text().catch(() => "");
    throw new Error(`Google Drive backup upload failed (${uploaded.status})${detail ? `: ${detail.slice(0, 300)}` : ""}`);
  }
  const result = await uploaded.json();
  if (!result?.id) throw new Error("Google Drive did not confirm the backup upload.");
  return result.id as string;
}

export async function listGoogleDriveBackups(): Promise<Array<{ id: string; name: string; createdTime?: string; size?: string }>> {
  // Search all app-created Surgical Store backup files, not only the cached
  // folder ID. This is important after Android clear-data / reinstall because
  // SecureStore and the cached folder ID may be gone while Drive data remains.
  const q = encodeURIComponent(
    `trashed = false and mimeType = 'application/json' and name contains '${BACKUP_NAME_PREFIX}'`,
  );
  const res = await driveFetch(
    `https://www.googleapis.com/drive/v3/files?q=${q}&orderBy=createdTime desc&fields=files(id,name,createdTime,size,parents)&pageSize=100`,
  );
  if (!res.ok) throw new Error(`Google Drive backup list failed (${res.status}).`);
  const data = await res.json();
  return Array.isArray(data?.files) ? data.files : [];
}

export async function downloadGoogleDriveBackup(fileId: string): Promise<string> {
  const res = await driveFetch(
    `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media`,
  );
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new Error(`Google Drive backup download failed (${res.status})${detail ? `: ${detail.slice(0, 220)}` : ""}`);
  }
  return res.text();
}

export function getGoogleDriveDiscovery() {
  return discovery;
}
