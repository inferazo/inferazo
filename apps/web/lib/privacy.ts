/**
 * The one place that says where work happens and who sees the data. Every page that describes privacy (Scribe,
 * Invoices, Email triage, Ask, the Ask tabs, bots, setup) reads its sentence from here so the wording can't drift
 * between pages or between modes.
 *
 * - onprem: the work runs on the office's own server (unless an admin allowed OpenRouter for that use in Model
 *   sources, which `cloud: true` says).
 * - saas (Inferazo Cloud): files are parsed, indexed and transcribed on our server; text generation goes to an open
 *   model through OpenRouter with zero-data-retention routing. Media generation in the trial may use a closed model
 *   through OpenRouter (owner decision, 17 Dec): the trial label says so and tells people not to use real data.
 *
 * Never claim compliance (HIPAA, GDPR, ...): describe what happens, not what it certifies.
 */
export type Mode = "saas" | "onprem";

export type Work =
  | "ask"
  | "general"
  | "code"
  | "scribe"
  | "invoices"
  | "email"
  | "bots"
  | "stt"
  | "tts"
  | "images"
  | "video"
  | "documents"
  | "computers"
  | "web"
  | "docs";

/** "qwen/qwen4-35b-a3b" -> "Qwen4"; "google/gemma-4-26b-a4b-it" -> "Gemma 4". Unknown ids keep their name. */
export function modelLabel(modelId?: string | null): string {
  if (!modelId) return "an open model";
  const name = modelId.split("/").pop() ?? modelId;
  const known: [RegExp, string][] = [
    [/^qwen(\d+(?:\.\d+)?)/i, "Qwen$1"],
    [/^gemma-?(\d+)-31b/i, "Gemma $1 31B"],
    [/^gemma-?(\d+)/i, "Gemma $1"],
    [/^llama-?(\d+(?:\.\d+)?)/i, "Llama $1"],
    [/^mistral-(\d+)-nano/i, "Mistral $1 Nano"],
    [/^mistral-(\d+)-flash/i, "Mistral $1 Flash"],
    [/^kimi-k([\d.]+)-pro/i, "Kimi K$1 Pro"],
    [/^kimi-k([\d.]+)/i, "Kimi K$1"],
    [/^mistral/i, "Mistral"],
    [/^deepseek-v([\d.]+)-flash/i, "DeepSeek V$1 Flash"],
    [/^deepseek/i, "DeepSeek"],
    [/^gpt-audio-mini/i, "GPT Audio Mini"],
    [/^gpt-audio/i, "GPT Audio"],
    [/^gemini-([\d.]+)-flash-image/i, "Gemini $1 Flash Image"],
    [/^gemini-omni-([\d.]+)-flash/i, "Gemini Omni $1 Flash"],
    [/^gemini-nano-banana-?(\d*)/i, "Gemini Nano Banana $1"],
    [/^gpt-([\d.]+)-image-?(\d*)/i, "GPT-$1 Image $2"],
  ];
  for (const [re, out] of known) {
    const m = name.match(re);
    if (m) return m[0].replace(re, out).trim();
  }
  return name;
}

/** The phrase for OpenRouter's zero-data-retention routing, in plain words. Not a certification. */
export const ZDR_PHRASE = "OpenRouter's zero-data-retention providers (they agree not to store or train on it)";

/** The open model an install runs for each kind of media (packages/media catalog defaults). */
const OPEN_LOCAL: Partial<Record<Work, string>> = {
  stt: "an open model (Whisper)",
  tts: "an open model (Kokoro 82M)",
  images: "an open model (Z-Image-Turbo or FLUX.2 klein 4B)",
  video: "an open model (Wan 2.2)",
};

export interface WhereOpts {
  /** Text model id in use (saas: the workspace's Ask model). */
  model?: string | null;
  /** onprem only: an admin allowed OpenRouter for this use in Model sources. */
  cloud?: boolean;
}

