# SharePoint sites

For workspace owners and admins who let bots and people work with SharePoint team sites: their document libraries
and their lists.

OneDrive (a person's own files) is a separate, read-only connector. This one reaches team sites, and it can upload,
move and delete files when you allow changes.

## What it can do

| Tool              | Reads or changes | What it does                                                                 |
| ----------------- | ---------------- | ---------------------------------------------------------------------------- |
| `list_sites`      | reads            | Finds sites by name, or the sites the signed-in account follows.             |
| `list_libraries`  | reads            | The document libraries of a site.                                            |
| `list_files`      | reads            | Files and folders in a library folder.                                       |
| `search_files`    | reads            | Finds files in a library by name or by words inside them.                    |
| `read_file`       | reads            | The text of a text file (CSV, Markdown, plain text…).                        |
| `download_file`   | reads            | A file's bytes (up to 10 MB), e.g. a PDF for Documents to read.              |
| `list_lists`      | reads            | The SharePoint lists of a site.                                              |
| `list_list_items` | reads            | Items of a list, with their columns.                                         |
| `upload_file`     | changes          | Uploads a file of up to 4 MB. An existing name is not replaced unless asked. |
| `make_folder`     | changes          | Makes a folder.                                                              |
| `move_file`       | changes          | Moves a file or folder within its library, and can rename it.                |
| `delete_file`     | changes          | Deletes a file or folder. It goes to the site's recycle bin.                 |
| `add_list_item`   | changes          | Adds an item to a list.                                                      |

The tools that change things are offered only when **Allow changes** is on for the connector. Even then, each bot
needs "read and act" on it, and each change follows the approval rules: deleting always waits for a person unless a
rule says otherwise. See [Approvals](../approvals.md).

## Before you start

You need the Microsoft 365 app registration you made for Outlook or OneDrive (see
[Apps: connectors](../connectors.md)). SharePoint uses the same app. If you have none yet, follow the Microsoft 365
steps in **Connect an app → Microsoft 365** first.

## Steps

1. Open **entra.microsoft.com → Applications → App registrations** and pick the office's Inferazo app.
2. **API permissions → Add a permission → Microsoft Graph → Delegated permissions** and tick:
   - `Sites.Read.All` to read sites, libraries and lists;
   - `Sites.ReadWrite.All` only if bots or people may upload, move, delete or add list items.

   `offline_access` and `User.Read` are already there from the first setup.
3. Press **Grant admin consent for <your organisation>**. A Global Admin does this.
4. In Inferazo: **Admin → Apps → Connect** on the SharePoint card (or **Connect an app → Microsoft 365**), then
   **Connect SharePoint**. Optionally give a site address (`https://contoso.sharepoint.com/sites/Finance`) so bots
   don't have to name it on every call.
5. Sign in with the account whose SharePoint access the bots should use. The server reads one site to check the
   connection; the result is on the connector's page.

The sign-in comes back to `<APP_URL>/connectors/callback/microsoft`, the redirect URL already on the app.

## Allowing changes

The write permission is asked for when you sign in. So to allow changes:

1. Add `Sites.ReadWrite.All` and grant consent (steps 2 and 3 above).
2. Turn **Allow changes** on, on the connector's page.
3. Press **Sign in again** on the same page.

Turning it off hides the tools at once; sign in again to drop the permission from the stored token too.

## Who may use it

On the connector's page, give each bot **no**, **read** or **read and act**, and choose which spaces may use the
app. Everyone's own session starts with the read tools only.

## Inferazo Cloud

On Inferazo Cloud what bots read or upload passes through Inferazo Cloud and Microsoft's servers. Don't use real
client files there. On your own server, your server talks to Microsoft directly with your office's own keys.

## When something goes wrong

| What you see                                   | What to do                                                                  |
| ---------------------------------------------- | --------------------------------------------------------------------------- |
| `HTTP 403 … Access denied`                     | Consent was not granted, or the signed-in account can't open that site.     |
| `HTTP 404 … Requested site could not be found` | Check the site address; it is `https://<name>.sharepoint.com/sites/<site>`. |
| `upload_file … is switched off`                | Turn **Allow changes** on and sign in again.                                |
| `HTTP 409 … nameAlreadyExists`                 | A file with that name is there; the bot must ask to overwrite it.           |
| "Files over 4 MB can't be uploaded here"       | Upload large files in SharePoint itself.                                    |
