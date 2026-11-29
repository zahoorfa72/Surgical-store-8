import * as FileSystem from "expo-file-system/legacy";
import AsyncStorage from "@react-native-async-storage/async-storage";

/**
 * Receipt / attachment photos live on the device filesystem only.
 * They must NEVER be written into the React Query offline cache or as
 * multi-megabyte AsyncStorage rows (Android CursorWindow ~2MB limit).
 *
 * Layout:
 *   documentDirectory/ssm-photos/payment/{id}.jpg
 *   documentDirectory/ssm-photos/attachment/{id}.jpg
 *
 * A tiny pointer key may remain in AsyncStorage:
 *   ssm.paymentReceipt.{id}  ->  "file:.../ssm-photos/payment/{id}.jpg"
 * (never a data:image base64 string)
 */

const ROOT =
  FileSystem.documentDirectory != null
    ? FileSystem.documentDirectory + "ssm-photos/"
    : null;

function paymentPath(id: string): string | null {
  if (!ROOT) return null;
  return ROOT + "payment/" + encodeURIComponent(id) + ".jpg";
}

function attachmentPath(id: string): string | null {
  if (!ROOT) return null;
  return ROOT + "attachment/" + encodeURIComponent(id) + ".jpg";
}

async function ensureDir(dir: string) {
  const info = await FileSystem.getInfoAsync(dir);
  if (!info.exists) {
    await FileSystem.makeDirectoryAsync(dir, { intermediates: true });
  }
}

/** Convert data URL or raw base64 into a jpeg file under ssm-photos/. */
export async function savePaymentPhoto(paymentId: string, dataUrlOrBase64: string): Promise<string | null> {
  const path = paymentPath(paymentId);
  if (!path || !ROOT) return null;
  await ensureDir(ROOT + "payment/");
  let base64 = dataUrlOrBase64;
  const comma = base64.indexOf(",");
  if (base64.startsWith("data:") && comma >= 0) base64 = base64.slice(comma + 1);
  await FileSystem.writeAsStringAsync(path, base64, { encoding: FileSystem.EncodingType.Base64 });
  // Pointer only — never the image bytes.
  await AsyncStorage.setItem(`ssm.paymentReceipt.${paymentId}`, path);
  return path;
}

export async function removePaymentPhoto(paymentId: string): Promise<void> {
  const path = paymentPath(paymentId);
  try {
    if (path) await FileSystem.deleteAsync(path, { idempotent: true });
  } catch {}
  try {
    await AsyncStorage.removeItem(`ssm.paymentReceipt.${paymentId}`);
  } catch {}
}

/**
 * Returns a displayable URI (file:// or data:). Migrates legacy base64
 * AsyncStorage values onto the filesystem the first time they are read.
 */
export async function loadPaymentPhoto(paymentId: string): Promise<string | null> {
  const key = `ssm.paymentReceipt.${paymentId}`;
  let stored: string | null = null;
  try {
    stored = await AsyncStorage.getItem(key);
  } catch {
    stored = null;
  }
  const path = paymentPath(paymentId);
  if (path) {
    try {
      const info = await FileSystem.getInfoAsync(path);
      if (info.exists) return path;
    } catch {}
  }
  if (stored && stored.startsWith("data:")) {
    const migrated = await savePaymentPhoto(paymentId, stored);
    return migrated ?? stored;
  }
  if (stored && (stored.startsWith("file:") || stored.startsWith("/"))) {
    return stored;
  }
  return null;
}

/** Load all payment photo URIs without multiGet of huge base64 rows. */
export async function loadAllPaymentPhotos(): Promise<Record<string, string>> {
  const map: Record<string, string> = {};
  let keys: string[] = [];
  try {
    keys = (await AsyncStorage.getAllKeys()).filter((k) => k.startsWith("ssm.paymentReceipt."));
  } catch {
    keys = [];
  }
  if (ROOT) {
    try {
      await ensureDir(ROOT + "payment/");
      const files = await FileSystem.readDirectoryAsync(ROOT + "payment/");
      for (const f of files) {
        if (!f.endsWith(".jpg") && !f.endsWith(".jpeg") && !f.endsWith(".png")) continue;
        const id = decodeURIComponent(f.replace(/\.(jpg|jpeg|png)$/i, ""));
        map[id] = ROOT + "payment/" + f;
      }
    } catch {}
  }
  for (const key of keys) {
    const id = key.replace("ssm.paymentReceipt.", "");
    const uri = await loadPaymentPhoto(id);
    if (uri) map[id] = uri;
  }
  return map;
}

export async function saveAttachmentPhoto(attachmentId: string, dataUrlOrBase64: string): Promise<string | null> {
  const path = attachmentPath(attachmentId);
  if (!path || !ROOT) return null;
  await ensureDir(ROOT + "attachment/");
  let base64 = dataUrlOrBase64;
  const comma = base64.indexOf(",");
  if (base64.startsWith("data:") && comma >= 0) base64 = base64.slice(comma + 1);
  await FileSystem.writeAsStringAsync(path, base64, { encoding: FileSystem.EncodingType.Base64 });
  return path;
}

export async function loadAttachmentPhoto(attachmentId: string): Promise<string | null> {
  const path = attachmentPath(attachmentId);
  if (!path) return null;
  try {
    const info = await FileSystem.getInfoAsync(path);
    if (info.exists) return path;
  } catch {}
  return null;
}

/**
 * For JSON backup only: embed photos as base64 under dedicated keys so
 * restore can rewrite files. Keys: ssm.photo.payment.{id}, ssm.photo.attachment.{id}
 */
export async function collectPhotosForBackup(): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  if (!ROOT) return out;
  for (const kind of ["payment", "attachment"] as const) {
    const dir = ROOT + kind + "/";
    try {
      await ensureDir(dir);
      const files = await FileSystem.readDirectoryAsync(dir);
      for (const f of files) {
        if (!/\.(jpg|jpeg|png|webp)$/i.test(f)) continue;
        const id = decodeURIComponent(f.replace(/\.(jpg|jpeg|png|webp)$/i, ""));
        try {
          const b64 = await FileSystem.readAsStringAsync(dir + f, { encoding: FileSystem.EncodingType.Base64 });
          out[`ssm.photo.${kind}.${id}`] = "data:image/jpeg;base64," + b64;
        } catch (e) {
          console.warn("[photos] skip backup file", kind, f, e);
        }
      }
    } catch {}
  }
  return out;
}

/** After restore: write embedded photo keys back to filesystem. */
export async function restorePhotosFromBackup(storage: Record<string, string>): Promise<void> {
  for (const [key, value] of Object.entries(storage)) {
    if (!key.startsWith("ssm.photo.") || !value) continue;
    const rest = key.slice("ssm.photo.".length);
    const dot = rest.indexOf(".");
    if (dot < 0) continue;
    const kind = rest.slice(0, dot);
    const id = rest.slice(dot + 1);
    if (kind === "payment") await savePaymentPhoto(id, value);
    else if (kind === "attachment") await saveAttachmentPhoto(id, value);
  }
}
