# Storage

For the person who runs the server and plans its disks.

## Where data lives

The on-prem compose project is named `inferazo`, so its Docker volumes are called `inferazo_<name>`.

| Volume or folder                           | Holds                                                                                                                          | In backups                                     |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------- |
| `inferazo_pg`                              | The database: workspace, people, chats, bots, settings, activity log, sealed secrets.                                          | Yes (every row of the workspace)               |
| `inferazo_files` (`/data/files`)           | Uploaded documents, recordings, generated media, Library files, docs, pages. Each workspace's files are under `tenants/<id>/`. | Yes                                            |
| `inferazo_qdrant`                          | The search index.                                                                                                              | No: rebuilt from the documents after a restore |
| `inferazo_scratch`                         | Coding-agent work trees and turn folders; the meeting bot's recording while a meeting runs.                                    | No                                             |
| `inferazo_codespace`                       | Ask → Code projects (files, git history).                                                                                      | No                                             |
| `inferazo_izdocker`                        | The Docker socket proxy's socket.                                                                                              | No                                             |
| `infra/backups/` (`BACKUP_TARGET_DIR`)     | Encrypted backups, in a folder named after the workspace's id.                                                                 | —                                              |
| `infra/updates/` (`UPDATES_HOST_DIR`)      | Signed update bundles, approvals and results.                                                                                  | No                                             |
| `infra/office-files/` (`OFFICE_FILES_DIR`) | Your file share, read-only, for the "Folder on the server" connector.                                                          | No (it is yours)                               |

Agent computers get a fresh disk volume per session for downloads (`iz-desk-dl-…`), removed with the session.

## Limits that use disk

| What                                 | Limit                                                                                    |
| ------------------------------------ | ---------------------------------------------------------------------------------------- |
| One document upload                  | 25 MB                                                                                    |
| Scribe recording                     | 500 MB and 60 minutes                                                                    |
| Library (all files in the workspace) | 100 GB by default on-prem; an admin can set 1 to 100,000 GB in Settings → Bot's computer |
| One Library file                     | 20 GB on-prem                                                                            |
| Agent computer download              | 100 MB by default; an admin can raise it to 20 GB on-prem                                |
| Code: zip upload / repository        | 20 MB / 300 MB                                                                           |
| Backups kept                         | 30 by default ("Keep" on the Backups page)                                               |

## Moving storage to a bigger disk

Point `BACKUP_TARGET_DIR` and `OFFICE_FILES_DIR` at any host folder. For the volumes, stop the stack, move Docker's
data directory or the volume contents with your usual tools, and start it again. There is no Inferazo-specific
command for this.

## Network shares

`OFFICE_FILES_DIR` may be an SMB or NFS share mounted on the host. It is mounted read-only into the web container and
only the folders in `FILES_ALLOWED_ROOTS` (`/mnt/office`) can be read through the connector.
