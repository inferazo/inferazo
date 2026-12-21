"use client";
import Link from "next/link";
import { useCallback, useEffect, useMemo, useState } from "react";
import { APP_CATEGORIES } from "@/lib/apps-catalog";
import { api } from "@/lib/client";
import { STATUS } from "./shared";

interface Card {
  id: string;
  name: string;
  category: string;
  summary: string;
  connectHref?: string;
  how: "ours" | "oss" | "planned" | "chat";
  licence: string;
  repo?: string;
  external: boolean;
  note?: string;
  dataLabel: string;
  /** False when no connector kind of this app runs in this mode (on Inferazo Cloud: apps run with the office's keys). */
  available: boolean;
  offReason: string | null;
}
interface Account {
  id: string;
  handle: string;
  name: string;
  kind: string;
  cardId: string;
  status: string;
  lastError: string | null;
  approvalMode: string | null;
  bots: { id: string; name: string; access: string }[];
}
interface Data {
  mode: "saas" | "onprem";
  workspaceMode: string;
  modes: { id: string; name: string; says: string; available: boolean }[];
  cards: Card[];
  accounts: Account[];
  bots: { id: string; name: string }[];
}
interface SkillHit {
  name: string;
  description: string;
}

const HOW: Record<Card["how"], string> = {
  ours: "Inferazo connector",
  oss: "Open-source MCP server",
  planned: "Not connectable yet",
  chat: "Built in",
};
const MODE_NAMES: Record<string, string> = { ask: "Ask every time", auto: "Auto-review", never: "Never ask" };

/** One connected account: its bots (none / read / read and write each) and the app's approval setting. */
function AccountRow({ a, data, run }: { a: Account; data: Data; run: (fn: () => Promise<unknown>) => void }) {
  const [cls, word] = STATUS[a.status] ?? ["", a.status];
  const accessOf = (botId: string) => a.bots.find((b) => b.id === botId)?.access ?? "none";
  return (
    <div style={{ borderTop: "1px solid var(--ln)", padding: "8px 0" }}>
      <div className="row" style={{ justifyContent: "space-between", gap: 8 }}>
        <span>
          <Link href={`/connectors/${a.id}`}>{a.name}</Link> <span className={`pill ${cls}`}>{word}</span>
          {a.lastError && <span className="note"> {a.lastError}</span>}
        </span>
        <label className="note" style={{ display: "flex", gap: 6, alignItems: "center" }}>
          Approvals
          <select
            aria-label={`Approvals for ${a.name}`}
            value={a.approvalMode ?? ""}
            onChange={(e) =>
              run(() => api(`/api/apps/${a.id}`, { method: "PATCH", json: { approvalMode: e.target.value || null } }))
            }
          >
            <option value="">
              Each bot's setting (workspace: {MODE_NAMES[data.workspaceMode] ?? data.workspaceMode})
            </option>
            {data.modes.map((m) => (
              <option key={m.id} value={m.id} disabled={!m.available} title={m.says}>
                {MODE_NAMES[m.id] ?? m.name}
                {m.available ? "" : " (on your own server)"}
              </option>
            ))}
          </select>
        </label>
      </div>
      {data.bots.length === 0 ? (
        <p className="note">No bots yet.</p>
      ) : (
        <div className="row" style={{ flexWrap: "wrap", gap: 10, marginTop: 6 }}>
          <span className="note">Bots that may use it:</span>
          {data.bots.map((b) => (
            <label key={b.id} className="note" style={{ display: "flex", gap: 4, alignItems: "center" }}>
              {b.name}
              <select
                aria-label={`${b.name} on ${a.name}`}
                value={accessOf(b.id)}
                onChange={(e) =>
                  run(() =>
                    api(`/api/apps/${a.id}/bots`, { method: "PUT", json: { botId: b.id, access: e.target.value } }),
                  )
                }
              >
                <option value="none">no</option>
                <option value="read">read</option>
                <option value="read_write">read and act</option>
              </select>
            </label>
          ))}
        </div>
      )}
    </div>
  );
}

/**
 * The Apps catalog at the top of Connectors: search across apps and skills, categories, the apps already connected
 * (several accounts each, which bots may use each one, the app's approval setting) and every app that can be
 * connected, with how it connects, its licence and where its data goes.
 */
