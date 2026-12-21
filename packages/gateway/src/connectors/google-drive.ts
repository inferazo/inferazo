import type { ConnectorInstance, ToolResult } from "../types";
import type { BuiltinDeps, BuiltinFactory } from "./common";
import { apiCall } from "./oauth";
import { clampLimit, clip, FILES_TOOLS, fileResult, json, MAX_DOWNLOAD_BYTES, requireString } from "./tools";

/** Google Drive, read-only (scope drive.readonly), own Google app keys. */
export const MAX_FILE_BYTES = 200_000;
export const NOT_TEXT_NOTE =
  "Not a text file. To search it, add it to Documents, which reads PDFs, Word files and scans.";

export function isTextLike(mime: string | undefined, name: string): boolean {
  if (mime && (/^text\//.test(mime) || /(json|csv|xml|markdown|yaml)/.test(mime))) return true;
  return /\.(txt|md|markdown|csv|tsv|json|xml|ya?ml|log|ini|html?)$/i.test(name);
}

interface DriveFile {
  id: string;
  name: string;
  mimeType: string;
  size?: string;
  modifiedTime?: string;
}

const FOLDER = "application/vnd.google-apps.folder";
const EXPORTS: Record<string, string> = {
  "application/vnd.google-apps.document": "text/plain",
  "application/vnd.google-apps.spreadsheet": "text/csv",
  "application/vnd.google-apps.presentation": "text/plain",
};
const FIELDS = "files(id,name,mimeType,size,modifiedTime)";
export const driveQuote = (s: string) => s.replace(/\\/g, "\\\\").replace(/'/g, "\\'");

const view = (f: DriveFile) => ({
  id: f.id,
  name: f.name,
  type: f.mimeType === FOLDER ? "folder" : "file",
  ...(f.size ? { size: Number(f.size) } : {}),
  ...(f.modifiedTime ? { modified: f.modifiedTime } : {}),
});

class GoogleDrive implements ConnectorInstance {
  constructor(private readonly d: BuiltinDeps) {}
  private api<T = any>(p: string, raw = false, bytes = false) {
    return apiCall<T>(this.d.tokens!, "GET", `${this.d.endpoints.googleApi}/drive/v3${p}`, undefined, {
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
        const folder = typeof args.folder === "string" && args.folder ? args.folder : "root";
        const q = new URLSearchParams({
          q: `'${driveQuote(folder)}' in parents and trashed=false`,
          pageSize: String(clampLimit(args.limit, 50, 200)),
          fields: FIELDS,
          orderBy: "folder,name",
        });
        const r = await this.api<{ files?: DriveFile[] }>(`/files?${q}`);
        return json((r.files ?? []).map(view));
      }
      case "search_files": {
        const w = driveQuote(requireString(args, "query"));
        const q = new URLSearchParams({
          q: `(name contains '${w}' or fullText contains '${w}') and trashed=false`,
          pageSize: String(clampLimit(args.limit, 20)),
          fields: FIELDS,
        });
        const r = await this.api<{ files?: DriveFile[] }>(`/files?${q}`);
        return json((r.files ?? []).map(view));
      }
      case "read_file": {
        const id = encodeURIComponent(requireString(args, "file"));
        const f = await this.api<DriveFile>(`/files/${id}?fields=id,name,mimeType,size,modifiedTime`);
        const meta = { name: f.name, mimeType: f.mimeType, size: f.size ? Number(f.size) : null };
        const exportAs = EXPORTS[f.mimeType];
        if (exportAs) {
          const text = await this.api<string>(`/files/${id}/export?mimeType=${encodeURIComponent(exportAs)}`, true);
          return json({ ...meta, text: clip(text) });
        }
        if (f.mimeType === FOLDER) return json({ ...meta, note: "This is a folder: use list_files." });
        if (!isTextLike(f.mimeType, f.name)) return json({ ...meta, note: NOT_TEXT_NOTE });
        if (Number(f.size ?? 0) > MAX_FILE_BYTES)
          return json({ ...meta, note: `Larger than ${MAX_FILE_BYTES} bytes.` });
        const text = await this.api<string>(`/files/${id}?alt=media`, true);
        return json({ ...meta, text: clip(text) });
      }
      case "download_file": {
        const id = encodeURIComponent(requireString(args, "file"));
        const f = await this.api<DriveFile>(`/files/${id}?fields=id,name,mimeType,size,modifiedTime`);
        if (f.mimeType === FOLDER) throw new Error("This is a folder: use list_files");
        if (f.mimeType.startsWith("application/vnd.google-apps")) {
          const pdf = await this.api<Buffer>(`/files/${id}/export?mimeType=application%2Fpdf`, false, true);
          return fileResult(`${f.name}.pdf`, "application/pdf", pdf);
        }
        if (Number(f.size ?? 0) > MAX_DOWNLOAD_BYTES) throw new Error(`${f.name} is larger than 10 MB`);
        return fileResult(f.name, f.mimeType, await this.api<Buffer>(`/files/${id}?alt=media`, false, true));
      }
      default:
        throw new Error(`Unknown tool ${name}`);
    }
  }
}

export const googleDriveConnector: BuiltinFactory = (d) => new GoogleDrive(d);
