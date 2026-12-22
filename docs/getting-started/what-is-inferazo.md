# What Inferazo is

For anyone deciding whether Inferazo fits their office, and new people who want the short version.

Inferazo is a private AI workspace for an office. People ask questions about the office's own documents, and bots do routine work: sorting mail, reading invoices, writing notes, filling in web portals. It runs in one of two ways:

- **On your own server.** The software and an open-source model run on a machine in your office or your own cloud account. Your files and questions stay there.
- **Hosted, at app.inferazo.com.** A workspace on our server, on a monthly or yearly plan, with nothing to install.

[Hosted or own server](trial-or-own-server.md) compares the two.

## What is in it

| Area      | What it does                                                                                  | Guide                                                                               |
| --------- | --------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| Ask       | Chat with your documents (answers cite their source), the web, or the model alone             | [Chat](../guides/chat.md)                                                           |
| Bots      | Named helpers with a job, tools and rules. They run on a schedule, on a trigger or when asked | [Bots](../guides/bots.md)                                                           |
| Approvals | A person says yes or no before a bot sends, submits, buys or deletes                          | [Approvals](../admin/approvals.md), [Phone approvals](../guides/phone-approvals.md) |
| Pages     | Reports and small pages made from Ask or by bots, shared in the workspace or by link          | [Pages](../guides/pages.md)                                                         |
| Tasks     | The team's board: cards for people and bots, and bots that work the cards given to them       | [Tasks](../guides/tasks.md)                                                         |
| Scribe    | Turns a recorded consultation or meeting into a structured note                               | [Scribe](../guides/scribe.md), [Meetings](../guides/meetings.md)                    |
| Voice     | Text to speech, spoken questions, voice calls with a bot                                      | [Voice](../guides/voice.md)                                                         |
| Images    | Pictures and short clips                                                                      | [Images](../guides/images.md)                                                       |
| Create    | Carousels, short videos, clips and captions from plain words                                  | [Create](../guides/create.md)                                                       |
| Library   | Everything made in the workspace, in one place                                                | [Library](../guides/library.md)                                                     |
| Code      | A coding agent that works on your repositories in a sandbox                                   | [Code](../guides/code.md)                                                           |
| Computers | A bot's own browser desktop for sites that have no connector                                  | [Computers](../guides/computers.md), [Playbooks](../guides/playbooks.md)            |
| Chat apps | Talk to bots and approve from Teams, Slack, WhatsApp or Telegram                              | [Chat apps](../guides/chat-apps.md)                                                 |
| Apps      | Mail, calendar, files and other apps a bot may reach                                          | [Apps](../admin/connectors.md)                                                      |
| API       | Your own programs use the workspace                                                           | [API overview](../api/overview.md)                                                  |

## How it is kept private

- On your own server the model, the search index and the file reader all run locally. Nothing is sent to Inferazo.
- Bots, coding agents and agent computers run in locked containers. See [Sandboxes](../security/sandboxes.md).
- An activity log records who did what. It does not keep the text of questions unless an admin turns that on. See [What is logged](../security/logging.md).

The details, for both modes, are in [What leaves the server](../security/what-leaves-the-server.md).

## Who does what

| Role   | In short                                                                       |
| ------ | ------------------------------------------------------------------------------ |
| Owner  | The first person on the server. Everything, including making other owners      |
| Admin  | People, settings, model sources, connectors, bots, approvals, the activity log |
| Member | Ask, documents, pages, bots and their own approvals                            |

More in [Users and roles](../admin/users-and-roles.md).

## Next

- [Your first 15 minutes](first-15-minutes.md)
- [Install on your own server](../self-hosting/install.md)
