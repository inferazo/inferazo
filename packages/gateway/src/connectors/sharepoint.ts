import type { ConnectorInstance, ToolDef, ToolResult } from "../types";
import type { BuiltinDeps, BuiltinFactory } from "./common";
import { isTextLike, MAX_FILE_BYTES, NOT_TEXT_NOTE } from "./google-drive";
import { apiCall, httpCall } from "./oauth";
import type { BuiltinKind } from "./registry";
import { clampLimit, clip, fileResult, json, MAX_DOWNLOAD_BYTES, requireString } from "./tools";

/**
 * SharePoint sites, their document libraries and lists, through Microsoft Graph with the office's own Entra app
 * (the same one Outlook and OneDrive use). OneDrive stays its own read-only connector (onedrive.ts); this one reaches
 * team sites. Reading needs Sites.Read.All; uploading, folders, moving, deleting and list items need Sites.ReadWrite.All,
 * asked for at sign-in only when the admin switched "Allow changes" on.
 */
const str = (description: string) => ({ type: "string", description });
const limit = { type: "integer", minimum: 1, maximum: 200, description: "How many (default 50)" };
const obj = (p: Record<string, unknown>, required: string[] = []) => ({
  type: "object",
  properties: p,
  required,
  additionalProperties: false,
});
const site = str(
  "Site address (https://contoso.sharepoint.com/sites/Finance) or site id; default the connector's site",
);
const library = str("Library (drive) id from list_libraries; default the site's Documents library");
const file = str("File id from list_files or search_files");

export const SHAREPOINT_TOOLS: ToolDef[] = [
  {
    name: "list_sites",
    access: "read",
    description:
      "Find SharePoint sites by words in their name (empty: all sites you can see), or the sites you follow.",
    inputSchema: obj({ query: str("Words in the site name"), followed: { type: "boolean" }, limit }),
  },
  {
    name: "list_libraries",
    access: "read",
    description: "The document libraries of a site.",
    inputSchema: obj({ site }),
  },
  {
    name: "list_files",
    access: "read",
    description: "Files and folders in a library folder (default: the library's top folder).",
    inputSchema: obj({ site, library, folder: str("Folder path inside the library, e.g. Contracts/2026"), limit }),
  },
  {
    name: "search_files",
    access: "read",
    description: "Find files in a site's library by name or words inside them.",
    inputSchema: obj({ site, library, query: str("Words to look for"), limit }, ["query"]),
  },
  {
    name: "read_file",
    access: "read",
    description: "Read a text file. Other files return their name, type and size.",
    inputSchema: obj({ site, library, file }, ["file"]),
  },
  {
    name: "download_file",
    access: "read",
    description: "Download a file's bytes (base64, up to 10 MB), e.g. a PDF, for the server to read.",
    inputSchema: obj({ site, library, file }, ["file"]),
  },
  {
    name: "list_lists",
    access: "read",
    description: "The SharePoint lists of a site (not libraries).",
    inputSchema: obj({ site }),
  },
  {
    name: "list_list_items",
    access: "read",
    description: "Items of a SharePoint list with their fields.",
    inputSchema: obj({ site, list: str("List id or its name from list_lists"), limit }, ["list"]),
  },
  {
    name: "upload_file",
    access: "write",
    description: "Upload a file (up to 4 MB) into a library folder. Fails if the name exists unless overwrite is true.",
    inputSchema: obj(
      {
        site,
        library,
        folder: str("Folder path inside the library; empty = top folder"),
        name: str("File name, e.g. Minutes.txt"),
        text: str("The file's text (for text files)"),
        base64: str("The file's bytes in base64 (for other files)"),
        overwrite: { type: "boolean", description: "Replace a file with the same name" },
      },
      ["name"],
    ),
  },
  {
    name: "make_folder",
    access: "write",
    description: "Make a folder in a library.",
    inputSchema: obj(
      { site, library, folder: str("Parent folder path; empty = top folder"), name: str("New folder name") },
      ["name"],
    ),
  },
  {
    name: "move_file",
    access: "write",
    description: "Move a file or folder to another folder of the same library, optionally renaming it.",
    inputSchema: obj(
      { site, library, file, to: str("Destination folder path; empty = top folder"), newName: str("New name") },
      ["file"],
    ),
  },
  {
    name: "delete_file",
    access: "write",
    description: "Delete a file or folder (it goes to the site's recycle bin).",
    inputSchema: obj({ site, library, file }, ["file"]),
  },
  {
    name: "add_list_item",
    access: "write",
    description: "Add an item to a SharePoint list.",
    inputSchema: obj(
      {
        site,
        list: str("List id or name"),
        fields: {
          type: "object",
          description: 'Column names and values, e.g. {"Title": "Order 4471", "Status": "Open"}',
          additionalProperties: { type: ["string", "number", "boolean"] },
        },
      },
      ["list", "fields"],
    ),
  },
];