export function AppsCatalog() {
  const [data, setData] = useState<Data | null>(null);
  const [skills, setSkills] = useState<SkillHit[]>([]);
  const [q, setQ] = useState("");
  const [cat, setCat] = useState<string>("");
  const [err, setErr] = useState("");

  const load = useCallback(async () => {
    setData(await api("/api/apps"));
    const s = await api("/api/agent-skills").catch(() => ({ builtin: [], skills: [] }));
    setSkills([...(s.builtin ?? []), ...(s.skills ?? [])]);
  }, []);
  useEffect(() => {
    load().catch((e) => setErr(e.message));
  }, [load]);
  const run = (fn: () => Promise<unknown>) => {
    setErr("");
    fn()
      .catch((e) => setErr((e as Error).message))
      .then(() => load().catch(() => {}));
  };

  const w = q.trim().toLowerCase();
  const cards = useMemo(
    () =>
      (data?.cards ?? []).filter(
        (c) => (!cat || c.category === cat) && (!w || `${c.name} ${c.category} ${c.summary}`.toLowerCase().includes(w)),
      ),
    [data, cat, w],
  );
  const skillHits = useMemo(
    () => (w ? skills.filter((s) => `${s.name} ${s.description}`.toLowerCase().includes(w)).slice(0, 8) : []),
    [skills, w],
  );
  if (!data) return <p className="note">{err || "Loading…"}</p>;
  const byCard = (id: string) => data.accounts.filter((a) => a.cardId === id);
  const connectedIds = [...new Set(data.accounts.map((a) => a.cardId))];
  const cardName = (id: string) =>
    data.cards.find((c) => c.id === id)?.name ?? (id === "custom" ? "Your own MCP servers" : "Other");

  return (
    <>
      <h1>Apps</h1>
      <p className="note">
        Apps this {data.mode === "saas" ? "workspace" : "server"} can reach, with the office's own keys, through
        Inferazo's MCP gateway (no connector company in between). Only our own connectors and open-source MCP servers
        with an OSI licence. Every call is in the <Link href="/activity?action=connector.">Activity log</Link>.
      </p>
      {err && <p className="err">{err}</p>}
      <input
        aria-label="Search apps and skills"
        placeholder="Search apps and skills"
        value={q}
        onChange={(e) => setQ(e.target.value)}
        style={{ width: "100%", margin: "6px 0" }}
      />
      <div className="row" style={{ flexWrap: "wrap", gap: 6, margin: "6px 0 12px" }}>
        <button type="button" className={`btn small ${cat ? "g" : ""}`} onClick={() => setCat("")}>
          All
        </button>
        {APP_CATEGORIES.map((c) => (
          <button key={c} type="button" className={`btn small ${cat === c ? "" : "g"}`} onClick={() => setCat(c)}>
            {c}
          </button>
        ))}
      </div>

      {connectedIds.length > 0 && !w && !cat && (
        <div className="card">
          <h3>Connected</h3>
          {connectedIds.map((id) => {
            const card = data.cards.find((c) => c.id === id);
            return (
              <div key={id} style={{ marginBottom: 10 }}>
                <div className="row" style={{ justifyContent: "space-between" }}>
                  <b>{cardName(id)}</b>
                  {card?.connectHref && card.how !== "planned" && card.available && (
                    <Link className="btn g small" href={card.connectHref}>
                      Add another account
                    </Link>
                  )}
                </div>
                {byCard(id).map((a) => (
                  <AccountRow key={a.id} a={a} data={data} run={run} />
                ))}
              </div>
            );
          })}
          <p className="note">
            "Read and act" lets a bot use the app's write tools too; what waits for a person follows the app's Approvals
            setting, then the bot's, then the workspace's (<Link href="/settings/permissions">Permissions</Link>).
            Safety checks and Ask-first rules always win.
          </p>
        </div>
      )}

      {skillHits.length > 0 && (
        <div className="card">
          <h3>Skills</h3>
          {skillHits.map((s) => (
            <div key={s.name} className="note">
              <b>{s.name}</b>: {s.description}
            </div>
          ))}
          <Link href="/ask/bots/skills">All skills</Link>
        </div>
      )}

      <div
        className="grid"
        style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(260px, 1fr))", gap: 10 }}
      >
        {cards.map((c) => (
          <div key={c.id} className="card" style={{ margin: 0 }}>
            <b>{c.name}</b>
            <div className="note">
              {c.category} · {HOW[c.how]} · {c.licence}
              {c.repo ? ` · ${c.repo}` : ""}
            </div>
            <p style={{ margin: "6px 0" }}>{c.summary}</p>
            {c.note && <p className="note">{c.note}</p>}
            <p className={data.mode === "saas" && c.how !== "planned" ? "note am" : "note"}>{c.dataLabel}</p>
            {byCard(c.id).length > 0 && <span className="pill ok">{byCard(c.id).length} connected</span>}{" "}
            {c.how !== "planned" && !c.available ? (
              <span className="pill am" title={c.offReason ?? undefined}>
                On your own server
              </span>
            ) : c.connectHref && c.how !== "planned" ? (
              <Link className="btn small" href={c.connectHref}>
                {c.how === "chat" ? "Open" : byCard(c.id).length ? "Add account" : "Connect"}
              </Link>
            ) : (
              <span className="pill">planned</span>
            )}
          </div>
        ))}
        {(!cat || cat === "Developer") && (
          <div className="card" style={{ margin: 0 }}>
            <b>Add your own MCP server</b>
            <div className="note">Any category · added by hand</div>
            <p style={{ margin: "6px 0" }}>
              A remote MCP server (Streamable HTTP or SSE) or, on your own server, a command run in the MCP sandbox.
              Write tools need approval by default.
            </p>
            <Link className="btn small" href="/connectors/new/mcp">
              Add MCP server
            </Link>
          </div>
        )}
      </div>
      <p className="note" style={{ marginTop: 8 }}>
        <Link href="/settings#connectors">Connector settings</Link>
      </p>
    </>
  );
}
