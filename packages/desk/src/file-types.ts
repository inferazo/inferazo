/**
 * File types an agent computer may download (the admin's list in Settings → Bot's computer), shared by the egress proxy, the
 * web app and (as a copy in its environment) deskctl. No imports, so every side can load it.
 *
 * A file's type is taken from its name's ending first, then from the Content-Type the site sent. DICOM and NIfTI
 * (medical images) are off unless an admin ticks them; the Clinic pack turns DICOM on.
 */
export interface FileType {
  id: string;
  label: string;
  /** Name endings, longest first where they overlap (".nii.gz" before ".gz"). */
  ext: string[];
  mime: string[];
  /** Off unless an admin (or a pack) turns it on. */
  optIn?: boolean;
}

export const FILE_TYPES: FileType[] = [
  { id: "pdf", label: "PDF", ext: [".pdf"], mime: ["application/pdf"] },
  { id: "csv", label: "CSV", ext: [".csv"], mime: ["text/csv", "application/csv"] },
  {
    id: "xlsx",
    label: "Excel (.xlsx)",
    ext: [".xlsx"],
    mime: ["application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"],
  },
  { id: "xls", label: "Excel 97 (.xls)", ext: [".xls"], mime: ["application/vnd.ms-excel"] },
  {
    id: "docx",
    label: "Word (.docx)",
    ext: [".docx"],
    mime: ["application/vnd.openxmlformats-officedocument.wordprocessingml.document"],
  },
  { id: "doc", label: "Word 97 (.doc)", ext: [".doc"], mime: ["application/msword"] },
  { id: "txt", label: "Text", ext: [".txt"], mime: ["text/plain"] },
  { id: "png", label: "PNG picture", ext: [".png"], mime: ["image/png"] },
  { id: "jpg", label: "JPEG picture", ext: [".jpg", ".jpeg"], mime: ["image/jpeg"] },
  {
    id: "zip",
    label: "ZIP archive",
    ext: [".zip"],
    mime: ["application/zip", "application/x-zip-compressed", "application/x-zip"],
  },
  {
    id: "dicom",
    label: "DICOM medical images (.dcm)",
    ext: [".dcm", ".dicom"],
    mime: ["application/dicom", "application/dicom+json"],
    optIn: true,
  },
  {
    id: "nifti",
    label: "NIfTI brain images (.nii, .nii.gz)",
    ext: [".nii.gz", ".nii"],
    mime: ["application/x-nifti", "application/nifti"],
    optIn: true,
  },
];

export const DEFAULT_DOWNLOAD_TYPES = FILE_TYPES.filter((t) => !t.optIn).map((t) => t.id);

/** Downloads: default largest file, and the most an admin may set (Inferazo Cloud / install). */
export const DOWNLOAD_LIMITS = {
  defaultMb: 100,
  trialMaxMb: 500,
  onpremMaxMb: 20 * 1024,
};

/** The file's type id, or null when it is none of ours (by name ending first, then by the Content-Type). */
export function fileTypeOf(name: string, mime = ""): string | null {
  const n = name.toLowerCase();
  for (const t of FILE_TYPES) if (t.ext.some((e) => n.endsWith(e))) return t.id;
  const m = mime.toLowerCase().split(";")[0]?.trim() ?? "";
  // a name with an ending we do not know is that unknown type, whatever the site says it is
  if (/\.[a-z0-9]{1,8}$/.test(n) && n.includes(".")) return null;
  for (const t of FILE_TYPES) if (t.mime.includes(m)) return t.id;
  return null;
}

export function cleanTypes(raw: unknown): string[] {
  const ids = new Set(FILE_TYPES.map((t) => t.id));
  return Array.isArray(raw) ? [...new Set(raw.map(String).filter((x) => ids.has(x)))] : [...DEFAULT_DOWNLOAD_TYPES];
}

/**
 * Responses that are downloads, not pages: the site says attachment, or the content is a file a browser does not
 * show (archives, office files, medical images, unknown binary).
 */
export function isDownloadResponse(contentDisposition: string, contentType: string): boolean {
  if (/^\s*attachment/i.test(contentDisposition)) return true;
  const m = contentType.toLowerCase().split(";")[0]?.trim() ?? "";
  return (
    m === "application/octet-stream" ||
    m === "application/force-download" ||
    /zip|dicom|nifti|msword|ms-excel|officedocument|x-tar|gzip|x-7z|rar/.test(m)
  );
}

/** The file name a download response gives (Content-Disposition, else the last part of the path). */
export function downloadName(contentDisposition: string, path: string): string {
  const star = /filename\*\s*=\s*[^']*'[^']*'([^;]+)/i.exec(contentDisposition);
  const plain = /filename\s*=\s*"?([^";]+)"?/i.exec(contentDisposition);
  let name = "";
  try {
    name = star?.[1] ? decodeURIComponent(star[1]) : (plain?.[1] ?? "");
  } catch {
    name = plain?.[1] ?? "";
  }
  if (!name) {
    try {
      name = decodeURIComponent(path.split("?")[0]?.split("/").pop() ?? "");
    } catch {
      name = "";
    }
  }
  return safeName(name || "download");
}

/** A name that is safe as one file in one folder. */
export function safeName(name: string): string {
  const n = name
    .replace(/[\\/]/g, "_")
    .split("")
    .filter((ch) => ch.charCodeAt(0) > 31 && ch.charCodeAt(0) !== 127)
    .join("")
    .replace(/^\.+/, "")
    .trim()
    .slice(0, 180);
  return n || "download";
}
