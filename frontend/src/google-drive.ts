import * as AuthSession from "expo-auth-session";
import * as SecureStore from "expo-secure-store";
import { Platform } from "react-native";
import { readPersistedQueryCache } from "@/src/cache-persistence";
import {
  countRecordsInCache,
  countBusinessStorageKeys,
  classifyDriveError,
  driveTokenState,
  driveNetworkErrorMessage,
  driveLoginExpiredMessage,
  driveNotConfiguredMessage,
} from "@/src/drive-backup-policy";
import {
  uploadResumableBytes,
  ResumableUploadError,
} from "@/src/drive-resumable-upload";

export const GOOGLE_DRIVE_SCOPE = "https://www.googleapis.com/auth/drive.file";
// Every Drive REST call gets this long to answer: the folder check,
// folder create, and session creation used to hang forever on a flaky
// connection, stranding the upload with no error and no retry.
export const DRIVE_FETCH_TIMEOUT_MS = 30_000;
// Same bound for a native token renewal / OAuth refresh: a hung
// Google Sign-In SDK call must fail as a network error, never hang.
export const DRIVE_TOKEN_TIMEOUT_MS = 30_000;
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

/**
 * Race a promise against a timeout. The native Google Sign-In SDK and
 * the OAuth refresh have no timeout of their own: on a flaky connection
 * they can hang forever, and the upload that waits on them hangs too.
 * A timeout rejects with a "timed out" error, which classifyDriveError
 * treats as a network failure — so the caller reports "could not be
 * reached" and retries, instead of sitting at "pending" forever. The
 * underlying call is not cancelled (there is no cancel API for it);
 * only the wait is bounded.
 */
