# Backups and restore

For the person responsible for the office's data on the Inferazo server.

Inferazo has two kinds of backup. Use both.

|           | Encrypted backups (in the app)                                                                               | Server-level dump (by hand)             |
| --------- | ------------------------------------------------------------------------------------------------------------ | --------------------------------------- |
| Made by   | Admin → Backups, nightly or on demand                                                                        | You, with `pg_dump` and `tar`           |
| Holds     | Every row of the workspace and every file under its folder, with a manifest of row counts and file checksums | The whole database and the files volume |
| Encrypted | Yes, to the admins' key. The server cannot open them.                                                        | No; protect them yourself               |
| Restore   | **Test a restore** checks a backup; a full restore into a server is not available yet                        | `pg_restore` and `tar` (below)          |

## Encrypted backups (Admin → Backups)

1. Press **Make the backup key**. The server makes a key pair, keeps only the public half and shows the private key
   once. Download it and store it away from the server (a password manager or a safe). Without it no one can open a
   backup, the server included.
2. Choose the **nightly hour**. A timer in the web app checks every 10 minutes; once the hour has passed and there is
   no good backup since then today, it makes one, so a restart after the hour still catches up.
   (`BACKUP_SCHEDULER=0` turns the timer off.)
3. **Keep** sets how many good backups stay (default 30). Older files are deleted and listed as pruned.

Backups are written to `BACKUP_TARGET_DIR` on the host (default `infra/backups/`), in a folder named after the
workspace's id, one `.izb` file each. Point it at
a NAS or USB disk. The search index and model files are not in the backup: the index is rebuilt from the documents,
and models come from your model server.

**Test a restore** asks for the private key, decrypts a backup into a scratch folder, checks the encryption tag,
every file's checksum and every table's row count against the manifest, then deletes the scratch folder. Live data
is never touched and the key is not stored. Do this after the first backup and then every few months.

The acceptance report also runs a throwaway backup and restore check.

## Server-level dump

Run this before every update (the update steps below include it) and on a schedule of your choice:

```bash
cd /opt/inferazo
C="docker compose -f infra/docker-compose.onprem.yml --env-file infra/.env.onprem"
B=/srv/inferazo-dumps/$(date +%F); mkdir -p "$B"
# Database: a consistent dump while running
$C exec -T postgres pg_dump -U inferazo -Fc inferazo > "$B/pg.dump"
# Files
docker run --rm -v inferazo_files:/f:ro -v "$B":/b alpine tar czf /b/files.tgz -C /f .
# The content key store (one key file per workspace; without it the encrypted content can't be opened)
docker run --rm -v inferazo_keys:/k:ro -v "$B":/b alpine tar czf /b/keys.tgz -C /k .
# The settings file (holds the keys that open sealed secrets)
cp infra/.env.onprem "$B/env.onprem"; chmod 600 "$B/env.onprem"
```

Check the dump is not empty (`ls -l "$B"`). Keep these copies encrypted or on encrypted disks, and keep `keys.tgz`
and `env.onprem` apart from `pg.dump` and `files.tgz`: the content in the dump and files is encrypted
([Encryption at rest](../security/encryption-at-rest.md)), and those two are what open it.

## Restore from a server-level dump

On the same or a new server with the same `infra/.env.onprem`:

```bash
C="docker compose -f infra/docker-compose.onprem.yml --env-file infra/.env.onprem"
$C up -d postgres
$C exec -T postgres pg_restore -U inferazo -d inferazo --clean < "$B/pg.dump"
docker run --rm -v inferazo_files:/f -v "$B":/b alpine sh -c 'cd /f && tar xzf /b/files.tgz'
docker run --rm -v inferazo_keys:/k -v "$B":/b alpine sh -c 'cd /k && tar xzf /b/keys.tgz && chown 1000:1000 . *.json'
$C up -d
```

Then rebuild the search index by re-adding the documents. A command that rebuilds the index from the stored files in
one step is not available yet.

Restore with the **same `APP_SECRET` and `CONNECTOR_SECRET_KEY`**. With different ones the data comes back, but
connector keys, SSO secrets and saved sign-ins cannot be opened (see [Secrets](secrets.md)).

## Migrations only go forward

Each new version may change the database when the web container starts. Rolling back to older images does not undo
that. If an update damaged data, restore the dump you made before it.
