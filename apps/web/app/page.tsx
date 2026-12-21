import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { getSession } from "@/lib/server/context";

export const dynamic = "force-dynamic";

export default async function Home({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  // From outside the office while remote access is off, getSession refuses: show the sign-in page, which says why.
  const s = await getSession(await headers()).catch(() => null);
  // Links sent before errorCallbackURL existed fall back to "/?error=INVALID_TOKEN": keep the reason.
  if (!s) redirect((await searchParams).error ? "/sign-in?error=link" : "/sign-in");
  redirect("/ask");
}
