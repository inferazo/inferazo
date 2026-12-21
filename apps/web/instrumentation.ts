/** Runs once when the server starts (Next.js instrumentation). Node runtime only. */
export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  const { startBackupScheduler } = await import("./lib/server/appliance/scheduler");
  startBackupScheduler();
  // Ask → Code: the preview server behind /ask/code/preview/ and the idle-stop sweeper for workspaces.
  const { workspaceRunsHere } = await import("./lib/server/codespace/service");
  if (workspaceRunsHere()) {
    const { startPreviewServer } = await import("./lib/server/codespace/preview");
    startPreviewServer();
    const { loadState } = await import("./lib/server/codespace/runtime");
    void loadState().catch(() => {});
  }
  // Ask → Create: the render queue (new requests also kick it straight away).
  const { createRunsHere } = await import("./lib/server/create/config");
  if (createRunsHere()) {
    const { startCreateLoop } = await import("./lib/server/create/engine");
    startCreateLoop();
  }
  // Phone notifications for new approvals and mentions (lib/server/push).
  const { startPushLoop } = await import("./lib/server/push");
  startPushLoop();
  // Meeting bot: calendar events marked "Inferazo notes" (lib/server/meetings).
  const { startCalendarLoop } = await import("./lib/server/meetings");
  startCalendarLoop();
  // Site playbooks: each one's read-only check, weekly (lib/server/playbook-checks).
  const { startPlaybookCheckLoop } = await import("./lib/server/playbook-checks");
  startPlaybookCheckLoop();
  // Bots' computers: idle desktops go Offline, queued tasks start, unused computers are cleaned up
  // (lib/server/computer-runtime.ts).
  const { startComputerLoop } = await import("./lib/server/computer-runtime");
  startComputerLoop();
  // Computer tasks from a chat: after a restart, tell each chat how its task ended (lib/server/computer-chat.ts).
  const { runsHere } = await import("./lib/server/features");
  if (runsHere("computers")) {
    const { startChatResume } = await import("./lib/server/computer-chat");
    startChatResume();
  }
  // Spending limits: email admins about 80% warnings and reached limits (lib/server/spend-limits.ts).
  const { startSpendAlertLoop } = await import("./lib/server/spend-limits");
  startSpendAlertLoop();
  // Inferazo Cloud: trial-ending emails and account deletions past their 30 days (hosted service only).
  const { startBillingLoop } = await import("./lib/server/billing/service");
  startBillingLoop();
}
