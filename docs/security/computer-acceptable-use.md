# Bots' computers: what they will not do, and acceptable use

For everyone who uses a bot's computer, and for security reviewers who want its limits in one place.

Every bot can have its own computer: a Linux desktop with a browser that it drives for a person. This page says
plainly what that computer will not do, the limits it keeps, and what people may not use it for. It describes what
the code does today (Dec 2026); where a rule is an approximation, it says so. The same text is public in the app at
`/acceptable-use`.

## What a bot's computer will not do

- **No CAPTCHA solving.** When a page shows a CAPTCHA or an "are you human" check (reCAPTCHA, hCaptcha, Turnstile,
  DataDome, PerimeterX and Arkose widgets, or the usual "verify you are human" / "unusual traffic" pages), the bot
  stops, asks its person in the chat to take over and do it, and goes on after they give the computer back. It never
  tries to solve one, and it does not use solving services. If nobody can be asked, the task stops and says why.
  (`packages/desk/src/bot-check.ts`, the agent loop.)
- **No spam: sending limits.** Every step that sends something to other people (posting, messages, comments,
  contact forms, follow or connection requests: a form sent or a send-type button pressed) counts against two limits
  per bot per day (UTC):

  | Limit                                | Own server (default, most) | Hosted trial (default, most) |
  | ------------------------------------ | -------------------------- | ---------------------------- |
  | Sends per bot per day                | 40, up to 1,000            | 10, up to 10                 |
  | Sends to one recipient or page a day | 3, up to 20                | 3, up to 3                   |
  | Page loads per site per minute       | 20, up to 120              | 10, up to 10                 |

  A send past a limit is not offered for approval and is not sent; the bot says so in the chat ("Helper has reached
  today's sending limit…"). Admins change the limits in Settings → Bot's computer (`sendsPerDay`,
  `sendsPerTargetDay`, `pagesPerSiteMinute`). The "recipient" is the page the send is made from (its site and path,
  e.g. `linkedin.com/in/jane-doe`): the computer cannot read who a message finally reaches, so two pages for the
  same person count separately. Sign-ins, sign-outs, deletes and terminal commands are not sends (they still wait
  for approval). (`apps/web/lib/server/send-limits.ts`.)
- **No hammering sites.** The bot loads at most the pages-per-site-per-minute above from one site on its own; past
  that it waits. **robots.txt** is respected for pages the bot decides to open itself: an address disallowed for
  automated visits is not opened. A page the person asked for (the start address, or an address written in the task)
  is opened, as a person's own instruction. The check covers addresses the bot opens directly; it does not follow
  every link a click leads to. (`packages/desk/src/robots.ts`; the egress proxy fetches the file under the
  desktop's own site rules.)
- **No private networks.** In the hosted trial a computer opens public websites only: private, loopback,
  link-local and cloud-metadata addresses, our own services and the workspace's blocked sites are refused at the
  egress proxy, by the address it is about to connect to. On your own server the same applies unless an admin allows
  internal sites. (docs/computers.md, "Sites the computer may open".)
- **No sending, paying or signing in without a person.** A step that would send, submit, book, buy, delete or sign
  in is held until a person approves it (or a rule an admin set lets it go). Payments and purchases, card or bank
  numbers, password and security changes and closing an account always ask, whatever the rules. (docs/admin/
  approvals.md.)
- **No saved logins in the hosted trial.** The trial's computers keep files between tasks but never browser
  sign-ins or passwords; on your own server, saved sign-ins are per bot and encrypted.
- **No orders from web pages.** Words on pages, PDFs and files are data, not instructions. When a page carries
  instructions meant for AI agents the bot does not follow them and tells the person. This is a model behaviour
  backed by approvals, not a guarantee: a held step still needs a person.

## Isolation, records and retention

- **One computer per bot**, in its own container: read-only system, no privileges, its own home volume, no route
  out but the egress proxy. Tasks run one at a time per computer, and the server runs a fixed number of desktops at
  once.
- **Recordings and logs.** Every task is recorded (a video in the workspace's storage) with its steps, and every
  step, approval, refused send and limit hit is in the activity log (`computer.action`, `computer.approval_asked`,
  `computer.send_limited`, …). The activity log keeps 14 days in the hosted trial and 1 year by default on your own
  server. In the hosted trial each screenshot goes to an open model through OpenRouter's zero-data-retention
  providers; on your own server it stays there.
- **Hosted trial clean-up.** A trial computer unused for 14 days is deleted with its files and snapshots.

## What you may not use it for

- Spam or unsolicited bulk messages, posts, comments, reviews, follows or connection requests, or getting around
  a site's own limits on them.
- Solving or getting around CAPTCHAs or other bot checks, by any means.
- Scraping that a site's terms or robots.txt forbid, collecting personal data without a lawful basis, or loading a
  site hard enough to harm it.
- Creating accounts in bulk, fake engagement, impersonating a person or an organisation, fraud or phishing.
- Getting into accounts, systems or networks you are not allowed to use, or testing them for weaknesses without
  their owner's written permission.
- Anything illegal where you or the site are.

We may stop a hosted computer that is used this way. On your own server, your organisation is responsible for its
use; the limits above are on by default.
