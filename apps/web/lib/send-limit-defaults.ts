/**
 * Sending and pacing limits of bots' computers: [default, most an admin may set], by mode. Used by the settings
 * (lib/server/computer-settings.ts) and the public /acceptable-use page, so the page states what the code does.
 */
export const SEND_LIMITS = {
  saas: { sendsPerDay: [10, 10], sendsPerTargetDay: [3, 3], pagesPerSiteMinute: [10, 10] },
  onprem: { sendsPerDay: [40, 1000], sendsPerTargetDay: [3, 20], pagesPerSiteMinute: [20, 120] },
} as const;
