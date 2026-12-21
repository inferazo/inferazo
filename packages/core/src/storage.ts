import { openAsBlob } from "node:fs";
import { appendFile, mkdir, open, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  contentKeyring,
  FRAME_OVERHEAD,
  KeyMissError,
  type Keyring,
  openFileBytes,
  openFrame,
  parseFileHeader,
  sealFileBytes,
  sealFrames,
} from "./content-crypto";

/**
 * File storage, always under a per-tenant prefix: tenants/<tenant_id>/...
 * Keys are built here from validated ids only; callers never pass a raw path.
 */
const SAFE = /^[A-Za-z0-9_-]{1,128}$/;

export function assertSafeId(kind: string, v: string): void {
  if (!SAFE.test(v)) throw new Error(`Unsafe ${kind}: ${JSON.stringify(v)}`);
}

export function tenantPrefix(tenantId: string): string {
  assertSafeId("tenant id", tenantId);
  return `tenants/${tenantId}`;
}

export function documentKey(tenantId: string, documentId: string): string {
  assertSafeId("document id", documentId);
  return `${tenantPrefix(tenantId)}/documents/${documentId}/original`;
}

/** A picture or clip made on the server (S.media). */
export function mediaKey(tenantId: string, itemId: string): string {
  assertSafeId("media id", itemId);
  return `${tenantPrefix(tenantId)}/media/${itemId}/file`;
}

/** Speech made on the server (S.voice). */
export function voiceKey(tenantId: string, clipId: string): string {
  assertSafeId("voice clip id", clipId);
  return `${tenantPrefix(tenantId)}/voice/${clipId}/file`;
}

export function scribeAudioKey(tenantId: string, noteId: string): string {
  assertSafeId("note id", noteId);
  return `${tenantPrefix(tenantId)}/scribe/${noteId}/audio`;
}

/** One piece of a Scribe "Record now" recording sent while it records; a session's pieces share a folder. */
export function scribeLiveChunkKey(tenantId: string, sessionId: string, n: number): string {
  assertSafeId("live session id", sessionId);
  if (!Number.isInteger(n) || n < 0 || n > 100_000) throw new Error(`Unsafe piece number: ${n}`);
  return `${tenantPrefix(tenantId)}/scribe-live/${sessionId}/${n}`;
}

/** One part of a chunked upload; all parts of an upload share a folder, deleted together. */
export function uploadPartKey(tenantId: string, uploadId: string, part: number): string {
  assertSafeId("upload id", uploadId);
  if (!Number.isInteger(part) || part < 0 || part > 100_000) throw new Error(`Unsafe part number: ${part}`);
  return `${tenantPrefix(tenantId)}/uploads/${uploadId}/part-${part}`;
}

/** A Word/Excel/PowerPoint/PDF/Markdown file made from a spec or exported from a doc (Docs). */
export function docFileKey(tenantId: string, fileId: string): string {
  assertSafeId("doc file id", fileId);
  return `${tenantPrefix(tenantId)}/doc-files/${fileId}/file`;
}

/** An invoice or receipt as it came in (Invoices pack). */
export function invoiceKey(tenantId: string, invoiceId: string): string {
  assertSafeId("invoice id", invoiceId);
  return `${tenantPrefix(tenantId)}/invoices/${invoiceId}/original`;
}

/** An accounting import file made from approved invoices. */
export function invoiceExportKey(tenantId: string, exportId: string): string {
  assertSafeId("export id", exportId);
  return `${tenantPrefix(tenantId)}/invoice-exports/${exportId}/file.csv`;
}

/** Ask → Create: one finished file of a creation's version ("v3-slide-01.png"); the creation's folder holds them all. */
export function createFileKey(tenantId: string, creationId: string, version: number, name: string): string {
  assertSafeId("creation id", creationId);
  if (!Number.isInteger(version) || version < 1 || version > 10_000) throw new Error(`Unsafe version: ${version}`);
  if (!/^[a-z0-9-]{1,40}\.(png|jpg|pdf|mp4)$/.test(name)) throw new Error(`Unsafe file name: ${JSON.stringify(name)}`);
  return `${tenantPrefix(tenantId)}/create/${creationId}/v${version}-${name}`;
}

/** Ask → Create: a picture, video or sound uploaded to use in a creation. */
export function createAssetKey(tenantId: string, assetId: string): string {
  assertSafeId("asset id", assetId);
  return `${tenantPrefix(tenantId)}/create-assets/${assetId}/file`;
}

