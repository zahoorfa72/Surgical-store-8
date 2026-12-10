// Guard tests for chunked resumable Drive upload (PR: upload starts
// then fails, "not uploaded, retry", forever).
// Run with plain Node (no app install needed):
//   node --test frontend/scripts/drive-resumable-upload.test.mjs
// It imports the real uploader module and drives it with a fake Drive
// server, so a regression in chunking, resume, or the 401/session-dead
// paths fails here first.
//
// What the old code did (proven by the 2026-12-10 report, "uploading
// then says not upload retry"): one PUT of the whole JSON with a 120 s
// abort. The JSON embeds every receipt photo as base64, so it is
// several to tens of MB; on a slow connection it took longer than
// 120 s, was aborted, and the retry re-uploaded from byte 0 — a
// backup that needs more than 120 s could never finish. A 308
// (Resume Incomplete) from the status check was also treated as a
// failure and the session thrown away.
import test from "node:test";
import assert from "node:assert/strict";
import {
  DRIVE_UPLOAD_CHUNK_BYTES,
  DRIVE_UPLOAD_CHUNK_TIMEOUT_MS,
  DRIVE_UPLOAD_MAX_CHUNK_ATTEMPTS,
  isNetworkLikeError,
  resumableChunkRange,
  parseResumeOffset,
  uploadResumableBytes,
  queryResumableStatus,
  ResumableUploadError,
} from "../src/drive-resumable-upload.ts";

const FILE_ID = "drive-file-123";
const TOTAL = 2_500_000; // 2.5 MB backup: 3 chunks at 1 MiB

function bytesOf(n) {
  const b = new Uint8Array(n);
  for (let i = 0; i < n; i += 1) b[i] = i % 251;
  return b;
}

function headers(map = {}) {
  return { get: (name) => map[name.toLowerCase()] ?? null };
}

function okResponse(id) {
  return {
    status: 200,
    ok: true,
    headers: headers(),
    text: async () => JSON.stringify({ id }),
    json: async () => ({ id }),
  };
}

/** Fake Drive server: stores confirmed bytes, answers 308/200 per chunk. */
function makeDriveServer(options = {}) {
  const received = new Uint8Array(TOTAL);
  let confirmed = 0;
  let token = "token-1";
  const calls = [];
  const failChunkAt = options.failChunkAt ?? -1; // chunk index whose PUT rejects (network)
  const failWith401At = options.failWith401At ?? -1;
  let chunkIndex = 0;
  const fetchImpl = async (url, init) => {
    calls.push({ url, method: init.method, headers: { ...init.headers } });
    const contentRange = init.headers?.["Content-Range"] ?? "";
    // Status query: empty PUT with "bytes */total".
    if (contentRange.startsWith("bytes */")) {
      if (options.status404) return { status: 404, ok: false, headers: headers(), text: async () => "not found", json: async () => ({}) };
      if (confirmed >= TOTAL) return okResponse(FILE_ID);
      return {
        status: 308,
        ok: false,
        headers: headers({ range: confirmed > 0 ? `bytes=0-${confirmed - 1}` : undefined }),
        text: async () => "",
        json: async () => ({}),
      };
    }
    const match = /bytes (\d+)-(\d+)\/(\d+)/.exec(contentRange);
    const start = Number(match[1]);
    const end = Number(match[2]);
    const thisChunk = chunkIndex;
    chunkIndex += 1;
    if (thisChunk === failWith401At && !options._retried401) {
      options._retried401 = true;
      return { status: 401, ok: false, headers: headers(), text: async () => "unauthorized", json: async () => ({}) };
    }
    if (thisChunk === failChunkAt) {
      throw new Error('fetch failed: java.net.UnknownHostException: Unable to resolve host "www.googleapis.com"');
    }
    const body = init.body;
    // Chunk bodies are raw bytes (an ArrayBuffer). Accept a Blob or a
    // string too, so the fake server stays honest about what it got.
    let chunkBytes;
    if (body instanceof ArrayBuffer) chunkBytes = new Uint8Array(body);
    else if (ArrayBuffer.isView(body)) chunkBytes = new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
    else if (body && typeof body.arrayBuffer === "function") chunkBytes = new Uint8Array(await body.arrayBuffer());
    else if (typeof body === "string") chunkBytes = new TextEncoder().encode(body);
    else throw new Error(`fake Drive server got an unsupported chunk body: ${typeof body}`);
    received.set(chunkBytes, start);
    confirmed = Math.max(confirmed, end + 1);
    if (confirmed >= TOTAL) return okResponse(FILE_ID);
    return {
      status: 308,
      ok: false,
      headers: headers({ range: `bytes=0-${confirmed - 1}` }),
      text: async () => "",
      json: async () => ({}),
    };
  };
  return {
    fetchImpl,
    calls,
    get confirmed() {
      return confirmed;
    },
    get received() {
      return received;
    },
    setToken(next) {
      token = next;
    },
    get token() {
      return token;
    },
  };
}

