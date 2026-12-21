import type { ConnectorInstance, ToolResult } from "../types";
import type { BuiltinDeps, BuiltinFactory } from "./common";
import { isTextLike, MAX_FILE_BYTES, NOT_TEXT_NOTE } from "./google-drive";
import { apiCall } from "./oauth";
import { clampLimit, clip, FILES_TOOLS, fileResult, json, MAX_DOWNLOAD_BYTES, requireString } from "./tools";

/** OneDrive / SharePoint files of the signed-in account through Microsoft Graph, read-only (Files.Read.All). */
interface DriveItem {
  id: string;
  name: string;
  size?: number;
  lastModifiedDateTime?: string;
  folder?: unknown;
  file?: { mimeType?: string };
}

const SELECT = "id,name,size,lastModifiedDateTime,folder,file";
const view = (i: DriveItem) => ({
  id: i.id,
  name: i.name,
  type: i.folder ? "folder" : "file",
  ...(i.size !== undefined && !i.folder ? { size: i.size } : {}),
  ...(i.lastModifiedDateTime ? { modified: i.lastModifiedDateTime } : {}),
});

class OneDrive implements ConnectorInstance {
  constructor(private readonly d: BuiltinDeps) {}
  private api<T = any>(p: string, raw = false, bytes = false) {
    return apiCall<T>(this.d.tokens!, "GET", `${this.d.endpoints.msGraph}/me/drive${p}`, undefined, {
      fetchFn: this.d.fetchFn,
      raw,
      bytes,
    });
  }
  async listTools() {
    return FILES_TOOLS;
  }
  async callTool(name: string, args: Record<string, unknown>): Promise<ToolResult> {
    switch (name) {
      case "list_files": {
        const folder = typeof args.folder === "string" && args.folder ? args.folder : "";
        const at = folder ? `/items/${encodeURIComponent(folder)}` : "/root";
        const q = new URLSearchParams({ $top: String(clampLimit(args.limit, 50, 200)), $select: SELECT });
        const r = await this.api<{ value?: DriveItem[] }>(`${at}/children?${q}`);
        return json((r.value ?? []).map(view));
      }
      case "search_files": {
        const w = requireString(args, "query").replace(/'/g, "''");
        const q = new URLSearchParams({ $top: String(clampLimit(args.limit, 20)), $select: SELECT });
        const r = await this.api<{ value?: DriveItem[] }>(`/root/search(q='${encodeURIComponent(w)}')?${q}`);
        return json((r.value ?? []).map(view));
      }
      case "read_file": {
        const id = encodeURIComponent(requireString(args, "file"));
        const i = await this.api<DriveItem>(`/items/${id}?$select=${SELECT}`);
        const meta = { name: i.name, mimeType: i.file?.mimeType ?? (i.folder ? "folder" : ""), size: i.size ?? null };
        if (i.folder) return json({ ...meta, note: "This is a folder: use list_files." });
        if (!isTextLike(i.file?.mimeType, i.name)) return json({ ...meta, note: NOT_TEXT_NOTE });
        if ((i.size ?? 0) > MAX_FILE_BYTES) return json({ ...meta, note: `Larger than ${MAX_FILE_BYTES} bytes.` });
        const text = await this.api<string>(`/items/${id}/content`, true);
        return json({ ...meta, text: clip(text) });
      }
      case "download_file": {
        const id = encodeURIComponent(requireString(args, "file"));
        const i = await this.api<DriveItem>(`/items/${id}?$select=${SELECT}`);
        if (i.folder) throw new Error("This is a folder: use list_files");
        if ((i.size ?? 0) > MAX_DOWNLOAD_BYTES) throw new Error(`${i.name} is larger than 10 MB`);
        return fileResult(i.name, i.file?.mimeType, await this.api<Buffer>(`/items/${id}/content`, false, true));
      }
      default:
        throw new Error(`Unknown tool ${name}`);
    }
  }
}

export const oneDriveConnector: BuiltinFactory = (d) => new OneDrive(d);
