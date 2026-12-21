"use client";
import { draftOf } from "@inferazo/bots/drafts";
import { useCallback, useEffect, useState } from "react";
import { ApprovalCard, type CardApproval } from "@/lib/approval-card";
import type { BotAvatar } from "@/lib/bot-avatar";
import { api, fmtDate } from "@/lib/client";
import { type ComputerApproval, ComputerApprovalCard } from "@/lib/computer-approval-card";
import { FormCard, type FormCardData } from "@/lib/form-card";
import { BotAvatarIcon } from "../ask/bots/bot/avatar";

/**
 * Approvals, phone-first: every action a bot is waiting on (bot runs, and for admins connector calls), with what it
 * would do, and two big buttons. Turning on phone notifications here subscribes this device to Web Push; the
 * notifications carry only a count ("1 approval waiting"), never what the action is.
 */
interface Item {
  kind: "bot" | "connector" | "form";
  id: string;
  who: string;
  /** The bot asking (its avatar beside its name). */
  whoBot?: { id: string; name: string; avatar?: Partial<BotAvatar> | null };
  what: string;
  detail: string;
  at: string;
  expiresAt?: string | null;
  /** A bot's action: shown as a draft card (email, message, event, ...) or with Approve / Say no. */
  bot?: CardApproval;
  /** A secure form a bot (or a computer at a 2-step code page) waits on. */
  form?: FormCardData;
  /** A step on a bot's computer (reviewed under Settings → Permissions). */
  computer?: ComputerApproval;
}

const b64uToBytes = (s: string) => {
  const b = atob(
    s
      .replace(/-/g, "+")
      .replace(/_/g, "/")
      .padEnd(Math.ceil(s.length / 4) * 4, "="),
  );
  return Uint8Array.from(b, (c) => c.charCodeAt(0));
};

function Notifications() {
  const [state, setState] = useState<"unknown" | "unsupported" | "off" | "on" | "blocked">("unknown");
  const [err, setErr] = useState("");
  const check = useCallback(async () => {
    if (!("serviceWorker" in navigator) || !("PushManager" in window) || !window.isSecureContext)
      return setState("unsupported");
    if (Notification.permission === "denied") return setState("blocked");
    const reg = await navigator.serviceWorker.getRegistration();
    const sub = await reg?.pushManager.getSubscription();
    if (!sub) return setState("off");
    const s = await api(`/api/push?endpoint=${encodeURIComponent(sub.endpoint)}`);
    setState(s.thisDevice ? "on" : "off");
  }, []);
  useEffect(() => {
    check().catch(() => setState("unsupported"));
  }, [check]);

  async function turnOn() {
    setErr("");
    try {
      const perm = await Notification.requestPermission();
      if (perm !== "granted") return setState(perm === "denied" ? "blocked" : "off");
      const reg = await navigator.serviceWorker.register("/sw.js", { scope: "/" });
      await navigator.serviceWorker.ready;
      const { publicKey } = await api("/api/push");
      const sub =
        (await reg.pushManager.getSubscription()) ??
        (await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64uToBytes(publicKey) }));
      await api("/api/push", { method: "POST", json: sub.toJSON() });
      setState("on");
    } catch (e) {
      setErr((e as Error).message);
    }
  }
  async function turnOff() {
    const reg = await navigator.serviceWorker.getRegistration();
    const sub = await reg?.pushManager.getSubscription();
    await api(`/api/push${sub ? `?endpoint=${encodeURIComponent(sub.endpoint)}` : ""}`, { method: "DELETE" });
    await sub?.unsubscribe().catch(() => {});
    setState("off");
  }

  return (
    <div className="card approvals-notify">
      <strong>Phone notifications</strong>
      <p className="note">
        {state === "unsupported"
          ? "This browser can't get notifications. On an iPhone, first add Inferazo to the Home Screen (Share → Add to Home Screen), then open it from there."
          : state === "blocked"
            ? "Notifications are blocked for this site in the browser's settings."
            : "A notification when an approval is waiting or someone @mentions you. It says only how many, never what."}
      </p>
      {err && <p className="err">{err}</p>}
      {state === "off" && (
        <button type="button" className="btn" onClick={turnOn}>
          Turn on for this device
        </button>
      )}
      {state === "on" && (
        <button type="button" className="btn g" onClick={turnOff}>
          On for this device · Turn off
        </button>
      )}
    </div>
  );
}

