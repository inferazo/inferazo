import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { loadConfig, log, SYSTEM_TENANT } from "@inferazo/core";

export interface Mail {
  to: string;
  subject: string;
  text: string;
  /** Tenant the mail belongs to, for the log line ("-" for sign-in links). */
  tenantId?: string;
}

/**
 * Transports:
 *  - log:    development; prints the message (including sign-in links) to the server log.
 *  - outbox: tests; writes one JSON file per message to MAIL_OUTBOX_DIR.
 *  - smtp:   real delivery through SMTP_URL (the SaaS's or the office's own mail server).
 */
export async function sendMail(m: Mail): Promise<void> {
  const cfg = loadConfig();
  const tenant_id = m.tenantId ?? SYSTEM_TENANT;
  if (cfg.mail.transport === "smtp") {
    if (!cfg.mail.smtpUrl) throw new Error("MAIL_TRANSPORT=smtp needs SMTP_URL");
    const nodemailer = await import("nodemailer");
    const t = nodemailer.createTransport(cfg.mail.smtpUrl);
    await t.sendMail({ from: cfg.mail.from, to: m.to, subject: m.subject, text: m.text });
    log.info("mail sent", { tenant_id, subject: m.subject });
    return;
  }
  if (cfg.mail.transport === "outbox") {
    const dir = process.env.MAIL_OUTBOX_DIR ?? "./.data/outbox";
    await mkdir(dir, { recursive: true });
    const file = path.join(dir, `${Date.now()}-${crypto.randomUUID()}.json`);
    await writeFile(file, JSON.stringify({ ...m, at: new Date().toISOString() }));
    return;
  }
  log.info("mail (log transport, not delivered)", { tenant_id, to: m.to, subject: m.subject, text: m.text });
  // Development convenience: the link on a line of its own, easy to click from the terminal.
  for (const url of m.text.match(/https?:\/\/\S+/g) ?? []) console.log(`\n  mail link for ${m.to}: ${url}\n`);
}