/** One sentence: where this kind of work runs, for this mode. */
export function whereItRuns(mode: Mode, work: Work, o: WhereOpts = {}): string {
  const m = modelLabel(o.model);
  const viaOR = `an open model (${m}) through ${ZDR_PHRASE}`;
  if (mode === "onprem") {
    if (o.cloud && !["stt", "tts", "images", "video", "documents"].includes(work)) {
      return `Your admin chose OpenRouter for this in Model sources, so it goes to ${viaOR}. Everything else stays on your office's server.`;
    }
    switch (work) {
      case "scribe":
        return "Transcribed and drafted on your office's own server; the audio and the note don't go to an outside AI company.";
      case "invoices":
        return "Read and extracted on your office's own server; the files don't go to an outside AI company.";
      case "email":
        return "Mail is sorted and drafts are written on your office's own server; it doesn't go to an outside AI company.";
      case "stt":
        return "Transcribed on your office's own server.";
      case "tts":
        return "Spoken on your office's own server.";
      case "images":
      case "video":
        return "Made on your office's own server with an open model; nothing leaves your office.";
      case "computers":
        return "Each bot's computer is a desktop on your office's own server that keeps its files and sign-ins between tasks; it opens public websites (or only the sites your admin listed), never internal ones unless your admin allows them, and the bot reads its screen with your server's own model.";
      case "web":
        return "Searches go from your office's server through its own search service (SearXNG) to public search engines, without your name or account; the pages are read on your server and the answer is written by its own model.";
      case "docs":
        return "Docs are kept and files are made on your office's own server; Edit by asking and Create with AI use its own model.";
      default:
        return "Runs on your office's own server with its own model.";
    }
  }
  switch (work) {
    case "scribe":
      return `Transcribed on our server; the note is drafted by ${viaOR}.`;
    case "invoices":
      return `The file is read on our server; the fields are extracted by ${viaOR}.`;
    case "email":
      return `Mail is read through the connection you set up; sorting and drafts are written by ${viaOR}.`;
    case "documents":
      return "Files are read and indexed on our server.";
    case "ask":
      return `Your documents are searched on our server; answers are written by ${viaOR}.`;
    case "general":
    case "code":
      return `Your messages go to ${viaOR}.`;
    case "bots":
      return `Bots think with ${viaOR}; their tools run on our server.`;
    case "computers":
      return `The bot's computer is a desktop on our server (not yours). It opens public websites only, never internal or private addresses, and keeps its files between tasks but never your logins or passwords. Each screenshot goes to ${viaOR}, which picks the next step.`;
    case "stt":
      return "Transcribed on our server (Whisper, on CPU); the audio does not go to an outside AI company.";
    case "docs":
      return `Docs are kept and files are made on our server; Edit by asking and Create with AI use ${viaOR}.`;
    case "web":
      return `Searches go to our own search service (SearXNG), which asks public search engines without your name, account or cookies; the pages are read on our server; the answer is written by ${viaOR}.`;
    case "tts":
    case "images":
    case "video":
      return trialPreviewLabel(work);
  }
}

/**
 * Saved logins of agent computers (Settings → Bot's computer, "Signed-in sites"): where they live and who can see them.
 */
export function computerLoginsPrivacy(mode: Mode): string {
  if (mode === "onprem")
    return "Saved sign-ins and passwords stay on your office's server, encrypted with a key that is never stored beside them. The bot types a saved password itself: the model never sees it, and it is kept out of the step log, the activity log and the recording.";
  return "Signing in to sites is available on your own server. app.inferazo.com never keeps sign-ins or passwords: its computers start every task with an empty browser and keep only files.";
}

/**
 * Ask → Data: what the model sees of a connected database or an uploaded file, and where the password lives.
 */
