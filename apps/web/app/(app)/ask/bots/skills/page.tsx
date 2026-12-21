"use client";
import { useCallback, useEffect, useMemo, useState } from "react";
import { api, fmtDay, plural } from "@/lib/client";
import { askConfirm } from "@/lib/in-page-dialog";

interface FileRef {
  path: string;
  size: number;
}
interface Builtin {
  key: string;
  name: string;
  description: string;
  category: string;
  files: FileRef[];
}
interface Skill {
  id: string;
  scope: "workspace" | "personal" | "bot" | "pack" | "library";
  botId: string | null;
  name: string;
  description: string;
  status: string;
  origin: { kind: string; url?: string; ref?: string };
  scan: { scripts: string[]; warnings: string[] };
  files: FileRef[];
  canChange: boolean;
  updatedAt: string;
  body?: string;
}
/** A taught task or site playbook (Teach a task, packs, admins): kept by Agent computers, listed here too. */
interface Taught {
  id: string;
  botId: string | null;
  name: string;
  title: string;
  description: string;
  kind: string;
  domains: string[];
  status: string;
  source: string;
  updatedAt?: string;
}
interface BotRef {
  id: string;
  name: string;
}

type Tab = "all" | "builtin" | "workspace" | "personal" | "bot" | "pack" | "taught";
const TABS: { id: Tab; label: string }[] = [
  { id: "all", label: "All" },
  { id: "builtin", label: "Built-in" },
  { id: "workspace", label: "Workspace" },
  { id: "personal", label: "Yours" },
  { id: "bot", label: "Bots' own" },
  { id: "pack", label: "From packs and the library" },
  { id: "taught", label: "Taught and site playbooks" },
];
const SOURCE: Record<string, string> = {
  builtin: "Built-in",
  workspace: "Workspace",
  personal: "Yours",
  bot: "Bot's own",
  pack: "From a pack",
  library: "From the library",
  taught: "Taught task",
};
const ORIGIN: Record<string, string> = {
  manual: "written here",
  chat: "saved from a chat",
  upload: "uploaded",
  github: "imported from GitHub",
  claude_code: "imported from Claude Code",
  pack: "from a pack",
  library: "from the library",
  teach: "made with Teach a task",
  admin: "written by an admin",
};

const BLANK = { scope: "personal", botId: "", name: "", description: "", instructions: "" };

/**
 * Skills (S.skills): how the office wants tasks done, in the open Agent Skills format (a folder with SKILL.md).
 * Bots see the names and descriptions of their skills and read one in full when a request matches it. Each bot's
 * Knowledge (on its settings) switches skills on or off for it.
 */