/** A data source's SQLite file: an uploaded .sqlite, or the tables read from an uploaded CSV/XLSX (Ask → Data). */
export function dataSourceKey(tenantId: string, sourceId: string): string {
  assertSafeId("data source id", sourceId);
  return `${tenantPrefix(tenantId)}/data/${sourceId}/data.sqlite`;
}

/**
 * Files that programs open by path (localPath()), so they are stored as they are even when the workspace encrypts:
 * a data source's SQLite file (Ask → Data) and a computer's home snapshot. docs/security/encryption-at-rest.md lists
 * them under "Not covered".
 */
export function storedPlain(key: string): boolean {
  return /\/data\/[^/]+\/data\.sqlite$/.test(key) || /\/computers\/[^/]+\/snapshots\//.test(key);
}

/**
 * Files on the server's disk under STORAGE_DIR. When the workspace encrypts content (content-crypto.ts), put() and
 * append() write the file encrypted under the workspace's active data key and get(), blob() and stream() decrypt it;
 * a file written before encryption was on is read as it is. localPath() gives the file as stored, for the few
 * programs that open files by path (an uploaded SQLite database, a computer's home snapshot): those are not encrypted
 * (docs/security/encryption-at-rest.md "Not covered").
 */
export class LocalStorage {
  constructor(private readonly root: string) {}

  private resolve(tenantId: string, key: string): string {
    const prefix = `${tenantPrefix(tenantId)}/`;
    if (!key.startsWith(prefix)) throw new Error("Storage key is outside the tenant prefix");
    const full = path.resolve(this.root, key);
    const rootAbs = path.resolve(this.root, prefix);
    if (!full.startsWith(rootAbs)) throw new Error("Storage key escapes the tenant prefix");
    return full;
  }

  /** The file's place on this server's disk, for programs that must open it by path (SQLite). Same checks as get(). */
  async localPath(tenantId: string, key: string): Promise<string> {
    const p = this.resolve(tenantId, key);
    await mkdir(path.dirname(p), { recursive: true });
    return p;
  }

  /** Write a file: encrypted when the workspace encrypts content, unless plain (an admin's decrypt job). */
  async put(tenantId: string, key: string, data: Uint8Array, opts: { plain?: boolean } = {}): Promise<void> {
    const p = this.resolve(tenantId, key);
    await mkdir(path.dirname(p), { recursive: true });
    const kr = opts.plain || storedPlain(key) ? null : await contentKeyring(tenantId);
    // Written beside it and renamed: a reader (or a crash) never sees half a file, which matters most when the
    // encryption job rewrites an existing file under a new key.
    const tmp = `${p}.${process.pid}-${Math.random().toString(36).slice(2, 8)}.part`;
    try {
      await writeFile(tmp, sealFileBytes(kr, key, data));
      await rename(tmp, p);
    } catch (e) {
      await rm(tmp, { force: true });
      throw e;
    }
  }

  /** Every file of the workspace (storage keys, sorted), with when it last changed. For the encryption job. */
  async list(tenantId: string): Promise<{ key: string; mtimeMs: number }[]> {
    const prefix = tenantPrefix(tenantId);
    const base = path.resolve(this.root, prefix);
    const out: { key: string; mtimeMs: number }[] = [];
    const walk = async (dir: string, rel: string) => {
      let ents: import("node:fs").Dirent[];
      try {
        ents = await readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of ents.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
        const r = rel ? `${rel}/${e.name}` : e.name;
        if (e.isDirectory()) await walk(path.join(dir, e.name), r);
        else if (e.isFile() && !e.name.endsWith(".part"))
          out.push({ key: `${prefix}/${r}`, mtimeMs: (await stat(path.join(dir, e.name))).mtimeMs });
      }
    };
    await walk(base, "");
    return out;
  }

  /**
   * Add bytes to the end of a file (joining a chunked upload's parts without holding the whole file in memory). An
   * encrypted file gets new frames under the key it was started with; a file stored as it is stays that way.
   */
  async append(tenantId: string, key: string, data: Uint8Array): Promise<void> {
    const p = this.resolve(tenantId, key);
    await mkdir(path.dirname(p), { recursive: true });
    const size = (await stat(p).catch(() => null))?.size ?? 0;
    if (size === 0) {
      await this.put(tenantId, key, data);
      return;
    }
    const h = await this.header(p);
    if (!h) {
      await appendFile(p, data);
      return;
    }
    const kr = await this.keyringFor(tenantId);
    const dek = kr.keys.get(h.kid);
    if (!dek) throw new KeyMissError(tenantId, h.kid);
    await appendFile(p, sealFrames(tenantId, key, h.kid, dek, data, size));
  }