export function dataPrivacy(mode: Mode, o: WhereOpts = {}): string {
  const rows =
    "The model is shown the names of your tables and columns and your question (and the database's error message if its query fails), and writes a query. The results go straight from your data to this page, not through the model.";
  const guard =
    "Every query is checked and run read-only, for at most 15 seconds and 1,000 rows, so nothing here can change your data.";
  if (mode === "onprem")
    return `${rows} ${guard} ${
      o.cloud
        ? `The query is written by a model at ${ZDR_PHRASE}, as your admin allowed for Ask.`
        : "The model runs on your office's server."
    } Database passwords are encrypted on your server and never shown again.`;
  return `${rows} ${guard} On app.inferazo.com the query is written by an open model at ${ZDR_PHRASE}. It takes uploaded files and databases on the public internet, over an encrypted connection; database passwords are stored encrypted.`;
}

/** Bitwarden / 1Password as password sources (on-prem only). */
export function passwordManagersPrivacy(): string {
  return "The server reads a password from your Bitwarden or 1Password only when the bot signs in, types it, and keeps nothing: no copy, no cache. The model never sees it, and it stays out of the step log, the activity log and the recording. The connection details are encrypted on your server.";
}

/**
 * The vault (Settings → Vault, Profile → Backup notes): API keys, secrets, contacts, 2-step backup notes, and imports.
 */
export function vaultPrivacy(mode: Mode): string {
  if (mode === "onprem")
    return "Vault items stay on your office's server, encrypted with a key that is never stored beside them. A bot names an item and the server fills the value in when a tool runs, or signs in with a login on the bot's computer: the model never sees it, and it is kept out of the step log and the activity log. Payment cards are used only in a step a person approves. Imported files are read on this server and are not kept or sent anywhere.";
  return "Vault items are kept on app.inferazo.com, encrypted with your workspace's own key. A bot names an item and the server fills the value in when a tool runs, or signs in with a login on the bot's computer: the model never sees it, and it is kept out of the step log and the activity log. Payment cards are used only in a step a person approves.";
}

/** The vault on Inferazo Cloud's free trial, which does not include it. */
export const VAULT_TRIAL_PRIVACY =
  "The vault (logins, payment cards, contact info, API keys and secrets) comes with the Personal, Pro and Team plans and with your own server. This plan does not keep logins, cards, API keys, secrets, vault contact cards or backup codes, and its bots' computers do not sign in to sites. Your contact list (Contacts) is kept as usual. Choose a plan at Settings → Plan & billing.";

/** The trial's media label. `providerModel` is the OpenRouter model id that made (or will make) the result. */
/**
 * Secure in-chat forms (a bot's form.request, a computer's 2-step code): what happens to what the person types. The
 * same in both modes: the values never go to any model.
 */
export function secureFormPrivacy(source: "bot" | "computer", botName: string): string {
  return source === "computer"
    ? "The code is typed into the sign-in page for the bot, with the screen recording paused. It is not kept or shown to anyone, and no model sees it."
    : `What you type goes straight to ${botName}'s next step and is wiped within 10 minutes. No model sees it, and it is not kept in the conversation or any log.`;
}

export function trialPreviewLabel(
  work: Work,
  providerModel?: string | null,
  zdr = true,
  /** The trial model is itself open weights: say the install runs the same one. */
  sameOpen = false,
): string {
  const made = providerModel ? `made by ${modelLabel(providerModel)}` : "made by a hosted model";
  const local =
    sameOpen && providerModel
      ? `the same open model (${modelLabel(providerModel)})`
      : (OPEN_LOCAL[work] ?? "an open model");
  const zdrNote = zdr ? "" : " This provider does not offer zero data retention.";
  return `Preview: ${made} through OpenRouter. On your own server this runs on ${local} and nothing leaves your office.${zdrNote}`;
}

/**
 * What kie.ai does with what it is sent, in plain words. Sources (read 17 Dec 2026): https://kie.ai/logs ("Media
 * files ... are retained for 14 days, and log data is retained for 2 months"), https://kie.ai/terms-of-use section 3
 * (a licence to use what you send "solely for the purpose of operating and improving our services"); neither says
 * whether that includes training models.
 */
