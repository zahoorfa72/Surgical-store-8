import AsyncStorage from "@react-native-async-storage/async-storage";

export const TRASH_KEY = "ssm.trash.entries.v1";
export type TrashEntry = {
  id: string;
  path: string;
  recordId: string;
  label: string;
  record: any;
  deletedAt: string;
  expiresAt: string;
};

const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

// Trash storage is read-modify-write; parallel bulk deletes used to
// overwrite each other's entries so only some deletions were restorable.
let trashChain: Promise<unknown> = Promise.resolve();
function withTrashLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = trashChain.then(fn, fn);
  trashChain = run.then(() => undefined, () => undefined);
  return run;
}

export function purgeExpiredTrash(): Promise<TrashEntry[]> {
  return withTrashLock(purgeExpiredTrashLocked);
}

async function purgeExpiredTrashLocked(): Promise<TrashEntry[]> {
  let entries: TrashEntry[] = [];
  try {
    const raw = await AsyncStorage.getItem(TRASH_KEY);
    const parsed = JSON.parse(raw || "[]");
    entries = Array.isArray(parsed) ? parsed : [];
  } catch {}
  const now = Date.now();
  const keep = entries.filter((entry) => Number.isFinite(Date.parse(entry.expiresAt)) && Date.parse(entry.expiresAt) > now);
  if (keep.length !== entries.length) await AsyncStorage.setItem(TRASH_KEY, JSON.stringify(keep));
  return keep.sort((a, b) => Date.parse(b.deletedAt) - Date.parse(a.deletedAt));
}

export function addToTrash(path: string, record: any): Promise<TrashEntry | null> {
  return withTrashLock(() => addToTrashLocked(path, record));
}

async function addToTrashLocked(path: string, record: any): Promise<TrashEntry | null> {
  if (!record || typeof record !== "object") return null;
  const id = String(record.id ?? "");
  if (!id) return null;
  const now = new Date();
  const entry: TrashEntry = {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`,
    path,
    recordId: id,
    label: String(record.name ?? record.title ?? record.receipt_no ?? record.invoice_no ?? record.number ?? `${path.replace(/^\//, "")} ${id}`),
    record: JSON.parse(JSON.stringify(record)),
    deletedAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + RETENTION_MS).toISOString(),
  };
  const existing = await purgeExpiredTrashLocked();
  await AsyncStorage.setItem(TRASH_KEY, JSON.stringify([entry, ...existing]));
  return entry;
}

export async function getTrashEntries(): Promise<TrashEntry[]> {
  return purgeExpiredTrash();
}

export function removeTrashEntry(id: string): Promise<void> {
  return withTrashLock(async () => {
  const entries = await purgeExpiredTrashLocked();
  await AsyncStorage.setItem(TRASH_KEY, JSON.stringify(entries.filter((entry) => entry.id !== id)));
  });
}