  /** Whether the file is stored encrypted, and under which data key (null = stored as it is or missing). */
  async sealedKeyId(tenantId: string, key: string): Promise<string | null> {
    return (await this.header(this.resolve(tenantId, key)))?.kid ?? null;
  }

  /** Size in bytes of the file's content (not of its encrypted form), or null when there is no such file. */
  async size(tenantId: string, key: string): Promise<number | null> {
    const p = this.resolve(tenantId, key);
    let st: Awaited<ReturnType<typeof stat>>;
    try {
      st = await stat(p);
    } catch {
      return null;
    }
    const h = await this.header(p);
    if (!h) return st.size;
    let total = 0;
    for await (const f of this.frames(p, h.length, st.size, false)) total += f.plainLength;
    return total;
  }

  /**
   * The file as a Blob. A file stored as it is is read from disk as it is sent (a 500 MB video is never loaded into
   * memory); an encrypted one is decrypted into memory first (its frames are 4 MB each).
   */
  async blob(tenantId: string, key: string, type = "application/octet-stream"): Promise<Blob> {
    const p = this.resolve(tenantId, key);
    if (!(await this.header(p))) return openAsBlob(p, { type });
    const parts: Uint8Array[] = [];
    for await (const c of this.stream(tenantId, key)) parts.push(c);
    return new Blob(parts as BlobPart[], { type });
  }

  /** The file's content in pieces (one frame at a time for an encrypted file), without loading it all. */
  async *stream(tenantId: string, key: string): AsyncGenerator<Buffer> {
    const p = this.resolve(tenantId, key);
    const h = await this.header(p);
    const st = await stat(p);
    if (!h) {
      const fh = await open(p, "r");
      try {
        const buf = Buffer.alloc(4 * 1024 * 1024);
        for (let at = 0; at < st.size; ) {
          const { bytesRead } = await fh.read(buf, 0, buf.length, at);
          if (!bytesRead) break;
          yield Buffer.from(buf.subarray(0, bytesRead));
          at += bytesRead;
        }
      } finally {
        await fh.close();
      }
      return;
    }
    const kr = await this.keyringFor(tenantId);
    const dek = kr.keys.get(h.kid);
    if (!dek) throw new KeyMissError(tenantId, h.kid);
    for await (const f of this.frames(p, h.length, st.size, true))
      yield openFrame(tenantId, key, h.kid, dek, f.body!, f.offset);
  }

  async get(tenantId: string, key: string): Promise<Buffer> {
    const data = await readFile(this.resolve(tenantId, key));
    if (!parseFileHeader(data)) return data;
    return openFileBytes(await this.keyringFor(tenantId), key, data);
  }

  async delete(tenantId: string, key: string): Promise<void> {
    await rm(path.dirname(this.resolve(tenantId, key)), { recursive: true, force: true });
  }

  private async keyringFor(tenantId: string): Promise<Keyring> {
    const kr = await contentKeyring(tenantId);
    if (!kr) throw new Error("This file is encrypted and the workspace's keys are not available");
    return kr;
  }

  private async header(p: string): Promise<{ kid: string; length: number } | null> {
    let fh: Awaited<ReturnType<typeof open>> | null = null;
    try {
      fh = await open(p, "r");
      const buf = Buffer.alloc(40);
      const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
      return parseFileHeader(buf.subarray(0, bytesRead));
    } catch {
      return null;
    } finally {
      await fh?.close();
    }
  }

  /** Walk an encrypted file's frames: offset, plaintext length, and (withBody) the frame's nonce|ciphertext|tag. */
  private async *frames(p: string, start: number, size: number, withBody: boolean) {
    const fh = await open(p, "r");
    try {
      const len = Buffer.alloc(4);
      for (let at = start; at < size; ) {
        const { bytesRead } = await fh.read(len, 0, 4, at);
        if (bytesRead < 4) throw new Error("An encrypted file is cut short");
        const n = len.readUInt32BE(0);
        const frameLen = FRAME_OVERHEAD + n;
        if (at + frameLen > size) throw new Error("An encrypted file is cut short");
        let body: Buffer | undefined;
        if (withBody) {
          body = Buffer.alloc(12 + n + 16);
          await fh.read(body, 0, body.length, at + 4);
        }
        yield { offset: at, plainLength: n, body };
        at += frameLen;
      }
    } finally {
      await fh.close();
    }
  }
}