async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out`)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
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

export type GoogleDriveConnectionCheck = {
  connected: boolean;
  /**
   * User-facing reason when not connected, or null when simply never
   * connected. Auth/config/network problems are reported here so the
   * Backup screen shows the real reason instead of looking idle.
   */
  problem: string | null;
};

/**
 * Is Drive usable right now — and if not, why?
 *
 * The old version reported "Connected" for an expired token whenever a
 * Web Client ID existed, on the assumption that the native SDK could
 * renew it. It could not: the renewal never restored the saved Google
 * credential (signInSilently was never called), so the token stayed
 * expired, every upload failed with "login has expired", and
 * reconnecting only bought another hour. This version actually tries
 * the silent renewal for an expired token and only reports Connected
 * when a usable token comes back.
 */
export async function checkGoogleDriveConnection(): Promise<GoogleDriveConnectionCheck> {
  const token = await readToken();
  if (!token?.accessToken && !token?.refreshToken) {
    return { connected: false, problem: null };
  }
  const webClientId = googleDriveWebClientId() ?? (await getStoredGoogleDriveClientId());
  const state = driveTokenState(
    token,
    Math.floor(Date.now() / 1000),
    Platform.OS,
    !!webClientId,
  );
  if (state === "fresh") return { connected: true, problem: null };
  if (state === "none") return { connected: false, problem: null };
  if (state === "expired-unrefreshable") {
    // On Android the only thing that can make renewal possible is the
    // Web Client ID; without it, reconnecting cannot help either.
    if (Platform.OS === "android" && !webClientId) {
      return { connected: false, problem: driveNotConfiguredMessage() };
    }
    return { connected: false, problem: driveLoginExpiredMessage() };
  }
  // Expired but a silent renewal path exists: try it for real instead
  // of assuming it works. A network failure here is a network problem,
  // not a dead login — the saved login is kept.
  try {
    const renewed = await getAccessToken();
    return renewed
      ? { connected: true, problem: null }
      : { connected: false, problem: driveLoginExpiredMessage() };
  } catch (error) {
    if (classifyDriveError(error) === "network") {
      return { connected: false, problem: driveNetworkErrorMessage() };
    }
    if (classifyDriveError(error) === "config") {
      return { connected: false, problem: driveNotConfiguredMessage() };
    }
    return { connected: false, problem: driveLoginExpiredMessage() };
  }
}

export async function hasGoogleDriveConnection(): Promise<boolean> {
  return (await checkGoogleDriveConnection()).connected;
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

/**
 * Renew an Android access token through the native Google Sign-In SDK.
 *
 * This is the renewal path the old code was missing, and the reason
 * reconnecting never lasted: the old code called `getTokens()` on a
 * freshly configured SDK instance and, when that threw (the saved
 * Google credential had never been restored after the app restarted),
 * gave up and reported "login has expired".
 *
 * The native SDK keeps its own refresh credential inside Google Play
 * Services — there is no refresh token in JS to store, and none is
 * needed. What it needs is the session restored first:
 *   1. Fast path: the SDK session is alive, `getTokens()` returns a
 *      fresh token straight away.
 *   2. Otherwise restore the saved credential silently (no UI) with
 *      `signInSilently()` — the documented way to get a fresh token
 *      on app start / resume — then ask for the token again.
 * A network failure while doing this is re-thrown as-is so the caller
 * can report it as a network problem, not a dead login. Returns null
 * only when the user is genuinely no longer signed in (or the login
 * was revoked), in which case a reconnect really is needed.
 *
 * NOTE on serverAuthCode: configuring the SDK with `offlineAccess`
 * would return a server auth code at sign-in, but exchanging that code
 * for a refresh token requires the OAuth client's client secret, which
 * must never ship inside a mobile app. The native silent renewal above
 * is the correct on-device path; no secret is involved.
 */
async function refreshNativeAccessToken(
  webClientId: string,
  options?: { force?: boolean; oldAccessToken?: string },
): Promise<string | null> {
  const { GoogleSignin } = await getNativeGoogleSignIn();
  GoogleSignin.configure({ webClientId, scopes: [GOOGLE_DRIVE_SCOPE] });
  const saveRefreshed = async (accessToken: string): Promise<string> => {
    const next: GoogleDriveToken = {
      accessToken,
      issuedAt: Math.floor(Date.now() / 1000),
      expiresIn: 3600,
      tokenType: "Bearer",
    };
    await saveGoogleDriveToken(next);
    return next.accessToken;
  };
  if (options?.force && options?.oldAccessToken) {
    // The old token was just rejected (401): drop it from the SDK cache
    // first, or getTokens() may hand the same rejected token straight back.
    try {
      await GoogleSignin.clearCachedAccessToken(options.oldAccessToken);
    } catch {
      // getAccessToken below will provide the final authentication error.
    }
  }
  if (!options?.force) {
    try {
      const current = await GoogleSignin.getTokens();
      if (current?.accessToken) return saveRefreshed(current.accessToken);
    } catch (error) {
      if (classifyDriveError(error) === "network") throw error;
      // Session not restored yet — fall through to signInSilently().
    }
  }
  try {
    if (!GoogleSignin.hasPreviousSignIn()) return null;
    const restored = await GoogleSignin.signInSilently();
    if (restored?.type !== "success") return null;
    const fresh = await GoogleSignin.getTokens();
    if (!fresh?.accessToken) return null;
    // If we forced a refresh because Google rejected the old token, a
    // "fresh" token identical to the rejected one is still rejected.
    if (options?.force && fresh.accessToken === options.oldAccessToken) return null;
    return saveRefreshed(fresh.accessToken);
  } catch (error) {
    if (classifyDriveError(error) === "network") throw error;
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
    if (!webClientId) {
      // Without a Web Client ID the native SDK cannot renew the login.
      // Say so plainly: "login expired, reconnect" would send the user
      // around in circles, because reconnecting cannot fix a missing
      // build setting. (A login saved by the web OAuth flow carries its
      // own refresh token and can still be renewed below.)
      if (!token.refreshToken) throw new Error(driveNotConfiguredMessage());
    } else {
      try {
        const refreshed = await withTimeout(
          refreshNativeAccessToken(
            webClientId,
            forceRefresh ? { force: true, oldAccessToken: token.accessToken } : undefined,
          ),
          DRIVE_TOKEN_TIMEOUT_MS,
          "Google Drive login renewal",
        );
        if (refreshed) return refreshed;
      } catch (error) {
        if (classifyDriveError(error) === "network") {
          throw new Error(driveNetworkErrorMessage());
        }
        throw error;
      }
      // Native renewal failed (no longer signed in, or revoked) — fall
      // through to the stored refresh token if this login came from the
      // web OAuth flow. Otherwise the login really is dead.
      if (!token.refreshToken) return null;
    }
  }

  if (!token.refreshToken) return forceRefresh ? null : token.accessToken ?? null;
  const clientId = await getEffectiveGoogleDriveClientId();
  if (!clientId) return null;

  try {
    // Explicit type argument: with the real expo-auth-session types
    // this is TokenResponse; the annotation also keeps `refreshed`
    // typed when the module cannot be resolved (an `any` argument
    // would otherwise infer T as unknown).
    const refreshed = await withTimeout<{
      accessToken: string;
      refreshToken?: string;
      expiresIn?: number;
      issuedAt?: number;
      tokenType?: string;
    }>(
      AuthSession.refreshAsync(
        {
          clientId,
          refreshToken: token.refreshToken,
          scopes: [GOOGLE_DRIVE_SCOPE],
        },
        discovery,
      ),
      DRIVE_TOKEN_TIMEOUT_MS,
      "Google Drive login refresh",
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
  } catch (error) {
    // A network failure while refreshing is not a dead login: say so,
    // keep the saved login, and let the retry timer try again later.
    if (classifyDriveError(error) === "network") {
      throw new Error(driveNetworkErrorMessage());
    }
    return null;
  }
}

async function driveFetch(url: string, init: RequestInit = {}): Promise<Response> {
  // getAccessToken() throws (rather than returning null) for a network
  // failure or a missing build setting — let those messages through
  // unchanged. Only a null return means "no usable login", i.e. the
  // login really has expired and cannot be renewed silently.
  let accessToken = await getAccessToken();
  if (!accessToken) {
    throw new Error(driveLoginExpiredMessage());
  }

  // 2026-12-10: this fetch had NO timeout at all. The folder check,
  // folder create, and session creation could hang indefinitely on a
  // flaky H+ connection — and the upload waiting on them never settled,
  // so its finally never ran, the in-flight flag stayed true forever,
  // and every later attempt (and the retry button) silently did
  // nothing. A 30 s abort turns a hung Drive call into a network
  // error the caller can report and retry.
  const fetchController = new AbortController();
  const fetchTimer = setTimeout(() => {
    try {
      fetchController.abort();
    } catch {}
  }, DRIVE_FETCH_TIMEOUT_MS);

  const request = (token: string) => {
    const headers = new Headers(init.headers);
    headers.set("Authorization", `Bearer ${token}`);
    return fetch(url, { ...init, headers, signal: fetchController.signal });
  };

  // A fetch that throws (DNS failure, no route to Google, connection
  // reset) is a NETWORK failure, not an auth failure: keep the saved
  // login untouched and say so. The old code let the raw fetch error
  // through, and other paths reported the same situation as "login
  // has expired" — the two screenshots on 2026-12-08 showed both
  // messages for what was, at 09:25, one network outage.
  const safeRequest = async (token: string): Promise<Response> => {
    try {
      return await request(token);
    } catch (error) {
      if (classifyDriveError(error) === "network") {
        throw new Error(driveNetworkErrorMessage());
      }
      throw error;
    }
  };

  try {
    let response = await safeRequest(accessToken);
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

  response = await safeRequest(accessToken);
  if (response.status === 401) {
    throw new Error("Google Drive still rejects the refreshed login (401). Disconnect and reconnect Google Drive, then retry. Existing Drive backups have not been changed.");
  }
  return response;
  } finally {
    clearTimeout(fetchTimer);
  }
}

/**
 * Prove a freshly connected login actually works before the UI says
 * "Connected": one cheap Drive call with the saved token. A network
 * failure here means Drive could not be reached (the login itself may
 * be fine); an auth failure means the login is no good and must not
 * be kept. Callers decide which is which via classifyDriveError().
 */
export async function verifyGoogleDriveConnection(): Promise<void> {
  const res = await driveFetch("https://www.googleapis.com/drive/v3/about?fields=user");
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new Error(
      `Google Drive check failed (${res.status})${detail ? `: ${detail.slice(0, 200)}` : ""}`,
    );
  }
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
    // Only a Drive response that positively shows the folder is gone
    // or wrong may drop the cached folder id. A thrown error (network
    // failure, expired login) means the check could not run at all:
    // deleting the id then would make the next step create a duplicate
    // "Surgical Store Backups" folder, and the upload would fail
    // anyway. Keep the cached id and let the upload itself report the
    // real problem (driveFetch classifies it).
    let checkResponded = false;
    try {
      const check = await driveFetch(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(cached)}?fields=id,name,mimeType,trashed`);
      checkResponded = true;
      if (check.ok) {
        const data = await check.json();
        if (data?.id && data?.mimeType === "application/vnd.google-apps.folder" && !data?.trashed) return cached;
      }
    } catch {
      return cached;
    }
    if (checkResponded) await SecureStore.deleteItemAsync(FOLDER_KEY);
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

  // Byte length (not string length) matters for multi-byte characters.
  let byteLength: number;
  let bytes: Uint8Array;
  try {
    bytes = new TextEncoder().encode(json);
    byteLength = bytes.length;
  } catch {
    byteLength = unescape(encodeURIComponent(json)).length;
    bytes = new TextEncoder().encode(json);
  }

  // One resumable session, then the file goes up in 256 KiB chunks,
  // each with its own 120 s timeout, resuming from the server-confirmed
  // offset after any dropped chunk, with a 10-minute wall-clock
  // deadline for the whole attempt. There is deliberately NO whole-
  // upload timeout any more: the old single-shot PUT with a 120 s
  // abort meant a backup that needs longer than 120 s on a slow
  // connection could never finish — every retry aborted at 120 s and
  // restarted from byte 0 ("uploading, then not uploaded, retry").
  const createSession = async (): Promise<string> => {
    const session = await driveFetch(
      "https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id,name,webViewLink",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json; charset=UTF-8",
          "X-Upload-Content-Type": "application/json",
          "X-Upload-Content-Length": String(byteLength),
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
    return uploadUrl;
  };

  for (let sessionAttempt = 0; sessionAttempt < 2; sessionAttempt += 1) {
    const uploadUrl = await createSession();
    try {
      return await uploadResumableBytes({
        uploadUrl,
        bytes,
        fetchImpl: fetch as never,
        getToken: (force?: boolean) => getAccessToken(force),
      });
    } catch (error) {
      // The session itself expired (404 on the status query): the
      // session URL is dead, so one fresh session and one more try.
      // Any other failure (network, auth, fatal) is reported as-is —
      // the caller's retry timer retries it later with a new session.
      if (
        error instanceof ResumableUploadError &&
        error.code === "session-dead" &&
        sessionAttempt === 0
      ) {
        continue;
      }
      if (error instanceof ResumableUploadError && error.code === "auth") {
        throw new Error(driveLoginExpiredMessage());
      }
      if (classifyDriveError(error) === "network") {
        throw new Error(driveNetworkErrorMessage());
      }
      throw error;
    }
  }
  throw new Error("Google Drive backup upload failed. Please retry the backup.");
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
