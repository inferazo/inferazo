"use client";
import Link from "next/link";
import { useCallback, useEffect, useMemo, useState } from "react";
import { api, fmtDay, plural } from "@/lib/client";
import { askConfirm } from "@/lib/in-page-dialog";

interface Item {
  key: string;
  id?: string;
  kind: "bot" | "skill" | "routine";
  name: string;
  description: string;
  category: string;
  source: "inferazo" | "workspace" | "community";
  verified: boolean;
  status?: string;
  originUrl?: string | null;
  installs: string[];
}
interface Install {
  id: string;
  itemKey: string;
  kind: string;
  name: string;
  added: { bots: string[]; skills: string[]; routines: string[] };
  installedAt: string;
}
interface Data {
  canManage: boolean;
  catalog: { version: string; signature: string };
  inferazo: Item[];
  shared: Item[];
  installs: Install[];
  packs: { id: string; name: string; kind: string; description: string; unavailable: string | null }[];
  playbooks: unknown[];
}
interface Preview {
  name: string;
  description: string;
  verified: boolean;
  source: string;
  bot?: {
    instructions: string;
    approvalEffects: string[];
    builtinSkills: string[];
    skills: { name: string; description: string }[];
    routines: { name: string; when: string }[];
    needs: { id: string; label: string; connected: string[] }[];
  };
  skill?: { name: string; description: string; body: string; nameTaken: boolean };
}

type Tab = "bots" | "skills" | "routines" | "packs" | "playbooks" | "apps";
const TABS: [Tab, string][] = [
  ["bots", "Bots"],
  ["skills", "Skills"],
  ["routines", "Routines"],
  ["packs", "Packs"],
  ["playbooks", "Site playbooks"],
  ["apps", "Apps"],
];

function Badge({ i }: { i: Pick<Item, "source" | "verified" | "status"> }) {
  if (i.status === "pending") return <span className="pill am">waiting for approval</span>;
  if (i.status === "rejected") return <span className="pill rd">rejected</span>;
  if (i.source === "inferazo")
    return i.verified ? (
      <span className="pill ok">Inferazo · verified</span>
    ) : (
      <span className="pill rd">failed signature check</span>
    );
  if (i.source === "community") return <span className="pill am">community · unverified</span>;
  return <span className="pill">your workspace</span>;
}