export const MAX_UPLOAD_BYTES = 4 * 1024 * 1024;
const SITE_ID = /^[A-Za-z0-9.-]+,[0-9a-f-]{36},[0-9a-f-]{36}$/i;
const DRIVE_ID = /^[A-Za-z0-9!_.-]{1,200}$/;
const ITEM_ID = /^[A-Za-z0-9!_.-]{1,200}$/;
const LIST = /^[\p{L}\p{N} _.()-]{1,120}$/u;

/** A folder path inside a library: no "..", no backslashes, no control characters; each part encoded. */
export function libraryPath(raw: unknown, what = "folder"): string {
  const p = typeof raw === "string" ? raw.trim().replace(/^\/+|\/+$/g, "") : "";
  if (!p) return "";
  const parts = p.split("/");
  for (const s of parts) {
    // biome-ignore lint/suspicious/noControlCharactersInRegex: refusing control characters in names
    if (!s || s === "." || s === ".." || /[\\\u0000-\u001f:*?"<>|#%]/.test(s) || s.length > 250)
      throw new Error(`The ${what} path is not allowed: ${p}`);
  }
  return parts.map(encodeURIComponent).join("/");
}

function fileName(raw: unknown, what = "name"): string {
  const n = typeof raw === "string" ? raw.trim() : "";
  // biome-ignore lint/suspicious/noControlCharactersInRegex: refusing control characters in names
  if (!n || n === "." || n === ".." || /[/\\\u0000-\u001f:*?"<>|#%]/.test(n) || n.length > 250)
    throw new Error(`Not an allowed file ${what}: ${n}`);
  return n;
}

interface Item {
  id: string;
  name: string;
  size?: number;
  lastModifiedDateTime?: string;
  webUrl?: string;
  folder?: unknown;
  file?: { mimeType?: string };
  parentReference?: { driveId?: string; path?: string };
}
const SELECT = "id,name,size,lastModifiedDateTime,webUrl,folder,file,parentReference";
const view = (i: Item) => ({
  id: i.id,
  name: i.name,
  type: i.folder ? "folder" : "file",
  ...(i.size !== undefined && !i.folder ? { size: i.size } : {}),
  ...(i.lastModifiedDateTime ? { modified: i.lastModifiedDateTime } : {}),
  ...(i.webUrl ? { link: i.webUrl } : {}),
  ...(i.parentReference?.driveId ? { library: i.parentReference.driveId } : {}),
});

class SharePoint implements ConnectorInstance {
  private readonly sites = new Map<string, string>();
  constructor(private readonly d: BuiltinDeps) {}

  private url(p: string) {
    return `${this.d.endpoints.msGraph}${p}`;
  }
  private api<T = any>(method: string, p: string, body?: unknown, o: { raw?: boolean; bytes?: boolean } = {}) {
    return apiCall<T>(this.d.tokens!, method, this.url(p), body, { fetchFn: this.d.fetchFn, ...o });
  }

  /** A site URL or id (or the connector's own site) as a Graph site id. */
  private async siteId(args: Record<string, unknown>): Promise<string> {
    const raw = (typeof args.site === "string" && args.site.trim()) || String(this.d.config.site ?? "").trim();
    if (!raw) throw new Error("Say which site: give its address (https://…sharepoint.com/sites/…) or use list_sites");
    if (SITE_ID.test(raw)) return raw;
    const hit = this.sites.get(raw);
    if (hit) return hit;
    let u: URL;
    try {
      u = new URL(raw);
    } catch {
      throw new Error("A site is its address (https://contoso.sharepoint.com/sites/Finance) or an id from list_sites");
    }
    if (u.protocol !== "https:" || !/^[a-z0-9-]+\.sharepoint\.(com|us|de|cn)$/i.test(u.hostname))
      throw new Error("The site address must be https://<name>.sharepoint.com/…");
    const path = libraryPath(decodeURIComponent(u.pathname), "site");
    const s = await this.api<{ id: string }>("GET", `/sites/${u.hostname}${path ? `:/${path}` : ""}?$select=id`);
    if (!SITE_ID.test(s.id)) throw new Error("Microsoft returned an unexpected site id");
    this.sites.set(raw, s.id);
    return s.id;
  }

  /** The library to work in: the given drive id, else the site's default Documents library. */
  private async drive(args: Record<string, unknown>): Promise<string> {
    const lib = typeof args.library === "string" ? args.library.trim() : "";
    if (lib) {
      if (!DRIVE_ID.test(lib)) throw new Error("Not a library id: use list_libraries");
      return `/drives/${encodeURIComponent(lib)}`;
    }
    return `/sites/${await this.siteId(args)}/drive`;
  }

  private itemId(args: Record<string, unknown>, key = "file"): string {
    const id = requireString(args, key).trim();
    if (!ITEM_ID.test(id)) throw new Error("Not a file id: use list_files or search_files");
    return encodeURIComponent(id);
  }

  private listName(args: Record<string, unknown>): string {
    const l = requireString(args, "list").trim();
    if (!LIST.test(l)) throw new Error("Not a list id or name: use list_lists");
    return encodeURIComponent(l);
  }

  async listTools() {
    return SHAREPOINT_TOOLS;
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<ToolResult> {
    switch (name) {
      case "list_sites": {
        const top = String(clampLimit(args.limit, 50, 200));
        if (args.followed === true) {
          const r = await this.api<{ value?: any[] }>("GET", `/me/followedSites?$top=${top}`);
          return json((r.value ?? []).map((s) => ({ id: s.id, name: s.displayName ?? s.name, link: s.webUrl })));
        }
        const q = typeof args.query === "string" && args.query.trim() ? args.query.trim().slice(0, 100) : "*";
        const r = await this.api<{ value?: any[] }>("GET", `/sites?search=${encodeURIComponent(q)}&$top=${top}`);
        return json((r.value ?? []).map((s) => ({ id: s.id, name: s.displayName ?? s.name, link: s.webUrl })));
      }
      case "list_libraries": {
        const r = await this.api<{ value?: any[] }>("GET", `/sites/${await this.siteId(args)}/drives`);
        return json((r.value ?? []).map((x) => ({ id: x.id, name: x.name, link: x.webUrl })));
      }
      case "list_files": {
        const base = await this.drive(args);
        const p = libraryPath(args.folder);
        const q = new URLSearchParams({ $top: String(clampLimit(args.limit, 50, 200)), $select: SELECT });
        const r = await this.api<{ value?: Item[] }>("GET", `${base}/root${p ? `:/${p}:` : ""}/children?${q}`);
        return json((r.value ?? []).map(view));
      }
      case "search_files": {
        const base = await this.drive(args);
        const w = requireString(args, "query").slice(0, 200).replace(/'/g, "''");
        const q = new URLSearchParams({ $top: String(clampLimit(args.limit, 20)), $select: SELECT });
        const r = await this.api<{ value?: Item[] }>("GET", `${base}/root/search(q='${encodeURIComponent(w)}')?${q}`);
        return json((r.value ?? []).map(view));
      }
      case "read_file": {
        const base = await this.drive(args);
        const id = this.itemId(args);
        const i = await this.api<Item>("GET", `${base}/items/${id}?$select=${SELECT}`);
        const meta = { name: i.name, mimeType: i.file?.mimeType ?? (i.folder ? "folder" : ""), size: i.size ?? null };
        if (i.folder) return json({ ...meta, note: "This is a folder: use list_files." });
        if (!isTextLike(i.file?.mimeType, i.name)) return json({ ...meta, note: NOT_TEXT_NOTE });
        if ((i.size ?? 0) > MAX_FILE_BYTES) return json({ ...meta, note: `Larger than ${MAX_FILE_BYTES} bytes.` });
        const text = await this.api<string>("GET", `${base}/items/${id}/content`, undefined, { raw: true });
        return json({ ...meta, text: clip(text) });
      }
      case "download_file": {
        const base = await this.drive(args);
        const id = this.itemId(args);
        const i = await this.api<Item>("GET", `${base}/items/${id}?$select=${SELECT}`);
        if (i.folder) throw new Error("This is a folder: use list_files");
        if ((i.size ?? 0) > MAX_DOWNLOAD_BYTES) throw new Error(`${i.name} is larger than 10 MB`);
        const bytes = await this.api<Buffer>("GET", `${base}/items/${id}/content`, undefined, { bytes: true });
        return fileResult(i.name, i.file?.mimeType, bytes);
      }
      case "list_lists": {
        const r = await this.api<{ value?: any[] }>(
          "GET",
          `/sites/${await this.siteId(args)}/lists?$select=id,displayName,webUrl,list`,
        );
        return json(
          (r.value ?? [])
            .filter((l) => l.list?.template !== "documentLibrary" && !l.list?.hidden)
            .map((l) => ({ id: l.id, name: l.displayName, link: l.webUrl })),
        );
      }
      case "list_list_items": {
        const s = await this.siteId(args);
        const q = new URLSearchParams({ expand: "fields", $top: String(clampLimit(args.limit, 50, 200)) });
        const r = await this.api<{ value?: any[] }>("GET", `/sites/${s}/lists/${this.listName(args)}/items?${q}`);
        return json(
          (r.value ?? []).map((x) => {
            const fields: Record<string, unknown> = {};
            for (const [k, v] of Object.entries(x.fields ?? {}))
              if (!k.startsWith("@") && !k.startsWith("_") && !/^(ContentType|Attachments|Edit|LinkTitle)/.test(k))
                fields[k] = v;
            return { id: x.id, modified: x.lastModifiedDateTime, fields };
          }),
        );
      }
      case "upload_file": {
        const base = await this.drive(args);
        const folder = libraryPath(args.folder);
        const n = fileName(args.name);
        const hasText = typeof args.text === "string";
        const hasB64 = typeof args.base64 === "string" && args.base64 !== "";
        if (hasText === hasB64) throw new Error("Give the file as text or as base64, one of them");
        const bytes = hasText ? Buffer.from(args.text as string, "utf8") : Buffer.from(String(args.base64), "base64");
        if (bytes.byteLength > MAX_UPLOAD_BYTES) throw new Error("Files over 4 MB can't be uploaded here");
        const where = [folder, encodeURIComponent(n)].filter(Boolean).join("/");
        const conflict = args.overwrite === true ? "replace" : "fail";
        const i = await httpCall<Item>(
          "PUT",
          this.url(`${base}/root:/${where}:/content?@microsoft.graph.conflictBehavior=${conflict}`),
          undefined,
          {
            fetchFn: this.d.fetchFn,
            authorization: `Bearer ${await this.d.tokens!.get()}`,
            headers: { "content-type": hasText ? "text/plain; charset=utf-8" : "application/octet-stream" },
            rawBody: bytes,
          },
        );
        return json({ uploaded: view(i) });
      }
      case "make_folder": {
        const base = await this.drive(args);
        const parent = libraryPath(args.folder);
        const i = await this.api<Item>("POST", `${base}/root${parent ? `:/${parent}:` : ""}/children`, {
          name: fileName(args.name, "folder name"),
          folder: {},
          "@microsoft.graph.conflictBehavior": "fail",
        });
        return json({ made: view(i) });
      }
      case "move_file": {
        const base = await this.drive(args);
        const id = this.itemId(args);
        const to = libraryPath(args.to);
        const dest = await this.api<Item>("GET", `${base}/root${to ? `:/${to}` : ""}?$select=id,folder`);
        if (!dest.folder) throw new Error("The destination is not a folder");
        const newName = typeof args.newName === "string" && args.newName.trim() ? fileName(args.newName) : undefined;
        const i = await this.api<Item>("PATCH", `${base}/items/${id}`, {
          parentReference: { id: dest.id },
          ...(newName ? { name: newName } : {}),
        });
        return json({ moved: view(i) });
      }
      case "delete_file": {
        const base = await this.drive(args);
        const id = this.itemId(args);
        await this.api("DELETE", `${base}/items/${id}`);
        return json({ deleted: decodeURIComponent(id), note: "In the site's recycle bin for 93 days." });
      }
      case "add_list_item": {
        const s = await this.siteId(args);
        const f = args.fields;
        if (!f || typeof f !== "object" || Array.isArray(f))
          throw new Error("fields must be an object of column: value");
        const fields: Record<string, string | number | boolean> = {};
        for (const [k, v] of Object.entries(f as Record<string, unknown>).slice(0, 60)) {
          if (!/^[A-Za-z_][A-Za-z0-9_]{0,100}$/.test(k)) throw new Error(`Not a column name: ${k}`);
          if (v === null || typeof v === "object") throw new Error(`${k}: give a plain value`);
          fields[k] = typeof v === "string" ? v.slice(0, 10_000) : (v as number | boolean);
        }
        if (!Object.keys(fields).length) throw new Error("Give at least one column");
        const r = await this.api<{ id: string; webUrl?: string }>(
          "POST",
          `/sites/${s}/lists/${this.listName(args)}/items`,
          { fields },
        );
        return json({ added: r.id, link: r.webUrl });
      }
      default:
        throw new Error(`Unknown tool ${name}`);
    }
  }
}

export const sharePointConnector: BuiltinFactory = (d) => new SharePoint(d);

export function sharePointScopes(config: Record<string, unknown>): string[] {
  return ["offline_access", "User.Read", config.allowWrite === true ? "Sites.ReadWrite.All" : "Sites.Read.All"];
}

export const SHAREPOINT_KINDS: Record<string, BuiltinKind> = {
  sharepoint: {
    kind: "sharepoint",
    label: "SharePoint sites (Microsoft 365)",
    family: "files",
    auth: "oauth",
    provider: "microsoft",
    saas: true,
    tools: SHAREPOINT_TOOLS,
    defaultWriteTools: [],
    factory: sharePointConnector,
    scopes: sharePointScopes,
    writeSwitch: true,
    probe: { tool: "list_sites", args: { limit: 1 } },
    setup: {
      where: "entra.microsoft.com → App registrations → the office's Inferazo app → API permissions",
      steps: [
        "Open the app registration you already made for Outlook or OneDrive.",
        "Add a permission → Microsoft Graph → Delegated → Sites.Read.All (and Sites.ReadWrite.All only if bots may change files).",
        "Press Grant admin consent, then Connect SharePoint here and sign in.",
      ],
      permissions: "Sites.Read.All (Sites.ReadWrite.All only with Allow changes), offline_access, User.Read",
      who: "A Microsoft 365 Global Admin (for the consent)",
      doc: "sharepoint.md",
    },
  },
};
