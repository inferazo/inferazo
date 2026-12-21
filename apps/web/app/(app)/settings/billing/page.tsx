"use client";
import { planCardLines } from "@inferazo/core/plans";
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { api, fmtDay, usd } from "@/lib/client";
import { askConfirm, askText, showToast } from "@/lib/in-page-dialog";
import { LinkedServers } from "./linked-servers";

/**
 * Settings → Plan & billing (Inferazo Cloud): plan, renewal, this month's usage, top-ups, invoices, cancel; and, on
 * every server, the workspace's data: export, move to your own server, delete. Numbers come from /api/billing, which
 * reads packages/core/src/plans.ts.
 */
function Meter({ used, total, label }: { used: number; total: number; label: string }) {
  const pct = total > 0 ? Math.min(100, (100 * used) / total) : 100;
  return (
    <div style={{ marginBottom: 12 }}>
      <div className="row" style={{ justifyContent: "space-between" }}>
        <span>{label}</span>
      </div>
      <div className={`meter ${pct >= 100 ? "rd" : pct >= 80 ? "am" : "ok"}`} aria-hidden="true">
        <b style={{ width: `${pct}%` }} />
      </div>
    </div>
  );
}

async function go(path: string, json: unknown) {
  const r = await api<{ url: string }>(path, { method: "POST", json });
  window.location.href = r.url;
}

function DataRights({ owner }: { owner: boolean }) {
  const [busy, setBusy] = useState(false);
  const [pass, setPass] = useState("");
  const [err, setErr] = useState("");
  async function exportNow() {
    setErr("");
    setBusy(true);
    try {
      const r = await fetch("/api/workspace/export", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(pass ? { passphrase: pass } : {}),
      });
      if (!r.ok) throw new Error((await r.json().catch(() => ({})))?.error ?? "The export did not work");
      const blob = await r.blob();
      const name = /filename="([^"]+)"/.exec(r.headers.get("content-disposition") ?? "")?.[1] ?? "inferazo-export.zip";
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = name;
      a.click();
      URL.revokeObjectURL(a.href);
      showToast("Export downloaded");
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="card" id="move">
      <h3>Your data</h3>
      <p className="note">
        Download everything in this workspace as one zip: bots, chats, routines, pages, docs, memories, contacts, files
        and the Library. Secrets (connector keys, saved browser sessions) are left out. Vault items come as a list
        without their values, unless you give a passphrase: then the values are in the zip, encrypted to it.
      </p>
      <label htmlFor="exp-pass">Passphrase for Vault values (optional, 12 characters or more)</label>
      <input
        id="exp-pass"
        type="password"
        autoComplete="new-password"
        value={pass}
        onChange={(e) => setPass(e.target.value)}
        style={{ maxWidth: 360 }}
      />
      {err && <p className="err">{err}</p>}
      <div className="row" style={{ marginTop: 10 }}>
        <button type="button" className="btn" disabled={busy || !owner} onClick={exportNow}>
          {busy ? "Preparing…" : "Export workspace"}
        </button>
        <a className="btn g" href="https://github.com/inferazo/inferazo/blob/main/docs/move-to-your-own-server.md">
          Move to your own server
        </a>
      </div>
      <p className="note" style={{ marginTop: 8 }}>
        Inferazo is open source (Apache-2.0). Running it on your own server is free forever, with no limits from us.
      </p>
    </div>
  );
}

function DeleteWorkspace({ b, reload, owner }: { b: any; reload: () => void; owner: boolean }) {
  if (!owner) return null;
  async function del() {
    const name = await askText({
      title: "Delete this workspace",
      message:
        "Everything in it is deleted in 30 days: bots, chats, files, the Vault. Until then you can undo it here. Type the workspace's name to confirm.",
      label: "Workspace name",
      confirmLabel: "Delete in 30 days",
      danger: true,
    });
    if (name === null) return;
    try {
      await api("/api/workspace/delete", { method: "POST", json: { confirm: name } });
      reload();
    } catch (e) {
      showToast((e as Error).message);
    }
  }
  async function undo() {
    await api("/api/workspace/delete", { method: "DELETE" });
    reload();
  }
  return (
    <div className="card">
      <h3>Delete workspace</h3>
      {b.deleteAfter ? (
        <>
          <p className="err">This workspace and all its data will be deleted on {fmtDay(b.deleteAfter)}.</p>
          <button type="button" className="btn g" onClick={undo}>
            Keep the workspace
          </button>
        </>
      ) : (
        <>
          <p className="note">
            Deletes the workspace and everything in it after 30 days. Export it first if you want a copy.
          </p>
          <button type="button" className="btn ipd-danger" onClick={del}>
            Delete workspace…
          </button>
        </>
      )}
    </div>
  );
}

