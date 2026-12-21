"use client";
import "./teach.css";
import { useCallback, useEffect, useState } from "react";
import { api, fmtDate } from "@/lib/client";
import { askConfirm } from "@/lib/in-page-dialog";
import { TeachModal } from "./teach-modal";

export interface SkillView {
  id: string;
  botId: string | null;
  botName: string | null;
  name: string;
  title: string;
  description: string;
  kind: "skill" | "playbook";
  domains: string[];
  allowed: "read_only" | "approve_sends";
  status: "draft" | "verified" | "broken";
  source: string;
  packId: string | null;
  hasCheck: boolean;
  inputs: { name: string; description: string; example?: string }[];
  lastVerifiedAt: string | null;
  lastCheckAt: string | null;
  lastCheck: { ok: boolean; reason?: string; failedAt?: number } | null;
}

const NEW_PLAYBOOK = `---
name: my-intranet-leave-balance
description: "Read a person's leave balance on our intranet. Use when someone asks how many leave days they have."
metadata:
  inferazo-kind: playbook
  inferazo-domains: ["intranet.example.org"]
  inferazo-start-url: "https://intranet.example.org/leave/"
  inferazo-inputs: []
  inferazo-allowed: read_only
  inferazo-check: [{"open":"https://intranet.example.org/leave/"},{"expect":"Leave balance"}]
---
# Leave balance on the intranet

## Where to start
Open https://intranet.example.org/leave/.

## Steps
1. Read the "Leave balance" line.

## What to check
- The page shows the person's name and a number of days.

## What not to do
- Do not apply for leave or change anything.

## Stop and ask a person when
- the site asks for a sign-in you do not have, a 2-step code or a captcha
- the page does not look like these steps expect
`;

export function StatusBadge({ s }: { s: SkillView }) {
  if (s.status === "verified")
    return (
      <span className="tm-badge verified">
        Verified {s.lastVerifiedAt ? fmtDate(s.lastVerifiedAt).split(",")[0] : ""}
      </span>
    );
  if (s.status === "broken") return <span className="tm-badge broken">Broken: the site changed</span>;
  return <span className="tm-badge draft">Draft — not yet verified</span>;
}

/**
 * Skills and site playbooks: a bot's (botId) or the workspace's. Run has the bot follow one on its computer; admins
 * teach new ones, write their own playbooks (for internal systems), edit, check now and remove them.
 */
