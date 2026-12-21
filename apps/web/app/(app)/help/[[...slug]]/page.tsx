import Link from "next/link";
import { notFound } from "next/navigation";
import { HelpView } from "@/lib/help-view";
import { readHelp } from "@/lib/server/help";

export const dynamic = "force-dynamic";

/** Help: the product documentation from docs/, read-only. /help is the contents page (docs/README.md). */
export default async function Page({ params }: { params: Promise<{ slug?: string[] }> }) {
  const { slug } = await params;
  const page = await readHelp(slug);
  if (!page) notFound();
  return (
    <>
      {slug?.length ? (
        <p className="note">
          <Link href="/help">← Help contents</Link>
        </p>
      ) : null}
      <div className="card">
        <HelpView file={page.file} markdown={page.markdown} />
      </div>
    </>
  );
}
