"use client";
import { useMode } from "@/lib/mode-context";
import type { ChatPanelInitial } from "@/lib/server/ask-initial";
import { RepoTasks } from "../code/repo-tasks";
import { ChatPanel } from "./chat-panel";

/**
 * Code tab of Ask: a coding chat on the workspace's model (OpenRouter's zero-data-retention providers in the hosted
 * trial, the office's own model on an install), metered and logged like Ask. Repository tasks, where an agent edits
 * a repo in a locked container, need the office's own server, so the trial only says so.
 */
export function CodeTab({ initial }: { initial?: ChatPanelInitial | null }) {
  const { mode } = useMode();
  return (
    <ChatPanel kind="code" initial={initial}>
      <section className="repo-tasks" aria-label="Repository tasks">
        {mode === "saas" ? (
          <div className="card">
            <h3>Repository tasks</h3>
            <p className="note">
              Repository tasks run on your own server: there a coding agent works on a connected repository in a locked
              container and hands back the changes for a person to approve. app.inferazo.com has the coding chat above
              only.
            </p>
          </div>
        ) : (
          <RepoTasks />
        )}
      </section>
    </ChatPanel>
  );
}
