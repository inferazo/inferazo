"use client";
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { api } from "@/lib/client";
import {
  DATE_FORMAT_LABEL,
  type DateFormat,
  DEFAULT_ACCOUNTS,
  exportDateFormat,
  REGIONS,
  type Region,
} from "@/lib/invoice-export";

interface Settings {
  categories: string[];
  region: Region;
  accounts: Record<string, string>;
  defaultAccount: string;
  qbAccounts: Record<string, string>;
  qbDefaultAccount: string;
  xeroTaxType: string;
  xeroZeroTaxType: string;
  qbTaxCode: string;
  qbZeroTaxCode: string;
  dateFormat: DateFormat | "auto";
}

/** Settings → Invoices: region, account per category, tax names and date order for the accounting import files. */
export default function InvoiceSettings() {
  const [s, setS] = useState<Settings | null>(null);
  const [admin, setAdmin] = useState(false);
  const [newCat, setNewCat] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [msg, setMsg] = useState("");

  const load = useCallback(async () => {
    const [r, p] = await Promise.all([
      api<{ settings: Settings }>("/api/invoices/settings"),
      api<{ canManage: boolean }>("/api/packs"),
    ]);
    setS(r.settings);
    setAdmin(p.canManage);
  }, []);
  useEffect(() => {
    load().catch((e) => setErr(e.message));
  }, [load]);

  if (!s) return <>{err ? <p className="err">{err}</p> : <p className="note">Loading…</p>}</>;
  const set = (patch: Partial<Settings>) => setS({ ...s, ...patch });

  async function save(body: Partial<Settings>, done = "Saved") {
    setBusy(true);
    setErr("");
    setMsg("");
    try {
      const r = await api<{ settings: Settings }>("/api/invoices/settings", { method: "PUT", json: body });
      setS(r.settings);
      setMsg(done);
    } catch (e) {
      setErr((e as Error).message);
    }
    setBusy(false);
  }

  const order = (f: "xero" | "quickbooks" | "csv") => DATE_FORMAT_LABEL[exportDateFormat(f, s.region, s.dateFormat)];

  return (
    <>
      <p className="note">
        <Link href="/packs/invoices">← Invoices</Link>
      </p>
      <h1>Invoice settings</h1>
      <p className="note">
        How the import files for Xero, QuickBooks Online and plain CSV are filled in. Account and tax names must match
        the ones in your accounting software exactly, or the import stops at that row.
      </p>
      {!admin && <p className="note am">Only workspace admins can change these.</p>}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          save({
            accounts: s.accounts,
            qbAccounts: s.qbAccounts,
            defaultAccount: s.defaultAccount,
            qbDefaultAccount: s.qbDefaultAccount,
            xeroTaxType: s.xeroTaxType,
            xeroZeroTaxType: s.xeroZeroTaxType,
            qbTaxCode: s.qbTaxCode,
            qbZeroTaxCode: s.qbZeroTaxCode,
            dateFormat: s.dateFormat,
            categories: s.categories,
          });
        }}
      >
        <fieldset disabled={!admin || busy} style={{ border: 0, padding: 0, margin: 0 }}>
          <div className="card">
            <h2>Country and dates</h2>
            <div className="row">
              <label htmlFor="inv-region">Where your accounting is set up</label>
              <select
                id="inv-region"
                name="region"
                value={s.region}
                onChange={(e) =>
                  save({ region: e.target.value as Region }, "Country changed: tax names reset to its defaults")
                }
              >
                {REGIONS.map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.label}
                  </option>
                ))}
              </select>
            </div>
            <div className="row" style={{ marginTop: 8 }}>
              <label htmlFor="inv-dates">Date order in the files</label>
              <select
                id="inv-dates"
                name="dateFormat"
                value={s.dateFormat}
                onChange={(e) => set({ dateFormat: e.target.value as Settings["dateFormat"] })}
              >
                <option value="auto">What each program expects (recommended)</option>
                <option value="dmy">Always DD/MM/YYYY</option>
                <option value="mdy">Always MM/DD/YYYY</option>
                <option value="iso">Always YYYY-MM-DD</option>
              </select>
            </div>
            <p className="note">
              Xero: {order("xero")} · QuickBooks: {order("quickbooks")} (choose this format when QuickBooks asks while
              you map the columns) · plain CSV: {order("csv")}.
            </p>
          </div>

          <div className="card">
            <h2>Account for each category</h2>
            <p className="note">
              Xero needs the account code; QuickBooks needs the account name. Blank uses the default shown in grey.
            </p>
            <div style={{ overflowX: "auto" }}>
              <table>
                <thead>
                  <tr>
                    <th>Category</th>
                    <th>Xero and CSV account code</th>
                    <th>QuickBooks account</th>
                    <th>
                      <span className="sr-only">Remove</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {s.categories.map((c, n) => (
                    <tr key={c}>
                      <td>{c}</td>
                      <td>
                        <input
                          id={`inv-acc-${n}`}
                          name={`accounts.${c}`}
                          aria-label={`Xero account code for ${c}`}
                          value={s.accounts[c] ?? ""}
                          placeholder={DEFAULT_ACCOUNTS[c]?.xero ?? s.defaultAccount}
                          onChange={(e) => set({ accounts: { ...s.accounts, [c]: e.target.value } })}
                          style={{ maxWidth: 140 }}
                        />
                      </td>
                      <td>
                        <input
                          id={`inv-qb-${n}`}
                          name={`qbAccounts.${c}`}
                          aria-label={`QuickBooks account for ${c}`}
                          value={s.qbAccounts[c] ?? ""}
                          placeholder={DEFAULT_ACCOUNTS[c]?.quickbooks ?? s.qbDefaultAccount}
                          onChange={(e) => set({ qbAccounts: { ...s.qbAccounts, [c]: e.target.value } })}
                          style={{ maxWidth: 240 }}
                        />
                      </td>
                      <td>
                        <button
                          type="button"
                          className="btn g"
                          aria-label={`Remove category ${c}`}
                          onClick={() => set({ categories: s.categories.filter((x) => x !== c) })}
                        >
                          Remove
                        </button>
                      </td>
                    </tr>
                  ))}
                  <tr>
                    <td>
                      <i>Anything else</i>
                    </td>
                    <td>
                      <input
                        id="inv-default-acc"
                        name="defaultAccount"
                        aria-label="Default Xero account code"
                        value={s.defaultAccount}
                        onChange={(e) => set({ defaultAccount: e.target.value })}
                        style={{ maxWidth: 140 }}
                      />
                    </td>
                    <td>
                      <input
                        id="inv-default-qb"
                        name="qbDefaultAccount"
                        aria-label="Default QuickBooks account"
                        value={s.qbDefaultAccount}
                        onChange={(e) => set({ qbDefaultAccount: e.target.value })}
                        style={{ maxWidth: 240 }}
                      />
                    </td>
                    <td />
                  </tr>
                </tbody>
              </table>
            </div>
            <div className="row" style={{ marginTop: 8 }}>
              <label htmlFor="inv-newcat" className="sr-only">
                New category
              </label>
              <input
                id="inv-newcat"
                name="newCategory"
                placeholder="New category"
                value={newCat}
                onChange={(e) => setNewCat(e.target.value)}
                style={{ maxWidth: 240 }}
              />
              <button
                type="button"
                className="btn g"
                disabled={!newCat.trim() || s.categories.includes(newCat.trim())}
                onClick={() => {
                  set({ categories: [...s.categories, newCat.trim()] });
                  setNewCat("");
                }}
              >
                Add category
              </button>
            </div>
          </div>

          <div className="card">
            <h2>Tax</h2>
            <p className="note">
              Names of the tax rates in your accounting software. Bills with tax use the first, bills without tax the
              second. Defaults are the rates a new {REGIONS.find((r) => r.id === s.region)?.label} organisation starts
              with.
            </p>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))", gap: 12 }}>
              <label htmlFor="inv-xt">
                Xero, bills with tax
                <input
                  id="inv-xt"
                  name="xeroTaxType"
                  value={s.xeroTaxType}
                  onChange={(e) => set({ xeroTaxType: e.target.value })}
                />
              </label>
              <label htmlFor="inv-xz">
                Xero, bills without tax
                <input
                  id="inv-xz"
                  name="xeroZeroTaxType"
                  value={s.xeroZeroTaxType}
                  onChange={(e) => set({ xeroZeroTaxType: e.target.value })}
                />
              </label>
              <label htmlFor="inv-qt">
                QuickBooks, bills with tax
                <input
                  id="inv-qt"
                  name="qbTaxCode"
                  value={s.qbTaxCode}
                  placeholder="blank: no tax column (US)"
                  onChange={(e) => set({ qbTaxCode: e.target.value })}
                />
              </label>
              <label htmlFor="inv-qz">
                QuickBooks, bills without tax
                <input
                  id="inv-qz"
                  name="qbZeroTaxCode"
                  value={s.qbZeroTaxCode}
                  onChange={(e) => set({ qbZeroTaxCode: e.target.value })}
                />
              </label>
            </div>
          </div>
          <button type="submit" className="btn">
            {busy ? "Saving…" : "Save"}
          </button>
        </fieldset>
      </form>
      {err && <p className="err">{err}</p>}
      {msg && <p className="ok">{msg}</p>}
    </>
  );
}
