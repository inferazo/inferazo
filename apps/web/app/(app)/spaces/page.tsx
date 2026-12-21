"use client";
import { useCallback, useEffect, useState } from "react";
import { api, fmtDay } from "@/lib/client";
import { announceSpacesChanged } from "../space-switcher";

interface Space {
  id: string;
  name: string;
  kind: string;
  description: string | null;
  color: string | null;
  archivedAt: string | null;
  members: number;
  myRole: string | null;
  canManage: boolean;
}
interface Person {
  userId: string;
  name: string;
  email: string;
  workspaceRole: string;
  role?: string;
}
interface Members {
  space: { id: string; name: string; kind: string; archived: boolean };
  canManage: boolean;
  members: Person[];
  others: Person[];
}
interface Share {
  spaceId: string;
  fromSpaceId: string;
  type: string;
  id: string;
  name: string | null;
  spaceName: string;
  fromSpaceName: string;
  createdAt: string;
}

const KIND: Record<string, string> = { general: "Everyone", team: "Team", private: "Private" };
const TYPE: Record<string, string> = {
  bot: "Bot",
  document: "Document",
  doc: "Doc",
  page: "Page",
  routine: "Routine",
  computer: "Computer",
};

/**
 * Spaces: separate areas of the workspace ("Finance team", "Private"). Each space has its own bots, rooms, chats,
 * documents, memory, routines, pages, docs and computers, and only its members see them. Items cross into another
 * space only when someone shares them (read-only there).
 */
