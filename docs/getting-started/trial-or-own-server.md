# Hosted or own server

For whoever chooses how the office will run Inferazo.

Both run the same software. The sidebar footer shows which one you are in: **app.inferazo.com** or **This server**.

|                     | app.inferazo.com (hosted)                                                                    | Your own server                                                                         |
| ------------------- | -------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| Where it runs       | Our server, shared with other workspaces                                                     | Your machine                                                                            |
| Model               | An open model through OpenRouter's zero-data-retention providers                             | An open-source model on your own hardware                                               |
| Cost limit          | The plan's monthly AI allowance ([Cloud plans](../cloud-plans.md))                           | None from us. You can set your own [limits](../admin/spending-and-limits.md)            |
| How long            | As long as you keep a paid plan                                                              | As long as you run it                                                                   |
| Your data           | Encrypted with your workspace's own key; models answer through zero-data-retention providers | Stays on your server                                                                    |
| Who can join        | Anyone can start a workspace, then invite people                                             | The first person to sign in owns it. Everyone else needs an invitation, SSO or SCIM     |
| Updates and backups | Ours; you can make an export of your workspace                                               | Yours: [Upgrading](../self-hosting/upgrading.md), [Backups](../self-hosting/backups.md) |

## What runs only on your own server

app.inferazo.com is one shared server. It does not run customer-chosen code or containers. Areas that need a sandbox on the server or a model on your own hardware may show a "runs on your own server" state there instead of running. These are Code, Computers, Images and video, Voice and the meeting bot. Each guide says what its page does on app.inferazo.com.

Also only on your own server:

- saved site sign-ins and password managers for agent computers;
- MCP servers run as a local command;
- the "Never ask" approval mode;
- the hardware step of the setup wizard, nightly backups (app.inferazo.com offers an export instead) and updates.

## When a plan ends

When a plan ends, or when the AI allowance is used up, model calls stop and the app says why. Nothing moves to an own-server install automatically. Moving a hosted workspace to your own server is not available yet: start the new server fresh and upload your documents again.

## Choosing

- Use app.inferazo.com when you want nothing to install and the answers and the bots suit your work.
- Install on your own server when you want your own model, connectors to your own systems, or the areas that run only there.

Hardware and sizing: [Requirements](../self-hosting/requirements.md). Step by step: [Install](../self-hosting/install.md).
