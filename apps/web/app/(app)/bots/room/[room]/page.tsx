import { redirect } from "next/navigation";

/** Moved into Ask (release 2); the old address keeps working. */
export default async function Page({ params }: { params: Promise<{ room: string }> }) {
  redirect(`/ask/bots/room/${encodeURIComponent((await params).room)}`);
}
