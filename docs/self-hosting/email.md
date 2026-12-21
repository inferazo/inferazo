# Email

For the person who connects Inferazo to the office's mail server.

Inferazo sends mail for: sign-in links, invitations, scheduled report pages, alerts to admins (for example a broken
site playbook or a spending limit) and bots' email replies. It can also receive mail for bots.

## Sending

Set in `infra/.env.onprem`:

```bash
MAIL_TRANSPORT=smtp
SMTP_URL=smtp://inferazo%40yourfirm.example:password@mail.yourfirm.example:587
```

- `smtp://…:587` uses STARTTLS when the server offers it; `smtps://…:465` uses TLS from the start.
- Encode special characters in the user name and password (`@` is `%40`).
- Both `web` and `worker` get `MAIL_TRANSPORT` and `SMTP_URL` from the compose file.

Until mail is set up (`MAIL_TRANSPORT=log`, the default), nothing is delivered and each message, sign-in links
included, is written to the container log:

```bash
docker compose -f infra/docker-compose.onprem.yml --env-file infra/.env.onprem logs web | grep "mail link"
```

A sign-in link works once and expires after 10 minutes.

### The sender address

`MAIL_FROM` sets the sender (default `Inferazo <no-reply@localhost>`). **The on-prem compose file does not pass
`MAIL_FROM` to the containers yet**, so mail goes out from the default address unless you add
`MAIL_FROM: ${MAIL_FROM}` under `environment:` for `web` and `worker` in the compose file (see the note in
[Configuration](configuration.md#how-the-settings-file-reaches-the-containers)). Many mail servers refuse a sender
at `localhost`; if sign-in mail does not arrive, check this first.

## Bot email addresses

Each bot can have its own address; mail to it starts the bot, which can answer (a person approves the first email
to anyone new), file it, add a task or ask its person. Sending rules, the inbound webhook (Cloudflare, SendGrid,
Mailgun, Postfix), a catch-all IMAP mailbox and SPF/DKIM/DMARC notes: [Bot inbox](../bot-inbox.md). On your own
server pick one way in **Bots → Bot email**; the two classic ones:

**(a) A mailbox on your mail server (no DNS change).** Create one mailbox, for example `bots@yourfirm.example`, add it
under Admin → Apps as an IMAP/SMTP mailbox and pick it in Bots → Bot email. Bots get plus-addresses
(`bots+clerk@yourfirm.example`). Your mail server must deliver plus-addresses to the mailbox (Exchange: turn on plus
addressing; Postfix: `recipient_delimiter = +`).

**(b) This server receives mail for a domain**, for example `bots.yourfirm.example`:

1. DNS: `bots.yourfirm.example. MX 10 inferazo.yourfirm.example.`, and add your relay to that domain's SPF record.
2. In `infra/.env.onprem`:

   ```bash
   BOTMAIL_SMTP_PORT=2525
   BOTMAIL_SMTP_HOSTNAME=inferazo.yourfirm.example
   BOTMAIL_SMTP_BIND=0.0.0.0
   BOTMAIL_SMTP_PUBLIC_PORT=25
   ```
3. For STARTTLS, put `key.pem` and `cert.pem` in `infra/botmail-tls/` and set
   `BOTMAIL_SMTP_TLS_KEY=/run/botmail-tls/key.pem` and `BOTMAIL_SMTP_TLS_CERT=/run/botmail-tls/cert.pem`.

The listener accepts only bot addresses (others get 550), messages up to 25 MB (`BOTMAIL_SMTP_MAX_BYTES`) and 20
recipients, and refuses mail
that fails DMARC, or fails SPF with no passing DKIM signature.

Replies go out through `BOTMAIL_SMTP_URL`, or `SMTP_URL` when that is empty, or a provider's API
(`BOTMAIL_SEND_API=resend`, `BOTMAIL_SEND_API_KEY`). What bots answer and never
answer is in [Bots](../guides/bots.md#bot-email).
