# Files on Nextcloud or WebDAV

For workspace owners and admins who let bots and people read and keep files in a folder on Nextcloud, ownCloud or any
other WebDAV server.

The WebDAV connector is Inferazo's own code (Apache-2.0). Your server talks to Nextcloud directly with a user name and
an app password; nothing goes through a third party. Bots see the one folder you give and everything under it, never
anything above it.

## What it can do

| Tool            | Kind   | What it does                                                                                      |
| --------------- | ------ | ------------------------------------------------------------------------------------------------- |
| `list_files`    | read   | Files and folders in a folder.                                                                    |
| `search_files`  | read   | Files and folders whose name contains the words.                                                  |
| `read_file`     | read   | A text file's text (up to 200 KB). Other files return their name, type and size.                  |
| `download_file` | read   | A file's bytes (up to 10 MB), e.g. a PDF for Documents to read.                                   |
| `upload_file`   | change | Save a text or binary file (up to 10 MB). An existing file is kept unless replacing is asked for. |
| `make_folder`   | change | Make a folder.                                                                                    |
| `move_file`     | change | Move or rename a file or folder. Nothing already at the new place is replaced.                    |
| `delete_file`   | change | Delete a file or a folder with all it holds. Nextcloud keeps it in its trash bin.                 |

On Nextcloud, `search_files` uses Nextcloud's own search across the whole folder. On other WebDAV servers it walks at
most 40 folders. Every path stays inside the folder: `..`, other servers, and anything the server lists outside the
folder are refused or left out.

## Set up Nextcloud

1. Best: make a Nextcloud user for Inferazo (**Users → New user**) and share with it only the folders bots should see.
   The connector can reach whatever that user can see under the folder you give.
2. Sign in as that user: **Settings → Security → Devices & sessions → Create new app password**, name `Inferazo`. Copy
   it once.
3. In **Files → Files settings** (bottom left) copy the **WebDAV** address, then add the folder:
   `https://cloud.example.com/remote.php/dav/files/<user>/<folder>/`. A shared folder appears under the user's own
   files, e.g. `…/files/inferazo/Clients/`.

ownCloud uses the same addresses (`/remote.php/dav/files/<user>/…`). For other WebDAV servers, give the folder's WebDAV
address and the user's password or app password.

## Connect it

**Apps → Connect an app → Business apps → Files on Nextcloud or WebDAV**:

| Field                   | What to type                                           |
| ----------------------- | ------------------------------------------------------ |
| Folder address (WebDAV) | The folder's address from above.                       |
| User name               | The Nextcloud user's login name.                       |
| App password            | The app password. Stored encrypted, never shown again. |

**Save and test** lists the folder. Redirects are not followed: give the final address.

## Changes and approvals

New file connectors only read. To let bots and people upload, make folders, move or delete, switch on **Allow changes**
on the connector's page; then give each bot **read and act** under **Bots that may use it**. A bot's changes follow its
approval settings (see [Approvals](../approvals.md)): by default a person approves each one, and deleting always asks
unless an approval rule says otherwise.

Under **Spaces that may use it** you can limit the folder to some spaces.

## On app.inferazo.com

Works on app.inferazo.com with a Nextcloud on a public `https` address. `http://` and private or local addresses are
refused, when you connect and again on every call.

## Troubleshooting

| Message                                | What to do                                                                     |
| -------------------------------------- | ------------------------------------------------------------------------------ |
| `HTTP 401 … app password was refused`  | Check the user name and make a new app password.                               |
| `HTTP 404 … not found`                 | The folder or file isn't there, or the user can't see it: check the share.     |
| `A file is already there`              | The bot must ask to replace it (`overwrite`), which a person then approves.    |
| `… it redirects elsewhere`             | Use the address from **Files settings**, ending in `/remote.php/dav/files/…/`. |
| `The path must stay inside the folder` | The bot tried to leave the folder; nothing was done.                           |
