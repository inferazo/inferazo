"use client";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import { ApiError, api, fmtDate } from "@/lib/client";
import { askConfirm, askText } from "@/lib/in-page-dialog";
import { WhereItRuns } from "@/lib/mode-context";
import { modelLabel } from "@/lib/privacy";
import { checkLine, type InvoiceField, type InvoiceRow, LABELS, money } from "../shared";

interface Detail {
  invoice: InvoiceRow;
  queue: { position: number | null; total: number; next: string | null; prev: string | null };
  categories: string[];
}

const PILL: Record<InvoiceField["confidence"], [string, string]> = {
  sure: ["ok", "Sure"],
  check: ["am", "Check"],
  missing: ["rd", "Missing"],
};

function fmtDay(iso: string | null): string {
  if (!iso) return "—";
  const d = new Date(`${iso}T00:00:00Z`);
  return Number.isNaN(d.getTime())
    ? iso
    : d.toLocaleDateString(undefined, { day: "2-digit", month: "short", year: "numeric", timeZone: "UTC" });
}

function worst(...fs: (InvoiceField | undefined)[]): InvoiceField["confidence"] {
  const c = fs.map((f) => f?.confidence ?? "missing");
  return c.includes("missing") ? "missing" : c.includes("check") ? "check" : "sure";
}

