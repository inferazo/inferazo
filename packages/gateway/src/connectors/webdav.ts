import type { ConnectorInstance, ToolDef, ToolResult } from "../types";
import type { BuiltinDeps, BuiltinFactory } from "./common";
import { DavClient, type DavResponse, hasType, multistatus, propText, withSlash, xmlEscape } from "./dav";
import { isTextLike, MAX_FILE_BYTES, NOT_TEXT_NOTE } from "./google-drive";
import { clampLimit, clip, FILES_TOOLS, fileResult, json, MAX_DOWNLOAD_BYTES, requireString } from "./tools";

/**
 * Files on Nextcloud, ownCloud or any WebDAV server (RFC 4918), under one folder the admin gives, with a user name and
 * an app password. Reads like the other file connectors; with "Allow changes" on it also uploads, makes folders,
 * moves and deletes. Every path is resolved inside the configured folder: ".." and addresses elsewhere are refused,
 * and hrefs the server returns outside the folder are dropped. Nextcloud's SEARCH finds files by name across the
 * folder; other servers are searched by walking at most 40 folders.
 */
const str = (description: string) => ({ type: "string", description });
const obj = (p: Record<string, unknown>, required: string[] = []) => ({
  type: "object",
  properties: p,
  required,
  additionalProperties: false,
});
const read = (n: string) => FILES_TOOLS.find((t) => t.name === n)!;

export const WEBDAV_TOOLS: ToolDef[] = [
  read("list_files"),
  {
    ...read("search_files"),
    description: "Find files and folders whose name contains the words.",
  },
  read("read_file"),
  read("download_file"),
  {
    name: "upload_file",
    access: "write",
    description:
      "Save a file in the folder (text, or base64 bytes up to 10 MB). An existing file is kept unless overwrite is true.",
    inputSchema: obj(
      {
        path: str("Where, relative to the top folder, e.g. Reports/summary.md"),
        content: str("Text content"),
        contentBase64: str("Or the bytes, base64"),
        overwrite: { type: "boolean", description: "Replace a file that is already there" },
      },
      ["path"],
    ),
  },
  {
    name: "make_folder",
    access: "write",
    description: "Make a new folder (its parent must exist).",
    inputSchema: obj({ path: str("Folder path, relative to the top folder") }, ["path"]),
  },
  {
    name: "move_file",
    access: "write",
    description: "Move or rename a file or folder. Nothing at the new place is replaced.",
    inputSchema: obj({ from: str("Current path"), to: str("New path") }, ["from", "to"]),
  },
  {
    name: "delete_file",
    access: "write",
    description: "Delete a file or a folder with everything in it (Nextcloud keeps it in its trash bin).",
    inputSchema: obj({ path: str("Path of the file or folder") }, ["path"]),
  },
];

const PROPS = "<d:displayname/><d:getcontentlength/><d:getlastmodified/><d:resourcetype/><d:getcontenttype/><oc:size/>";

class WebDav implements ConnectorInstance {
  private readonly dav: DavClient;
  private readonly root: URL;

  constructor(d: BuiltinDeps) {
    this.dav = new DavClient(d);
    this.root = withSlash(this.dav.base);
  }

  /** A path the bot gave (relative, or an id we returned, or a same-server address) as a URL inside the folder. */
  target(p: unknown, what = "path"): URL {
    let s = typeof p === "string" ? p.trim() : "";
    let encoded = false;
    if (/^[a-z][a-z0-9+.-]*:/i.test(s)) {
      const u = new URL(s);
      if (u.origin !== this.root.origin) throw new Error(`The ${what} is on another server`);
      s = u.pathname;
      encoded = true;
    }
    if (s.startsWith(this.root.pathname)) {
      s = s.slice(this.root.pathname.length);
      encoded = true;
    }
    const segs = s.split("/").filter((x) => x !== "");
    const clean = segs.map((x) => {
      let v = x;
      if (encoded) {
        try {
          v = decodeURIComponent(x);
        } catch {
          throw new Error(`The ${what} is not valid`);
        }
      }
      if (v === "." || v === ".." || /[\\\0]/.test(v) || v.includes("/"))
        throw new Error(`The ${what} must stay inside the folder`);
      return v;
    });
    return new URL(clean.map(encodeURIComponent).join("/"), this.root);
  }