test("chunks are 1 MiB multiples of 256 KiB with correct Content-Range", () => {
  assert.equal(DRIVE_UPLOAD_CHUNK_BYTES, 1_048_576);
  assert.equal(DRIVE_UPLOAD_CHUNK_BYTES % 262_144, 0);
  const first = resumableChunkRange(0, TOTAL);
  assert.deepEqual(
    { start: first.start, end: first.end, contentRange: first.contentRange, contentLength: first.contentLength },
    { start: 0, end: 1_048_576, contentRange: "bytes 0-1048575/2500000", contentLength: 1_048_576 },
  );
  const last = resumableChunkRange(2_097_152, TOTAL);
  assert.equal(last.contentRange, "bytes 2097152-2499999/2500000");
  assert.equal(last.contentLength, 402_848);
  // A chunk timeout is per chunk (60 s), not one timeout for the file.
  assert.equal(DRIVE_UPLOAD_CHUNK_TIMEOUT_MS, 60_000);
  assert.equal(DRIVE_UPLOAD_MAX_CHUNK_ATTEMPTS, 3);
});

test("resume offset parses the 308 Range header, missing means 0", () => {
  assert.equal(parseResumeOffset("bytes=0-1048575", TOTAL), 1_048_576);
  assert.equal(parseResumeOffset("bytes=0-2097151", TOTAL), 2_097_152);
  assert.equal(parseResumeOffset(null, TOTAL), 0);
  assert.equal(parseResumeOffset(undefined, TOTAL), 0);
  assert.equal(parseResumeOffset("garbage", TOTAL), 0);
  // Never resumes past the end of the file.
  assert.equal(parseResumeOffset("bytes=0-99999999", TOTAL), TOTAL);
});

test("a 2.5 MB upload completes in chunks and returns the file id", async () => {
  const server = makeDriveServer();
  const id = await uploadResumableBytes({
    uploadUrl: "https://upload.example/session",
    bytes: bytesOf(TOTAL),
    fetchImpl: server.fetchImpl,
    getToken: async () => server.token,
    sleepImpl: async () => {},
  });
  assert.equal(id, FILE_ID);
  assert.equal(server.confirmed, TOTAL);
  // 3 chunk PUTs, each with its Content-Range; no chunk restarted.
  const puts = server.calls.filter((c) => c.headers["Content-Range"] && !c.headers["Content-Range"].startsWith("bytes */"));
  assert.equal(puts.length, 3);
  assert.equal(puts[0].headers["Content-Range"], "bytes 0-1048575/2500000");
  assert.equal(puts[2].headers["Content-Range"], "bytes 2097152-2499999/2500000");
});

