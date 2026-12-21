"use client";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { api } from "@/lib/client";

export default function AddUser() {
  const router = useRouter();
  const [email, setEmail] = useState("");
  const [role, setRole] = useState("member");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setErr("");
    try {
      await api("/api/admin/invitations", { method: "POST", json: { email, role } });
      router.push("/users");
    } catch (x) {
      setErr((x as Error).message);
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} style={{ maxWidth: 480 }}>
      <h1>Add a person</h1>
      <p className="note">
        They get an email with a link to join. It works for 48 hours. They sign in with that address; no password.
      </p>
      <label htmlFor="email">Work email</label>
      <input id="email" type="email" required value={email} onChange={(e) => setEmail(e.target.value)} />
      <label htmlFor="role">Role</label>
      <select id="role" value={role} onChange={(e) => setRole(e.target.value)}>
        <option value="member">Member: Ask and Documents</option>
        <option value="admin">Admin: also users, model sources, activity log</option>
      </select>
      {err && <p className="err">{err}</p>}
      <div className="row" style={{ marginTop: 16 }}>
        <button type="submit" className="btn" disabled={busy}>
          Send invitation
        </button>
        <button type="button" className="btn g" onClick={() => router.push("/users")}>
          Cancel
        </button>
      </div>
    </form>
  );
}
