// Chunked resumable upload for Google Drive (drive v3).
//
// Dependency-free (no React Native imports) so the resume rules can be
// unit-tested with plain Node (`node --test
// frontend/scripts/drive-resumable-upload.test.mjs`).
//
// Why this exists (2026-12-10, upload starts then fails, "not upload,
// retry", over and over):
//   - The old code uploaded the whole backup JSON in ONE PUT with a
//     120 s AbortController. The JSON embeds every payment/attachment
//     photo as base64 (collectPhotosForBackup) and is pretty-printed,
//     so it is easily several to tens of MB. On a slow/flaky LTE
//     connection that takes longer than 120 s, the PUT was aborted,
//     the retry created a brand-new session and re-uploaded from byte
//     0 — so a backup that needs more than 120 s could NEVER finish,
//     however many times it retried.
//   - When a PUT was interrupted, Google answers the status query with
//     308 Resume Incomplete and a Range header saying how many bytes
//     it already has. The old code only accepted a 200/201 from the
//     status check, so a 308 was treated as a failure and the session
//     URL was thrown away. The resumable protocol's whole point —
//     resume — was never used.
//   - Google's own guidance: files over 5 MB, or any upload over an
//     unreliable network, must go in chunks (multiples of 256 KiB),
//     each with Content-Range; a dropped chunk is resumed from the
//     last confirmed byte. Sessions stay valid for about a week.
//
// This module uploads in 256 KiB chunks (Google's minimum multiple),
// each with its own 120 s timeout (not one timeout for the whole file),
// and resumes from the server-confirmed offset after any dropped
// chunk, 308, or 5xx. A 401 refreshes the token once and retries the
// chunk. A 404 on the status query means the session is dead; the
// caller creates a fresh session and retries once.
//
// 2026-12-10, "Drive backup pending · 18 change(s)", Status: pending,
// Last update 7:32:53 PM, never one recorded success: the 1 MiB / 60 s
// chunks above were too big for H+ (100-400 Kbps = 12-50 KB/s, so one
// 1 MiB chunk needs 20-85 s and any dip past 60 s aborted it, then the
// retry re-sent the same chunk and aborted again). Worse, nothing
// except the chunk PUTs had any timeout at all — a hung folder check,
// session creation, or token renewal could strand the upload forever
// with no error and no retry (see auto-backup.ts watchdog). This
// module now also has a 10-minute wall-clock deadline for one whole
// upload attempt, sharing an AbortController with the in-flight chunk
// fetch so a hung native request is actually cancelled.
//
// 2026-12-10, "Google Drive upload stalled: the server confirmed no new
// bytes" (35 unuploaded changes, last update 9:14:26 AM, never one
// successful backup): the chunk body above was `new Blob([bytes.slice
// (...)])` — and React Native's built-in Blob polyfill REJECTS that.
// It throws "Creating blobs from 'ArrayBuffer' and 'ArrayBufferView'
// ... not supported" (Expo SDK 56/57 made this the live path: the
// global fetch is now expo/fetch, but Blob is still React Native's
// polyfill, and expo/fetch's own Response.blob() throws the same way
// on SDK 57 / RN 0.86 — the exact versions this app runs). So on the
// phone NO chunk PUT was ever sent: the throw happened inside the
// chunk try/catch, was misread as a network failure, the status query
// correctly reported 0 bytes, and after 3 rounds the code threw the
// stall message — hiding the real cause and reporting 0 bytes as if
// the server were at fault. The fix: send the chunk as raw bytes
// (an ArrayBuffer), which expo/fetch accepts and does not re-type,
// and never construct a Blob in this module. Non-network errors are
// also no longer swallowed into the stall message (see below).

export const DRIVE_UPLOAD_CHUNK_BYTES = 262_144; // 256 KiB = Google's minimum multiple
export const DRIVE_UPLOAD_CHUNK_TIMEOUT_MS = 120_000; // per chunk, not per file
export const DRIVE_UPLOAD_MAX_CHUNK_ATTEMPTS = 3;
export const DRIVE_UPLOAD_STATUS_TIMEOUT_MS = 30_000;
// Wall-clock deadline for one whole upload attempt. A hung native
// request must never strand the upload forever: after this the attempt
// fails with a network-classified timeout and the caller's retry timer
// retries it with a fresh session.
export const DRIVE_UPLOAD_ATTEMPT_TIMEOUT_MS = 600_000; // 10 minutes

export type ResumableUploadErrorCode = "session-dead" | "auth" | "failed";

