/**
 * App manifests an admin pastes or uploads when making the office's own Slack app or Teams app, with this
 * connection's addresses already filled in (Bots › Chat apps › the connection › Download manifest).
 */
import { deflateSync } from "node:zlib";
import { zipSync } from "fflate";

export interface ManifestConnection {
  id: string;
  name: string;
  config: { appId?: string; socketMode?: boolean };
}

const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n) : s);

/**
 * Slack app manifest (api.slack.com/apps › Create New App › From a manifest). Socket Mode on: no public address is
 * needed (for offices behind a firewall); off: Slack posts events and button presses to this server.
 */
export function slackManifest(c: ManifestConnection, appUrl: string, botName = "Inferazo") {
  const base = appUrl.replace(/\/+$/, "");
  const socket = c.config.socketMode === true;
  return {
    display_information: {
      name: clip(botName, 35),
      description: "Ask your Inferazo bots from Slack: mention the bot in a channel or send it a direct message.",
      background_color: "#2b2540",
    },
    features: {
      app_home: { home_tab_enabled: false, messages_tab_enabled: true, messages_tab_read_only_enabled: false },
      bot_user: { display_name: clip(botName.toLowerCase().replace(/[^a-z0-9._-]+/g, "-"), 80), always_online: true },
    },
    oauth_config: {
      scopes: {
        bot: ["app_mentions:read", "chat:write", "im:history", "im:read", "im:write", "users:read"],
      },
    },
    settings: {
      event_subscriptions: {
        ...(socket ? {} : { request_url: `${base}/api/chat/slack/${c.id}/events` }),
        bot_events: ["app_mention", "message.im"],
      },
      interactivity: {
        is_enabled: true,
        ...(socket ? {} : { request_url: `${base}/api/chat/slack/${c.id}/actions` }),
      },
      org_deploy_enabled: false,
      socket_mode_enabled: socket,
      token_rotation_enabled: false,
    },
  };
}

// --- Teams ---------------------------------------------------------------------------------------------------

/** A tiny PNG (RGBA) from a pixel function; Teams wants a 192×192 colour icon and a 32×32 white outline icon. */
export function png(size: number, px: (x: number, y: number) => [number, number, number, number]): Uint8Array {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (b: Buffer) => {
    let c = 0xffffffff;
    for (const v of b) c = crcTable[(c ^ v) & 0xff]! ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const sum = Buffer.alloc(4);
    sum.writeUInt32BE(crc(td));
    return Buffer.concat([len, td, sum]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0;
    for (let x = 0; x < size; x++) {
      const [r, g, b, a] = px(x, y);
      const o = y * (size * 4 + 1) + 1 + x * 4;
      raw[o] = r;
      raw[o + 1] = g;
      raw[o + 2] = b;
      raw[o + 3] = a;
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

/** Teams app manifest (schema 1.17): one bot, personal chats, team channels and group chats. */
export function teamsManifest(c: ManifestConnection, appUrl: string, botName = "Inferazo") {
  const host = new URL(appUrl).hostname;
  const appId = c.config.appId || "00000000-0000-0000-0000-000000000000";
  return {
    $schema: "https://developer.microsoft.com/en-us/json-schemas/teams/v1.17/MicrosoftTeams.schema.json",
    manifestVersion: "1.17",
    version: "1.0.0",
    id: appId,
    developer: {
      name: clip(c.name || "Our office", 32),
      websiteUrl: appUrl,
      privacyUrl: `${appUrl.replace(/\/+$/, "")}/privacy`,
      termsOfUseUrl: `${appUrl.replace(/\/+$/, "")}/terms`,
    },
    name: { short: clip(botName, 30), full: clip(`${botName} bots`, 100) },
    description: {
      short: "Ask your Inferazo bots from Teams.",
      full: "Mention the bot in a channel or chat with it directly. It answers in the thread; changes wait for approval in Inferazo.",
    },
    icons: { color: "color.png", outline: "outline.png" },
    accentColor: "#2B2540",
    bots: [
      {
        botId: appId,
        scopes: ["personal", "team", "groupChat"],
        supportsFiles: false,
        isNotificationOnly: false,
      },
    ],
    permissions: ["identity", "messageTeamMembers"],
    validDomains: [host],
  };
}

/** The Teams app package (manifest + icons) to upload under Teams › Apps › Manage your apps › Upload an app. */
export function teamsPackage(c: ManifestConnection, appUrl: string, botName?: string): Uint8Array {
  const manifest = teamsManifest(c, appUrl, botName);
  // Lilac square with a dark rounded mark; outline: white ring on transparent (Teams' rules for the two icons).
  const color = png(192, (x, y) => {
    const d = Math.hypot(x - 96, y - 96);
    return d < 54 ? [43, 37, 64, 255] : [185, 164, 240, 255];
  });
  const outline = png(32, (x, y) => {
    const d = Math.hypot(x - 15.5, y - 15.5);
    return d < 13 && d > 9 ? [255, 255, 255, 255] : [0, 0, 0, 0];
  });
  return zipSync({
    "manifest.json": new TextEncoder().encode(JSON.stringify(manifest, null, 2)),
    "color.png": color,
    "outline.png": outline,
  });
}