  /** The id we show for a URL: its path relative to the folder, decoded ("" = the top folder). */
  rel(u: URL): string {
    return u.pathname
      .slice(this.root.pathname.length)
      .split("/")
      .filter(Boolean)
      .map((x) => {
        try {
          return decodeURIComponent(x);
        } catch {
          return x;
        }
      })
      .join("/");
  }

  /** A response's href inside the folder, or null when the server answered about something outside it. */
  private inside(r: DavResponse): URL | null {
    try {
      const u = this.dav.resolve(r.href);
      return u.pathname.startsWith(this.root.pathname) || withSlash(u).pathname === this.root.pathname ? u : null;
    } catch {
      return null;
    }
  }

  private view(r: DavResponse, u: URL) {
    const folder = hasType(r, "collection");
    const id = this.rel(u);
    const size = Number(propText(r, "getcontentlength") || propText(r, "size"));
    const modified = propText(r, "getlastmodified");
    return {
      id,
      name: propText(r, "displayname") || id.split("/").at(-1) || "/",
      type: folder ? "folder" : "file",
      ...(!folder && Number.isFinite(size) && propText(r, "getcontentlength") ? { size } : {}),
      ...(modified ? { modified: new Date(modified).toISOString() } : {}),
    };
  }

  private async meta(u: URL) {
    const [r] = await this.dav.propfind(u, "0", PROPS);
    if (!r) throw new Error("Not found");
    return {
      folder: hasType(r, "collection"),
      size: Number(propText(r, "getcontentlength") || 0),
      mime: propText(r, "getcontenttype"),
      r,
    };
  }

  async listTools() {
    return WEBDAV_TOOLS;
  }