export default function Billing() {
  const [b, setB] = useState<any>(null);
  const [err, setErr] = useState("");
  const [yearly, setYearly] = useState(false);
  const [seats, setSeats] = useState(3);
  const load = useCallback(async () => {
    try {
      setB(await api("/api/billing"));
    } catch (e) {
      setErr((e as Error).message);
    }
  }, []);
  useEffect(() => {
    void load();
    const q = new URLSearchParams(window.location.search);
    if (q.get("checkout") === "done") showToast("Thank you: your plan starts as soon as the payment is confirmed");
    if (q.get("topup") === "done") showToast("Top-up paid: it is added as soon as the payment is confirmed");
  }, [load]);

  async function act(fn: () => Promise<unknown>) {
    setErr("");
    try {
      await fn();
    } catch (e) {
      setErr((e as Error).message);
    }
  }

  if (!b) return <p className="note">{err || "Loading…"}</p>;
  if (!b.hosted)
    return (
      <>
        <h1>Plan & billing</h1>
        <div className="card">
          <h3>Your own server</h3>
          <p>This is your own install: no plan, no limits from us, nothing to pay. Your data stays on this server.</p>
        </div>
        <DataRights owner />
      </>
    );

  const owner = b.canManage;
  const ai = b.usage.ai;
  const hrs = b.usage.computer;
  const hoursTotal = hrs.hoursIncluded + hrs.hoursTopups;
  const trial = b.plan === "trial";
  return (
    <>
      <h1>Plan & billing</h1>
      {err && <p className="err">{err}</p>}
      {b.access.level === "read_only" && (
        <div className="card" style={{ borderColor: "var(--rd)" }}>
          <h3>Read-only</h3>
          <p>{b.access.reason}</p>
        </div>
      )}
      <div className="card">
        <div className="row" style={{ justifyContent: "space-between" }}>
          <div>
            <h3>
              {b.planName}
              {b.interval && !trial ? ` · ${b.interval === "year" ? "yearly" : "monthly"}` : ""}
              {b.plan === "team" ? ` · ${b.seats} members` : ""}
            </h3>
            {trial ? (
              b.access.status === "trialing" ? (
                <p className="note">
                  Free trial, ends {fmtDay(b.trialEndsAt)}. Then read-only until you choose a plan.
                </p>
              ) : (
                <p className="note">No plan yet. Choose one below to start.</p>
              )
            ) : b.cancelAtPeriodEnd ? (
              <p className="note">
                Canceled: everything works until {fmtDay(b.access.until ?? b.periodEnd)}, then read-only.
              </p>
            ) : b.access.status === "past_due" ? (
              <p className="err">
                The last payment did not go through. Fix it under Invoices and payment by {fmtDay(b.access.until)}.
              </p>
            ) : b.renewsAt ? (
              <p className="note">Renews {fmtDay(b.renewsAt)}.</p>
            ) : null}
          </div>
          {owner && !trial && b.hasSubscription && (
            <div className="row">
              <button type="button" className="btn g" onClick={() => act(() => go("/api/billing/portal", {}))}>
                Invoices and payment
              </button>
              {b.cancelAtPeriodEnd ? (
                <button
                  type="button"
                  className="btn g"
                  onClick={() =>
                    act(
                      async () => (
                        await api("/api/billing/cancel", { method: "POST", json: { resume: true } }), load()
                      ),
                    )
                  }
                >
                  Keep my plan
                </button>
              ) : (
                <button
                  type="button"
                  className="btn g"
                  onClick={() =>
                    act(async () => {
                      const ok = await askConfirm({
                        title: "Cancel your plan?",
                        message: `Everything keeps working until ${fmtDay(b.periodEnd)}. After that the workspace is read-only, and you can export it any time.`,
                        confirmLabel: "Cancel plan",
                        danger: true,
                      });
                      if (!ok) return;
                      await api("/api/billing/cancel", { method: "POST", json: {} });
                      await load();
                    })
                  }
                >
                  Cancel plan
                </button>
              )}
            </div>
          )}
        </div>
      </div>

      <div className="card">
        <h3>
          Usage {fmtDay(b.periodStart)} to {fmtDay(b.periodEnd)}
        </h3>
        {ai.capUsd !== null && (
          <Meter used={ai.usedUsd} total={ai.capUsd} label={`AI usage: ${usd(ai.usedUsd)} of ${usd(ai.capUsd)}`} />
        )}
        <Meter
          used={hrs.minutes / 60}
          total={hoursTotal}
          label={`Computer time: ${(hrs.minutes / 60).toFixed(1)} of ${hoursTotal} hours${hrs.hoursTopups ? ` (${hrs.hoursTopups} from top-ups)` : ""}`}
        />
        {b.usage.desktops && b.limits && (
          <p className="note" data-testid="plan-desktops">
            Desktops at once: <b>{b.usage.desktops.working}</b> of {b.limits.concurrentDesktops} working now
            {b.usage.desktops.queued > 0 &&
              ` · ${b.usage.desktops.queued} task${b.usage.desktops.queued === 1 ? "" : "s"} waiting for one`}
            . More tasks than that wait in line and start by themselves.
          </p>
        )}
        <p className="note">
          When either runs out, bots stop and say so in the chat, with a link here. Nothing is ever charged without you
          buying it: there are no overage fees.
        </p>
        {!trial && owner && b.access.level === "full" && (
          <div className="row">
            {b.packs.map((p: any) => (
              <button
                key={p.id}
                type="button"
                className="btn g"
                onClick={() => act(() => go("/api/billing/topup", { pack: p.id }))}
              >
                {p.label} · {usd(p.priceUsd)}
              </button>
            ))}
          </div>
        )}
        <p className="note" style={{ marginTop: 8 }}>
          Top-ups count in this billing month only. Details by bot and person: <Link href="/usage">Usage</Link>.
        </p>
      </div>

      {owner && (
        <>
          <h2>{trial || b.access.level !== "full" ? "Choose a plan" : "Change plan"}</h2>
          <div className="row" style={{ marginBottom: 10 }}>
            <label className="row" style={{ margin: 0, color: "var(--ink)" }}>
              <input
                type="checkbox"
                style={{ width: 20, minHeight: 20 }}
                checked={yearly}
                onChange={(e) => setYearly(e.target.checked)}
              />
              Pay yearly (2 months free)
            </label>
          </div>
          <div className="cards">
            {b.plans.map((p: any) => {
              const current = p.id === b.plan && b.access.level === "full";
              const price = yearly ? p.yearly : p.monthly;
              return (
                <div className="card" key={p.id}>
                  <h3>{p.name}</h3>
                  <p>
                    <b>{usd(price)}</b> {yearly ? "a year" : "a month"}
                    {p.perSeatMonthlyUsd
                      ? ` for ${p.limits.seatsIncluded}, then ${usd(p.perSeatMonthlyUsd * (yearly ? 10 : 1))} per member`
                      : ""}
                  </p>
                  <p className="note">{p.tagline}</p>
                  <ul className="note" style={{ paddingLeft: 18 }}>
                    {planCardLines(p).map((line: string) => (
                      <li key={line}>{line}</li>
                    ))}
                  </ul>
                  {p.id === "team" && (
                    <>
                      <label htmlFor="seats">Members</label>
                      <input
                        id="seats"
                        type="number"
                        min={p.limits.seatsIncluded}
                        value={seats}
                        onChange={(e) => setSeats(Math.max(p.limits.seatsIncluded, Number(e.target.value) || 3))}
                        style={{ maxWidth: 100 }}
                      />
                    </>
                  )}
                  <button
                    type="button"
                    className="btn"
                    style={{ marginTop: 10 }}
                    disabled={current || !b.payments}
                    onClick={() =>
                      act(() =>
                        go("/api/billing/checkout", {
                          plan: p.id,
                          interval: yearly ? "year" : "month",
                          seats: p.id === "team" ? seats : 1,
                        }),
                      )
                    }
                  >
                    {current ? "Your plan" : `Choose ${p.name}`}
                  </button>
                </div>
              );
            })}
          </div>
          {!b.payments && <p className="note">Payments are not set up on this server yet.</p>}
          <p className="note">
            See <Link href="/pricing">pricing</Link> for what each plan includes.
          </p>
        </>
      )}

      <LinkedServers canManage={b.canManage} />
      <DataRights owner={owner} />
      <DeleteWorkspace b={b} reload={load} owner={b.isOwner} />
    </>
  );
}
