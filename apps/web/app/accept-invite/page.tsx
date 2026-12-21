"use client";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { authClient } from "@/lib/auth-client";
import { api } from "@/lib/client";

export default function AcceptInvite() {
  const router = useRouter();
  const session = authClient.useSession();
  const [id, setId] = useState("");
  const [err, setErr] = useState("");
  useEffect(() => {
    setId(new URLSearchParams(window.location.search).get("id") ?? "");
  }, []);

  async function accept() {
    setErr("");
    try {
      await api("/api/invitations/accept", { method: "POST", json: { id } });
      router.push("/ask");
      router.refresh();
    } catch (e) {
      setErr((e as Error).message);
    }
  }

  const next = `/accept-invite?id=${encodeURIComponent(id)}`;
  return (
    <main className="center">
      <div className="box">
        <div className="logo">
          <s />
          Inferazo
        </div>
        <h1>Join a workspace</h1>
        {session.isPending ? (
          <p className="note">Loading…</p>
        ) : session.data ? (
          <>
            <p className="note">Signed in as {session.data.user.email}.</p>
            <button type="button" className="btn" onClick={accept} disabled={!id}>
              Accept invitation
            </button>
          </>
        ) : (
          <p>
            <a href={`/sign-in?next=${encodeURIComponent(next)}`}>Sign in with the invited email address</a> to accept.
          </p>
        )}
        {err && <p className="err">{err}</p>}
      </div>
    </main>
  );
}
