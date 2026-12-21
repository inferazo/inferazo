# Encryption at rest

For the person who runs the server, security reviewers, and developers who add stored content.

Inferazo stores a workspace's chats, bot conversations, memory, documents, files, recordings, meeting audio and
transcripts, bot email and pages encrypted with a key that belongs to that workspace. A copy of the database, the
files folder or a backup is unreadable without the key. The key can live in this server's key store (the default),
in HashiCorp Vault or OpenBao, or, on the Team plan of Inferazo Cloud and on any self-hosted server, in the
workspace's own Vault or OpenBao (bring your own key).

Admins see the state and rotate keys in **Settings → Encryption**.

## What it protects against, and what it does not

Protects against:

- **A stolen disk, volume snapshot or database dump.** Rows hold `e1:…` ciphertext, files start with `IZE1` and
  are encrypted throughout, and the search index holds hashes, not words. The keys are not in the database.
- **A leaked backup.** Backups are encrypted with the backup key already. Inside, the content is also encrypted
  with the workspace key. Once a workspace is deleted, its key is destroyed (crypto-shredding), so its data in older
  backups can never be opened again, even with the backup key.
- **Someone at the hosting provider** who can read the disks or the database but not the running app's memory.
- **With your own key** (bring your own key): Inferazo Cloud staff, and anyone who takes a copy of the hosted
  database. The data keys are wrapped by a key in your Vault, which never leaves it. Revoke the token you gave and,
  within a minute, the server can no longer open the content.

Does not protect against:

- **A compromised running app server.** The web app and the worker decrypt content to show it, search it and pass
  it to models, so they hold data keys in memory (for up to 5 minutes, 1 minute with Vault or your own key). An
  attacker who runs code inside them, or who reads their memory, can read what those keys open. The same goes for
  an admin with shell access to the running containers. This is the same limit as every server-side encryption
  scheme where the server must use the data, Grok Bot Enterprise's and Rakazo's included.
- **Someone signed in.** People see what their role and spaces allow, as before. Encryption at rest is not access
  control.
- **Models and outside services.** Text sent to a model or connector is plain text on the way (see
  [What leaves the server](what-leaves-the-server.md)).
- **Metadata.** See "What is not encrypted" below.

Use full-disk encryption on the server as well: it covers what this does not (logs, swap, temporary files, the
operating system).

## Key hierarchy

```text
 master key (CONTENT_MASTER_KEY, or derived from APP_SECRET)       Vault / OpenBao Transit key
        │   + the workspace's key file in the key store                (install-wide, or the workspace's own)
        └──────────────── KEK (key-encryption key) ─────────────────────────────┘
                                   │ wraps
                     DEK (data key, AES-256, one per workspace)
                                   │ encrypts
       rows (AES-256-GCM)   files (AES-256-GCM, 4 MiB frames)   Qdrant passages   blind search index (HMAC)
```

- **Data key (DEK).** 32 random bytes per workspace, made when the workspace first stores content. Stored only
  wrapped, in `content_keys` (`wrapped`, `kek_provider`, `kek_ref`). During a data key rotation a workspace has one
  active key and one retiring key; destroyed keys keep their row, with `wrapped` emptied, for the record. The
  `scope` column is `workspace` today; per-space keys can be added later without a format change. Spaces are only
  archived, never deleted, so one key per workspace gives the same shredding.