test("a dropped chunk resumes from the confirmed offset, never re-uploads confirmed bytes", async () => {
  const server = makeDriveServer({ failChunkAt: 1 });
  const id = await uploadResumableBytes({
    uploadUrl: "https://upload.example/session",
    bytes: bytesOf(TOTAL),
    fetchImpl: server.fetchImpl,
    getToken: async () => server.token,
    sleepImpl: async () => {},
  });
  assert.equal(id, FILE_ID);
  assert.equal(server.confirmed, TOTAL);
  // The chunk that failed (bytes 1048576-2097151) was sent again after
  // the status query confirmed only the first 1 MiB — but the first
  // chunk was never sent twice.
  const ranges = server.calls
    .map((c) => c.headers["Content-Range"])
    .filter((r) => r && !r.startsWith("bytes */"));
  assert.equal(ranges.filter((r) => r === "bytes 0-1048575/2500000").length, 1);
  assert.equal(ranges.filter((r) => r === "bytes 1048576-2097151/2500000").length, 2);
  // A status query happened (the resume), not a restart from byte 0.
  assert.ok(server.calls.some((c) => c.headers["Content-Range"] === "bytes */2500000"));
});

test("a 401 mid-upload refreshes the token once and retries the chunk", async () => {
  const server = makeDriveServer({ failWith401At: 1 });
  let tokenCalls = 0;
  const id = await uploadResumableBytes({
    uploadUrl: "https://upload.example/session",
    bytes: bytesOf(TOTAL),
    fetchImpl: server.fetchImpl,
    getToken: async (force) => {
      tokenCalls += 1;
      if (force) {
        server.setToken("token-2");
        return "token-2";
      }
      return server.token;
    },
    sleepImpl: async () => {},
  });
  assert.equal(id, FILE_ID);
  assert.ok(tokenCalls >= 2, "token must have been refreshed after the 401");
  const authHeaders = server.calls
    .map((c) => c.headers.Authorization)
    .filter(Boolean);
  assert.ok(authHeaders.includes("Bearer token-2"), "the retried chunk must use the refreshed token");
});

test("a dead session (404 on the status query) throws session-dead", async () => {
  const server = makeDriveServer({ status404: true, failChunkAt: 0 });
  await assert.rejects(
    () =>
      uploadResumableBytes({
        uploadUrl: "https://upload.example/session",
        bytes: bytesOf(TOTAL),
        fetchImpl: server.fetchImpl,
        getToken: async () => server.token,
        sleepImpl: async () => {},
      }),
    (error) => {
      assert.ok(error instanceof ResumableUploadError);
      assert.equal(error.code, "session-dead");
      return true;
    },
  );
});

test("status query returns the file id when the upload already completed", async () => {
  const server = makeDriveServer();
  // Drive the server to completion through the uploader, then ask
  // again: a 200 with the id must be reported complete.
  await uploadResumableBytes({
    uploadUrl: "https://upload.example/session",
    bytes: bytesOf(TOTAL),
    fetchImpl: server.fetchImpl,
    getToken: async () => server.token,
    sleepImpl: async () => {},
  });
  const status = await queryResumableStatus(server.fetchImpl, "https://upload.example/session", TOTAL, async () => server.token);
  assert.equal(status.complete, true);
  assert.equal(status.fileId, FILE_ID);
});