export default function Approvals() {
  const [items, setItems] = useState<Item[] | null>(null);
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [done, setDone] = useState<string[]>([]);

  const load = useCallback(async () => {
    const bots = (await api("/api/bots/approvals")).approvals as any[];
    const gw = ((await api("/api/gateway/approvals").catch(() => ({ approvals: [] }))).approvals ?? []) as any[];
    const forms = ((await api("/api/forms").catch(() => ({ forms: [] }))).forms ?? []) as FormCardData[];
    setItems(
      [
        ...bots.map((a) => ({
          kind: "bot" as const,
          id: a.id,
          who: a.botName,
          whoBot: { id: a.botId, name: a.botName, avatar: a.botAvatar },
          what: a.tool.replace(/__/, ": ").replace(/_/g, " "),
          detail: a.summary ?? JSON.stringify(a.args ?? {}),
          at: a.createdAt,
          expiresAt: a.expiresAt,
          bot: a as CardApproval,
        })),
        ...forms.map((f) => ({
          kind: "form" as const,
          id: f.id,
          who: f.who,
          what: "Secure form",
          detail: f.title,
          at: f.createdAt,
          expiresAt: f.expiresAt,
          form: f,
        })),
        ...gw.map((a) => ({
          kind: "connector" as const,
          id: a.id,
          who: a.who,
          what:
            a.connectorKind === "computer" ? `On ${a.who}'s computer` : `${a.connector}: ${a.tool.replace(/_/g, " ")}`,
          detail: a.step ?? a.argsSummary,
          at: a.createdAt,
          ...(a.connectorKind === "computer" && a.tool === "confirmed_action"
            ? { computer: a as ComputerApproval }
            : {}),
        })),
      ].sort((x, y) => y.at.localeCompare(x.at)),
    );
  }, []);
  useEffect(() => {
    load().catch((e) => setErr(e.message));
    const t = setInterval(() => load().catch(() => {}), 15_000);
    return () => clearInterval(t);
  }, [load]);

  /** A bot's card throws its own error back to the card; connector calls show it at the top. */
  async function decideBot(it: Item, decision: "approve" | "reject", edits?: Record<string, string>) {
    await api(`/api/bots/approvals/${it.id}`, { method: "POST", json: { decision, edits } });
    const draft = it.bot ? draftOf(it.bot.tool, it.bot.effect, it.bot.args) : null;
    const word = draft
      ? decision === "approve"
        ? `Sent the ${draft.title.toLowerCase()}${edits ? " (your version)" : ""}`
        : `Discarded the ${draft.title.toLowerCase()}`
      : decision === "approve"
        ? `Approved ${it.what}`
        : `Said no to ${it.what}`;
    setDone((d) => [...d, word]);
    await load().catch(() => {});
  }

  async function decide(it: Item, decision: "approve" | "reject") {
    setErr("");
    setBusy(it.id);
    try {
      await api(`/api/gateway/approvals/${it.id}`, {
        method: "POST",
        json: { decision },
      });
      setDone((d) => [...d, `${decision === "approve" ? "Approved" : "Said no to"} ${it.what}`]);
    } catch (e) {
      setErr((e as Error).message);
    }
    setBusy(null);
    await load().catch(() => {});
  }

  return (
    <div className="approvals">
      <h1>Approvals</h1>
      <p className="note">
        Bots wait here before they send, change or delete anything. Approve or Send runs it once, exactly as shown; Edit
        a draft first to send your version.
      </p>
      {err && <p className="err">{err}</p>}
      {done.length > 0 && <p className="note">{done.at(-1)}.</p>}
      {items === null && <p className="note">Loading…</p>}
      {items?.length === 0 && <p className="note">Nothing waiting.</p>}
      {items?.map((it) => (
        <div key={`${it.kind}:${it.id}`} className="card approval-card">
          <div className="note">
            {it.whoBot && (
              <>
                <BotAvatarIcon bot={it.whoBot} size={20} />{" "}
              </>
            )}
            {it.who} · {fmtDate(it.at)}
            {it.expiresAt ? ` · expires ${fmtDate(it.expiresAt)}` : ""}
          </div>
          <h3 style={{ margin: "4px 0" }}>{it.what}</h3>
          {it.form ? (
            <FormCard
              f={it.form}
              onDone={(st) => {
                setDone((d) => [...d, st === "cancelled" ? "Said no to the form" : "Sent the form securely"]);
                load().catch(() => {});
              }}
            />
          ) : it.computer ? (
            <ComputerApprovalCard
              id={it.id}
              initial={it.computer}
              onDone={(st) => {
                setDone((d) => [...d, st === "rejected" ? `Said no to ${it.what}` : `Approved ${it.what}`]);
                load().catch(() => {});
              }}
            />
          ) : it.bot ? (
            <ApprovalCard a={it.bot} onDecide={(d, edits) => decideBot(it, d, edits)} />
          ) : (
            <>
              <pre className="approval-detail">{it.detail}</pre>
              <div className="row approval-actions">
                <button type="button" className="btn" disabled={busy === it.id} onClick={() => decide(it, "approve")}>
                  Approve
                </button>
                <button type="button" className="btn g" disabled={busy === it.id} onClick={() => decide(it, "reject")}>
                  Say no
                </button>
              </div>
            </>
          )}
        </div>
      ))}
      <Notifications />
    </div>
  );
}
