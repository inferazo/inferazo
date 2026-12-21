# Trial or own server

For whoever chooses how the office will run Inferazo.

Both run the same software. The sidebar footer shows which one you are in: **Hosted trial** or **This server**.

|                     | Hosted trial                                                     | Your own server                                                                         |
| ------------------- | ---------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| Where it runs       | Our server, shared with other trial workspaces                   | Your machine                                                                            |
| Model               | An open model through OpenRouter's zero-data-retention providers | An open-source model on your own hardware                                               |
| Cost limit          | A spend cap of $2 for the workspace                              | None from us. You can set your own [limits](../admin/spending-and-limits.md)            |
| How long            | 14 days                                                          | As long as you run it                                                                   |
| Real client data    | No. Don't use real client data in the trial                      | Yes, it stays on your server                                                            |
| Who can join        | Anyone can start a workspace, then invite people                 | The first person to sign in owns it. Everyone else needs an invitation, SSO or SCIM     |
| Updates and backups | Ours; you can make an export of your workspace                   | Yours: [Upgrading](../self-hosting/upgrading.md), [Backups](../self-hosting/backups.md) |

## What the trial shows only as a demo

The trial is one shared server. It does not run customer-chosen code or containers. Areas that need a sandbox on the server or a model on your own hardware may show a "runs on your own server" state in the trial instead of running. These are Code, Computers, Images and video, Voice and the meeting bot. Each guide says what its page does in the trial.

Also only on your own server:

- saved site sign-ins and password managers for agent computers;
- MCP servers run as a local command;
- the "Never ask" approval mode;
- the hardware step of the setup wizard, nightly backups (the trial offers an export instead) and updates.

## When the trial ends

After 14 days, or when the spend cap is reached, model calls stop and the app says why. Nothing moves to an own-server install automatically. Moving a trial workspace to your own server is not available yet: start the new server fresh and upload your documents again.

## Choosing

- Try the trial to see whether the answers and the bots suit your work. Use sample files.
- Install on your own server when you want to use real documents, your own model, connectors to your own systems, or the areas the trial only demonstrates.

Hardware and sizing: [Requirements](../self-hosting/requirements.md). Step by step: [Install](../self-hosting/install.md).
