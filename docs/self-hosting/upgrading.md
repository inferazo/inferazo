# Upgrading and rollback

For the person who keeps the Inferazo server up to date.

There are two ways to update: signed update bundles approved in the app, or by hand with Docker Compose. Either way,
make a [server-level dump](backups.md#server-level-dump) first.

## Signed updates (Admin → Updates)

An update bundle lists a version (`YYYY.MM` or `YYYY.MM.n`), release notes, what changed, re-test results, and every
image pinned by its `sha256` digest. It is signed with Ed25519. The server trusts only the public keys in
`infra/update-keys/`.

### One-time setup on the host

The web app has no Docker access, so a script on the host does the install. Add it to the host's cron:

```
*/5 * * * * /opt/inferazo/scripts/apply-update.sh >> /var/log/inferazo-update.log 2>&1
```

It needs `bash`, `python3`, `openssl` 3 and `docker compose`. If the checkout is not at the script's parent folder,
set `INFERAZO_DIR`; set `UPDATES_HOST_DIR` if you moved the updates folder (default `infra/updates`, the folder mounted
at `/updates` in the web container).

### Each update

1. Put the bundle (a `.izu.json` file) in `infra/updates/incoming/`, for example from a USB stick, or upload it on
   the Updates page.
2. Open **Admin → Updates**. Bundles are checked when the page opens. Unsigned, changed, unknown-key, older-than-
   installed and out-of-order bundles are listed as **refused** with the reason.
3. Read the notes and press **Install tonight at 22:00** (or pick another time).
4. At that time the host script re-checks the signature with `openssl`, writes the image digests to
   `infra/.env.images`, runs `docker compose pull` and `up -d` (the web container runs migrations on start), and
   reports back. If that fails it puts the previous image pins back.
5. The page shows the version as installed or failed.

Two limits of the script today:

- It runs Compose without `--profile computers`. If you use agent computers, run the `up -d` command from
  [By hand](#by-hand) with `--profile computers` after a signed update, so `desk-egress` and `desk-proxy` move to
  the new image too.
- It pins the images the compose file can pin (`INFERAZO_IMAGE_WEB`, `_WORKER`, `_PARSER`, `_EMBEDDER`, `_STT`). The
  sandbox images (bot sandbox, desktop, Code sandbox) still follow `INFERAZO_TAG`.

`docker compose pull` still needs to reach the image registry. A fully offline install from a USB stick (loading
images without a registry) is not available yet.

### Rollback

On the Updates page an admin can roll back to an earlier installed version: it is approved and installed the same
way. Database migrations are not undone by a rollback.

## By hand

```bash
cd /opt/inferazo
git pull                                   # compose file, search settings, update keys, scripts
# set INFERAZO_TAG in infra/.env.onprem to the new tag (or leave latest)
C="docker compose -f infra/docker-compose.onprem.yml --env-file infra/.env.onprem"
$C pull
$C up -d
curl -s http://127.0.0.1:3000/api/health
```

Add `--profile computers` to both commands if you use agent computers, and pull the
[images the compose file does not pull](profiles.md#images-the-compose-file-does-not-pull) again. Then run the
[Docker socket check](install.md#check-the-docker-socket).

To roll back by hand, set `INFERAZO_TAG` back to the previous tag and run `pull` and `up -d` again. If a migration in
the newer version damaged data, restore the dump you made before updating.

## After any update

- **Status** page: every service running, the version you expect.
- Run the **acceptance report** again if the model or the model server changed.