export class ResumableUploadError extends Error {
  code: ResumableUploadErrorCode;
  status?: number;
  constructor(code: ResumableUploadErrorCode, message: string, status?: number) {
    super(message);
    this.name = "ResumableUploadError";
    this.code = code;
    this.status = status;
  }
}

export type MinimalUploadResponse = {
  status: number;
  ok: boolean;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
  json(): Promise<unknown>;
};

export type ResumableFetch = (
  url: string,
  init: {
    method?: string;
    headers?: Record<string, string>;
    body?: unknown;
    signal?: unknown;
  },
) => Promise<MinimalUploadResponse>;

export type ResumableGetToken = (force?: boolean) => Promise<string | null>;

/** Byte range of one chunk: [start, end), plus its Content-Range header. */
export function resumableChunkRange(
  offset: number,
  total: number,
  chunkBytes: number = DRIVE_UPLOAD_CHUNK_BYTES,
): { start: number; end: number; contentRange: string; contentLength: number } {
  const start = Math.max(0, Math.min(offset, total));
  const end = Math.min(total, start + Math.max(1, chunkBytes));
  return {
    start,
    end,
    contentRange: `bytes ${start}-${end - 1}/${total}`,
    contentLength: end - start,
  };
}

/**
 * Offset to resume from, from a 308 status-query `Range` header such as
 * `bytes=0-1048575` (Drive has bytes 0..1048575, so resume at 1048576).
 * No header means Drive has nothing yet: resume at 0. Always clamped
 * to [0, total] so a bogus header can never run the upload past the end.
 */
export function parseResumeOffset(
  rangeHeader: string | null | undefined,
  total: number,
): number {
  if (!rangeHeader) return 0;
  const match = /bytes=(\d+)-(\d*)/i.exec(rangeHeader.trim());
  if (!match) return 0;
  const lastByte = match[2] === "" ? Number(match[1]) : Number(match[2]);
  if (!Number.isFinite(lastByte)) return 0;
  return Math.max(0, Math.min(total, lastByte + 1));
}

export type ResumableChunkOutcome =
  | { kind: "complete"; fileId: string }
  | { kind: "incomplete"; nextOffset: number }
  | { kind: "auth" }
  | { kind: "session-dead" }
  | { kind: "retryable" }
  | { kind: "fatal"; status: number; detail: string };

/** What a resumable-upload PUT response means, before any body is read. */
export function classifyResumableResponse(
  status: number,
  rangeHeader: string | null | undefined,
  total: number,
): Exclude<ResumableChunkOutcome, { kind: "complete" } | { kind: "fatal"; status: number; detail: string }> | { kind: "incomplete"; nextOffset: number } {
  if (status === 308) {
    return { kind: "incomplete", nextOffset: parseResumeOffset(rangeHeader, total) };
  }
  if (status === 401) return { kind: "auth" };
  if (status === 404) return { kind: "session-dead" };
  if (status === 429 || status >= 500) return { kind: "retryable" };
  return { kind: "incomplete", nextOffset: 0 };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * True for errors that mean "the request never completed": a dropped
 * connection, a DNS failure, a timeout/abort. Anything else thrown
 * while sending a chunk (a programming error, a Blob-construction
 * error, a bad argument) is NOT a network failure: it must surface
 * with its own message instead of being re-labelled "stalled" after
 * the status query reports 0 bytes. React Native's fetch throws
 * TypeError("Network request failed") for a dropped connection, and
 * the old single-PUT code saw "fetch failed: java.net
 * .UnknownHostException ..." — both match below.
 */
export function isNetworkLikeError(error: unknown): boolean {
  if (error instanceof Error && error.name === "AbortError") return true;
  const message = error instanceof Error ? error.message : String(error ?? "");
  return /network|fetch failed|failed to fetch|timeout|timed out|abort|econn|enotfound|eai_again|unknown host|socket hang up|connection/i.test(
    message,
  );
}

/** Stall error that names where the upload stopped and why. */
function stalledError(
  offset: number,
  total: number,
  attempts: number,
  detail: string,
): ResumableUploadError {
  return new ResumableUploadError(
    "failed",
    `Google Drive upload stalled: the server confirmed no new bytes after ${attempts} attempts at byte ${offset} of ${total} (${detail}).`,
  );
}

function fetchWithTimeout(
  fetchImpl: ResumableFetch,
  url: string,
  init: Parameters<ResumableFetch>[1],
  timeoutMs: number,
  // AbortSignal for the whole upload attempt (see
  // DRIVE_UPLOAD_ATTEMPT_TIMEOUT_MS): aborting it cancels the
  // in-flight chunk fetch instead of only rejecting the race, so a
  // hung native request is actually cancelled. Do not rely on fetch
  // honoring the signal alone — the caller also races the promise.
  externalSignal?: AbortSignal | null,
): Promise<MinimalUploadResponse> {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    try {
      controller.abort();
    } catch {}
  }, timeoutMs);
  const onExternalAbort = () => {
    try {
      controller.abort();
    } catch {}
  };
  if (externalSignal) {
    if (externalSignal.aborted) onExternalAbort();
    else externalSignal.addEventListener("abort", onExternalAbort, { once: true });
  }
  return fetchImpl(url, { ...init, signal: controller.signal }).finally(() => {
    clearTimeout(timer);
    if (externalSignal) externalSignal.removeEventListener("abort", onExternalAbort);
  });
}

