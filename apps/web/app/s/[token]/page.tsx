import { parseLiveDoc } from "@inferazo/db";
import { cookies } from "next/headers";
import { LiveBlocksView } from "@/lib/live-blocks-view";
import { ReportView } from "@/lib/report-view";
import { publicDoc } from "@/lib/server/live-pages";
import { isUnlocked } from "@/lib/server/page-links";
import { openLink } from "@/lib/server/pages";
import { Unlock } from "./unlock";

export const dynamic = "force-dynamic";

/** A page shared by link: no sign-in; the link may expire, be revoked or need a password. */
export default async function Shared({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const jar = await cookies();
  const header = jar
    .getAll()
    .map((c) => `${c.name}=${c.value}`)
    .join("; ");
  const r = await openLink(token, { unlocked: isUnlocked(token, header), count: true });
  if (r.state === "gone") {
    return (
      <main className="shared">
        <h1>This link doesn't open</h1>
        <p className="note">It has expired or was turned off. Ask the person who sent it for a new one.</p>
      </main>
    );
  }
  if (r.state === "password") return <Unlock token={token} />;
  return (
    <main className="shared">
      {r.page.kind === "report" ? (
        <ReportView title={r.page.title} content={r.version.content} />
      ) : r.page.kind === "live" ? (
        <>
          <h1>{r.page.title}</h1>
          <LiveBlocksView
            blocks={publicDoc(parseLiveDoc(r.version.content), "link", false)}
            base={`/api/s/${token}`}
            via="link"
          />
        </>
      ) : (
        <>
          <h1 className="no-print">{r.page.title}</h1>
          <iframe
            className="page-frame"
            title={r.page.title}
            src={`/pf/s/${token}`}
            sandbox="allow-scripts"
            referrerPolicy="no-referrer"
          />
        </>
      )}
      <p className="note no-print">
        Shared from Inferazo. {r.page.kind === "live" ? "Parts of this page show live data." : "Read-only."}
      </p>
    </main>
  );
}
