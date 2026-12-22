import { loadConfig } from "@inferazo/core";
import { headers } from "next/headers";
import Link from "next/link";
import { vaultPrivacy } from "@/lib/privacy";
import { personName, requireTenant } from "@/lib/server/context";
import { BackupNotes } from "./backup-notes";
import { Passkeys } from "./passkeys";
import { Preferences } from "./preferences";
import { YourName } from "./your-name";

/** Profile: who you are in this workspace, and your own settings (preferences, passkeys, Memory). */
export default async function Page() {
  const ctx = await requireTenant(await headers());
  return (
    <>
      <h1>Profile</h1>
      <div className="card">
        <p>
          {ctx.name || ctx.email}
          <br />
          <span className="note">
            {ctx.email} · {ctx.role} · {ctx.tenantName}
          </span>
        </p>
      </div>
      <YourName initial={ctx.name ?? ""} fallback={personName({ email: ctx.email })} />
      <Preferences />
      <Passkeys />
      {loadConfig().mode === "onprem" && <BackupNotes privacy={vaultPrivacy("onprem")} />}
      <div className="card row" style={{ justifyContent: "space-between" }}>
        <div>
          <h3>Memory</h3>
          <p className="note">What Ask remembers about you between chats. Only you see it; edit, delete or pause it.</p>
        </div>
        <Link className="btn g" href="/profile/memory">
          Open
        </Link>
      </div>
    </>
  );
}