- **Key-encryption key (KEK).** One of:
  - **Local (default).** HKDF-SHA256 of the server's master key and a random 32-byte seed kept in the workspace's
    key file, `<CONTENT_KEY_STORE_DIR>/<workspace>.json` (default `/data/keys`, its own volume). Neither the master
    key nor the key file is in the database: a database dump alone opens nothing, and deleting the key file is
    enough to shred the workspace. The master key is `CONTENT_MASTER_KEY` (or `CONTENT_MASTER_KEY_FILE`), else
    derived from `APP_SECRET` (HKDF, label `inferazo-content`). KEK rotation adds a new seed version and re-wraps.
  - **Vault or OpenBao Transit (install-wide).** `CONTENT_KEK=vault`: one Transit key per workspace
    (`<VAULT_KEY_PREFIX>-<workspace>`). Wrapping and unwrapping are Transit `encrypt` and `decrypt` calls; the KEK
    never leaves Vault. Rotation is Transit `rotate` followed by `rewrap`. Shredding deletes the Transit key.
    [OpenBao](https://openbao.org) is the open-source (MPL-2.0) fork with the same API; the tests run against it.
  - **The workspace's own key (bring your own key).** Settings → Encryption → Use my own key: the address of the
    workspace's Vault or OpenBao, the Transit mount, the key name and a token allowed to `encrypt`, `decrypt` and
    `rewrap` with that key. Before switching, the server wraps and unwraps a test key. The token is stored sealed
    with a key derived from the master key (`inferazo-byok`), never shown again. The server never creates, rotates
    or deletes the customer's key: they rotate it in their Vault, and "Rotate now" then re-wraps under its newest
    version. Unwrapped data keys are cached for 60 seconds, so revoking the token takes effect within a minute. On
    Inferazo Cloud the Vault address must be https.
  - **A plugin** (`CONTENT_KEK=plugin`, `CONTENT_KEK_PLUGIN=/path/to/module.mjs`): a module whose default export
    makes a `KekProvider` (`packages/db/src/encryption/kek.ts`: `wrap`, `unwrap`, `rotate`, `rewrap`, `destroy`,
    `describe`). That is the way to use AWS KMS or Google Cloud KMS: `wrap` is KMS `Encrypt` with encryption
    context `{tenant, keyId}`, `unwrap` is `Decrypt`, `rotate` is a no-op (KMS rotates key material itself) and
    `destroy` schedules key deletion of a per-workspace key. We do not ship those SDKs in the image, to keep it
    small and free of cloud dependencies.
  - **PKCS#11 and KMIP** (hardware security modules): not built in. Most HSMs and KMIP servers sit behind Vault
    Enterprise or OpenBao (managed keys / seal wrap), or can be reached with a plugin as above. If you need one
    directly, the plugin interface is the place.

Data keys are cached in memory per workspace for `CONTENT_KEY_CACHE_SECONDS` (default 300 local, 60 with Vault or
your own key). With no master key and no `APP_SECRET`, the server logs a warning once and stores content
unencrypted.

## Formats

- **Database fields.** `e1:<keyId>:<base64url(nonce ‖ ciphertext ‖ tag)>`, AES-256-GCM with a random 96-bit nonce
  per value. The additional authenticated data (AAD) is `e1|<workspace>|<table.column>|<keyId>`: a value copied to
  another workspace or another column does not open. The empty string is stored as is. JSON columns store the
  sealed JSON as a JSON string.
- **Files.** `IZE1`, the key id, then frames of up to 4 MiB: `u32 length ‖ nonce ‖ ciphertext ‖ tag`, AAD
  `f1|<workspace>|<storage key>|<keyId>|<offset>`. The storage key contains the record's id
  (`tenants/<workspace>/documents/<id>/original`), so a file swapped for another one does not open, nor does a
  frame moved inside it. Appending (chunked uploads, live recordings) adds frames. Files are written to a temporary
  name and renamed, so a crash never leaves half a file.
- **Search index passages (Qdrant).** The passage text in the payload is sealed like a database field, with
  `qdrant.text|<document id>|<chunk index>` in place of the column: bound to the document and chunk.

**Record id in the AAD.** Database fields bind the workspace, table and column, not the row id. The encryption
sits in the database driver's column types, which do not see the row's other columns. So someone who can write to
the database could swap two sealed values of the same column inside one workspace (two messages' texts, say). That
needs write access to the database, which already allows deleting or changing anything; it does not let them read
anything. Files and Qdrant passages are bound to their record.

## What is encrypted

| Content                                            | Where                                                                                                 |
| -------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| Ask chats: titles, messages, citations             | `chats.title`, `messages.content`, `messages.citations`                                               |
| Bot conversations and rooms                        | `room_messages.body`, `bot_runs.input / messages / result`, `bot_steps.args / detail`                 |
| Bot and personal memory                            | `memories.text`, `memories.embedding`                                                                 |
| Documents: originals and extracted text            | Original files in storage; extracted text only exists as Qdrant passages (sealed)                     |
| Uploaded files, library items                      | All files in storage; `library_items.payload`                                                         |
| Computer recordings and screenshots                | Recording and screenshot files; `computer_session_steps.args / thought / result / thumb`              |
| Meeting and Scribe audio, transcripts and notes    | Audio files; `scribe_notes.transcript / note / sections / segments`; `scribe_live_sessions.live_text` |
| Bot inbox email                                    | `bot_mail.subject / body`; attachments in storage                                                     |
| Pages and docs                                     | `page_versions.content / data`, `docs.body`, `doc_versions.body`                                      |
| Exports, created media, code previews, other files | Everything written through file storage, except the two exceptions below                              |

## What is not encrypted

- **Names and metadata.** File names, document and page titles, room and bot names, people's names and email
  addresses, sizes, dates, who wrote what, the activity log. They are needed for lists, sorting and permissions.
- **Workspace content not in the table above:** tasks, contacts, forms, playbooks, bot instructions, calendar and
  mail synced from Microsoft or Google (fetched live), data source settings. Connector secrets are sealed separately
  (see [Secrets](../self-hosting/secrets.md)).
- **Two kinds of file opened by path:** an uploaded Data source's SQLite file (`data/<id>/data.sqlite`, opened by
  the database engine directly) and an agent computer's home-folder snapshot (`computers/*/snapshots/`, mounted into
  the computer). Use disk encryption for these.
