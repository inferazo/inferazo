/**
 * Events inside the Ask shell (ask-rail.tsx hosts the settings modal and the command palette, so the bot page, its
 * panel and the bots list open them without importing the rail).
 */

/** Opens Ask's settings modal on a section (and for "bot", which bot). */
export const OPEN_SETTINGS = "inferazo:open-settings";
export function openSettings(section?: string, botId?: string): void {
  window.dispatchEvent(new CustomEvent(OPEN_SETTINGS, { detail: { section, botId } }));
}

/** Opens the command palette (⌘K). */
export const OPEN_PALETTE = "inferazo:open-palette";
export function openPalette(): void {
  window.dispatchEvent(new CustomEvent(OPEN_PALETTE));
}
