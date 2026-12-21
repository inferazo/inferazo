"use client";
import { useParams } from "next/navigation";
import { useState } from "react";
import { api } from "@/lib/client";

/**
 * "Link your chat account": someone the bots don't know yet got this address privately from the bot. Signed in here,
 * they get a 6-digit number to send back to the bot from the same chat account; that links the two.
 */
export default function ChatLink() {
  const { id, code } = useParams<{ id: string; code: string }>();
  const [r, setR] = useState<{ pin: string; app: string; connection: string; account: string } | null>(null);
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  return (
    <div style={{ maxWidth: 560 }}>
      <h2>Link your chat account</h2>
      <p className="note">
        A bot sent you here because your chat account is not linked to you in this workspace yet. Once linked, the bots
        answer you there as you, and you can approve what they ask about your own requests.
      </p>
      {err && <p className="err">{err}</p>}
      {!r ? (
        <button
          type="button"
          className="btn"
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            setErr("");
            try {
              setR(
                await api(`/api/chat-link/${encodeURIComponent(id)}/${encodeURIComponent(code)}`, { method: "POST" }),
              );
            } catch (e) {
              setErr((e as Error).message);
            } finally {
              setBusy(false);
            }
          }}
        >
          Show my number
        </button>
      ) : (
        <div className="card">
          <p>
            Send this number to the bot in {r.app}
            {r.account ? ` from ${r.account}` : ""}:
          </p>
          <p style={{ fontSize: 34, letterSpacing: 6, fontWeight: 600 }}>{r.pin}</p>
          <p className="note">
            It works once, only from the chat account that asked, within 15 minutes. If this wasn't you, don't send it:
            nothing is linked until the number comes back from that account.
          </p>
        </div>
      )}
    </div>
  );
}