/**
 * Ask Drive how much of a resumable session it already has.
 * 200/201: the file is complete, returns its id. 308: returns the
 * confirmed offset from the Range header. 404: the session is dead.
 * 401: refreshes the token once and retries the query. A network
 * failure is re-thrown as-is so the caller can classify it.
 */
export async function queryResumableStatus(
  fetchImpl: ResumableFetch,
  uploadUrl: string,
  total: number,
  getToken: ResumableGetToken,
  externalSignal?: AbortSignal | null,
): Promise<{ complete: boolean; fileId?: string; offset: number }> {
  const runQuery = async (token: string | null): Promise<{ complete: boolean; fileId?: string; offset: number }> => {
    if (!token) {
      throw new ResumableUploadError("auth", "Google Drive login has expired. Reconnect Google Drive and try again.");
    }
    const res = await fetchWithTimeout(
      fetchImpl,
      uploadUrl,
      {
        method: "PUT",
        headers: {
          "Content-Range": `bytes */${total}`,
          "Content-Length": "0",
          Authorization: `Bearer ${token}`,
        },
      },
      DRIVE_UPLOAD_STATUS_TIMEOUT_MS,
      externalSignal,
    );
    if (res.status === 200 || res.status === 201) {
      const body = (await res.json().catch(() => null)) as { id?: unknown } | null;
      return { complete: true, fileId: typeof body?.id === "string" ? body.id : undefined, offset: total };
    }
    if (res.status === 308) {
      return { complete: false, offset: parseResumeOffset(res.headers.get("Range"), total) };
    }
    if (res.status === 404) {
      throw new ResumableUploadError("session-dead", "Google Drive upload session expired. Please retry the backup.");
    }
    if (res.status === 401) {
      return { complete: false, offset: -1 };
    }
    const detail = await res.text().catch(() => "");
    throw new ResumableUploadError(
      "failed",
      `Google Drive upload status check failed (${res.status})${detail ? `: ${detail.slice(0, 200)}` : ""}`,
      res.status,
    );
  };

  const first = await runQuery(await getToken());
  if (first.offset !== -1) return first;
  const refreshed = await getToken(true);
  if (!refreshed) {
    throw new ResumableUploadError("auth", "Google Drive login has expired. Reconnect Google Drive and try again.");
  }
  const second = await runQuery(refreshed);
  if (second.offset === -1) {
    throw new ResumableUploadError("auth", "Google Drive still rejects the refreshed login (401). Disconnect and reconnect Google Drive, then retry.");
  }
  return second;
}

/**
 * Upload `bytes` to a resumable session URL in 256 KiB chunks, resuming
 * from the server-confirmed offset after any dropped chunk. Returns
 * the Drive file id on success. Throws the raw network error (so the
 * caller can classify it) after the per-chunk attempts are exhausted,
 * or a ResumableUploadError for session-dead / auth / fatal failures.
 * If the whole attempt runs longer than `attemptTimeoutMs` (default
 * 10 min) it fails with a network-classified timeout instead of
 * hanging forever.
 */
