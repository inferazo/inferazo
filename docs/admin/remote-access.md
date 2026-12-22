# Remote access (using an office's own server from outside)

For an office that runs Inferazo on its own server (on-prem). People can use the app, and the phone web app with its
approval notifications, away from the office. No port is opened in the office firewall, and Inferazo (the company) is
never in the path: the office runs the tunnel itself. app.inferazo.com does not have this page.

Admins manage it in **Settings → Remote access**.

## The three modes

| Mode                  | Who can reach the app                                                                                                   | What leaves the building                                                                                         |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| **Off** (default)     | Computers on the office network, as installed.                                                                          | Nothing. A request that arrives through the remote entry is refused.                                             |
| **Same network only** | Computers and phones on the office network. Admins can add phones with a link or QR code that opens the office address. | Nothing. A request through the remote entry is refused.                                                          |
| **Away from home**    | The office network, and people outside through the remote entry on the office server.                                   | Encrypted traffic between each person's device and the office server, through the relay or VPN the office chose. |

## How it works

```
phone or laptop ──TLS──▶ relay on the office's VPS ──▶ tunnel ──▶ remote entry ──▶ web app
 (anywhere)              (forwards bytes it            (frpc)      (Caddy: ends     (office server)
                          cannot read: frps)                        TLS, marks the
                                                                    request)
```

- **Remote entry** (`remote-ingress`, Caddy): the only way in from outside. TLS ends here, on the office server. It
  adds a secret header (`REMOTE_INGRESS_SECRET`) to every request, which is how the web app knows a request came from
  outside and applies the stricter sign-in rules. Someone outside cannot remove the header; someone in the office who
  forged it would only get the stricter rules.
- **Tunnel** (`remote-tunnel`, frp client): connects _out_ from the office to the relay, so the office firewall stays
  closed. It restarts when the settings change and stops when remote access is switched off.
- **Relay** (frp server on a small VPS the office rents): accepts connections from the internet on ports 80 and 443
  and passes the still-encrypted bytes down the tunnel.

One address is used everywhere. Passkeys, single sign-on and email links are tied to the app's address (`APP_URL`),
so people use the same name in the office and outside, for example `https://ai.yourfirm.com`:

- outside the office the name points at the relay (public DNS);
- inside the office it can point straight at the server (a DNS entry on the office router), or also at the relay.
  When it also points at the relay, office traffic goes out and back in and follows the remote rules.

## Who can see what

| Way to connect                                                                        | Self-hosted | Who can read the traffic                                                                                                                                          | Licences                                                                |
| ------------------------------------------------------------------------------------- | ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| Relay on your own VPS (frp), `--profile remote`                                       | Yes         | Nobody but the office. TLS ends on the office server; the relay and the VPS provider see only encrypted bytes, the addresses that connect and how much they send. | frp Apache-2.0, Caddy Apache-2.0                                        |
| A VPN the office already runs (WireGuard, Headscale, NetBird), `--profile remote-vpn` | Yes         | Nobody but the office. Traffic stays inside the VPN and TLS ends on the office server.                                                                            | Your VPN's own licence, Caddy Apache-2.0                                |
| Cloudflare Tunnel, `--profile remote-cloudflare`                                      | **No**      | **Cloudflare.** TLS ends at Cloudflare, which can read every page, question, answer and file. An explicit opt-in for offices that accept that.                    | cloudflared Apache-2.0; the Cloudflare network is a proprietary service |

Inferazo (the company) is not involved in any of them and receives nothing.

## Setup: relay on your own VPS (recommended)

What the office must run: the usual Inferazo server, plus two small containers on it (the remote entry and the
tunnel), plus one container on a VPS (the relay). Any 1 CPU / 512 MB VPS with a public address is enough.

1. **Name.** Pick a name under a domain the office owns (`ai.yourfirm.com`), point its public DNS record at the VPS,
   and set `APP_URL=https://ai.yourfirm.com` in `infra/.env.onprem`.
2. **Secret.** Add `REMOTE_INGRESS_SECRET=` with the output of `openssl rand -base64 32` to `infra/.env.onprem`.
3. **Start** the web app again and the remote profile:
   `docker compose -f infra/docker-compose.onprem.yml --env-file infra/.env.onprem --profile remote up -d`
4. **Settings → Remote access**: choose _Relay on your own VPS_, enter the relay's address and save. The page then
   shows the relay's settings file (`frps.toml`, with a password made for this install) and the two commands to run
   on the VPS. Open TCP 80, 443 and 7000 in the VPS firewall. Nothing is opened at the office.
