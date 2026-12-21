import { CALDAV_TOOLS, caldavConnector } from "./caldav";
import { CARDDAV_TOOLS, carddavConnector } from "./carddav";
import { type AddressRule, checkAppUrl } from "./fields";
import type { BuiltinKind, ConnectorField } from "./registry";
import { WEBDAV_TOOLS, webdavConnector } from "./webdav";

/**
 * The WebDAV family as built-in kinds: CalDAV calendars, CardDAV contacts and WebDAV files (Nextcloud and others).
 * The admin types an address, a user name and an app password; writes need "Allow changes".
 */
const user: ConnectorField = {
  key: "username",
  label: "User name",
  required: true,
  placeholder: "anna",
  help: "The account's login name (on Fastmail and iCloud, the email address)",
};
const password: ConnectorField = {
  key: "password",
  label: "App password",
  secret: true,
  required: true,
  help: "Make an app password for Inferazo in the server's security settings; never the account's main password",
};

async function checkDav(c: Record<string, string>, rule: AddressRule) {
  const u = await checkAppUrl(c.url, rule);
  return { url: u.toString(), username: (c.username ?? "").trim() };
}

export const DAV_KINDS: Record<string, BuiltinKind> = {
  caldav: {
    kind: "caldav",
    label: "Calendar (CalDAV: Nextcloud, Fastmail, iCloud…)",
    family: "calendar",
    auth: "password",
    saas: true,
    tools: CALDAV_TOOLS,
    defaultWriteTools: [],
    factory: caldavConnector,
    fields: [
      {
        key: "url",
        label: "Calendar address",
        type: "url",
        required: true,
        placeholder: "https://cloud.example.com/remote.php/dav/calendars/anna/personal/",
        help: "The calendar's own CalDAV address, or the server's DAV address to use the first calendar found",
      },
      user,
      password,
    ],
    checkConfig: checkDav,
    writeSwitch: true,
    probe: { tool: "list_events", args: { limit: 1 } },
    setup: {
      where: "The calendar server's security settings (app passwords) and its calendar settings (CalDAV link)",
      steps: [
        "Make an app password named Inferazo (Nextcloud: Settings → Security → Devices & sessions; Fastmail: Settings → Privacy & Security → App passwords, access CalDAV; iCloud: appleid.apple.com → App-specific passwords).",
        "Copy the calendar's CalDAV address (Nextcloud: Calendar → … next to the calendar → Copy private link, or https://<server>/remote.php/dav/calendars/<user>/<calendar>/).",
        "Paste the address, the user name and the app password here, then Save and test.",
      ],
      permissions: "The app password reaches the whole account; give the calendar address of the one calendar to use",
      who: "The calendar's owner, or the server's admin for a shared calendar",
      doc: "caldav.md",
    },
  },
  carddav: {
    kind: "carddav",
    label: "Contacts (CardDAV: Nextcloud, Fastmail, iCloud…)",
    family: "contacts",
    auth: "password",
    saas: true,
    tools: CARDDAV_TOOLS,
    defaultWriteTools: [],
    factory: carddavConnector,
    fields: [
      {
        key: "url",
        label: "Address book address",
        type: "url",
        required: true,
        placeholder: "https://cloud.example.com/remote.php/dav/addressbooks/users/anna/contacts/",
        help: "The address book's own CardDAV address, or the server's DAV address to use the first address book",
      },
      user,
      password,
    ],
    checkConfig: checkDav,
    writeSwitch: true,
    probe: { tool: "search_contacts", args: { limit: 1 } },
    setup: {
      where: "The contacts server's security settings (app passwords) and its contacts settings (CardDAV link)",
      steps: [
        "Make an app password named Inferazo (Nextcloud: Settings → Security; Fastmail: App passwords with CardDAV access; iCloud: App-specific passwords).",
        "Copy the address book's CardDAV address (Nextcloud: Contacts → Settings → … → Copy link, or https://<server>/remote.php/dav/addressbooks/users/<user>/contacts/).",
        "Paste the address, the user name and the app password here, then Save and test.",
      ],
      permissions: "The app password reaches the whole account; give the address of the one address book to use",
      who: "The address book's owner",
      doc: "carddav.md",
    },
  },
  webdav: {
    kind: "webdav",
    label: "Files on Nextcloud or WebDAV",
    family: "files",
    auth: "password",
    saas: true,
    tools: WEBDAV_TOOLS,
    defaultWriteTools: [],
    factory: webdavConnector,
    fields: [
      {
        key: "url",
        label: "Folder address (WebDAV)",
        type: "url",
        required: true,
        placeholder: "https://cloud.example.com/remote.php/dav/files/anna/Shared/",
        help: "Bots see this folder and everything under it, nothing above it",
      },
      user,
      password,
    ],
    checkConfig: checkDav,
    writeSwitch: true,
    probe: { tool: "list_files", args: { limit: 1 } },
    setup: {
      where: "Nextcloud → Settings → Security → Devices & sessions (app password); Files → Settings (WebDAV address)",
      steps: [
        "Make an app password named Inferazo, ideally for a separate Nextcloud user that only has the shared folders bots should see.",
        "Copy the WebDAV address from Files → Files settings (bottom left) and add the folder: https://<server>/remote.php/dav/files/<user>/<folder>/.",
        "Paste the address, the user name and the app password here, then Save and test.",
      ],
      permissions: "Whatever the Nextcloud user can see under that folder; use a user with only the needed shares",
      who: "A Nextcloud user (an admin to make a separate user for Inferazo)",
      doc: "nextcloud-files.md",
    },
  },
};