export const KIE_DATA_PHRASE =
  "via kie.ai, a third-party API: kie keeps the files for 14 days and its logs for 2 months, and its terms let it use what you send to run and improve its service without saying whether that includes training";

/**
 * The trial's label for pictures and clips made through kie.ai: the model, that its weights are open (with the
 * licence), where it went and what kie keeps, and what an install does instead.
 */
export function kieTrialLabel(work: Work, modelName: string, licence: string): string {
  const local = work === "video" ? (OPEN_LOCAL.video ?? "an open model") : `the same open model (${modelName})`;
  return `Made by ${modelName} (open weights, ${licence}) ${KIE_DATA_PHRASE}. On your own server this runs on ${local} and nothing leaves your office.`;
}

/**
 * Ask → Code workspace. `warning` is what a person must read before connecting a GitHub/GitLab repository or
 * uploading code on Inferazo Cloud (owner wording, 17 Dec 2026); an install has none. `where` is the one-line
 * footer: where the agent's model runs and where the code is kept.
 */
export function codeWorkspaceNotice(mode: Mode, o: WhereOpts = {}): { warning: string | null; where: string } {
  const m = modelLabel(o.model);
  if (mode === "onprem") {
    return {
      warning: null,
      where: o.cloud
        ? `Your admin chose OpenRouter for coding, so the agent's requests go to an open model (${m}) through ${ZDR_PHRASE}. The code stays on your office's server.`
        : "The agent, its model and your code stay on your office's own server.",
    };
  }
  return {
    warning: `On app.inferazo.com, code you connect is processed by ${m} through OpenRouter's zero-data-retention providers and stored in your workspace until you delete it.`,
    where: `The agent runs in a locked sandbox on our server; its requests go to an open model (${m}) through ${ZDR_PHRASE}. Your code stays in your workspace until you delete the project.`,
  };
}

/**
 * Ask → Create: where a carousel or video is drafted, rendered and voiced, for this mode. The render itself always
 * runs on the server (a sealed container with no network); only the draft's text, narration and made pictures may go
 * to a hosted model in the trial.
 */
export function createPrivacy(mode: Mode, o: WhereOpts & { narration?: boolean; pictures?: boolean } = {}): string {
  const m = modelLabel(o.model);
  if (mode === "onprem") {
    return o.cloud
      ? `Your admin chose OpenRouter for Ask, so the draft's text is written by an open model (${m}) through ${ZDR_PHRASE}. Pictures, narration, captions and the render stay on your office's server.`
      : "Drafted by your office's own model and rendered on your office's server in a sealed container with no network; narration, captions and pictures are made on the same server. Nothing leaves your office.";
  }
  const parts = [
    `The draft is written by an open model (${m}) through ${ZDR_PHRASE}, and rendered on our server in a sealed container with no network.`,
  ];
  if (o.narration) parts.push(`Narration is spoken by Kokoro 82M (open weights) through ${ZDR_PHRASE}.`);
  if (o.pictures) parts.push(`Pictures it makes for you are made by Z-Image Turbo (open weights) ${KIE_DATA_PHRASE}.`);
  parts.push("Captions come from our own speech-to-text; your audio does not go to an outside AI company.");
  return parts.join(" ");
}

/**
 * Where an app's data goes, for the Apps catalog. `external`: the app is a company's service (Microsoft, Google,
 * Slack, Xero...), so connecting it sends that app's data to it and back through this server.
 */
export function appDataLabel(mode: Mode, app: string, external: boolean): string {
  if (mode === "saas")
    return external
      ? `What bots read or send with ${app} passes through app.inferazo.com and ${app}'s own servers.`
      : `What bots read with ${app} passes through app.inferazo.com.`;
  return external
    ? `Your server talks to ${app} directly with your office's own keys; nothing goes through Inferazo.`
    : "Stays on your network.";
}