export async function uploadResumableBytes(options: {
  uploadUrl: string;
  bytes: Uint8Array;
  fetchImpl: ResumableFetch;
  getToken: ResumableGetToken;
  chunkBytes?: number;
  chunkTimeoutMs?: number;
  maxChunkAttempts?: number;
  // Wall-clock deadline for this whole attempt (default 10 min). A
  // hung fetch must fail the attempt, never strand it forever.
  attemptTimeoutMs?: number;
  sleepImpl?: (ms: number) => Promise<void>;
}): Promise<string> {
  const {
    uploadUrl,
    bytes,
    fetchImpl,
    getToken,
    chunkBytes = DRIVE_UPLOAD_CHUNK_BYTES,
    chunkTimeoutMs = DRIVE_UPLOAD_CHUNK_TIMEOUT_MS,
    maxChunkAttempts = DRIVE_UPLOAD_MAX_CHUNK_ATTEMPTS,
    attemptTimeoutMs = DRIVE_UPLOAD_ATTEMPT_TIMEOUT_MS,
    sleepImpl = sleep,
  } = options;

  // The attempt deadline: aborting the controller cancels the
  // in-flight chunk fetch (wired through fetchWithTimeout) and the
  // race below rejects with a network-classified timeout, so the
  // caller reports "could not be reached" and retries — instead of
  // the upload hanging forever with no error and no retry.
  const attemptController = new AbortController();
  const attemptTimer = setTimeout(() => {
    try {
      attemptController.abort();
    } catch {}
  }, attemptTimeoutMs);
  const attemptTimeout = new Promise<never>((_resolve, reject) => {
    attemptController.signal.addEventListener(
      "abort",
      () => {
        reject(
          new Error(
            "Google Drive upload timed out — the connection is too slow to finish the backup. Your login is still saved and the backup will retry.",
          ),
        );
      },
      { once: true },
    );
  });
  try {
    return await Promise.race([runUpload(), attemptTimeout]);
  } finally {
    clearTimeout(attemptTimer);
  }

  async function runUpload(): Promise<string> {
  const total = bytes.length;
  if (total === 0) {
    throw new ResumableUploadError("failed", "Google Drive backup is empty.");
  }

  let token = await getToken();
  if (!token) {
    throw new ResumableUploadError("auth", "Google Drive login has expired. Reconnect Google Drive and try again.");
  }

  let offset = 0;
  let refreshedForChunk = false;
  // Rounds where Drive confirmed no new bytes at all. Without this,
  // a persistent 5xx (or a status query that keeps reporting the same
  // offset) would re-send the same chunk forever, because the
  // per-chunk attempt counter resets each outer round.
  let noProgressRounds = 0;
  const noteProgress = (nextOffset: number, detail: string) => {
    if (nextOffset > offset) {
      offset = nextOffset;
      noProgressRounds = 0;
    } else if (++noProgressRounds >= maxChunkAttempts) {
      throw stalledError(offset, total, noProgressRounds, detail);
    }
  };
  while (offset < total) {
    const chunk = resumableChunkRange(offset, total, chunkBytes);
    let chunkAttempts = 0;
    let chunkSettled = false;
    while (!chunkSettled) {
      chunkAttempts += 1;
      try {
        const res = await fetchWithTimeout(
          fetchImpl,
          uploadUrl,
          {
            method: "PUT",
            headers: {
              "Content-Type": "application/json",
              "Content-Range": chunk.contentRange,
              "Content-Length": String(chunk.contentLength),
              Authorization: `Bearer ${token}`,
            },
            // Raw bytes as an ArrayBuffer — NOT a Blob. React Native's
            // Blob polyfill throws when built from bytes ("Creating
            // blobs from 'ArrayBuffer' and 'ArrayBufferView' ... not
            // supported"), which used to kill every chunk PUT before
            // it was sent and surface as the "stalled: no new bytes"
            // error. expo/fetch sends an ArrayBuffer body as-is and
            // keeps our Content-Type header (it only re-types Blob
            // bodies). bytes.slice() copies, so .buffer holds exactly
            // this chunk's bytes.
            body: bytes.slice(chunk.start, chunk.end).buffer,
          },
          chunkTimeoutMs,
          attemptController.signal,
        );
        if (res.status === 200 || res.status === 201) {
          const body = (await res.json().catch(() => null)) as { id?: unknown } | null;
          if (typeof body?.id === "string" && body.id) return body.id;
          // Drive accepted the bytes but gave no id: confirm via status.
          const confirmed = await queryResumableStatus(fetchImpl, uploadUrl, total, getToken, attemptController.signal);
          if (confirmed.complete && confirmed.fileId) return confirmed.fileId;
          throw new ResumableUploadError("failed", "Google Drive did not confirm the backup upload.");
        }
        if (res.status === 308) {
          const rangeHeader = res.headers.get("Range");
          const next = parseResumeOffset(rangeHeader, total);
          if (next <= chunk.start) {
            // Server confirmed nothing new. Re-send this chunk unless
            // the per-chunk attempts are spent. A 308 with no Range
            // header on the FIRST chunk is expected when nothing has
            // arrived yet — it is only a stall after repeated
            // no-progress attempts, never on the first one.
            if (chunkAttempts >= maxChunkAttempts) {
              // Drive answered 308 with no Range header three times:
              // it is not confirming this chunk at all. Say that
              // plainly — with the byte offset — instead of the
              // generic stall text, so the popup names the real
              // failure instead of blaming the server for 0 bytes.
              throw new ResumableUploadError(
                "failed",
                `Google Drive did not accept the backup chunk at byte ${chunk.start} of ${total} (chunk PUT answered 308${rangeHeader ? `, Range: ${rangeHeader}` : ", no Range header"} ${chunkAttempts} times). Check the connection and retry the backup.`,
              );
            }
            await sleepImpl(1000 * chunkAttempts);
            continue;
          }
          offset = next;
          chunkSettled = true;
          continue;
        }
        if (res.status === 401) {
          if (!refreshedForChunk) {
            refreshedForChunk = true;
            const fresh = await getToken(true);
            if (fresh) {
              token = fresh;
              chunkAttempts -= 1;
              continue;
            }
          }
          throw new ResumableUploadError("auth", "Google Drive login has expired. Reconnect Google Drive and try again.");
        }
        if (res.status === 404) {
          throw new ResumableUploadError("session-dead", "Google Drive upload session expired. Please retry the backup.");
        }
        if (res.status === 429 || res.status >= 500) {
          // Retryable server error: ask Drive what it already has,
          // then continue from there instead of restarting the file.
          const confirmed = await queryResumableStatus(fetchImpl, uploadUrl, total, getToken, attemptController.signal);
          if (confirmed.complete && confirmed.fileId) return confirmed.fileId;
          noteProgress(confirmed.offset, `status check after HTTP ${res.status} confirmed byte ${confirmed.offset}`);
          chunkSettled = true;
          continue;
        }
        const detail = await res.text().catch(() => "");
        throw new ResumableUploadError(
          "failed",
          `Google Drive backup upload failed (${res.status})${detail ? `: ${detail.slice(0, 300)}` : ""}`,
          res.status,
        );
      } catch (error) {
        if (error instanceof ResumableUploadError) throw error;
        // A failure that is NOT a network failure (a programming
        // error, a body-construction error, a bad argument) must
        // surface with its own message. The old code treated every
        // throw here as a dropped chunk: the status query then
        // reported 0 bytes and, after 3 rounds, the stall message
        // replaced the real cause — which is how a Blob-construction
        // throw on the phone became "the server confirmed no new
        // bytes" even though no bytes had ever been sent.
        if (!isNetworkLikeError(error)) {
          const message = error instanceof Error ? error.message : String(error ?? "unknown error");
          throw new ResumableUploadError(
            "failed",
            `Google Drive backup upload failed at byte ${offset} of ${total} (chunk ${chunk.start}-${chunk.end - 1}): ${message.slice(0, 200)}`,
          );
        }
        // Network failure / abort (incl. the per-chunk timeout): ask
        // Drive what it already received and resume from there. If
        // the status query itself cannot reach Drive, retry this
        // chunk after a short backoff; the attempts cap stops an
        // endless loop, and the caller's retry timer retries later.
        if (chunkAttempts >= maxChunkAttempts) throw error;
        try {
          const confirmed = await queryResumableStatus(fetchImpl, uploadUrl, total, getToken, attemptController.signal);
          if (confirmed.complete && confirmed.fileId) return confirmed.fileId;
          noteProgress(confirmed.offset, `status check after a network failure confirmed byte ${confirmed.offset}`);
          chunkSettled = true;
        } catch (statusError) {
          if (statusError instanceof ResumableUploadError) throw statusError;
          await sleepImpl(1000 * chunkAttempts);
        }
      }
    }
    refreshedForChunk = false;
  }
  // The loop only exits when offset reaches total, which happens on a
  // 200/201 (returned above) or a 308 confirming the final byte. If
  // Drive confirmed everything via 308, verify it completed.
  const confirmed = await queryResumableStatus(fetchImpl, uploadUrl, total, getToken, attemptController.signal);
  if (confirmed.complete && confirmed.fileId) return confirmed.fileId;
  throw new ResumableUploadError("failed", "Google Drive did not confirm the backup upload.");
  }
}