5. Choose **Away from home**. The office server obtains a public certificate (Let's Encrypt) through the tunnel by
   itself; the first request can take a minute.
6. **Check the connection** on the same page. It checks, in order: the mode, the address, the entry's secret, the
   tunnel's settings, whether the tunnel is connected to the relay, and whether the address reaches this server.

Certificate choice: _A public certificate_ needs a public name as above. _Your office's own certificate authority_
makes the entry issue certificates from its own CA (Caddy's internal CA); every device must then trust that CA, so it
suits managed laptops more than personal phones.

## Setup: a VPN the office already runs

1. Set `REMOTE_INGRESS_SECRET` as above, and `REMOTE_VPN_BIND` to the server's address on the VPN (for example
   `100.64.0.5`) and `REMOTE_VPN_PORT` (default 8443).
2. `docker compose ... --profile remote-vpn up -d`
3. Settings → Remote access: choose _A VPN your office already runs_, pick the certificate, then **Away from home**.
4. People connect their VPN, then open `https://<the app's name>:8443`. The name must resolve to the server's VPN
   address on VPN devices.

Devices are then gated twice: by the VPN (add and remove them in the VPN's admin) and by Inferazo's device list.

## Setup: Cloudflare Tunnel (opt-in, not self-hosted)

Only if the office accepts that Cloudflare can read the traffic.

1. Create a tunnel in the Cloudflare dashboard, route the app's hostname to `http://remote-ingress:8080`, and copy
   the tunnel's token to `CLOUDFLARE_TUNNEL_TOKEN` in `infra/.env.onprem`. Set `REMOTE_INGRESS_SECRET` as above.
2. `docker compose ... --profile remote-cloudflare up -d`
3. Settings → Remote access: choose _Cloudflare Tunnel (not self-hosted)_, then **Away from home**.

## Devices

**Add a device** gives a link and a QR code that work once, for 48 hours. The person opens it on that device and
taps _Add this device_; the device then holds a long random token in a cookie that scripts cannot read (only its
SHA-256 is stored on the server). The first person to sign in on the device becomes its owner; with _Only for this
person_ filled in, only that person can.

- **iPhone / iPad**: scan the QR code with the Camera, open it in Safari, tap _Add this device_, sign in. For the
  home-screen app and approval notifications: Share → _Add to Home Screen_ (iOS 17 or later carries the sign-in and
  the device over; on older versions open the link again from the home-screen app).
- **Android**: scan the QR code, open it in Chrome, tap _Add this device_, sign in. Menu → _Install app_ for the
  home-screen app and notifications.
- **Laptops**: open the link in the browser the person uses.

The list shows each device, its person, and when and from which address it last signed in from outside. **Revoke**
ends that device's sessions at once and its token stops working. In _Same network only_ the list is a record of the
phones that were set up: on the office network the app cannot tell devices apart, so it is not enforced there.

## Rules for sign-ins from outside

They apply only to requests that came through the remote entry.

| Rule                               | Default                                                 | Notes                                                                                                                                          |
| ---------------------------------- | ------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| Passkey or single sign-on required | On                                                      | An email link is refused. People add a passkey in their profile while in the office ([passkeys](passkeys.md)) or use [single sign-on](sso.md). |
| Only added devices                 | On                                                      | See Devices.                                                                                                                                   |
| Remote session length              | 12 hours                                                | 1 to 168. Office sessions last 7 days. The end is fixed when the person signs in and is not extended.                                          |
| Sign-in rate limit                 | 20 steps per outside address in 10 minutes, 300 overall | On top of the general sign-in limits.                                                                                                          |
| Office sessions do not travel      | Always                                                  | A session signed in at the office and then presented from outside is ended; the person signs in again under the rules above.                   |

The activity log records every sign-in from outside (who, how, device, address), every refusal with its reason,
every device link made, used and revoked, and every settings change. **Revoke all remote sessions** signs out
everyone who signed in from outside, immediately; office sessions are not touched.

## Turning it off

Choose **Off**. The tunnel disconnects within seconds, the remote entry answers 403, and the web app refuses any
request that still arrives through it. To remove the containers: `docker compose ... --profile remote down`.

## Checking a real tunnel

`scripts/remote-e2e.sh` starts five containers (a client that can only reach the relay, the relay, the tunnel, the
remote entry and a stub web app) with config files written by the app's own generators, and checks that the client
gets an answer through the tunnel, that the certificate it sees is the office entry's, that the request is marked
and carries the client's address, and that forged headers are replaced.
