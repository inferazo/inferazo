"use client";
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { api, fmtDate } from "@/lib/client";
import { displayName, type Invite, loadMembers, lockedReason, type Member, ROLE_LABEL } from "./data";

export default function Users() {
  const [members, setMembers] = useState<Member[]>([]);
  const [invites, setInvites] = useState<Invite[]>([]);
  const [err, setErr] = useState("");
  const [me, setMe] = useState({ id: "", role: "" });
  const load = useCallback(async () => {
    const r = await loadMembers();
    setMembers(r.members);
    setInvites(r.invitations);
    setMe({ id: r.me, role: r.myRole });
  }, []);
  useEffect(() => {
    load().catch((e) => setErr(e.message));
  }, [load]);

  async function setRole(id: string, role: string) {
    setErr("");
    try {
      await api(`/api/admin/members/${id}`, { method: "PATCH", json: { role } });
    } catch (e) {
      setErr((e as Error).message);
    }
    await load();
  }
  async function cancel(id: string) {
    try {
      await api(`/api/admin/invitations/${id}`, { method: "DELETE" });
    } catch (e) {
      setErr((e as Error).message);
    }
    await load();
  }

  return (
    <>
      <h1>Users</h1>
      <p className="note">
        People in this workspace. Owners and admins manage users, model sources and the activity log; members ask and
        upload.
      </p>
      <div className="row" style={{ margin: "12px 0" }}>
        <Link className="btn" href="/users/new">
          Add a person
        </Link>
        <Link className="btn g" href="/users/remove">
          Remove a person
        </Link>
      </div>
      {err && <p className="err">{err}</p>}
      <table>
        <thead>
          <tr>
            <th>Name</th>
            <th>Email</th>
            <th>Role</th>
            <th>Joined</th>
          </tr>
        </thead>
        <tbody>
          {members.map((m) => {
            const locked = lockedReason(m, members, me.id, me.role);
            return (
              <tr key={m.id}>
                <td>
                  {displayName(m)}
                  {m.userId === me.id && <span className="note"> (you)</span>}
                </td>
                <td style={{ overflowWrap: "anywhere" }}>{m.email}</td>
                <td>
                  <select
                    id={`role-${m.id}`}
                    name={`role-${m.id}`}
                    aria-label={`Role for ${m.email}`}
                    value={m.role}
                    disabled={!!locked}
                    title={locked ?? undefined}
                    onChange={(e) => setRole(m.id, e.target.value)}
                    style={{ width: "auto" }}
                  >
                    {Object.entries(ROLE_LABEL).map(([v, l]) => (
                      <option key={v} value={v} disabled={v === "owner" && me.role !== "owner"}>
                        {l}
                      </option>
                    ))}
                  </select>
                  {locked && <div className="note">{locked}</div>}
                </td>
                <td className="note">{fmtDate(m.createdAt)}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
      {invites.length > 0 && (
        <>
          <h2>Waiting to join</h2>
          <table>
            <tbody>
              {invites.map((i) => (
                <tr key={i.id}>
                  <td>{i.email}</td>
                  <td>{ROLE_LABEL[i.role] ?? i.role}</td>
                  <td className="note">link expires {fmtDate(i.expiresAt)}</td>
                  <td>
                    <button
                      type="button"
                      className="btn g"
                      style={{ minHeight: 30, padding: "2px 10px" }}
                      onClick={() => cancel(i.id)}
                    >
                      Cancel
                    </button>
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
