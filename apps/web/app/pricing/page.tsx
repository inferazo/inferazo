import { loadConfig } from "@inferazo/core";
import { CLOUD_DESKTOPS, PAID_PLANS, PLANS, TOPUP_PACKS } from "@inferazo/core/plans";
import type { Metadata } from "next";

export const metadata: Metadata = { title: "Inferazo Cloud pricing" };
export const dynamic = "force-dynamic";

/**
 * Public (no sign-in): Inferazo Cloud's plans, from packages/core/src/plans.ts (the one place prices live), and the
 * questions people ask before paying. Same look as the app (globals.css).
 */
const money = (n: number) => `$${n.toLocaleString("en-US")}`;

const FAQ: [string, string][] = [
  [
    "Is my data private?",
    "Your workspace is yours alone: other customers can never see it, and we do not read it or train models on it. Models are called only through zero-data-retention providers. Saved logins and Vault values are encrypted, filled into a page only when a task needs them, and never shown to the model.",
  ],
  [
    "Can I take my data with me?",
    "Yes, any time, in every state of your account (also after a plan ends): Settings → Plan & billing → Export workspace gives you one zip of everything. Vault values come encrypted to a passphrase you choose.",
  ],
  [
    "Is self-hosting really free?",
    "Yes, forever. Inferazo is open source (Apache-2.0). On your own server there are no plans, no limits from us and nothing to pay; your chats, files and models never leave it. The export moves straight onto your own install.",
  ],
  [
    "Can I cancel any time?",
    "Yes. Cancel in Settings → Plan & billing: everything keeps working until the end of the period you paid for, then the workspace is read-only and you can still export it. No questions, no fees.",
  ],
  [
    "What happens when I run out?",
    "Bots stop and say so in the chat with a link to top up or upgrade. We never charge for overage: you only pay for what you choose to buy.",
  ],
  [
    "What does a computer-hour count?",
    "The time a bot's desktop is running a task for you, by the minute. Reading your chats or waiting costs nothing.",
  ],
];

export default function Pricing() {
  // TRIAL_DAYS=0 (the hosted service since 20 Dec 2026): no free trial, every cloud workspace needs a plan.
  const trialDays = loadConfig().trialDays;
  return (
    <main style={{ maxWidth: 1040, margin: "40px auto", padding: "0 20px", lineHeight: 1.55 }}>
      <h1>Inferazo Cloud</h1>
      <p>
        A private bot with its own computer, hosted by us. Or run the same open-source software on your own server, free
        forever.
      </p>
      <p>
        <a className="btn" href="/cloud/start">
          {trialDays > 0 ? `Start the ${trialDays}-day free trial` : "Get started"}
        </a>
      </p>

      <div className="cards" style={{ marginTop: 20 }}>
        {PAID_PLANS.map((id) => {
          const p = PLANS[id];
          const l = p.limits;
          return (
            <div className="card" key={id}>
              <h3>{p.name}</h3>
              <p>
                <b style={{ fontSize: 22 }}>{money(p.monthlyUsd)}</b> a month
                <br />
                <span className="note">or {money(p.yearlyUsd)} a year (2 months free)</span>
              </p>
              {p.perSeatMonthlyUsd ? (
                <p className="note">
                  {l.seatsIncluded} members included, then {money(p.perSeatMonthlyUsd)} a month each
                </p>
              ) : null}
              <p className="note">{p.tagline}</p>
              <ul style={{ paddingLeft: 18 }}>
                <li>{l.computerHoursPerMonth} computer-hours a month</li>
                <li>{money(l.aiUsdPerMonth)} of AI usage a month</li>
                <li>
                  {l.concurrentDesktops} desktop{l.concurrentDesktops === 1 ? "" : "s"} at once
                </li>
                <li>{l.bots === null ? "Unlimited bots" : `${l.bots} bots`}</li>
                <li>{l.routines === null ? "Unlimited routines" : `${l.routines} routines`}</li>
                <li>{l.storageGb} GB of files</li>
                <li>Vault and saved logins</li>
                <li>Bot email addresses</li>
                <li>Browse from your own connection (Inferazo Connect)</li>
                <li>Up to {l.sendsPerDay} sends a day per bot</li>
              </ul>
              <a className="btn" href={`/cloud/start?plan=${id}`}>
                Choose {p.name}
              </a>
            </div>
          );
        })}
        <div className="card">
          <h3>Your own server</h3>
          <p>
            <b style={{ fontSize: 22 }}>Free</b>
            <br />
            <span className="note">open source, Apache-2.0</span>
          </p>
          <p className="note">Everything, with no limits from us, on hardware you control.</p>
          <ul style={{ paddingLeft: 18 }}>
            <li>Your models, chats and files stay with you</li>
            <li>As many bots, desktops and members as your hardware runs</li>
            <li>
              Optional cloud desktops: {money(CLOUD_DESKTOPS.monthlyUsd)} a month with{" "}
              {CLOUD_DESKTOPS.computerHoursPerMonth} computer-hours
            </li>
          </ul>
          <a className="btn g" href="https://github.com/inferazo/inferazo">
            Install it
          </a>
        </div>
        <div className="card">
          <h3>Private</h3>
          <p>
            <b style={{ fontSize: 22 }}>Priced for your setup</b>
            <br />
            <span className="note">a dedicated server, run by us</span>
          </p>
          <p className="note">For banks, clinics, law firms and anyone whose data can't share a machine.</p>
          <ul style={{ paddingLeft: 18 }}>
            <li>Your own GPU server with open models chosen and tested for your work</li>
            <li>No other customer on the machine; no cloud model calls unless you allow them</li>
            <li>As many bots, desktops and members as the server runs</li>
            <li>Setup, updates and model testing by us</li>
          </ul>
          <a className="btn g" href="https://inferazo.com/contact.html">
            Contact us
          </a>
        </div>
      </div>

      {trialDays > 0 && (
        <>
          <h2>Free trial</h2>
          <p>
            {trialDays} days, no card. {PLANS.trial.limits.computerHoursPerMonth} computer-hours and{" "}
            {money(PLANS.trial.limits.aiUsdPerMonth)} of AI usage; public websites only and no saved logins. After the
            trial your workspace is read-only until you choose a plan, and you can export it any time.
          </p>
        </>
      )}

      <h2>Top-ups</h2>
      <p>Prepaid, for the current month, never automatic:</p>
      <ul>
        {TOPUP_PACKS.map((t) => (
          <li key={t.id}>
            {t.label}: {money(t.priceUsd)}
          </li>
        ))}
      </ul>

      <h2>Questions</h2>
      {FAQ.map(([q, a]) => (
        <div key={q} style={{ marginBottom: 14 }}>
          <h3>{q}</h3>
          <p>{a}</p>
        </div>
      ))}
      <p className="note">
        Prices in US dollars; taxes are added at checkout where they apply. Payments are handled by our merchant of
        record. <a href="/acceptable-use">What bots' computers will not do</a>.
      </p>
    </main>
  );
}
