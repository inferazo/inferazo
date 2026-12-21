import { MemoryView } from "../../../../profile/memory-view";

/** A bot's memory (admins). The API refuses members and bots of other workspaces. */
export default async function Page({ params }: { params: Promise<{ id: string }> }) {
  return <MemoryView bot={(await params).id} />;
}
