"use client";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { authClient } from "@/lib/auth-client";

/**
 * Profile → Your name: what your messages, tasks and documents show to the bots and the rest of the workspace. Left
 * empty, they show the part of your email before the @ (lib/server/context.ts personName).
 */
export function YourName({ initial, fallback }: { initial: string; fallback: string }) {
  const router = useRouter();
  const [name, setName] = useState(initial);
  const [msg, setMsg] = useState("");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);

  async function save(e: React.FormEvent) {
    e.preventDefault();
    const n = name.trim();
    if (n.length > 60) {
      setErr("Keep your name under 60 characters");
      return;
    }
    setBusy(true);
    setErr("");
    setMsg("");
    const r = await authClient.updateUser({ name: n }).catch((x: Error) => ({ error: { message: x.message } }));
    setBusy(false);
    if (r?.error) setErr(r.error.message || "Your name wasn't saved");
    else {
      setMsg("Saved");
      router.refresh();
    }
  }

  return (
    <form className="card" onSubmit={save}>
      <h3>Your name</h3>
      <p className="note">
        Shown on your messages to bots, your tasks and your documents. Left empty, they show “{fallback}”.
      </p>
      <div className="row">
        <input
          aria-label="Your name"
          value={name}
          maxLength={60}
          placeholder={fallback}
          onChange={(e) => setName(e.target.value)}
        />
        <button type="submit" className="btn" disabled={busy || name.trim() === initial.trim()}>
          Save
        </button>
      </div>
      {msg && <p className="ok">{msg}</p>}
      {err && <p className="err">{err}</p>}
    </form>
  );
}
