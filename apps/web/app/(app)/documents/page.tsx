"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { api, fmtDate } from "@/lib/client";
import { askConfirm } from "@/lib/in-page-dialog";
import { WhereItRuns } from "@/lib/mode-context";

/** How each page of a file was read, in plain words (the parser's engine names). */
const READ_WITH: Record<string, string> = {
  pdfplumber: "Text in the PDF",
  "indra-tiny": "Text recognition (scan)",
  "python-docx": "Word document",
  text: "Plain text",
};
const readWith = (engines: string | null) =>
  engines
    ? engines
        .split(",")
        .map((e) => READ_WITH[e] ?? e)
        .join(" + ")
    : "—";

interface Doc {
  id: string;
  filename: string;
  status: string;
  error: string | null;
  pages: number | null;
  chunks: number | null;
  parser: string | null;
  sizeBytes: number;
  createdAt: string;
}

export default function Documents() {
  const [docs, setDocs] = useState<Doc[]>([]);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const fileRef = useRef<HTMLInputElement>(null);
  const load = useCallback(async () => setDocs((await api("/api/documents")).documents), []);
  useEffect(() => {
    load().catch((e) => setErr(e.message));
  }, [load]);

  async function upload(e: React.ChangeEvent<HTMLInputElement>) {
    const list = Array.from(e.target.files ?? []);
    e.target.value = "";
    setBusy(true);
    setErr("");
    for (const f of list) {
      const fd = new FormData();
      fd.append("file", f);
      try {
        await api("/api/documents", { method: "POST", body: fd });
      } catch (x) {
        setErr(`${f.name}: ${(x as Error).message}`);
      }
      await load();
    }
    setBusy(false);
  }

  async function remove(id: string) {
    if (
      !(await askConfirm({
        message: "Delete this document and its search index?",
        confirmLabel: "Delete",
        danger: true,
      }))
    )
      return;
    try {
      await api(`/api/documents/${id}`, { method: "DELETE" });
      await load();
    } catch (x) {
      setErr((x as Error).message);
    }
  }

  return (
    <>
      <h1>Documents</h1>
      <p className="note">
        What Ask can search. Accepted: PDF, Word (.docx), scans and photos (PNG, JPEG, TIFF, BMP, WebP; the text is
        recognised), plain text, Markdown and CSV, up to 25 MB each.
      </p>
      <WhereItRuns work="documents" />
      <div className="card row">
        <button type="button" className="btn" disabled={busy} onClick={() => fileRef.current?.click()}>
          {busy ? "Reading…" : "Upload files"}
        </button>
        <input
          ref={fileRef}
          id="document-files"
          name="files"
          type="file"
          multiple
          className="sr-only"
          tabIndex={-1}
          aria-label="Files to upload"
          onChange={upload}
          disabled={busy}
          accept=".pdf,.docx,.png,.jpg,.jpeg,.tif,.tiff,.bmp,.webp,.txt,.md,.markdown,.csv"
        />
        <span className="note">Large scans take a few seconds a page.</span>
      </div>
      {err && <p className="err">{err}</p>}
      <table>
        <thead>
          <tr>
            <th>File</th>
            <th>Status</th>
            <th>Pages</th>
            <th>How it was read</th>
            <th>Added</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {docs.map((d) => (
            <tr key={d.id}>
              <td>
                <a href={`/api/documents/${d.id}/file`}>{d.filename}</a>
              </td>
              <td>
                <span
                  className={`pill ${d.status === "ready" ? "ok" : d.status === "failed" ? "rd" : "am"}`}
                  title={d.error ?? ""}
                >
                  {d.status === "ready" ? "Searchable" : d.status === "failed" ? "Could not read" : "Reading"}
                </span>
                {d.status === "failed" && d.error && <div className="note wrap">{d.error}</div>}
              </td>
              <td>{d.pages ?? "—"}</td>
              <td className="note">{readWith(d.parser)}</td>
              <td className="note">{fmtDate(d.createdAt)}</td>
              <td>
                <button
                  type="button"
                  className="btn g small"
                  aria-label={`Delete ${d.filename}`}
                  onClick={() => remove(d.id)}
                >
                  Delete
                </button>
              </td>
            </tr>
          ))}
          {docs.length === 0 && (
            <tr>
              <td colSpan={6} className="note">
                No documents yet.
              </td>
            </tr>
          )}
        </tbody>
      </table>
    </>
  );
}
