# Install with Docker Compose

For the person installing Inferazo on the office's own server.

This page installs the on-prem edition: one workspace, invite-only, answering with your own model. It takes about
half an hour once the model server is running. Read [Requirements](requirements.md) first.

## 1. Get the files

Clone the Inferazo Stack repository onto the server, for example into `/opt/inferazo`. The compose file, the search
settings, the update keys and the update script all live in it:

```bash
sudo mkdir -p /opt/inferazo && sudo chown "$USER" /opt/inferazo
git clone https://github.com/inferazo/inferazo /opt/inferazo
cd /opt/inferazo
```

The code is open source (Apache-2.0). The images it runs come from GHCR; until they are public, your Inferazo
contact gives you read access to the image registry.

## 2. Start a model server

Inferazo does not ship or start the language model. Run one on this server or another machine on the office network,
for example:

- **llama.cpp:** `llama-server -m <model>.gguf --host 0.0.0.0 --port 8000` (OpenAI API at `http://<host>:8000/v1`).
- **vLLM:** `vllm serve <model> --host 0.0.0.0 --port 8000` (`http://<host>:8000/v1`).
- **Ollama:** `http://<host>:11434/v1`.

Use the server's network address, not `localhost`: inside a container, `localhost` is the container itself. Check it
answers from the Inferazo server:

```bash
curl http://192.168.10.40:8000/v1/models
```

Note the model's name as the server lists it. More in [Models](models.md).

## 3. Write the settings file

```bash
cp infra/.env.example infra/.env.onprem
chmod 600 infra/.env.onprem
```

The example file is written for development. Lines the on-prem compose file does not name (`INFERAZO_MODE`,
`DATABASE_URL`, `BOT_SANDBOX`, `MAIL_FROM` and others) are ignored; you can delete them. Fill in at least these (the
compose file refuses to start without the first five):

```bash
APP_SECRET=$(openssl rand -base64 32)
BETTER_AUTH_SECRET=$(openssl rand -base64 32)
POSTGRES_PASSWORD=$(openssl rand -hex 24)
APP_DB_PASSWORD=$(openssl rand -hex 24)
LOCAL_MODEL_URL=http://192.168.10.40:8000/v1
LOCAL_MODEL_NAME=qwen4-35b-a3b          # the name your model server lists
APP_URL=https://ai.yourfirm.example     # the address people will type
CONNECTOR_SECRET_KEY=$(openssl rand -base64 32)
```

Run the `openssl` commands yourself and paste the values; the file is not a shell script. Keep a copy of the whole
file somewhere safe outside the server: backups and saved connector keys cannot be opened without the secrets in it.
See [Secrets and key rotation](secrets.md).

For sign-in links by email, also set `MAIL_TRANSPORT=smtp`, `SMTP_URL` and `MAIL_FROM` ([Email](email.md)). You can
leave mail for later: with the default `MAIL_TRANSPORT=log` the sign-in link is printed in the web container's log.

Every other setting is in [Configuration reference](configuration.md).

## 4. Get the images

The compose file pulls the public `ghcr.io/inferazo/inferazo-stack-*` images at the tag in `INFERAZO_TAG` (default
`latest`; a commit's short SHA pins a version). No login is needed. Each image is built for both amd64 (Intel/AMD)
and arm64 (ARM servers, Apple-silicon Macs) by `.github/workflows/images.yml` in this repository, so Docker picks the
right one. To build them yourself instead, add `-f infra/docker-compose.build.yml`.

`docker compose pull` fetches the images of the services in the compose file. Three more images are started on
demand and are not pulled by it; see [Optional services](profiles.md#images-the-compose-file-does-not-pull).

Or build the images on this machine instead (needs more disk and time):

```bash
docker compose -f infra/docker-compose.onprem.yml -f infra/docker-compose.build.yml --env-file infra/.env.onprem build
```

## 5. Start

```bash
docker compose -f infra/docker-compose.onprem.yml --env-file infra/.env.onprem up -d
```

To also run agent computers and the meeting bot, add the `computers` profile (see [Optional services](profiles.md)):

```bash
docker compose -f infra/docker-compose.onprem.yml --env-file infra/.env.onprem --profile computers up -d
```

The web container runs the database migrations each time it starts, then serves on port 3000 (change with
`WEB_PORT`, and the bind address with `WEB_BIND`). Check it:

```bash
curl -s http://127.0.0.1:3000/api/health     # {"ok":true}
docker compose -f infra/docker-compose.onprem.yml --env-file infra/.env.onprem ps
```

The `bot-sandbox` and `code-workspace` containers exit straight away. That is expected: they are only there so their
images are on the server. The worker starts one sandbox per bot run.

## 6. Put HTTPS in front

Point a host name at the server and put a reverse proxy with a TLS certificate in front of port 3000. Passkeys, phone
notifications and the installable app need HTTPS and a host name. See [DNS, TLS and reverse proxy](reverse-proxy.md).

## 7. First sign-in

Open `APP_URL` and type your email. **The first person to sign in owns the workspace**; everyone after that needs an
invitation.

Without mail set up, read the link from the log (it works once and expires in 10 minutes):

```bash
docker compose -f infra/docker-compose.onprem.yml --env-file infra/.env.onprem logs web | grep "mail link"
```

Name the workspace on the next screen.

## 8. Finish in the app

1. **Admin → Setup wizard** (`/setup`): checks the hardware, records the model, switches on packs, and starts an
   acceptance run.
2. **Admin → Settings → Model sources**: check that Ask uses this server's model.
3. **Admin → Backups**: make the backup key and download it. Pick the nightly hour.
4. **Admin → Users**: invite people.
5. **Admin → Acceptance report**: read the result before people rely on it.

Then follow [Your first 15 minutes](../getting-started/first-15-minutes.md).

## Check the Docker socket

Only one container, `docker-proxy`, may mount `/var/run/docker.sock`. Everything that starts sandboxes talks to that
proxy, which allows only Inferazo's sandbox images with fixed limits. Check after installing and after every update:

```bash
for c in $(docker ps -aq --filter label=com.docker.compose.project=inferazo); do
  docker inspect --format '{{.Name}} {{.HostConfig.Binds}}' "$c"
done | grep docker.sock
```

It must print only the `docker-proxy` container.