function PreviewBox({ p }: { p: Preview }) {
  return (
    <div className="card" style={{ marginTop: 8 }}>
      <p>
        <Badge i={{ source: p.source as Item["source"], verified: p.verified }} />
      </p>
      {p.bot && (
        <>
          <p className="note">
            Installing adds a new bot (it can read the workspace's documents; no apps until you allow them):
          </p>
          <b>Instructions</b>
          <pre style={{ whiteSpace: "pre-wrap" }}>{p.bot.instructions}</pre>
          <p>
            <b>Waits for a person before:</b> {p.bot.approvalEffects.join(", ")}
          </p>
          {p.bot.builtinSkills.length > 0 && (
            <p>
              <b>Built-in skills it uses:</b> {p.bot.builtinSkills.join(", ")}
            </p>
          )}
          {p.bot.skills.length > 0 && (
            <p>
              <b>Its own skills:</b> {p.bot.skills.map((s) => s.name).join(", ")}
            </p>
          )}
          {p.bot.routines.length > 0 && (
            <>
              <b>Routines (added paused)</b>
              <ul>
                {p.bot.routines.map((r) => (
                  <li key={r.name}>
                    {r.name}: {r.when}
                  </li>
                ))}
              </ul>
            </>
          )}
          {p.bot.needs.length > 0 && (
            <>
              <b>Apps it works with</b>
              <ul>
                {p.bot.needs.map((n) => (
                  <li key={n.id}>
                    {n.label}:{" "}
                    {n.connected.length ? (
                      <>
                        connected ({n.connected.join(", ")}): allow it for this bot on{" "}
                        <Link href="/connectors">Apps</Link>
                      </>
                    ) : (
                      <span className="am">
                        not connected yet (<Link href="/connectors">connect one</Link>)
                      </span>
                    )}
                  </li>
                ))}
              </ul>
            </>
          )}
        </>
      )}
      {p.skill && (
        <>
          <p className="note">
            Installing adds a workspace skill every bot may use (switch it off per bot on its Knowledge).
          </p>
          {p.skill.nameTaken && <p className="am">A workspace skill named {p.skill.name} already exists.</p>}
          <pre style={{ whiteSpace: "pre-wrap", maxHeight: 300, overflow: "auto" }}>{p.skill.body}</pre>
        </>
      )}
    </div>
  );
}

/**
 * The Library (S.library, admins): ready-made bots and skills from Inferazo (signed), templates people shared from
 * this workspace (an admin approves them first), community items imported by address (unverified), routine
 * templates, packs and apps. Installing copies an item into the workspace after a preview of what it adds.
 */
export default function LibraryPage() {
  const [data, setData] = useState<Data | null>(null);
  const [tab, setTab] = useState<Tab>("bots");
  const [q, setQ] = useState("");
  const [err, setErr] = useState("");
  const [note, setNote] = useState("");
  const [pv, setPv] = useState<{ key: string; p: Preview } | null>(null);
  const [routineTpl, setRoutineTpl] = useState<{ id: string; title: string; summary: string; category: string }[]>([]);
  const [playbooks, setPlaybooks] = useState<
    {
      id: string;
      title: string;
      description: string;
      kind: string;
      domains: string[];
      status: string;
      source: string;
    }[]
  >([]);
  const [url, setUrl] = useState("");
  const [filePv, setFilePv] = useState<{ file: File; p: Preview; from: string } | null>(null);

  const load = useCallback(async () => {
    setData(await api("/api/marketplace"));
    const r = await api("/api/bots/routines/templates").catch(() => ({ templates: [] }));
    setRoutineTpl(r.templates ?? []);
    const sk = await api("/api/skills").catch(() => ({ skills: [] }));
    setPlaybooks(sk.skills ?? []);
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

  const items = useMemo(() => {
    if (!data) return [];
    const kind = tab === "bots" ? "bot" : tab === "skills" ? "skill" : null;
    const w = q.trim().toLowerCase();
    return [...data.inferazo, ...data.shared].filter(
      (i) => i.kind === kind && (!w || `${i.name} ${i.description} ${i.category}`.toLowerCase().includes(w)),
    );
  }, [data, tab, q]);

  if (!data) return <p className="note">{err || "Loading…"}</p>;
  const pending = data.shared.filter((i) => i.status === "pending");

  async function preview(key: string) {
    if (pv?.key === key) return setPv(null);
    const r = await api(`/api/marketplace/preview?key=${encodeURIComponent(key)}`);
    setPv({ key, p: r.preview });
  }
  async function install(key: string) {
    const r = await api("/api/marketplace/install", { method: "POST", json: { key } });
    setPv(null);
    setNote(r.botId ? "Installed. The new bot's routines are paused until you switch them on." : "Installed.");
  }
  async function previewFile(file: File) {
    const fd = new FormData();
    fd.set("file", file);
    fd.set("preview", "1");
    const r = await fetch("/api/marketplace/import", { method: "POST", body: fd }).then((x) => x.json());
    if (r.error) throw new Error(r.error);
    setFilePv({ file, p: r.preview, from: r.from });
  }
  async function installFile() {
    if (!filePv) return;
    const fd = new FormData();
    fd.set("file", filePv.file);
    const r = await fetch("/api/marketplace/import", { method: "POST", body: fd }).then((x) => x.json());
    if (r.error) throw new Error(r.error);
    setFilePv(null);
    setNote(`Imported ${r.name}. Its routines are paused until you switch them on.`);
  }

  return (
    <>
      <h1>Library</h1>
      <p className="note">
        Ready-made bots, skills and routines. Inferazo's own items are signed; templates shared in this workspace appear
        once an admin approves them; community items are unverified. Installing copies an item into the workspace:
        nothing is connected and no routine runs until you switch it on.{" "}
        {data.catalog.signature !== "good" && (
          <span className="rd">The catalog's signature check failed: {data.catalog.signature}.</span>
        )}
      </p>
      {err && <p className="err">{err}</p>}
      {note && <p className="ok">{note}</p>}

      {data.canManage && pending.length > 0 && (
        <div className="card" style={{ borderColor: "var(--am)" }}>
          <h3>Waiting for approval</h3>
          {pending.map((i) => (
            <div key={i.key} className="row" style={{ gap: 8, justifyContent: "space-between", padding: "4px 0" }}>
              <span>
                <b>{i.name}</b> <span className="note">{i.description}</span>
              </span>
              <span className="row" style={{ gap: 6 }}>
                <button type="button" className="btn g" onClick={() => act(() => preview(i.key))}>
                  Preview
                </button>
                <button
                  type="button"
                  className="btn"
                  onClick={() =>
                    act(() =>
                      api(`/api/marketplace/items/${i.id}/review`, { method: "POST", json: { decision: "approve" } }),
                    )
                  }
                >
                  Approve
                </button>
                <button
                  type="button"
                  className="btn g"
                  onClick={() =>
                    act(() =>
                      api(`/api/marketplace/items/${i.id}/review`, { method: "POST", json: { decision: "reject" } }),
                    )
                  }
                >
                  Reject
                </button>
              </span>
            </div>
          ))}
        </div>
      )}

      <nav className="subnav" aria-label="Library sections" style={{ marginTop: 14 }}>
        {TABS.map(([id, label]) => (
          <a
            key={id}
            href={`#${id}`}
            aria-current={tab === id ? "page" : undefined}
            onClick={(e) => {
              e.preventDefault();
              setTab(id);
              setPv(null);
            }}
          >
            {label}
          </a>
        ))}
      </nav>

      {(tab === "bots" || tab === "skills") && (
        <>
          <input
            aria-label="Search the Library"
            placeholder={`Search ${tab}`}
            value={q}
            onChange={(e) => setQ(e.target.value)}
            style={{ width: "100%", margin: "8px 0" }}
          />
          <table>
            <tbody>
              {!items.length && (
                <tr>
                  <td className="note">Nothing here.</td>
                </tr>
              )}
              {items.map((i) => (
                <tr key={i.key}>
                  <td>
                    <b>{i.name}</b> <Badge i={i} />
                    <div className="note">
                      {i.category} · {i.description}
                    </div>
                    {i.originUrl && <div className="note">From {i.originUrl}</div>}
                    {pv?.key === i.key && <PreviewBox p={pv.p} />}
                  </td>
                  <td style={{ whiteSpace: "nowrap" }}>
                    <button type="button" className="btn g" onClick={() => act(() => preview(i.key))}>
                      {pv?.key === i.key ? "Hide" : "Preview"}
                    </button>{" "}
                    {data.canManage && i.status !== "pending" && i.status !== "rejected" && (
                      <button
                        type="button"
                        className="btn"
                        disabled={i.source === "inferazo" && !i.verified}
                        onClick={() => act(() => install(i.key))}
                      >
                        {i.installs.length ? "Install again" : "Install"}
                      </button>
                    )}{" "}
                    {data.canManage && i.source !== "inferazo" && (
                      <button
                        type="button"
                        className="btn g"
                        onClick={async () => {
                          if (
                            await askConfirm({
                              message: `Remove ${i.name} from the Library? What was installed from it stays.`,
                              confirmLabel: "Remove",
                              danger: true,
                            })
                          )
                            act(() => api(`/api/marketplace/items/${i.id}`, { method: "DELETE" }));
                        }}
                      >
                        Remove
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {tab === "bots" && data.canManage && (
            <div className="card" style={{ marginTop: 14 }}>
              <h3>Bring in a bot</h3>
              <label htmlFor="botfile">
                A bot file (downloaded from another Inferazo with Download bot file, or a Claude Code agent .md)
              </label>
              <input
                id="botfile"
                type="file"
                accept=".json,.md"
                onChange={(e) => e.target.files?.[0] && act(() => previewFile(e.target.files![0]!))}
              />
              {filePv && (
                <>
                  <PreviewBox p={filePv.p} />
                  <button type="button" className="btn" onClick={() => act(installFile)}>
                    Install {filePv.p.name}
                  </button>
                </>
              )}
              <p className="note">
                To share one of your bots with the workspace, open its settings and choose Share as template.
              </p>
            </div>
          )}
          {data.canManage && (
            <div className="card" style={{ marginTop: 14 }}>
              <h3>Add a community item</h3>
              <p className="note">
                A public GitHub address of a bot file, a SKILL.md or a folder of skills. It is fetched by this server
                through a fixed allow-list, never run, and shown as unverified.
              </p>
              <div className="row" style={{ gap: 8 }}>
                <input
                  aria-label="GitHub address"
                  style={{ flex: 1 }}
                  value={url}
                  placeholder="https://github.com/owner/repo/blob/main/bots/clerk.inferazo-bot.json"
                  onChange={(e) => setUrl(e.target.value)}
                />
                <button
                  type="button"
                  className="btn"
                  disabled={!url.trim()}
                  onClick={() =>
                    act(async () => {
                      const r = await api("/api/marketplace/import", { method: "POST", json: { url } });
                      setUrl("");
                      setNote(`Added ${plural(r.imported.length, "item")} as unverified.`);
                    })
                  }
                >
                  Add
                </button>
              </div>
            </div>
          )}
        </>
      )}

      {tab === "routines" && (
        <>
          <p className="note">
            Ready-made routines. Using one adds it to a bot, paused, from the{" "}
            <Link href="/ask/bots/routines">Routines</Link> gallery.
          </p>
          <table>
            <tbody>
              {routineTpl.map((t) => (
                <tr key={t.id}>
                  <td>
                    <b>{t.title}</b> <span className="pill ok">Inferazo</span>
                    <div className="note">
                      {t.category} · {t.summary}
                    </div>
                  </td>
                  <td>
                    <Link className="btn g" href={`/ask/bots/routines?template=${encodeURIComponent(t.id)}`}>
                      Use
                    </Link>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}

      {tab === "packs" && (
        <table>
          <tbody>
            {data.packs.map((p) => (
              <tr key={p.id}>
                <td>
                  <b>{p.name}</b> <span className="pill ok">Inferazo</span>
                  <div className="note">{p.description}</div>
                  {p.unavailable && <div className="note am">{p.unavailable}</div>}
                </td>
                <td>
                  <Link className="btn g" href="/packs">
                    Open in Packs
                  </Link>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      {tab === "playbooks" && (
        <>
          <p className="note">
            Site playbooks and taught tasks: tested steps for using a website on a bot's computer. They are made with
            Teach a task, come with packs, or are written by an admin, and are managed in{" "}
            <Link href="/settings/computer">Bot's computer</Link>.
          </p>
          <table>
            <tbody>
              {!playbooks.length && (
                <tr>
                  <td className="note">None yet.</td>
                </tr>
              )}
              {playbooks.map((p) => (
                <tr key={p.id}>
                  <td>
                    <b>{p.title}</b>{" "}
                    <span className="pill">{p.kind === "playbook" ? "site playbook" : "taught task"}</span>{" "}
                    <span className={`pill ${p.status === "verified" ? "ok" : p.status === "broken" ? "rd" : "am"}`}>
                      {p.status}
                    </span>
                    <div className="note">
                      {p.description}
                      {p.domains.length > 0 && ` · ${p.domains.join(", ")}`}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}

      {tab === "apps" && (
        <p className="note">
          Apps are connected on the <Link href="/connectors">Apps</Link> page: search the catalog, connect an app, and
          choose which bots may use it.
        </p>
      )}

      {data.installs.length > 0 && (
        <>
          <h3 style={{ marginTop: 18 }}>Installed from the Library</h3>
          <table>
            <tbody>
              {data.installs.map((i) => (
                <tr key={i.id}>
                  <td>
                    <b>{i.name}</b>
                    <div className="note">
                      {fmtDay(i.installedAt)} · added {plural(i.added.bots.length, "bot")},{" "}
                      {plural(i.added.skills.length, "skill")}, {plural(i.added.routines.length, "routine")}
                    </div>
                  </td>
                  <td>
                    {data.canManage && (
                      <button
                        type="button"
                        className="btn g"
                        onClick={async () => {
                          if (
                            await askConfirm({
                              message: `Uninstall ${i.name}? This deletes what it added (bots, their skills and routines).`,
                              confirmLabel: "Uninstall",
                              danger: true,
                            })
                          )
                            act(() => api(`/api/marketplace/installs/${i.id}`, { method: "DELETE" }));
                        }}
                      >
                        Uninstall
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
    </>
  );
}