test("chunk bodies are raw ArrayBuffer bytes, never a Blob (2026-12-10 phone failure)", async () => {
  // Regression for the 2026-12-10 report: "Google Drive upload
  // stalled: the server confirmed no new bytes", 35 unuploaded
  // changes, never one successful backup. The chunk body was
  // `new Blob([bytes.slice(...)])`, and React Native's Blob polyfill
  // rejects construction from bytes — so on the phone no chunk PUT
  // was ever sent and the stall message hid the real cause.
  const RealBlob = globalThis.Blob;
  // React Native's Blob: throws for ArrayBuffer / ArrayBufferView parts.
  globalThis.Blob = class RNBlob {
    constructor(parts) {
      for (const part of parts ?? []) {
        if (part instanceof ArrayBuffer || ArrayBuffer.isView(part)) {
          throw new Error("Creating blobs from 'ArrayBuffer' and 'ArrayBufferView' are not supported");
        }
      }
    }
  };
  try {
    const server = makeDriveServer();
    let sawArrayBufferBody = false;
    const watchingFetch = async (url, init) => {
      if (init.body instanceof ArrayBuffer) sawArrayBufferBody = true;
      assert.ok(!(init.body instanceof RealBlob), "chunk body must not be a Blob");
      return server.fetchImpl(url, init);
    };
    const id = await uploadResumableBytes({
      uploadUrl: "https://upload.example/session",
      bytes: bytesOf(TOTAL),
      fetchImpl: watchingFetch,
      getToken: async () => server.token,
      sleepImpl: async () => {},
    });
    assert.equal(id, FILE_ID);
    assert.equal(server.confirmed, TOTAL);
    assert.ok(sawArrayBufferBody, "at least one chunk must be sent as raw ArrayBuffer bytes");
    // The bytes the server received must be exactly the backup bytes.
    assert.deepEqual(server.received, bytesOf(TOTAL));
  } finally {
    globalThis.Blob = RealBlob;
  }
});

test("a non-network chunk error surfaces with its own message, not as 'stalled'", async () => {
  // The old code treated every throw in the chunk try/catch as a
  // dropped chunk, so a body-construction error became the stall
  // message after the status query reported 0 bytes.
  assert.equal(isNetworkLikeError(new Error("fetch failed: java.net.UnknownHostException: Unable to resolve host \"www.googleapis.com\"")), true);
  assert.equal(isNetworkLikeError(Object.assign(new Error("Network request failed"), { name: "TypeError" })), true);
  assert.equal(isNetworkLikeError(Object.assign(new Error("The operation was aborted"), { name: "AbortError" })), true);
  assert.equal(isNetworkLikeError(new Error("Creating blobs from 'ArrayBuffer' and 'ArrayBufferView' are not supported")), false);
  assert.equal(isNetworkLikeError(new TypeError("Cannot read properties of undefined")), false);

  const fetchImpl = async (url, init) => {
    const cr = init.headers?.["Content-Range"] ?? "";
    if (cr.startsWith("bytes */")) {
      return { status: 308, ok: false, headers: headers({}), text: async () => "", json: async () => ({}) };
    }
    throw new Error("Creating blobs from 'ArrayBuffer' and 'ArrayBufferView' are not supported");
  };
  await assert.rejects(
    () =>
      uploadResumableBytes({
        uploadUrl: "https://upload.example/session",
        bytes: bytesOf(100),
        fetchImpl,
        getToken: async () => "token-1",
        sleepImpl: async () => {},
      }),
    (error) => {
      assert.ok(error instanceof ResumableUploadError);
      assert.match(error.message, /Creating blobs from 'ArrayBuffer'/);
      assert.doesNotMatch(error.message, /stalled: the server confirmed no new bytes/);
      assert.match(error.message, /byte 0 of 100/);
      return true;
    },
  );
});

test("a genuine stall names the byte offset and the attempts", async () => {
  // Fake Drive answers every chunk PUT with 308 and no Range header
  // (nothing received) and every status query the same way: after 3
  // no-progress attempts the upload must fail — but the message must
  // say where it stopped, so the popup tells the truth.
  const fetchImpl = async (url, init) => ({
    status: 308,
    ok: false,
    headers: headers({}),
    text: async () => "",
    json: async () => ({}),
  });
  await assert.rejects(
    () =>
      uploadResumableBytes({
        uploadUrl: "https://upload.example/session",
        bytes: bytesOf(100),
        fetchImpl,
        getToken: async () => "token-1",
        sleepImpl: async () => {},
      }),
    (error) => {
      assert.ok(error instanceof ResumableUploadError);
      assert.match(error.message, /stalled: the server confirmed no new bytes/);
      assert.match(error.message, /byte 0 of 100/);
      assert.match(error.message, /3 attempts/);
      assert.match(error.message, /no Range header/);
      return true;
    },
  );
});