- **Vectors.** See the next section.

### Search vectors

Embedding vectors in Qdrant cannot be encrypted: Qdrant must
compare them to find passages. Vectors leak something about the text: an attacker with the vectors and the same
embedding model can tell which of a set of guessed sentences are close to a stored passage, can cluster passages by
topic, and with research-grade inversion attacks can recover parts of short texts. The passage text itself is
sealed, the vectors carry no workspace name beyond the `tenant_id` filter field, and Qdrant's storage should sit on
an encrypted disk. Deleting a workspace deletes its points.

## Search on encrypted text

Postgres full-text search on ciphertext finds nothing, so encrypted messages get a **blind index**: for every word,
HMAC-SHA256 of its prefixes of 2 to 12 characters, under a key derived from the workspace's data key (HKDF,
`inferazo-search-v1`), cut to 40 bits, stored as a `tsvector` next to the text (`room_messages.body_idx`,
`messages.content_idx`) with a GIN index. A search hashes the query words the same way. The app then decrypts the
hits, checks them again and builds the snippet itself.

Trade-offs, decided and tested:

- **Prefix search works; ranking and stemming do not.** "invoi" finds "invoices", "ran" does not find "running".
  Results come newest first, not by relevance.
- **The index leaks word frequencies inside a workspace.** Two messages that share a word share a hash. Someone
  with a dump can see that a word is common, but not which word without the key.
- **40-bit hashes** have about one false match per trillion words per query word; the app's second check removes
  them anyway.
- Chat title search, mentions in Push and contacts' "chats that mention" decrypt candidate rows and filter in the
  app, bounded to the newest 2,000 chats or 500 messages.

When data keys rotate, the index is rebuilt with the new key by the same job.

## Key rotation

Settings → Encryption → **Rotate keys**:

- **Key-encryption key: Rotate now.** A new KEK version, then every data key of the workspace re-wrapped under it,
  then the old version forgotten. A few small writes; no content is touched. Takes a moment.
- **Data key: Rotate data key now.** A new data key becomes active at once (new writes use it). A background job in
  the worker re-encrypts every sealed row, file and Qdrant passage under it, rebuilding the search index, in
  batches of 200 with compare-and-set updates (a row changed meanwhile is skipped and picked up in the next pass).
  Progress is shown on the page. The job's cursor is in the database, so a restarted worker carries on where it
  stopped. When everything is done and checked (the check waits until other processes' key caches have expired, and
  runs up to 3 passes), the old data key is destroyed.

Both are in the activity log (`encryption.kek_rotate`, `encryption.dek_rotate_start`).

## Crypto-shredding

Deleting a workspace (Settings → Plan & billing → Delete workspace, after the waiting period) now also destroys its
keys: the key file is deleted (local KEK) or the Transit key is deleted (Vault), and the wrapped data keys are
emptied. Its own backups on the server are deleted. Any older copy of its data, in a database dump or a backup kept
elsewhere, is then unreadable. With your own key, the shredding that counts is yours: delete or disable the key in
your Vault.

**Back up the key store.** Server backups (Admin → Backups) include the workspace's key file (`keys/<id>.json`),
sealed in the backup like everything else. A restore onto a new server needs the backup, the backup key and the
same master key (`CONTENT_MASTER_KEY` or `APP_SECRET`). If you copy volumes yourself, copy the `keys` volume as well,
and keep it apart from the database copies.

## Turning it on for existing data

New workspaces encrypt from the start (`CONTENT_ENCRYPTION_DEFAULT=off` changes that). Workspaces made before this
version are marked "not encrypted yet":

- **Self-hosted:** an admin opens Settings → Encryption → **Encrypt existing data**. The server asks for a backup
  first: a successful backup in the last 24 hours, or the admin ticks "I have a backup". New content is encrypted
  from that moment, and the worker encrypts what is already stored in the background, with the same resumable job
  as a data key rotation. The app keeps working throughout (reads accept both plain and encrypted values).
  `CONTENT_ENCRYPTION_AUTO_MIGRATE=1` makes the worker start it for every such workspace itself.
