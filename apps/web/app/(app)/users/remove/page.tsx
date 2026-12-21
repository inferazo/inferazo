"use client";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { api } from "@/lib/client";
import { displayName, loadMembers, lockedReason, type Member, ROLE_LABEL } from "../data";

export default function RemoveUser() {
  const router = useRouter();
  const [members, setMembers] = useState<Member[]>([]);
  const [id, setId] = useState("");
  const [err, setErr] = useState("");
  const [chats, setChats] = useState<"keep" | "delete">("keep");
  const [me, setMe] = useState({ id: "", role: "" });
  useEffect(() => {
    loadMembers()
      .then((r) => {
        setMembers(r.members);
        setMe({ id: r.me, role: r.myRole });
      })
      .catch((e) => setErr(e.message));
  }, []);
  /** Why this person can't be removed here (yourself, the only owner, an owner when you're an admin). */
  const blocked = (x: Member) =>
    x.userId === me.id ? "you can't remove yourself" : lockedReason(x, members, me.id, me.role);
  const m = members.find((x) => x.id === id);

  async function remove() {
    setErr("");
    try {
      await api(`/api/admin/members/${id}?chats=${chats}`, { method: "DELETE" });
      router.push("/users");
    } catch (x) {
      setErr((x as Error).message);
    }
  }

  return (
    <div style={{ maxWidth: 560 }}>
      <h1>Remove a person</h1>
      <label htmlFor="who">Person</label>
      <select id="who" name="who" value={id} onChange={(e) => setId(e.target.value)}>
        <option value="">Choose…</option>
        {members.map((x) => {
          const why = blocked(x);
          return (
            <option key={x.id} value={x.id} disabled={!!why}>
              {displayName(x)} · {x.email} · {ROLE_LABEL[x.role] ?? x.role}
              {why ? ` (${why})` : ""}
            </option>
          );
        })}
      </select>
      {m && (
        <div className="card">
          <p>What happens when you remove {m.email}:</p>
          <table>
            <tbody>
              <tr>
                <td>Signing in</td>
                <td className="note">stops at once: every request checks membership</td>
                <td className="rd">Now</td>
              </tr>
              <tr>
                <td>Their chats</td>
                <td className="note">keep them in case someone needs them, or delete them now</td>
                <td className="am">You choose</td>
              </tr>
              <tr>
                <td>Documents they added</td>
                <td className="note">stay in the workspace; nothing is deleted</td>
                <td className="ok">Kept</td>
              </tr>
              <tr>
                <td>Activity log</td>
                <td className="note">keeps their history for audits</td>
                <td className="ok">Kept</td>
              </tr>
              <tr>
                <td>Coming back</td>
                <td className="note">invite them again; old chats only if kept</td>
                <td className="note">By invitation</td>
              </tr>
            </tbody>
          </table>
          <span className="lbl">Their chats</span>
          <div className="opts">
            <button type="button" className="opt" aria-pressed={chats === "keep"} onClick={() => setChats("keep")}>
              Keep
            </button>
            <button type="button" className="opt" aria-pressed={chats === "delete"} onClick={() => setChats("delete")}>
              Delete now
            </button>
          </div>
        </div>
      )}
      {err && <p className="err">{err}</p>}
      <div className="row" style={{ marginTop: 16 }}>
        <button type="button" className="btn" disabled={!m} onClick={remove}>
          {m ? `Remove ${m.email}` : "Remove"}
        </button>
        <button type="button" className="btn g" onClick={() => router.push("/users")}>
          Cancel
        </button>
      </div>
    </div>
  );
}