export default function SkillsPage() {
  const [data, setData] = useState<{ builtin: Builtin[]; skills: Skill[]; canManage: boolean } | null>(null);
  const [bots, setBots] = useState<BotRef[]>([]);
  const [taught, setTaught] = useState<Taught[]>([]);
  const [tab, setTab] = useState<Tab>("all");
  const [q, setQ] = useState("");
  const [err, setErr] = useState("");
  const [note, setNote] = useState("");
  const [open, setOpen] = useState<{ key: string; body: string } | null>(null);
  const [form, setForm] = useState<(typeof BLANK & { id?: string }) | null>(null);
  const [imp, setImp] = useState<{ scope: string; botId: string; url: string; claude: boolean } | null>(null);

  const load = useCallback(async () => {
    setData(await api("/api/agent-skills"));
    setBots(((await api("/api/bots").catch(() => ({ bots: [] }))).bots ?? []) as BotRef[]);
    setTaught(((await api("/api/skills").catch(() => ({ skills: [] }))).skills ?? []) as Taught[]);
  }, []);
  useEffect(() => {
    load().catch((e) => setErr(e.message));
  }, [load]);

  async function act(fn: () => Promise<unknown>) {
    setErr("");
    setNote("");
    try {
      await fn();
    } catch (e) {
      setErr((e as Error).message);
    }
    await load().catch(() => {});
  }

  const rows = useMemo(() => {
    if (!data) return [];
    const all = [
      ...data.skills.map((s) => ({ ...s, key: s.id, source: s.scope as string, category: "" })),
      ...data.builtin.map((b) => ({
        ...b,
        id: b.key,
        scope: "builtin",
        source: "builtin",
        botId: null,
        status: "active",
        origin: { kind: "builtin" },
        scan: { scripts: b.files.filter((f) => /\.(mjs|js|cjs)$/.test(f.path)).map((f) => f.path), warnings: [] },
        canChange: false,
        updatedAt: "",
      })),
      ...taught.map((t) => ({
        id: t.id,
        key: `taught:${t.id}`,
        name: t.name,
        description: `${t.title}${t.description ? `: ${t.description}` : ""}${t.domains.length ? ` · ${t.domains.join(", ")}` : ""}`,
        scope: "taught",
        source: "taught",
        category: t.kind,
        botId: t.botId,
        status: t.status,
        origin: { kind: t.source },
        scan: {
          scripts: [] as string[],
          warnings: t.status === "broken" ? ["Its weekly check is failing: bots do not use it until it is fixed."] : [],
        },
        files: [] as FileRef[],
        canChange: false,
        updatedAt: t.updatedAt ?? "",
      })),
    ];
    const words = q.trim().toLowerCase();
    return all.filter(
      (s) =>
        (tab === "all" || s.source === tab || (tab === "pack" && s.source === "library")) &&
        (!words || `${s.name} ${s.description}`.toLowerCase().includes(words)),
    );
  }, [data, taught, tab, q]);

  if (!data) return <p className="note">{err || "Loading…"}</p>;
  const botName = (id: string | null) => bots.find((b) => b.id === id)?.name ?? "a bot";
  const scopes = data.canManage
    ? [
        ["personal", "Just me (my own skill)"],
        ["workspace", "The whole workspace"],
        ["bot", "One bot"],
      ]
    : [["personal", "Just me (my own skill)"]];

  async function show(key: string) {
    if (open?.key === key) return setOpen(null);
    if (key.startsWith("builtin:")) {
      const b = data!.builtin.find((x) => x.key === key)!;
      return setOpen({ key, body: `${b.description}\n\n(Built-in: switch it off per bot on the bot's Knowledge.)` });
    }
    if (key.startsWith("taught:")) {
      const r = await api(`/api/skills/${key.slice("taught:".length)}`);
      return setOpen({
        key,
        body: `${r.skillMd ?? ""}\n\n(Taught tasks and site playbooks are changed in Agent computers; switch one off per bot on the bot's Knowledge.)`,
      });
    }
    const r = await api(`/api/agent-skills/${key}`);
    setOpen({ key, body: r.skill.body });
  }

  async function save() {
    if (!form) return;
    await act(async () => {
      const body = {
        scope: form.scope,
        botId: form.botId || undefined,
        name: form.name,
        description: form.description,
        instructions: form.instructions,
      };
      if (form.id) await api(`/api/agent-skills/${form.id}`, { method: "PATCH", json: body });
      else await api("/api/agent-skills", { method: "POST", json: body });
      setForm(null);
      setNote(form.id ? "Saved." : "Skill added.");
    });
  }

  async function importFile(file: File) {
    if (!imp) return;
    await act(async () => {
      const fd = new FormData();
      fd.set("file", file);
      fd.set("scope", imp.scope);
      if (imp.botId) fd.set("botId", imp.botId);
      if (imp.claude) fd.set("from", "claude_code");
      const r = await fetch("/api/agent-skills/import", { method: "POST", body: fd }).then((x) => x.json());
      report(r);
    });
  }
  async function importUrl() {
    if (!imp) return;
    await act(async () => {
      const r = await fetch("/api/agent-skills/import", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ url: imp.url, scope: imp.scope, botId: imp.botId || undefined }),
      }).then((x) => x.json());
      report(r);
    });
  }
  function report(r: { imported?: Skill[]; refused?: { folder: string; reason: string }[]; error?: string }) {
    if (r.error) throw new Error(r.error);
    const ok = r.imported?.length ?? 0;
    const bad = r.refused ?? [];
    setNote(
      `${plural(ok, "skill")} imported.${bad.length ? ` Not imported: ${bad.map((b) => `${b.folder} (${b.reason})`).join("; ")}.` : ""}`,
    );
    if (ok) setImp(null);
  }

  return (
    <>
      <h2>Skills</h2>
      <p className="note">
        A skill is a written way of doing a task (a client email, meeting minutes, an invoice reminder), in the open
        Agent Skills format: a folder with a SKILL.md. Bots see each skill's name and description, and read the whole
        skill when a request matches. Skills never let a bot skip an approval or reach a tool it was not given. Scripts
        in a skill run only inside the bot's locked sandbox. Switch skills on or off per bot on the bot's Knowledge.
      </p>
      {err && <p className="err">{err}</p>}
      {note && <p className="ok">{note}</p>}

      <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
        <input
          aria-label="Search skills"
          placeholder="Search skills"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          style={{ flex: 1, minWidth: 200 }}
        />
        <button
          type="button"
          className="btn"
          onClick={() => {
            setForm({ ...BLANK });
            setImp(null);
          }}
        >
          New skill
        </button>
        <button
          type="button"
          className="btn g"
          onClick={() => {
            setImp({ scope: "personal", botId: "", url: "", claude: false });
            setForm(null);
          }}
        >
          Import
        </button>
      </div>

      {form && (
        <div className="card" style={{ marginTop: 14 }}>
          <h3>{form.id ? `Edit ${form.name}` : "New skill"}</h3>
          {!form.id && (
            <>
              <label htmlFor="sk-scope">For</label>
              <select id="sk-scope" value={form.scope} onChange={(e) => setForm({ ...form, scope: e.target.value })}>
                {scopes.map(([v, l]) => (
                  <option key={v} value={v}>
                    {l}
                  </option>
                ))}
              </select>
              {form.scope === "bot" && (
                <select
                  aria-label="Bot"
                  value={form.botId}
                  onChange={(e) => setForm({ ...form, botId: e.target.value })}
                >
                  <option value="">Choose a bot</option>
                  {bots.map((b) => (
                    <option key={b.id} value={b.id}>
                      {b.name}
                    </option>
                  ))}
                </select>
              )}
            </>
          )}
          <label htmlFor="sk-name">Name (lowercase words joined by hyphens)</label>
          <input
            id="sk-name"
            value={form.name}
            placeholder="supplier-statement-check"
            onChange={(e) => setForm({ ...form, name: e.target.value })}
          />
          <label htmlFor="sk-desc">What it does and when to use it</label>
          <input
            id="sk-desc"
            value={form.description}
            placeholder="Check a supplier statement against our invoices. Use when a statement arrives."
            onChange={(e) => setForm({ ...form, description: e.target.value })}
          />
          <label htmlFor="sk-steps">Steps (Markdown)</label>
          <textarea
            id="sk-steps"
            rows={12}
            value={form.instructions}
            placeholder={"## When to use\n...\n\n## Steps\n1. ...\n2. ...\n\n## Never\n..."}
            onChange={(e) => setForm({ ...form, instructions: e.target.value })}
          />
          <div className="row" style={{ gap: 8, marginTop: 8 }}>
            <button type="button" className="btn" onClick={save}>
              Save
            </button>
            <button type="button" className="btn g" onClick={() => setForm(null)}>
              Cancel
            </button>
          </div>
        </div>
      )}

      {imp && (
        <div className="card" style={{ marginTop: 14 }}>
          <h3>Import skills</h3>
          <p className="note">
            A .zip of one skill folder or many (for example your Claude Code <code>~/.claude/skills</code> folder,
            zipped), a single SKILL.md, or a public GitHub folder. Nothing is run when importing: programs are refused,
            scripts are listed and run only in a bot's sandbox.
          </p>
          <label htmlFor="imp-scope">For</label>
          <select id="imp-scope" value={imp.scope} onChange={(e) => setImp({ ...imp, scope: e.target.value })}>
            {scopes.map(([v, l]) => (
              <option key={v} value={v}>
                {l}
              </option>
            ))}
          </select>
          {imp.scope === "bot" && (
            <select aria-label="Bot" value={imp.botId} onChange={(e) => setImp({ ...imp, botId: e.target.value })}>
              <option value="">Choose a bot</option>
              {bots.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.name}
                </option>
              ))}
            </select>
          )}
          <label htmlFor="imp-file">Upload a .zip or SKILL.md</label>
          <input
            id="imp-file"
            type="file"
            accept=".zip,.md,application/zip"
            onChange={(e) => e.target.files?.[0] && importFile(e.target.files[0])}
          />
          <label className="row" style={{ gap: 6 }}>
            <input
              type="checkbox"
              checked={imp.claude}
              onChange={(e) => setImp({ ...imp, claude: e.target.checked })}
            />
            This zip is a Claude Code skills folder
          </label>
          <label htmlFor="imp-url">Or a public GitHub folder</label>
          <div className="row" style={{ gap: 8 }}>
            <input
              id="imp-url"
              style={{ flex: 1 }}
              value={imp.url}
              placeholder="https://github.com/owner/repo/tree/main/skills/name"
              onChange={(e) => setImp({ ...imp, url: e.target.value })}
            />
            <button type="button" className="btn" disabled={!imp.url.trim()} onClick={importUrl}>
              Import
            </button>
          </div>
          <p>
            <button type="button" className="btn g" onClick={() => setImp(null)}>
              Close
            </button>
          </p>
        </div>
      )}

      <nav className="subnav" aria-label="Skill sources" style={{ marginTop: 14 }}>
        {TABS.map((t) => (
          <a
            key={t.id}
            href={`#${t.id}`}
            aria-current={tab === t.id ? "page" : undefined}
            onClick={(e) => {
              e.preventDefault();
              setTab(t.id);
            }}
          >
            {t.label}
          </a>
        ))}
      </nav>

      <table>
        <thead>
          <tr>
            <th>Skill</th>
            <th>From</th>
            <th>Notes</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {!rows.length && (
            <tr>
              <td colSpan={4} className="note">
                {tab === "personal"
                  ? "No skills of your own yet. Write one, import one, or ask a bot to save what you just did as a skill."
                  : "Nothing here."}
              </td>
            </tr>
          )}
          {rows.map((s) => (
            <tr key={s.key}>
              <td>
                <b>{s.name}</b>
                {s.status === "draft" && <span className="pill am"> draft</span>}
                <div className="note">{s.description}</div>
                {open?.key === s.key && (
                  <pre style={{ whiteSpace: "pre-wrap", maxHeight: 360, overflow: "auto" }}>{open.body}</pre>
                )}
              </td>
              <td className="note">
                {s.source === "taught" && s.category === "playbook" ? "Site playbook" : (SOURCE[s.source] ?? s.source)}
                {(s.source === "bot" || (s.source === "taught" && s.botId)) && <div>{botName(s.botId)}</div>}
                {s.source === "taught" && !s.botId && <div>every bot</div>}
                {s.origin.kind !== "builtin" && <div>{ORIGIN[s.origin.kind] ?? s.origin.kind}</div>}
                {s.updatedAt && <div>{fmtDay(s.updatedAt)}</div>}
              </td>
              <td className="note">
                {s.files.length > 0 && <div>{plural(s.files.length, "file")}</div>}
                {s.scan.scripts.length > 0 && <div>{plural(s.scan.scripts.length, "script")} (sandbox only)</div>}
                {s.scan.warnings
                  .filter((w) => !/locked sandbox/.test(w))
                  .map((w) => (
                    <div key={w} className="am">
                      {w}
                    </div>
                  ))}
              </td>
              <td>
                <span className="row" style={{ gap: 6 }}>
                  <button type="button" className="btn g" onClick={() => act(() => show(s.key))}>
                    {open?.key === s.key ? "Hide" : "Read"}
                  </button>
                  {s.canChange && (
                    <>
                      <button
                        type="button"
                        className="btn g"
                        onClick={() =>
                          act(async () => {
                            const r = await api(`/api/agent-skills/${s.key}`);
                            const m = /^---\n[\s\S]*?\n---\n?([\s\S]*)$/.exec(r.skill.body);
                            setForm({
                              id: s.key,
                              scope: s.scope,
                              botId: s.botId ?? "",
                              name: s.name,
                              description: s.description,
                              instructions: (m?.[1] ?? r.skill.body).trim(),
                            });
                          })
                        }
                      >
                        Edit
                      </button>
                      <button
                        type="button"
                        className="btn g"
                        onClick={async () => {
                          if (
                            await askConfirm({
                              message: `Delete the skill ${s.name}?`,
                              confirmLabel: "Delete",
                              danger: true,
                            })
                          )
                            act(() => api(`/api/agent-skills/${s.key}`, { method: "DELETE" }));
                        }}
                      >
                        Delete
                      </button>
                    </>
                  )}
                </span>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </>
  );
}
