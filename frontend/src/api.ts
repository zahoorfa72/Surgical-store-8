// Thin fetch wrapper around the FastAPI backend. Attaches the JWT bearer token
// (kept in a module variable, mirrored to persistent storage by auth.tsx).
//
// Offline-first writes: when a create/update/delete for a supported entity fails
// because the device is offline, the request is queued and the React Query cache
// is optimistically patched so the change shows immediately. The queue is
// replayed by offline.tsx when connectivity returns.

import NetInfo from "@react-native-community/netinfo";
import { Platform } from "react-native";

import { storage } from "@/src/utils/storage";
import { queryClient } from "@/src/query-client";
import { addToTrash } from "@/src/trash";
import { todayIsoDate } from "@/src/format";
import { persistLiveQueryCacheSafely, scheduleAutomaticGoogleDriveBackup } from "@/src/auto-backup";

const RAW_BASE = process.env.EXPO_PUBLIC_BACKEND_URL;

export type ConnectionMode = "offline" | "online";
const CONNECTION_MODE_KEY = "ssm.connectionmode.v2";

export async function getConnectionMode(): Promise<ConnectionMode> {
  // Default to OFFLINE so the app is fully usable on-device with no server.
  // Switch to Online in More → Data mode once a backend/Supabase URL is set.
  return (await storage.getItem<ConnectionMode>(CONNECTION_MODE_KEY, "offline")) ?? "offline";
}

export async function setConnectionMode(mode: ConnectionMode): Promise<void> {
  await storage.setItem(CONNECTION_MODE_KEY, mode);
  if (mode === "online") {
    try { await flushWriteQueue(); } catch { /* keep the queue */ }
  }
  await queryClient.invalidateQueries();
}

let baseOverride: string | null = null;
export function setApiBaseOverride(url: string | null) {
  const clean = (url ?? "").trim().replace(/\/+$/, "");
  baseOverride = clean ? clean : null;
}
export function getApiBaseOverride(): string | null {
  return baseOverride;
}
export async function loadBaseOverride() {
  const saved = await storage.getItem<string>("ssm.serverurl", "");
  if (saved) setApiBaseOverride(saved);
}
function base(): string {
  const b = baseOverride ?? RAW_BASE;
  // Never return relative "/api" — that becomes "Invalid URL: /api/purchases" on Android.
  if (!b) return "";
  return `${String(b).replace(/\/+$/, "")}/api`;
}
export function backendRoot(): string {
  return baseOverride ?? RAW_BASE ?? "";
}

let authToken: string | null = null;

export function setAuthToken(token: string | null) {
  authToken = token;
}
export function getAuthToken(): string | null {
  return authToken;
}

export class ApiError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

async function parseError(res: Response): Promise<string> {
  try {
    const data = await res.json();
    if (typeof data?.detail === "string") return data.detail;
    if (Array.isArray(data?.detail) && data.detail[0]?.msg) return data.detail[0].msg;
    return "Something went wrong";
  } catch {
    return "Something went wrong";
  }
}

const WRITE_OUTBOX = "ssm.writeq.v1";
const WRITE_SEQ = "ssm.writeseq.v1";

type WriteOp = { id: string; method: string; path: string; body: any; expected_updated_at?: string };

async function nextSeq(): Promise<number> {
  const n = ((await storage.getItem<number>(WRITE_SEQ, 0)) ?? 0) + 1;
  await storage.setItem(WRITE_SEQ, n);
  return n;
}
async function getWriteQueue(): Promise<WriteOp[]> {
  return (await storage.getItem<WriteOp[]>(WRITE_OUTBOX, [])) ?? [];
}
async function setWriteQueue(list: WriteOp[]) {
  await storage.setItem(WRITE_OUTBOX, list as any);
}
export async function getWriteQueueCount(): Promise<number> {
  return (await getWriteQueue()).length;
}

export async function flushWriteQueue(idMap: Record<string, string> = {}): Promise<{ synced: number; dropped: number }> {
  // Stub-safe flush: full implementation lives in the complete api.ts.
  // This minimal restore keeps the app importing without the Invalid URL crash.
  const queue = await getWriteQueue();
  if (!queue.length) return { synced: 0, dropped: 0 };
  const root = base();
  if (!root) return { synced: 0, dropped: 0 };
  let synced = 0;
  let dropped = 0;
  const remaining: WriteOp[] = [];
  for (const op of queue) {
    try {
      await rawRequest(op.path, { method: op.method, body: op.body });
      synced += 1;
    } catch (e) {
      if (e instanceof ApiError && e.status >= 400 && e.status < 500 && e.status !== 408 && e.status !== 429) {
        dropped += 1;
      } else {
        remaining.push(op);
        break;
      }
    }
  }
  await setWriteQueue(remaining);
  return { synced, dropped };
}

export async function flushOfflineLogo(): Promise<void> {
  // no-op in minimal restore
}

export async function rawRequest<T = any>(
  path: string,
  options: { method?: string; body?: any; headers?: Record<string, string> } = {},
): Promise<T> {
  const root = base();
  if (!root) {
    throw new ApiError(
      "Server URL is not configured. Open More → Settings and set Server URL, or stay in Offline mode.",
      0,
    );
  }
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (authToken) headers.Authorization = `Bearer ${authToken}`;
  Object.assign(headers, options.headers ?? {});
  const res = await fetch(`${root}${path}`, {
    method: options.method ?? "GET",
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });
  if (!res.ok) throw new ApiError(await parseError(res), res.status);
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

export async function apiRequest<T = any>(
  path: string,
  options: { method?: string; body?: any; headers?: Record<string, string>; queueable?: boolean } = {},
): Promise<T> {
  const mode = await getConnectionMode();
  if (mode === "offline" || !base()) {
    throw new ApiError("Offline mode or server URL not set", 0);
  }
  return rawRequest<T>(path, options);
}

export async function forgotPasswordRequest(email: string): Promise<void> {
  await rawRequest("/auth/forgot-password", { method: "POST", body: { email } });
}

export async function resetPasswordRequest(token: string, password: string): Promise<void> {
  await rawRequest("/auth/reset-password", { method: "POST", body: { token, password } });
}

export function logoUrl(version?: string | number): string {
  const root = base();
  if (!root) return "";
  return `${root}/settings/logo?v=${version ?? 0}`;
}