export default function InvoiceDetail() {
  const { id } = useParams<{ id: string }>();
  const router = useRouter();
  const [d, setD] = useState<Detail | null>(null);
  const [edit, setEdit] = useState<string | null>(null);
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [dupAsk, setDupAsk] = useState(false);

  const load = useCallback(async () => setD(await api<Detail>(`/api/invoices/${id}`)), [id]);
  useEffect(() => {
    load().catch((e) => setErr(e.message));
  }, [load]);

  if (!d) return <>{err ? <p className="err">{err}</p> : <p className="note">Loading…</p>}</>;
  const i = d.invoice;
  const f = i.fields;
  const editable = ["review", "ready", "failed"].includes(i.status);
  const decidable = ["review", "ready"].includes(i.status);

  async function act(fn: () => Promise<unknown>, after?: () => void) {
    setBusy(true);
    setErr("");
    try {
      await fn();
      if (after) after();
      else await load();
    } catch (x) {
      // A duplicate refusal opens the duplicate card (one action), not a second error line.
      if (x instanceof ApiError && x.code === "duplicate") setDupAsk(true);
      else setErr((x as Error).message);
    }
    setBusy(false);
  }

  const goOn = () =>
    router.push(d.queue.next && d.queue.next !== i.id ? `/packs/invoices/${d.queue.next}` : "/packs/invoices");

  function approve(confirmDuplicate = false) {
    act(
      () => api(`/api/invoices/${i.id}/decision`, { method: "POST", json: { decision: "approve", confirmDuplicate } }),
      goOn,
    );
  }

  function startEdit(k: string) {
    setEdit(k);
    setValue(f[k]?.value ?? (i as unknown as Record<string, string | null>)[k] ?? "");
  }

  const lineSum = i.lines.reduce((s, l) => s + (l.amount ?? 0), 0);
  const linesOk = i.checks.find((c) => c.key === "lines");
  const dup = i.checks.find((c) => c.key === "duplicate");
  const rows: [string, string, string, string, string | null][] = [
    [
      "Supplier",
      `${i.supplier ?? "—"}${f.supplier?.note ? ` · ${f.supplier.note}` : ""}`,
      ...PILL[worst(f.supplier)],
      "supplier",
    ],
    ["Invoice no.", i.invoiceNo ?? "—", ...PILL[worst(f.invoiceNo)], "invoiceNo"],
    [
      "Date / due",
      `${fmtDay(i.invoiceDate)} / ${fmtDay(i.dueDate)}`,
      ...PILL[i.dueDate ? worst(f.invoiceDate, f.dueDate) : worst(f.invoiceDate)],
      "invoiceDate",
    ],
    [
      "Lines",
      i.lines.length
        ? `${i.lines.length} line${i.lines.length === 1 ? "" : "s"}, add up to ${money(lineSum)}${linesOk && !linesOk.ok ? ` (${linesOk.note})` : ""}`
        : "no line items read",
      ...((linesOk && !linesOk.ok ? PILL.check : PILL.sure) as [string, string]),
      null,
    ],
    [
      "Tax",
      `${money(i.tax)}${f.tax?.note ? ` · ${f.tax.note}` : ""}`,
      ...PILL[i.tax === null ? "check" : worst(f.tax)],
      "tax",
    ],
    [
      "Total",
      `${money(i.total)}${i.currency ? ` ${i.currency}` : ""}${f.total?.note ? ` · ${f.total.note}` : ""}`,
      ...PILL[worst(f.total)],
      "total",
    ],
    [
      "Category",
      i.category ? `${i.category}${f.category?.note ? ` · ${f.category.note}` : ""}` : "none yet: pick one",
      ...((f.category?.note?.startsWith("suggested")
        ? ["ok", "Suggested"]
        : i.category
          ? PILL.sure
          : ["am", "Pick"]) as [string, string]),
      "category",
    ],
    [
      "Duplicate?",
      i.duplicateOf
        ? (dup?.note ?? "possible duplicate")
        : `no earlier invoice ${i.invoiceNo ?? ""} from this supplier`.replace("  ", " "),
      ...((i.duplicateOf ? ["rd", "Possible"] : ["ok", "None"]) as [string, string]),
      null,
    ],
  ];
  const [cls, line] = checkLine(i);

  return (
    <>
      <p className="note">
        <Link href="/packs/invoices">← Invoices</Link>
      </p>
      <h1>{d.queue.position ? `Review invoice ${d.queue.position} of ${d.queue.total}` : `Invoice ${i.filename}`}</h1>
      <p className="note">
        {i.filename} ·{" "}
        {i.source === "upload" ? "uploaded" : i.source === "mail" ? "from a mailbox" : "from a connected folder"}{" "}
        {fmtDate(i.createdAt)}
        {i.model ? ` · read by ${modelLabel(i.model)}` : ""} · <span className={cls}>{line}</span>
      </p>
      <WhereItRuns work="invoices" />
      <div className="split">
        <div>
          <div className="paper">{i.text || "No text could be read from this file."}</div>
          <p className="note" style={{ marginTop: 12 }}>
            The text read from the file. {i.hasFile && <a href={`/api/invoices/${i.id}/file`}>Download the original</a>}
          </p>
        </div>
        <div>
          {rows.map(([label, text, pc, pt, key]) => (
            <div key={label} className="row" style={{ justifyContent: "space-between", padding: "8px 0" }}>
              <div style={{ flex: 1, minWidth: 0 }}>
                <b>{label}</b> <span className="note">{text}</span>
                {edit && key === edit && (
                  <form
                    className="row"
                    style={{ marginTop: 6 }}
                    onSubmit={(e) => {
                      e.preventDefault();
                      act(async () => {
                        await api(`/api/invoices/${i.id}`, { method: "PATCH", json: { [edit]: value } });
                        setEdit(null);
                      });
                    }}
                  >
                    {edit === "category" ? (
                      <select
                        id="inv-edit-category"
                        name="category"
                        aria-label="Category"
                        value={value}
                        onChange={(e) => setValue(e.target.value)}
                      >
                        <option value="">—</option>
                        {d.categories.map((c) => (
                          <option key={c}>{c}</option>
                        ))}
                      </select>
                    ) : (
                      <input
                        id={`inv-edit-${edit}`}
                        name={edit}
                        aria-label={LABELS[edit] ?? edit}
                        value={value}
                        type={edit === "invoiceDate" || edit === "dueDate" ? "date" : "text"}
                        inputMode={["subtotal", "tax", "total"].includes(edit) ? "decimal" : undefined}
                        onChange={(e) => setValue(e.target.value)}
                        style={{ maxWidth: 220 }}
                      />
                    )}
                    {edit === "invoiceDate" && (
                      <button type="button" className="btn g" onClick={() => startEdit("dueDate")}>
                        Edit due date instead
                      </button>
                    )}
                    <button type="submit" className="btn" disabled={busy}>
                      Save
                    </button>
                    <button type="button" className="btn g" onClick={() => setEdit(null)}>
                      Cancel
                    </button>
                  </form>
                )}
                {edit === "dueDate" && key === "invoiceDate" && (
                  <form
                    className="row"
                    style={{ marginTop: 6 }}
                    onSubmit={(e) => {
                      e.preventDefault();
                      act(async () => {
                        await api(`/api/invoices/${i.id}`, { method: "PATCH", json: { dueDate: value } });
                        setEdit(null);
                      });
                    }}
                  >
                    <input
                      id="inv-edit-due"
                      name="dueDate"
                      aria-label="Due"
                      type="date"
                      value={value}
                      onChange={(e) => setValue(e.target.value)}
                    />
                    <button type="submit" className="btn" disabled={busy}>
                      Save due date
                    </button>
                    <button type="button" className="btn g" onClick={() => setEdit(null)}>
                      Cancel
                    </button>
                  </form>
                )}
              </div>
              <span className={`pill ${pc}`}>{pt}</span>
              {editable && key && edit !== key && (
                <button
                  type="button"
                  className="btn g"
                  style={{ minHeight: 28, padding: "0 10px", fontSize: 13 }}
                  onClick={() => startEdit(key)}
                  aria-label={`Edit ${label}`}
                >
                  Edit
                </button>
              )}
            </div>
          ))}
          {i.lines.length > 0 && (
            <div style={{ overflowX: "auto", marginTop: 8 }}>
              <table>
                <caption className="note" style={{ textAlign: "left" }}>
                  Line items as read from the invoice
                </caption>
                <thead>
                  <tr>
                    <th>Description</th>
                    <th style={{ textAlign: "right" }}>Qty</th>
                    <th style={{ textAlign: "right" }}>Unit price</th>
                    <th style={{ textAlign: "right" }}>Amount</th>
                  </tr>
                </thead>
                <tbody>
                  {i.lines.map((l, n) => (
                    // biome-ignore lint/suspicious/noArrayIndexKey: lines have no id and never reorder
                    <tr key={n}>
                      <td>{l.description || "—"}</td>
                      <td style={{ textAlign: "right", fontVariantNumeric: "tabular-nums" }}>{l.quantity ?? "—"}</td>
                      <td style={{ textAlign: "right", fontVariantNumeric: "tabular-nums" }}>
                        {l.unitPrice === null || l.unitPrice === undefined ? "—" : money(l.unitPrice)}
                      </td>
                      <td style={{ textAlign: "right", fontVariantNumeric: "tabular-nums" }}>{money(l.amount)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {err && <p className="err">{err}</p>}
          {decidable && (dupAsk || i.duplicateOf) && (
            <div className="card">
              <p>
                This supplier sent invoice {i.invoiceNo} before.{" "}
                {i.duplicateOf && <Link href={`/packs/invoices/${i.duplicateOf}`}>See the earlier one</Link>}. Approve
                anyway only if it really is a second invoice.
              </p>
              <button type="button" className="btn" disabled={busy} onClick={() => approve(true)}>
                It's not a duplicate: approve
              </button>
            </div>
          )}
          <div className="row" style={{ marginTop: 16 }}>
            {decidable && !i.duplicateOf && !dupAsk && (
              <button type="button" className="btn" disabled={busy} onClick={() => approve(false)}>
                Approve for export
              </button>
            )}
            {editable && !edit && (
              <button type="button" className="btn g" disabled={busy} onClick={() => startEdit("total")}>
                Edit a field
              </button>
            )}
            {(decidable || i.status === "failed" || i.status === "approved") && (
              <button
                type="button"
                className="btn g"
                disabled={busy}
                onClick={async () => {
                  const reason = await askText({
                    title: "Reject this invoice",
                    message: "Why? (not an invoice, not ours, duplicate…)",
                    value: "Not an invoice",
                    confirmLabel: "Reject",
                  });
                  if (reason === null) return;
                  act(
                    () =>
                      api(`/api/invoices/${i.id}/decision`, { method: "POST", json: { decision: "reject", reason } }),
                    goOn,
                  );
                }}
              >
                Not an invoice / reject
              </button>
            )}
            {i.status !== "exported" && i.status !== "processing" && (
              <button
                type="button"
                className="btn g"
                disabled={busy}
                onClick={async () => {
                  if (
                    !(await askConfirm({
                      message: `Delete ${i.filename}? The file and the fields read from it are removed. This can't be undone.`,
                      confirmLabel: "Delete",
                      danger: true,
                    }))
                  )
                    return;
                  act(() => api(`/api/invoices/${i.id}`, { method: "DELETE" }), goOn);
                }}
              >
                Delete
              </button>
            )}
          </div>
          <p className="note" style={{ marginTop: 12 }}>
            Approving adds it to the next import file for the accounting software (QuickBooks or Xero format, or CSV).
            Nothing is paid from here.
            {i.status === "exported" && " This invoice is in an export file, so it is kept for the audit trail."}
          </p>
          {(d.queue.prev || d.queue.next) && (
            <div className="row" style={{ marginTop: 8 }}>
              {d.queue.prev && <Link href={`/packs/invoices/${d.queue.prev}`}>← Previous to review</Link>}
              {d.queue.next && <Link href={`/packs/invoices/${d.queue.next}`}>Next to review →</Link>}
            </div>
          )}
        </div>
      </div>
    </>
  );
}
