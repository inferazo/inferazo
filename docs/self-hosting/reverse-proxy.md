# DNS, TLS and reverse proxy

For the person who gives the Inferazo server its address and certificate.

## Why you need a host name and HTTPS

You can skip this at first. Inside the office, browsers and the desktop app (0.1.3 and later) work over plain http at
the server's office address, such as `http://192.168.1.20:3000`. The desktop app marks such a server "Office network,
not encrypted" and refuses plain http to public addresses. Set `APP_URL` to that address and `WEB_BIND=0.0.0.0` (or the
server's office address). Anyone on the office network can read plain-http traffic, so add HTTPS when you can. These
need it:

- **Passkeys** are tied to the host name in `APP_URL` and need HTTPS. An IP address cannot hold passkeys. Changing
  the host name later makes existing passkeys stop working.
- **Phone notifications and the installable app** need HTTPS (browsers allow them only on secure pages).
- **SSO, Microsoft 365 and Google** redirect back to `APP_URL`.

Use a name such as `ai.yourfirm.example`. An internal name with a certificate from your own certificate authority
works if every device that opens Inferazo trusts that authority.

## Steps

1. Add a DNS record for the name pointing at the server.
2. Set `APP_URL=https://ai.yourfirm.example` in `infra/.env.onprem`. Set `WEB_BIND=127.0.0.1` if the proxy runs on
   the same host, so the app is reachable only through it.
3. Get a certificate (Let's Encrypt, or your own CA).
4. Configure the proxy as below and reload it.
5. `docker compose ... up -d` so the app picks up the new `APP_URL`.

## nginx example

```nginx
server {
    listen 80;
    server_name ai.yourfirm.example;
    location /.well-known/acme-challenge/ { root /var/www/html; }
    location / { return 301 https://ai.yourfirm.example$request_uri; }
}

server {
    listen 443 ssl http2;
    server_name ai.yourfirm.example;
    ssl_certificate     /etc/letsencrypt/live/ai.yourfirm.example/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/ai.yourfirm.example/privkey.pem;

    add_header Strict-Transport-Security "max-age=31536000" always;
    add_header X-Content-Type-Options nosniff always;
    add_header Referrer-Policy strict-origin-when-cross-origin always;

    # Single uploads are up to 25 MB; big files (Scribe recordings, Library) come in 8 MB parts.
    client_max_body_size 50m;

    # Agent computers: live screens and the admin terminal (WebSockets), only with the computers profile.
    location /desk/ {
        proxy_pass http://127.0.0.1:3090;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        proxy_read_timeout 900s;
        proxy_buffering off;
    }

    # Inferazo Connect: people's own computers carry their bots' browsing (one WebSocket each), computers profile.
    location = /connect/tunnel {
        proxy_pass http://127.0.0.1:3130;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        proxy_read_timeout 3600s;
        proxy_buffering off;
    }

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Proto https;
        # Overwrite, don't append: the sign-in rate limit trusts this header.
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header X-Real-IP $remote_addr;
        # Answers stream, and document reading runs inside the upload request.
        proxy_read_timeout 300s;
        proxy_send_timeout 300s;
        proxy_buffering off;
    }
}
```

What matters in it:

- **WebSockets** (`Upgrade` and `Connection` headers): live screens, the terminal, and Code previews with live reload
  use them.
- **`proxy_buffering off`** and long timeouts: answers stream as they are written; uploads are read in the request.
- **`X-Forwarded-For` set to `$remote_addr`**, not appended to: the sign-in rate limit trusts this header.
- This is the configuration app.inferazo.com runs behind (`infra/nginx/app.inferazo.com.conf`), with your name and
  the on-prem ports.
- **Code previews** need nothing extra: the app proxies them itself under `/ask/code/preview/`. Only if you set
  `CODE_PREVIEW_DOMAIN` do you need a wildcard DNS name and certificate for `*.<that domain>`.

## The `/pf/` path: don't add frame or CSP headers

Built pages (Pages) are served from `/pf/...` and `/pf/s/...` with their own strict Content-Security-Policy and are
shown inside the app in a sandboxed frame. **Do not add `X-Frame-Options` or your own `Content-Security-Policy` to
these paths.** If your proxy adds such headers globally, exclude `/pf/`, or built pages show blank.

## Paths that outside services call

Open these to the internet only if you use the feature:

| Path                                                                                 | Who calls it                                                                                          |
| ------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------- |
| `/api/hooks/<token>`                                                                 | Webhook triggers (your other systems).                                                                |
| `/api/chat/slack/<id>/events`, `/api/chat/slack/<id>/actions`                        | Slack (not needed with Socket Mode).                                                                  |
| `/api/chat/teams/<id>/messages`                                                      | Microsoft Teams (Bot Framework).                                                                      |
| `/api/chat/whatsapp/<id>/webhook`                                                    | WhatsApp Business (Meta).                                                                             |
| `/api/chat/telegram/<id>/webhook`                                                    | Telegram (not needed with long polling).                                                              |
| `/api/chat/github/<id>/webhook`                                                      | GitHub App (issues and pull requests).                                                                |
| `/connectors/callback/...`, `/api/auth/sso/callback`, `/api/code/oauth/.../callback` | The person's browser after signing in elsewhere; it only needs to reach the server, not the internet. |
| `/scim/v2`                                                                           | Your identity provider, if it provisions people from the cloud.                                       |
| `/connect/tunnel`, `/api/connect/pair`, `/api/connect/ticket`                        | Inferazo Connect on staff computers at home ([own connection](../guides/own-connection.md)).          |

Everything else can stay on the office network or VPN.