  private async searchNextcloud(q: string, limit: number) {
    const m = /^(.*\/remote\.php\/dav)\/files\/([^/]+)\/(.*)$/.exec(this.root.pathname);
    if (!m) return null;
    const scope = `/files/${m[2]}/${m[3]}`.replace(/\/+$/, "");
    const like = `%${q.replace(/[%_\\]/g, (c) => `\\${c}`)}%`;
    const body = `<?xml version="1.0" encoding="UTF-8"?><d:searchrequest xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns"><d:basicsearch><d:select><d:prop>${PROPS}</d:prop></d:select><d:from><d:scope><d:href>${xmlEscape(scope)}</d:href><d:depth>infinity</d:depth></d:scope></d:from><d:where><d:like><d:prop><d:displayname/></d:prop><d:literal>${xmlEscape(like)}</d:literal></d:like></d:where><d:orderby/><d:limit><d:nresults>${limit}</d:nresults></d:limit></d:basicsearch></d:searchrequest>`;
    try {
      const res = await this.dav.request("SEARCH", new URL(`${m[1]}/`, this.root), { body, type: "text/xml" });
      return multistatus(res.text);
    } catch (e) {
      if (/HTTP 401/.test((e as Error).message)) throw e;
      return null; // no SEARCH here: walk the folders instead
    }
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<ToolResult> {
    switch (name) {
      case "list_files": {
        const at = withSlash(this.target(args.folder ?? "", "folder"));
        const rows = await this.dav.propfind(at, "1", PROPS);
        const out = [];
        for (const r of rows) {
          const u = this.inside(r);
          if (!u || withSlash(u).pathname === at.pathname) continue;
          out.push(this.view(r, u));
        }
        out.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === "folder" ? -1 : 1));
        return json(out.slice(0, clampLimit(args.limit, 50, 200)));
      }
      case "search_files": {
        const q = requireString(args, "query").trim().slice(0, 100);
        const limit = clampLimit(args.limit, 20);
        const words = q.toLowerCase();
        const found = await this.searchNextcloud(q, limit);
        const out: ReturnType<WebDav["view"]>[] = [];
        if (found) {
          for (const r of found) {
            const u = this.inside(r);
            if (u && withSlash(u).pathname !== this.root.pathname) out.push(this.view(r, u));
          }
          return json(out.slice(0, limit));
        }
        const queue: URL[] = [this.root];
        let visited = 0;
        while (queue.length && visited < 40 && out.length < limit) {
          const at = queue.shift()!;
          visited++;
          for (const r of await this.dav.propfind(at, "1", PROPS)) {
            const u = this.inside(r);
            if (!u || withSlash(u).pathname === withSlash(at).pathname) continue;
            const v = this.view(r, u);
            if (v.type === "folder") queue.push(withSlash(u));
            if (v.name.toLowerCase().includes(words)) out.push(v);
          }
        }
        return json(out.slice(0, limit));
      }
      case "read_file": {
        const u = this.target(requireString(args, "file"), "file");
        const m = await this.meta(u);
        const fname = this.rel(u).split("/").at(-1) ?? "";
        const info = { name: fname, mimeType: m.folder ? "folder" : m.mime, size: m.folder ? null : m.size };
        if (m.folder) return json({ ...info, note: "This is a folder: use list_files." });
        if (!isTextLike(m.mime, fname)) return json({ ...info, note: NOT_TEXT_NOTE });
        if (m.size > MAX_FILE_BYTES) return json({ ...info, note: `Larger than ${MAX_FILE_BYTES} bytes.` });
        const r = await this.dav.request("GET", u);
        return json({ ...info, text: clip(r.text) });
      }
      case "download_file": {
        const u = this.target(requireString(args, "file"), "file");
        const m = await this.meta(u);
        if (m.folder) throw new Error("This is a folder: use list_files");
        if (m.size > MAX_DOWNLOAD_BYTES) throw new Error(`${this.rel(u)} is larger than 10 MB`);
        const r = await this.dav.request("GET", u, { bytes: true });
        return fileResult(this.rel(u).split("/").at(-1) ?? "file", m.mime || r.contentType, r.bytes ?? Buffer.alloc(0));
      }
      case "upload_file": {
        const u = this.target(requireString(args, "path"));
        if (!this.rel(u)) throw new Error("Give a file name");
        let bytes: Buffer;
        if (typeof args.contentBase64 === "string" && args.contentBase64) {
          if (!/^[A-Za-z0-9+/=\s]+$/.test(args.contentBase64)) throw new Error("contentBase64 is not base64");
          bytes = Buffer.from(args.contentBase64, "base64");
        } else if (typeof args.content === "string") bytes = Buffer.from(args.content, "utf8");
        else throw new Error("Give content or contentBase64");
        if (bytes.byteLength > MAX_DOWNLOAD_BYTES) throw new Error("Files up to 10 MB");
        const r = await this.dav
          .request("PUT", u, {
            body: bytes,
            type: "application/octet-stream",
            headers: args.overwrite === true ? {} : { "if-none-match": "*" },
          })
          .catch((e: Error) => {
            if (/HTTP 412/.test(e.message))
              throw new Error("A file is already there: pass overwrite: true to replace it");
            throw e;
          });
        return json({ saved: this.rel(u), size: bytes.byteLength, replaced: r.status === 204 });
      }
      case "make_folder": {
        const u = withSlash(this.target(requireString(args, "path")));
        if (!this.rel(u)) throw new Error("Give a folder name");
        await this.dav.request("MKCOL", u).catch((e: Error) => {
          if (/HTTP 405/.test(e.message)) throw new Error("Something with that name is already there");
          if (/HTTP 409/.test(e.message)) throw new Error("The parent folder does not exist");
          throw e;
        });
        return json({ made: this.rel(u) });
      }
      case "move_file": {
        const from = this.target(requireString(args, "from"));
        const to = this.target(requireString(args, "to"));
        if (!this.rel(from) || !this.rel(to)) throw new Error("The top folder itself can't be moved");
        await this.dav
          .request("MOVE", from, { headers: { destination: to.toString(), overwrite: "F" } })
          .catch((e: Error) => {
            if (/HTTP 412/.test(e.message)) throw new Error("Something is already at the new place");
            throw e;
          });
        return json({ moved: this.rel(from), to: this.rel(to) });
      }
      case "delete_file": {
        const u = this.target(requireString(args, "path"));
        if (!this.rel(u)) throw new Error("The top folder itself can't be deleted");
        await this.dav.request("DELETE", u);
        return json({ deleted: this.rel(u) });
      }
      default:
        throw new Error(`Unknown tool ${name}`);
    }
  }
}

export const webdavConnector: BuiltinFactory = (d) => new WebDav(d);
