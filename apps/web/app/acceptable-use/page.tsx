import type { Metadata } from "next";
import { SEND_LIMITS } from "@/lib/send-limit-defaults";

export const metadata: Metadata = { title: "Bots' computers: acceptable use and security" };

/**
 * Public (no sign-in): what a bot's computer will not do and what people may not use it for. Kept in step with
 * docs/security/computer-acceptable-use.md; the numbers come from the code (computer-settings.ts SEND_LIMITS).
 */
export default function AcceptableUse() {
  const own = SEND_LIMITS.onprem;
  const trial = SEND_LIMITS.saas;
  const row = (label: string, a: readonly [number, number], b: readonly [number, number]) => (
    <tr>
      <td>{label}</td>
      <td>
        {a[0]}, up to {a[1].toLocaleString("en-GB")}
      </td>
      <td>
        {b[0]}, up to {b[1]}
      </td>
    </tr>
  );
  return (
    <main style={{ maxWidth: 760, margin: "40px auto", padding: "0 20px", lineHeight: 1.55 }}>
      <h1>Bots' computers: what they will not do</h1>
      <p>
        Every bot can have its own computer: a Linux desktop with a browser that it drives for a person. This page says
        what that computer will not do, the limits it keeps, and what you may not use it for.
      </p>

      <h2>It will not</h2>
      <ul>
        <li>
          <b>Solve CAPTCHAs or bot checks.</b> When a page shows a CAPTCHA or an "are you human" check, the bot stops
          and asks its person to take over and do it, then goes on. It never tries to solve one and uses no solving
          service. If nobody can be asked, the task stops and says why.
        </li>
        <li>
          <b>Spam.</b> Every step that sends something to other people (a post, message, comment, contact form, follow
          or connection request) counts against daily limits. A send past a limit is not sent, and the bot says so in
          the chat. The recipient is counted as the page the send is made from.
        </li>
        <li>
          <b>Hammer sites.</b> It loads only so many pages a minute from one site, and it respects robots.txt for pages
          it decides to open on its own (a page you ask for is opened as your instruction).
        </li>
        <li>
          <b>Reach private networks</b> in the hosted service: private, loopback, link-local and cloud-metadata
          addresses, our own services and sites your workspace blocked are refused by the address it is about to connect
          to. On your own server, internal sites only when an admin allows them.
        </li>
        <li>
          <b>Send, pay or sign in without a person.</b> Those steps wait for approval (or a rule your admin set).
          Payments, card or bank numbers, password and security changes and closing an account always ask.
        </li>
        <li>
          <b>Keep your logins in the hosted service.</b> Hosted computers keep files between tasks, never browser
          sign-ins or passwords.
        </li>
        <li>
          <b>Take orders from web pages.</b> Words on pages and in files are data, not instructions; when a page carries
          instructions for AI agents the bot tells you instead of following them.
        </li>
      </ul>

      <h2>Limits</h2>
      <table>
        <thead>
          <tr>
            <th style={{ textAlign: "left" }}>Per bot</th>
            <th style={{ textAlign: "left" }}>Your own server</th>
            <th style={{ textAlign: "left" }}>Hosted</th>
          </tr>
        </thead>
        <tbody>
          {row("Sends a day", own.sendsPerDay, trial.sendsPerDay)}
          {row("Sends to one recipient a day", own.sendsPerTargetDay, trial.sendsPerTargetDay)}
          {row("Page loads per site a minute", own.pagesPerSiteMinute, trial.pagesPerSiteMinute)}
        </tbody>
      </table>

      <h2>Isolation and records</h2>
      <p>
        Each bot's computer runs in its own locked-down container with no route out but our filtering proxy, one task at
        a time. Every task is recorded with its steps, and every step, approval and refused send is in the workspace's
        activity log (14 days in the hosted service; 1 year by default on your own server). In the hosted service each
        screenshot goes to an open model through zero-data-retention providers; on your own server it stays there. A
        hosted computer unused for 14 days is deleted.
      </p>

      <h2>You may not use it for</h2>
      <ul>
        <li>Spam or unsolicited bulk messages, posts, comments, reviews, follows or connection requests.</li>
        <li>Solving or getting around CAPTCHAs or other bot checks, by any means.</li>
        <li>
          Scraping a site's terms or robots.txt forbid, collecting personal data without a lawful basis, or loading a
          site hard enough to harm it.
        </li>
        <li>Bulk account creation, fake engagement, impersonation, fraud or phishing.</li>
        <li>Getting into accounts, systems or networks you may not use, or testing them without written permission.</li>
        <li>Anything illegal where you or the site are.</li>
      </ul>
      <p>
        We may stop a hosted computer used this way. On your own server, your organisation is responsible for its use.
      </p>
    </main>
  );
}
