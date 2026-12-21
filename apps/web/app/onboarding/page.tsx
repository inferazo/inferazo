"use client";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { api } from "@/lib/client";

export default function Onboarding() {
  const router = useRouter();
  const [name, setName] = useState("");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const [invites, setInvites] = useState<{ id: string; organizationName: string; role: string; expiresAt: string }[]>(
    [],
  );

  // Someone invited by email signs in at /sign-in and lands here: offer the workspaces waiting for them first,
  // so they don't make a second, empty workspace by mistake.
  useEffect(() => {
    fetch("/api/auth/organization/list-user-invitations")
      .then((r) => (r.ok ? r.json() : []))
      .then((list) =>
        setInvites(Array.isArray(list) ? list.filter((i) => new Date(i.expiresAt).getTime() > Date.now()) : []),
      )
      .catch(() => {});
  }, []);

  async function join(id: string) {
    setBusy(true);
    setErr("");
    try {
      await api("/api/invitations/accept", { method: "POST", json: { id } });
      router.push("/ask");
      router.refresh();
    } catch (e) {
      setErr((e as Error).message);
      setBusy(false);
    }
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setErr("");
    try {
      await api("/api/onboarding", { method: "POST", json: { name } });
      // From /cloud/start (the desktop app's "Inferazo Cloud"): on to the plan picker.
      const next = new URLSearchParams(window.location.search).get("next") ?? "";
      router.push(/^\/(?!\/)[\w\-/?=&]*$/.test(next) ? next : "/documents");
      router.refresh();
    } catch (e) {
      setErr((e as Error).message);
      setBusy(false);
    }
  }

  return (
    <main className="center">
      <form className="box" onSubmit={submit}>
        <div className="logo">
          <s />
          Inferazo
        </div>
        {invites.length > 0 && (
          <>
            <h1>Join your team</h1>
            {invites.map((i) => (
              <div key={i.id} className="row" style={{ justifyContent: "space-between", margin: "8px 0" }}>
                <span>
                  {i.organizationName} <span className="note">as {i.role}</span>
                </span>
                <button type="button" className="btn" disabled={busy} onClick={() => join(i.id)}>
                  Join
                </button>
              </div>
            ))}
            <p className="note" style={{ marginTop: 16 }}>
              Or start a separate workspace of your own:
            </p>
          </>
        )}
        <h1>Name your workspace</h1>
        <p className="note">
          Usually your office's name. Everyone you invite works in it; its documents, chats and logs are kept apart from
          every other workspace.
        </p>
        <label htmlFor="name">Workspace name</label>
        <input id="name" required minLength={2} maxLength={80} value={name} onChange={(e) => setName(e.target.value)} />
        {err && <p className="err">{err}</p>}
        <button type="submit" className="btn" style={{ width: "100%", marginTop: 14 }} disabled={busy}>
          Create workspace
        </button>
      </form>
    </main>
  );
}
