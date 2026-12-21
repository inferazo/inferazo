"use client";
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { api, fmtDate, plural } from "@/lib/client";
import { askConfirm } from "@/lib/in-page-dialog";
import { DATE_FORMAT_LABEL, type DateFormat, exportDateFormat, type Region } from "@/lib/invoice-export";
import { TrialDataWarning, WhereItRuns } from "@/lib/mode-context";
import { checkLine, type InvoiceRow, money, needPersonLine, statusLabel } from "./shared";

interface ListResponse {
  enabled: boolean;
  settings?: { categories: string[]; dateFormat: DateFormat | "auto"; region: Region };
  counts: { needPerson: number; processedToday: number; exportedToday: number; approved: number; exported: number };
  invoices: InvoiceRow[];
}
interface Source {
  id: string;
  name: string;
  kind: string;
  family: "mail" | "files";
  status: string;
}
interface ExportRow {
  id: string;
  format: string;
  count: number;
  createdAt: string;
}

const FORMATS = [
  ["quickbooks", "QuickBooks Online (bills)"],
  ["xero", "Xero (bills)"],
  ["csv", "Plain CSV"],
] as const;

export default function Invoices() {
  const [data, setData] = useState<ListResponse | null>(null);
  const [sources, setSources] = useState<Source[]>([]);
  const [exports, setExports] = useState<ExportRow[]>([]);
  const [canManage, setCanManage] = useState(false);
  const [source, setSource] = useState("");
  const [format, setFormat] = useState<string>("quickbooks");
  const [busy, setBusy] = useState("");
  const [err, setErr] = useState("");
  const [msg, setMsg] = useState("");

  const load = useCallback(async () => {
    const [d, p] = await Promise.all([api<ListResponse>("/api/invoices"), api<{ canManage: boolean }>("/api/packs")]);
    setData(d);
    setCanManage(p.canManage);
    if (d.enabled) {
      const [s, e] = await Promise.all([api("/api/invoices/sources"), api("/api/invoices/exports")]);
      setSources(s.sources.filter((x: Source) => x.status === "ready"));
      setExports(e.exports);
    }
  }, []);
  useEffect(() => {
    load().catch((e) => setErr(e.message));
  }, [load]);

  async function run(label: string, f: () => Promise<string | undefined>) {
    setBusy(label);
    setErr("");
    setMsg("");
    try {
      const m = await f();
      if (m) setMsg(m);
      await load();
    } catch (x) {
      setErr((x as Error).message);
    }
    setBusy("");
  }

  async function upload(e: React.ChangeEvent<HTMLInputElement>) {
    const list = Array.from(e.target.files ?? []);
    e.target.value = "";
    await run("upload", async () => {
      for (const f of list) {
        const fd = new FormData();
        fd.append("file", f);
        await api("/api/invoices", { method: "POST", body: fd });
      }
      return `${list.length} file${list.length === 1 ? "" : "s"} read`;
    });
  }

  if (!data) return <>{err ? <p className="err">{err}</p> : <p className="note">Loading…</p>}</>;

  if (!data.enabled) {
    return (
      <>
        <h1>Invoices</h1>
        <p className="note">
          Reads invoices and receipts from uploads, a connected mailbox or a connected folder, checks them, and makes an
          import file for QuickBooks or Xero after a person approves each one. Nothing is paid from here.
        </p>
        <WhereItRuns work="invoices" />
        <div className="card">
          <p>The Invoice extraction pack is not switched on for this workspace.</p>
          {canManage ? (
            <button
              type="button"
              className="btn"
              disabled={!!busy}
              onClick={() =>
                run("install", async () => {
                  await api("/api/packs/invoices", { method: "POST" });
                  return "Invoice extraction is on: the sample invoice was read correctly.";
                })
              }
            >
              {busy === "install" ? "Testing with a sample invoice…" : "Test and switch on Invoice extraction"}
            </button>
          ) : (
            <p className="note">Ask a workspace admin to switch it on in Packs.</p>
          )}
          <p className="note" style={{ marginTop: 10 }}>
            Accounting practices: the <Link href="/packs">Accounting practice</Link> pack switches this on with expense
            categories and account codes.
          </p>
        </div>
        {err && <p className="err">{err}</p>}
      </>
    );
  }

  const review = data.invoices.filter((i) => i.status === "review");
  const c = data.counts;
  return (
    <>
      <h1>Invoices: {needPersonLine(c.needPerson)}</h1>
      <p className="note">
        Processed today: {c.processedToday} · exported to accounting today: {c.exportedToday}. Nothing is paid from
        here. {canManage && <Link href="/packs/invoices/settings">Accounts, tax and dates for the import files</Link>}
      </p>
      <WhereItRuns work="invoices" />
      <TrialDataWarning />
      <div className="kpis">
        <div className="kpi">
          <small>Waiting for a person to check</small>
          <strong className={c.needPerson ? "am" : ""}>{c.needPerson}</strong>
        </div>
        <div className="kpi">
          <small>Processed today</small>
          <strong>{c.processedToday}</strong>
        </div>
        <div className="kpi">
          <small>Approved, waiting for export</small>
          <strong>{c.approved}</strong>
        </div>
        <div className="kpi">
          <small>Exported (all time)</small>
          <strong>{c.exported}</strong>
        </div>
      </div>

      <div className="card row">
        <label className="btn" htmlFor="inv-upload" style={{ margin: 0, color: "#0A0E13" }}>
          {busy === "upload" ? "Reading…" : "Upload invoices"}
          <input
            id="inv-upload"
            name="file"
            type="file"
            multiple
            hidden
            onChange={upload}
            disabled={!!busy}
            accept=".pdf,.png,.jpg,.jpeg,.tif,.tiff,.webp,.bmp,.txt"
          />
        </label>
        {sources.length > 0 ? (
          <>
            <select
              id="inv-source"
              name="source"
              aria-label="Mailbox or folder"
              value={source}
              onChange={(e) => setSource(e.target.value)}
              style={{ maxWidth: 260 }}
            >
              <option value="">Import from…</option>
              {sources.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name} ({s.family === "mail" ? "mailbox" : "folder"})
                </option>
              ))}
            </select>
            <button
              type="button"
              className="btn g"
              disabled={!source || !!busy}
              onClick={() =>
                run("import", async () => {
                  const r = await api("/api/invoices/import", { method: "POST", json: { connectorId: source } });
                  return `Imported ${r.added.length}${r.skipped ? `, ${r.skipped} already read` : ""} (${plural(r.found, "invoice-like file")} found)`;
                })
              }
            >
              {busy === "import" ? "Importing…" : "Import"}
            </button>
          </>
        ) : (
          <span className="note">
            To read from a mailbox or folder, <Link href="/connectors">connect one</Link>.
          </span>
        )}
      </div>
      {err && <p className="err">{err}</p>}
      {msg && <p className="ok">{msg}</p>}

      <div style={{ overflowX: "auto" }}>
        <table>
          <thead>
            <tr>
              <th>File</th>
              <th>Supplier</th>
              <th style={{ textAlign: "right" }}>Total</th>
              <th>Status</th>
              <th>Check</th>
              <th>
                <span className="sr-only">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {data.invoices.map((i) => {
              const [cls, line] = checkLine(i);
              const [scls, sline] = statusLabel(i);
              return (
                <tr key={i.id}>
                  <td>
                    <Link href={`/packs/invoices/${i.id}`}>{i.filename}</Link>
                    <br />
                    <span className="note">
                      {i.source === "upload" ? "uploaded" : i.source === "mail" ? "from mailbox" : "from folder"} ·{" "}
                      {fmtDate(i.createdAt)}
                    </span>
                  </td>
                  <td>{i.supplier ?? "—"}</td>
                  <td style={{ textAlign: "right", fontVariantNumeric: "tabular-nums" }}>
                    {money(i.total)}{" "}
                    {i.total !== null && i.currency ? <span className="note">{i.currency}</span> : null}
                  </td>
                  <td>
                    <span className={`pill ${scls}`}>{sline}</span>
                  </td>
                  <td className={cls}>{line === sline ? "" : line}</td>
                  <td>
                    {i.status === "exported" ? (
                      <span className="note" title="Exported invoices are kept for the audit trail">
                        Kept
                      </span>
                    ) : (
                      <button
                        type="button"
                        className="btn g"
                        disabled={!!busy}
                        aria-label={`Delete ${i.filename}`}
                        onClick={async () => {
                          if (
                            !(await askConfirm({
                              message: `Delete ${i.filename}? The file and the fields read from it are removed. This can't be undone.`,
                              confirmLabel: "Delete",
                              danger: true,
                            }))
                          )
                            return;
                          run("delete", async () => {
                            await api(`/api/invoices/${i.id}`, { method: "DELETE" });
                            return `${i.filename} deleted`;
                          });
                        }}
                      >
                        Delete
                      </button>
                    )}
                  </td>
                </tr>
              );
            })}
            {data.invoices.length === 0 && (
              <tr>
                <td colSpan={6} className="note">
                  No invoices yet. Upload one, or import from a connected mailbox or folder.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      <div className="row" style={{ marginTop: 16 }}>
        {review.length > 0 && (
          <Link className="btn" href={`/packs/invoices/${review[review.length - 1]!.id}`}>
            Review {review.length}
          </Link>
        )}
        <select
          id="inv-format"
          name="format"
          aria-label="Import file format"
          value={format}
          onChange={(e) => setFormat(e.target.value)}
        >
          {FORMATS.map(([v, l]) => (
            <option key={v} value={v}>
              {l}
            </option>
          ))}
        </select>
        <button
          type="button"
          className="btn g"
          disabled={!c.approved || !!busy}
          onClick={() =>
            run("export", async () => {
              const r = await api("/api/invoices/exports", { method: "POST", json: { format } });
              window.location.href = `/api/invoices/exports/${r.id}`;
              return `Export file made with ${r.count} invoice${r.count === 1 ? "" : "s"}`;
            })
          }
        >
          {busy === "export" ? "Making the file…" : `Export ${c.approved} approved`}
        </button>
      </div>
      <p className="note">
        The export is an import file for your accounting software, where it is reviewed again. Nothing is paid or posted
        from here.
        {data.settings &&
          ` Dates in this file: ${DATE_FORMAT_LABEL[exportDateFormat(format as "xero" | "quickbooks" | "csv", data.settings.region, data.settings.dateFormat)]}${format === "quickbooks" ? " (pick this format when QuickBooks asks)" : ""}.`}
      </p>

      {exports.length > 0 && (
        <>
          <h2 style={{ marginTop: 24 }}>Export files</h2>
          <div style={{ overflowX: "auto" }}>
            <table>
              <tbody>
                {exports.map((e) => (
                  <tr key={e.id}>
                    <td>{fmtDate(e.createdAt)}</td>
                    <td>{FORMATS.find(([v]) => v === e.format)?.[1] ?? e.format}</td>
                    <td>
                      {e.count} invoice{e.count === 1 ? "" : "s"}
                    </td>
                    <td>
                      <a href={`/api/invoices/exports/${e.id}`}>Download</a>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </>
  );
}
