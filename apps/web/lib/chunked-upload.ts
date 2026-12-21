/**
 * Browser side of the chunked upload API (lib/server/uploads.ts): start a session, send the file in 8 MB parts with
 * progress, retry a part that failed on the network, resume after a reload (the session id is kept per file in
 * localStorage), and complete. Every failure ends in an UploadError with a sentence for people; nothing waits forever.
 */

export class UploadError extends Error {
  constructor(
    message: string,
    readonly status = 0,
    readonly code?: string,
  ) {
    super(message);
  }
}

export interface UploadSession {
  id: string;
  partBytes: number;
  partsTotal: number;
  partsDone: number[];
  status: string;
}

export interface ChunkedUploadOptions {
  kind: string;
  file: File;
  meta?: Record<string, unknown>;
  /** Bytes sent so far and the file's size. */
  onProgress?: (sent: number, total: number) => void;
  signal?: AbortSignal;
  /** The session id, as soon as there is one (to cancel it on the server). */
  onSession?: (id: string) => void;
  /** Per-part time limit (default 2 minutes). */
  partTimeoutMs?: number;
  fetch?: typeof fetch;
  /** Where the session id is kept for resuming (default localStorage when there is one). */
  store?: Pick<Storage, "getItem" | "setItem" | "removeItem"> | null;
}

/** What a failed response means, in words (a proxy's 413 page is HTML, not our JSON). */
export async function failure(res: Response): Promise<UploadError> {
  const body = (await res
    .clone()
    .json()
    .catch(() => null)) as { error?: string; code?: string } | null;
  if (body?.error) return new UploadError(body.error, res.status, body.code);
  if (res.status === 413)
    return new UploadError(
      "The server refused the upload as too large (413). Ask an admin to check the proxy's upload limit.",
      413,
    );
  if (res.status === 401) return new UploadError("You were signed out. Sign in again and retry the upload.", 401);
  if (res.status === 502 || res.status === 503 || res.status === 504)
    return new UploadError(`The server did not answer (${res.status}). Try again in a minute.`, res.status);
  return new UploadError(`Upload failed (${res.status}).`, res.status);
}

const resumeKey = (kind: string, f: File) => `upload:${kind}:${f.name}:${f.size}:${f.lastModified}`;
const defaultStore = () => {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
};

/** Upload a file in parts; returns the complete call's answer (for "scribe": {upload, note}). */
export async function chunkedUpload<T = Record<string, unknown>>(o: ChunkedUploadOptions): Promise<T> {
  const f = o.fetch ?? fetch;
  const store = o.store === undefined ? defaultStore() : o.store;
  const timeout = o.partTimeoutMs ?? 120_000;
  const rkey = resumeKey(o.kind, o.file);

  async function call(url: string, init: RequestInit, ms = 60_000): Promise<Response> {
    const signals = [AbortSignal.timeout(ms), ...(o.signal ? [o.signal] : [])];
    try {
      return await f(url, { ...init, signal: AbortSignal.any(signals) });
    } catch (e) {
      if (o.signal?.aborted) {
        store?.removeItem(rkey);
        throw new UploadError("Upload cancelled.", 0, "cancelled");
      }
      if ((e as Error).name === "TimeoutError")
        throw new UploadError("The server took too long to answer. Try again.", 0, "timeout");
      throw new UploadError("The connection dropped. Check the network and try again.", 0, "network");
    }
  }
  async function jsonOf<R>(res: Response): Promise<R> {
    if (!res.ok) throw await failure(res);
    return (await res.json()) as R;
  }

  // 1. Resume a session for this same file, or start one.
  let s: UploadSession | null = null;
  const saved = store?.getItem(rkey);
  if (saved) {
    const r = await call(`/api/uploads/${encodeURIComponent(saved)}`, { method: "GET" });
    if (r.ok) {
      const u = ((await r.json()) as { upload: UploadSession }).upload;
      if (u.status === "open") s = u;
    }
    if (!s) store?.removeItem(rkey);
  }
  if (!s) {
    s = (
      await jsonOf<{ upload: UploadSession }>(
        await call("/api/uploads", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            kind: o.kind,
            filename: o.file.name,
            mime: o.file.type,
            size: o.file.size,
            meta: o.meta ?? {},
          }),
        }),
      )
    ).upload;
    store?.setItem(rkey, s.id);
  }
  const session = s;
  o.onSession?.(session.id);

  // 2. The parts not yet there, in order; a network failure is retried twice, an answer from the server is not.
  const done = new Set(session.partsDone);
  const sizeOf = (n: number) => Math.min(session.partBytes, o.file.size - n * session.partBytes);
  let sent = [...done].reduce((a, n) => a + sizeOf(n), 0);
  o.onProgress?.(sent, o.file.size);
  for (let n = 0; n < session.partsTotal; n++) {
    if (done.has(n)) continue;
    const part = o.file.slice(n * session.partBytes, n * session.partBytes + sizeOf(n));
    let res: Response | null = null;
    for (let attempt = 0; ; attempt++) {
      try {
        res = await call(
          `/api/uploads/${session.id}/parts/${n}`,
          { method: "PUT", headers: { "content-type": "application/octet-stream" }, body: part },
          timeout,
        );
        break;
      } catch (e) {
        if ((e as UploadError).code === "cancelled" || attempt >= 2) throw e;
      }
    }
    if (!res.ok) throw await failure(res);
    sent += part.size;
    o.onProgress?.(sent, o.file.size);
  }

  // 3. Join on the server and make the result.
  const out = await jsonOf<T>(await call(`/api/uploads/${session.id}/complete`, { method: "POST" }, 300_000));
  store?.removeItem(rkey);
  return out;
}

/** Cancel on the server too (best effort: the sweep deletes forgotten parts after a day). */
export async function cancelUpload(id: string, f: typeof fetch = fetch) {
  await f(`/api/uploads/${encodeURIComponent(id)}`, { method: "DELETE" }).catch(() => {});
}