export function SkillsList({
  botId,
  botName,
  bots,
  onRun,
}: {
  botId?: string;
  botName?: string;
  bots?: { id: string; name: string }[];
  onRun?: (sessionId: string) => void;
}) {
  const [list, setList] = useState<SkillView[]>([]);
  const [admin, setAdmin] = useState(false);
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState("");
  const [open, setOpen] = useState<string | null>(null);
  const [inputs, setInputs] = useState<Record<string, string>>({});
  const [edit, setEdit] = useState<{ id: string | null; md: string } | null>(null);
  const [teach, setTeach] = useState<{ id: string; name: string } | null>(null);
  const [teachBot, setTeachBot] = useState("");
  const [msg, setMsg] = useState("");

  const load = useCallback(async () => {
    const r = await api<{ admin: boolean; skills: SkillView[] }>(`/api/skills${botId ? `?botId=${botId}` : ""}`);
    setList(r.skills);
    setAdmin(r.admin);
  }, [botId]);

  useEffect(() => {
    load().catch((e) => setErr((e as Error).message));
  }, [load]);

  async function act(key: string, fn: () => Promise<unknown>) {
    setErr("");
    setMsg("");
    setBusy(key);
    try {
      await fn();
      await load();
    } catch (e) {
      setErr((e as Error).message);
    }
    setBusy("");
  }

  const teachable = botId ? [{ id: botId, name: botName ?? "this bot" }] : (bots ?? []);

  return (
    <div>
      {err && <p className="err">{err}</p>}
      {msg && <p className="ok">{msg}</p>}
      {admin && (
        <div className="sk-row" style={{ marginBottom: 10 }}>
          {!botId && teachable.length > 0 && (
            <select aria-label="Bot to teach" value={teachBot} onChange={(e) => setTeachBot(e.target.value)}>
              <option value="">Choose a bot…</option>
              {teachable.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.name}
                </option>
              ))}
            </select>
          )}
          <button
            type="button"
            className="btn"
            disabled={!botId && !teachBot}
            onClick={() => {
              const b = teachable.find((x) => x.id === (botId ?? teachBot));
              if (b) setTeach(b);
            }}
          >
            Teach a task
          </button>
          <button type="button" className="btn g" onClick={() => setEdit({ id: null, md: NEW_PLAYBOOK })}>
            Write a playbook
          </button>
        </div>
      )}
      {list.length === 0 && (
        <p className="note">No skills yet. Teach one: do the task once on the computer while it records.</p>
      )}
      <ul className="sk-list">
        {list.map((s) => (
          <li key={s.id} className="sk-item">
            <div className="sk-row" style={{ justifyContent: "space-between" }}>
              <div className="sk-row">
                <h4>{s.title}</h4>
                <StatusBadge s={s} />
                <span className="note">
                  {s.kind === "playbook" ? `Playbook · ${s.domains.join(", ")}` : "Skill"} ·{" "}
                  {s.allowed === "read_only" ? "reads only" : "sends after approval"} · {s.botName ?? "every bot"}
                  {s.source === "pack" ? " · from a pack" : s.source === "teach" ? " · taught" : ""}
                </span>
              </div>
              <div className="sk-row">
                {admin && (
                  <button
                    type="button"
                    className="btn g"
                    onClick={() => {
                      setOpen(open === s.id ? null : s.id);
                      setInputs(Object.fromEntries(s.inputs.map((i) => [i.name, i.example ?? ""])));
                    }}
                  >
                    Run
                  </button>
                )}
                {admin && s.kind === "playbook" && s.hasCheck && (
                  <button
                    type="button"
                    className="btn g"
                    disabled={busy !== ""}
                    onClick={() =>
                      act(`check-${s.id}`, async () => {
                        const r = await api<{ ok: boolean; reason?: string }>(`/api/skills/${s.id}/check`, {
                          method: "POST",
                        });
                        setMsg(
                          r.ok
                            ? `"${s.title}" checked: the site still works this way.`
                            : `"${s.title}" check failed: ${r.reason}`,
                        );
                      })
                    }
                  >
                    {busy === `check-${s.id}` ? "Checking…" : "Check now"}
                  </button>
                )}
                {admin && (
                  <button
                    type="button"
                    className="btn g"
                    onClick={() =>
                      act(`edit-${s.id}`, async () => {
                        const r = await api<{ skillMd: string }>(`/api/skills/${s.id}`);
                        setEdit({ id: s.id, md: r.skillMd });
                      })
                    }
                  >
                    Edit
                  </button>
                )}
                {admin && (
                  <button
                    type="button"
                    className="btn g"
                    onClick={async () => {
                      if (await askConfirm({ message: `Remove "${s.title}"?`, confirmLabel: "Remove", danger: true }))
                        act(`del-${s.id}`, () => api(`/api/skills/${s.id}`, { method: "DELETE" }));
                    }}
                  >
                    Remove
                  </button>
                )}
              </div>
            </div>
            <p className="note" style={{ margin: "4px 0 0" }}>
              {s.description}
              {s.lastCheck && !s.lastCheck.ok && s.lastCheck.reason
                ? ` Last check failed${s.lastCheck.failedAt ? ` at step ${s.lastCheck.failedAt}` : ""}: ${s.lastCheck.reason}.`
                : ""}
            </p>
            {open === s.id && (
              <form
                className="sk-run"
                onSubmit={(e) => {
                  e.preventDefault();
                  act(`run-${s.id}`, async () => {
                    const r = await api<{ id: string }>(`/api/skills/${s.id}/run`, {
                      method: "POST",
                      json: { inputs, botId: s.botId ?? botId ?? teachBot ?? undefined },
                    });
                    setOpen(null);
                    setMsg("Started: watch it on the computer.");
                    onRun?.(r.id);
                  });
                }}
              >
                {s.inputs.map((i) => (
                  <input
                    key={i.name}
                    aria-label={i.description || i.name}
                    placeholder={i.description || i.name}
                    value={inputs[i.name] ?? ""}
                    onChange={(e) => setInputs({ ...inputs, [i.name]: e.target.value })}
                  />
                ))}
                <button type="submit" className="btn" disabled={busy !== ""}>
                  {busy === `run-${s.id}` ? "Starting…" : `Run${s.botName ? ` as ${s.botName}` : ""}`}
                </button>
              </form>
            )}
          </li>
        ))}
      </ul>

      {edit && (
        <div className="tm-bg">
          <button type="button" className="tm-scrim" aria-label="Close" tabIndex={-1} onClick={() => setEdit(null)} />
          <div className="tm" role="dialog" aria-modal="true" aria-label={edit.id ? "Edit skill" : "Write a playbook"}>
            <div className="tm-head">
              <div>
                <h3 style={{ margin: 0 }}>{edit.id ? "Edit skill" : "Write a playbook"}</h3>
                <span className="note">
                  SKILL.md: name, description, and under metadata the sites, start address, inputs, allowed actions
                  (read_only or approve_sends) and a read-only check (open, expect, expect_element, type, select, click,
                  wait). Changing the steps of a verified playbook makes it a draft until its check passes.
                </span>
              </div>
              <button type="button" className="icon-btn" aria-label="Close" onClick={() => setEdit(null)}>
                ✕
              </button>
            </div>
            <textarea
              className="tm-md"
              spellCheck={false}
              value={edit.md}
              onChange={(e) => setEdit({ ...edit, md: e.target.value })}
            />
            <div className="sk-row" style={{ marginTop: 8 }}>
              <button
                type="button"
                className="btn"
                disabled={busy !== ""}
                onClick={() =>
                  act("save", async () => {
                    if (edit.id) await api(`/api/skills/${edit.id}`, { method: "PUT", json: { skillMd: edit.md } });
                    else
                      await api("/api/skills", {
                        method: "POST",
                        json: { skillMd: edit.md, botId: botId ?? undefined },
                      });
                    setEdit(null);
                  })
                }
              >
                {busy === "save" ? "Saving…" : "Save"}
              </button>
              {err && <span className="err">{err}</span>}
            </div>
          </div>
        </div>
      )}
      {teach && (
        <TeachModal
          botId={teach.id}
          botName={teach.name}
          onClose={() => {
            setTeach(null);
            load().catch(() => {});
          }}
        />
      )}
    </div>
  );
}