- **Inferazo Cloud:** on by default, with the server's master key, and existing workspaces are encrypted in the
  background automatically.

**Going back** (storing a workspace unencrypted) is possible only if the server's operator sets
`CONTENT_ENCRYPTION_ALLOW_DECRYPT=1`, and then only by an admin who types DECRYPT. The same job decrypts everything,
then destroys the key. Make a backup first.

## Cost

Measured with `tests/integration/encryption.test.ts` ("performance"), 2,000 room messages of about 50 words,
Postgres 18 in Docker on an Apple-silicon Mac, median of 15 runs:

| Measure                                    | Encrypted | Not encrypted |
| ------------------------------------------ | --------- | ------------- |
| Load the newest 200 messages               | 116 ms    | 55 ms         |
| Search two words (80 hits)                 | 66 ms     | 51 ms         |
| Build the search index, per message (once) | 22.5 ms   | 10.4 ms       |
| Stored message text                        | 400 bytes | 260 bytes     |
| Search index per message                   | 2.1 KB    | 1.1 KB        |

The machine was heavily loaded during the run (load average about 190 from other test stacks), so the absolute
times are high; the ratios are what to read: about twice as long to load a page of messages, about a third longer to
search, and roughly 1.5 to 2 times the storage for those columns.

Files: AES-256-GCM runs at well over 1 GB/s per core with AES instructions; an upload or download is limited by the
disk and network, not by encryption.

## Settings

| Setting                                   | Default                        | Meaning                                                                    |
| ----------------------------------------- | ------------------------------ | -------------------------------------------------------------------------- |
| `CONTENT_MASTER_KEY` / `_FILE`            | derived from `APP_SECRET`      | 32 bytes, base64 (`openssl rand -base64 32`). The root of the local KEK.   |
| `CONTENT_KEY_STORE_DIR`                   | `/data/keys`                   | The workspaces' key files. Its own volume; back it up apart from the data. |
| `CONTENT_KEK`                             | `local`                        | `local`, `vault` or `plugin`.                                              |
| `VAULT_ADDR`, `VAULT_TOKEN` / `_FILE`     |                                | Vault or OpenBao for `CONTENT_KEK=vault`.                                  |
| `VAULT_TRANSIT_MOUNT`, `VAULT_KEY_PREFIX` | `transit`, `inferazo`          | Transit mount and key name prefix.                                         |
| `VAULT_NAMESPACE`                         |                                | Vault Enterprise namespace.                                                |
| `CONTENT_KEK_PLUGIN`                      |                                | Module path for `CONTENT_KEK=plugin`.                                      |
| `CONTENT_ENCRYPTION`                      | on                             | `off` stores new content unencrypted (existing content still reads).       |
| `CONTENT_ENCRYPTION_DEFAULT`              | on                             | `off`: new workspaces start unencrypted.                                   |
| `CONTENT_ENCRYPTION_AUTO_MIGRATE`         | off (on in the hosted compose) | The worker encrypts existing workspaces' data by itself.                   |
| `CONTENT_ENCRYPTION_ALLOW_DECRYPT`        | off                            | Lets admins store a workspace unencrypted again.                           |
| `CONTENT_KEY_CACHE_SECONDS`               | 300 (60 with Vault or own key) | How long unwrapped data keys stay in memory.                               |

Changing `APP_SECRET` changes the derived master key: set `CONTENT_MASTER_KEY` to the derived value first, or
rotate (see [Secrets](../self-hosting/secrets.md)).

## For developers

- A new column with workspace content: declare it with `sealedText(name, "table.column")` or
  `sealedJson<T>(name, "table.column")` from `packages/db/src/encryption/columns.ts`. Reads and writes inside
  `withTenant` are encrypted and decrypted for you. Outside `withTenant` there is no key, and reading a sealed value
  throws.
- Never filter or sort a sealed column in SQL (`ilike`, `to_tsvector`, `=`, `order by`): it compares ciphertext.
  Filter in the app after reading, or add a blind index like `room_messages.body_idx` (`searchVector`,
  `textMatches`, `indexPending`). Raw SQL that reads a sealed column gets ciphertext: open it with `openRawRow`.
- Files: write and read through `files()` (`put`, `append`, `get`, `blob`, `stream`, `size`). `localPath()` gives
  the encrypted bytes; only use it for the two plain kinds above (`storedPlain` in `packages/core/src/storage.ts`).
- The re-encryption job finds sealed columns through the registry, so a new sealed column is rotated and migrated
  with no extra code. A new table with a primary key other than `(tenant_id, id)` needs an entry in `KEYS` in
  `packages/db/src/encryption/jobs.ts`.