export default function SpacesPage() {
  const [all, setAll] = useState<Space[]>([]);
  const [mine, setMine] = useState<{ id: string; name: string }[]>([]);
  const [current, setCurrent] = useState<string | null>(null);
  const [canTeam, setCanTeam] = useState(false);
  const [open, setOpen] = useState<string | null>(null);
  const [err, setErr] = useState("");
  const [name, setName] = useState("");
  const [kind, setKind] = useState("team");
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    const r = await api<{
      all: Space[];
      mine: { id: string; name: string }[];
      current: string | null;
      canCreateTeam: boolean;
    }>("/api/spaces");
    setAll(r.all);
    setMine(r.mine);
    setCurrent(r.current);
    setCanTeam(r.canCreateTeam);
    if (!r.canCreateTeam) setKind("private");
  }, []);
  useEffect(() => {
    load().catch((e) => setErr(e.message));
  }, [load]);

  async function create(e: React.FormEvent) {
    e.preventDefault();
    setErr("");
    setBusy(true);
    try {
      await api("/api/spaces", { method: "POST", json: { name, kind } });
      setName("");
      await load();
      announceSpacesChanged();
    } catch (x) {
      setErr((x as Error).message);
    } finally {
      setBusy(false);
    }
  }
  async function patch(id: string, body: Record<string, unknown>) {
    setErr("");
    try {
      await api(`/api/spaces/${id}`, { method: "PATCH", json: body });
      await load();
      announceSpacesChanged();
    } catch (x) {
      setErr((x as Error).message);
    }
  }
  async function switchTo(id: string) {
    setErr("");
    try {
      await api("/api/spaces/current", { method: "POST", json: { spaceId: id } });
      window.location.reload();
    } catch (x) {
      setErr((x as Error).message);
    }
  }

  const curName = mine.find((s) => s.id === current)?.name;
  return (
    <>
      <h1>Spaces</h1>
      <p className="note">
        Separate areas of this workspace. Each space has its own bots, rooms, chats, documents, memory, routines, pages,
        docs and computers; only its members see them. Something crosses into another space only when you share it there
        (people in that space can read it, not change it).
      </p>
      {curName && (
        <p>
          You are working in <b>{curName}</b>. Switch spaces in the sidebar.
        </p>
      )}
      {err && (
        <p className="err" role="alert">
          {err}
        </p>
      )}
      <form className="card row" onSubmit={create} style={{ gap: 8, flexWrap: "wrap", alignItems: "end" }}>
        <div>
          <label className="lbl" htmlFor="sp-name">
            New space
          </label>
          <input
            id="sp-name"
            value={name}
            maxLength={60}
            placeholder={kind === "private" ? "Private" : "Finance team"}
            onChange={(e) => setName(e.target.value)}
          />
        </div>
        <div>
          <label className="lbl" htmlFor="sp-kind">
            Kind
          </label>
          <select id="sp-kind" value={kind} onChange={(e) => setKind(e.target.value)}>
            {canTeam && <option value="team">Team: you choose its members</option>}
            <option value="private">Private: only you</option>
          </select>
        </div>
        <button className="btn" type="submit" disabled={busy || !name.trim()}>
          Make space
        </button>
      </form>
      <table>
        <thead>
          <tr>
            <th>Space</th>
            <th>Kind</th>
            <th>Members</th>
            <th>Your role</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {all.map((s) => (
            <tr key={s.id} style={s.archivedAt ? { opacity: 0.6 } : undefined}>
              <td>
                <span
                  aria-hidden="true"
                  style={{
                    display: "inline-block",
                    width: 10,
                    height: 10,
                    borderRadius: 5,
                    marginRight: 8,
                    background: s.color ?? "var(--mu)",
                  }}
                />
                {s.name}
                {s.id === current && <span className="pill ok"> current</span>}
                {s.archivedAt && <span className="note"> archived {fmtDay(s.archivedAt)}</span>}
                {s.description && <div className="note">{s.description}</div>}
              </td>
              <td>{KIND[s.kind] ?? s.kind}</td>
              <td>{s.members}</td>
              <td>{s.myRole ? (s.myRole === "manager" ? "Manager" : "Member") : "—"}</td>
              <td>
                <div className="row" style={{ gap: 6, flexWrap: "wrap" }}>
                  {s.myRole && !s.archivedAt && s.id !== current && (
                    <button type="button" className="btn g small" onClick={() => switchTo(s.id)}>
                      Switch here
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn g small"
                    aria-expanded={open === s.id}
                    onClick={() => setOpen(open === s.id ? null : s.id)}
                  >
                    Members
                  </button>
                  {s.canManage && s.kind !== "general" && (
                    <button
                      type="button"
                      className="btn g small"
                      onClick={() => patch(s.id, { archived: !s.archivedAt })}
                    >
                      {s.archivedAt ? "Bring back" : "Archive"}
                    </button>
                  )}
                </div>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {open && <MembersPanel id={open} onChange={load} onError={setErr} />}
      <SharesPanel spaces={mine} current={current} onError={setErr} />
    </>
  );
}

function MembersPanel(p: { id: string; onChange: () => Promise<void>; onError: (s: string) => void }) {
  const [m, setM] = useState<Members | null>(null);
  const [add, setAdd] = useState("");
  const load = useCallback(async () => {
    setM(await api<Members>(`/api/spaces/${p.id}/members`));
  }, [p.id]);
  // Not [load, p]: p is a new object on every parent render, so each keystroke in the New space box refetched.
  const onError = p.onError;
  useEffect(() => {
    load().catch((e) => onError(e.message));
  }, [load, onError]);
  async function run(f: () => Promise<unknown>) {
    p.onError("");
    try {
      await f();
      await load();
      await p.onChange();
    } catch (x) {
      p.onError((x as Error).message);
    }
  }
  if (!m) return null;
  return (
    <div className="card">
      <h2 style={{ marginTop: 0 }}>Members of {m.space.name}</h2>
      {m.space.kind === "general" && (
        <p className="note">Everyone in the workspace is in General; new people join it when they accept an invite.</p>
      )}
      <table>
        <thead>
          <tr>
            <th>Name</th>
            <th>Email</th>
            <th>Role in this space</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {m.members.map((x) => (
            <tr key={x.userId}>
              <td>{x.name || x.email}</td>
              <td style={{ overflowWrap: "anywhere" }}>{x.email}</td>
              <td>
                {m.canManage ? (
                  <select
                    aria-label={`Role of ${x.email} in ${m.space.name}`}
                    value={x.role}
                    onChange={(e) =>
                      run(() =>
                        api(`/api/spaces/${p.id}/members/${x.userId}`, {
                          method: "PATCH",
                          json: { role: e.target.value },
                        }),
                      )
                    }
                  >
                    <option value="manager">Manager</option>
                    <option value="member">Member</option>
                  </select>
                ) : x.role === "manager" ? (
                  "Manager"
                ) : (
                  "Member"
                )}
              </td>
              <td>
                {m.canManage && m.space.kind !== "general" && (
                  <button
                    type="button"
                    className="btn g small"
                    onClick={() => run(() => api(`/api/spaces/${p.id}/members/${x.userId}`, { method: "DELETE" }))}
                  >
                    Take out
                  </button>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {m.canManage && m.others.length > 0 && (
        <div className="row" style={{ gap: 8, marginTop: 10 }}>
          <label className="sr-only" htmlFor="sp-add">
            Add a person
          </label>
          <select id="sp-add" value={add} onChange={(e) => setAdd(e.target.value)}>
            <option value="">Add a person…</option>
            {m.others.map((o) => (
              <option key={o.userId} value={o.userId}>
                {o.name ? `${o.name} (${o.email})` : o.email}
              </option>
            ))}
          </select>
          <button
            type="button"
            className="btn small"
            disabled={!add}
            onClick={() =>
              run(async () => {
                await api(`/api/spaces/${p.id}/members`, { method: "POST", json: { userId: add, role: "member" } });
                setAdd("");
              })
            }
          >
            Add
          </button>
        </div>
      )}
    </div>
  );
}

function SharesPanel(p: {
  spaces: { id: string; name: string }[];
  current: string | null;
  onError: (s: string) => void;
}) {
  const [data, setData] = useState<{
    out: Share[];
    in: Share[];
    items: { type: string; id: string; name: string }[];
  }>();
  const [item, setItem] = useState("");
  const [to, setTo] = useState("");
  const load = useCallback(async () => {
    setData(await api("/api/spaces/shares"));
  }, []);
  // Not [load, p]: p is a new object on every parent render, so each keystroke in the New space box refetched.
  const onError = p.onError;
  useEffect(() => {
    load().catch((e) => onError(e.message));
  }, [load, onError]);
  async function run(f: () => Promise<unknown>) {
    p.onError("");
    try {
      await f();
      await load();
    } catch (x) {
      p.onError((x as Error).message);
    }
  }
  if (!data || !p.current) return null;
  const targets = p.spaces.filter((s) => s.id !== p.current);
  const curName = p.spaces.find((s) => s.id === p.current)?.name ?? "this space";
  const row = (s: Share, other: string) => (
    <li key={`${s.spaceId}-${s.type}-${s.id}`}>
      {TYPE[s.type] ?? s.type}: <b>{s.name ?? "(deleted)"}</b> {other}{" "}
      <button
        type="button"
        className="btn g small"
        onClick={() =>
          run(() =>
            api("/api/spaces/shares", { method: "DELETE", json: { type: s.type, id: s.id, spaceId: s.spaceId } }),
          )
        }
      >
        Stop sharing
      </button>
    </li>
  );
  return (
    <div className="card">
      <h2 style={{ marginTop: 0 }}>Shared with other spaces</h2>
      <p className="note">
        Share one bot, document, doc, page, routine or computer of {curName} into another space you belong to. Its
        people there can use and read it; changes stay with {curName}.
      </p>
      {targets.length > 0 && data.items.length > 0 && (
        <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
          <label className="sr-only" htmlFor="sh-item">
            Item to share
          </label>
          <select id="sh-item" value={item} onChange={(e) => setItem(e.target.value)}>
            <option value="">Pick an item…</option>
            {data.items.map((i) => (
              <option key={`${i.type}:${i.id}`} value={`${i.type}:${i.id}`}>
                {TYPE[i.type] ?? i.type}: {i.name}
              </option>
            ))}
          </select>
          <label className="sr-only" htmlFor="sh-to">
            Share into
          </label>
          <select id="sh-to" value={to} onChange={(e) => setTo(e.target.value)}>
            <option value="">Into space…</option>
            {targets.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </select>
          <button
            type="button"
            className="btn small"
            disabled={!item || !to}
            onClick={() =>
              run(async () => {
                const [type, ...rest] = item.split(":");
                await api("/api/spaces/shares", { method: "POST", json: { type, id: rest.join(":"), spaceId: to } });
                setItem("");
              })
            }
          >
            Share
          </button>
        </div>
      )}
      {data.out.length > 0 && (
        <>
          <h3 style={{ marginTop: 12 }}>From {curName}</h3>
          <ul>{data.out.map((s) => row(s, `→ ${s.spaceName}`))}</ul>
        </>
      )}
      {data.in.length > 0 && (
        <>
          <h3 style={{ marginTop: 12 }}>Into {curName}</h3>
          <ul>{data.in.map((s) => row(s, `from ${s.fromSpaceName}`))}</ul>
        </>
      )}
      {data.out.length === 0 && data.in.length === 0 && <p className="note">Nothing is shared yet.</p>}
    </div>
  );
}
