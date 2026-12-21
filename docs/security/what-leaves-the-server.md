# What leaves the server

For owners, admins and anyone who has to answer "where does our data go?".

Inferazo runs in one of two modes. The answer is different in each, so read the section that matches yours. The sidebar footer says which one you are in: **This server** or **Hosted trial**.

This page describes what the software does. It is not a certification, and it makes no legal or compliance claim. See [What stays your job](#what-stays-your-job).

## On your own server

The model, the search index, the file parser, the embedder and speech to text all run on your server. Nothing is sent to Inferazo: there is no telemetry and no licence check.

| Work                                                                           | Where it runs                                                                                                                                                                                                                                                                                                                                                              |
| ------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Questions about documents, general chat, bots, Scribe, invoices, email sorting | On your server, with your own model                                                                                                                                                                                                                                                                                                                                        |
| Reading and indexing files                                                     | On your server                                                                                                                                                                                                                                                                                                                                                             |
| Speech to text                                                                 | On your server. The audio is not kept after a spoken question                                                                                                                                                                                                                                                                                                              |
| Speech, images and video                                                       | On your server or a service on your network that an admin points Inferazo at                                                                                                                                                                                                                                                                                               |
| Create (carousels and videos)                                                  | Drafted by your own model and rendered on your server in a sealed container with no network. Narration, captions and pictures are made on the same server. If an admin chose OpenRouter for Ask, the draft's text goes to OpenRouter as below                                                                                                                              |
| Web search                                                                     | From your server through its own search service (SearXNG) to public search engines, without your name or account. The pages are read on your server. If an admin connected a hosted search service (Exa, Brave Search API, Tavily and others), the search query goes to that company first; some of them return the pages' text with the results. Documents are never sent |
| Agent computers                                                                | The desktop runs on your server and opens only the sites an admin allowed. The bot reads its screen with your server's model                                                                                                                                                                                                                                               |

Outbound connections exist only for features you turn on:

- **OpenRouter**, if an admin adds it as a model source and allows it for a use. Then that use goes to an open model through OpenRouter's zero-data-retention providers (they agree not to store or train on it). Everything else stays on your server. See [Model sources](../admin/model-sources.md).
- **Connectors** you set up: your mail server, Microsoft 365, Google Workspace, Slack, Teams and other chat apps, MCP servers, password managers.
- **Web search**, as above. An admin can turn it off.
- **Hosted search services** (Exa, Parallel, Brave Search API, Tavily, Kagi, Serper, SerpApi, Jina, Firecrawl, Linkup), only when an admin adds one with the office's own API key and confirms that search queries go to that company. The service receives the search query (at most 400 characters) and sees your server's address. It does not receive documents, chat history, names or accounts. A query is made from what the person typed, so it can contain details they typed. See [Web search](../admin/web-search.md#what-is-sent-to-a-search-service).
- **Phone notifications**, which go through the phone maker's push service. See [Phone approvals](../guides/phone-approvals.md) for what a notification contains.
- **Updates**, which pull container images from a registry.

The full list of hosts, feature by feature, is in [Restricted networks](../self-hosting/restricted-network.md).

## In the hosted trial

The trial is for trying the product. **Don't use real client data in it.**

| Work                                                                      | Where it runs                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Reading, indexing and searching your files                                | On our server                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Speech to text                                                            | On our server (Whisper, on CPU). The audio does not go to an outside AI company                                                                                                                                                                                                                                                                                                                                                                                                   |
| Writing answers, bot thinking, Scribe notes, invoice fields, email drafts | An open model through OpenRouter's zero-data-retention providers (they agree not to store or train on it)                                                                                                                                                                                                                                                                                                                                                                         |
| Bot tools                                                                 | On our server                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Web search                                                                | Our own search service (SearXNG) asks public search engines without your name, account or cookies. The pages are read on our server. If an admin of your workspace connected a hosted search service with their own API key, the search query goes to that company first. Documents are never sent                                                                                                                                                                                |
| Agent computers                                                           | The desktop runs on our server and opens only our demo sites and a few public pages. Each screenshot goes to the model, which picks the next step                                                                                                                                                                                                                                                                                                                                 |
| Speech, images and video                                                  | A hosted model through OpenRouter or another third-party API. Each result carries a "Trial preview" label naming the model and the provider, and saying when that provider does not offer zero data retention                                                                                                                                                                                                                                                                     |
| Create (carousels and videos)                                             | When the operator has switched it on: the draft is written by an open model through OpenRouter's zero-data-retention providers and rendered on our server in a sealed container with no network. Narration is spoken by Kokoro 82M through the same providers. Pictures it makes are made by Z-Image Turbo via kie.ai, a third-party API that keeps the files for 14 days and its logs for 2 months. Captions come from our own speech to text. See [Create](../guides/create.md) |

The trial never keeps sign-ins or passwords for sites: its computers clear cookies and are wiped after every task.

Each workspace's documents, chats and logs are kept apart from every other workspace's. The database enforces this on every row, not only the app.

## What never goes to a model

The same in both modes:

- **Saved passwords and password-manager entries.** The server types them into the sign-in page itself. They stay out of the step log, the activity log and the recording.
- **Values typed into a secure form** (a 2-step code, a one-off password, an account number). See [Secure forms](../guides/forms.md).
- **Connector keys and tokens.** They are stored encrypted and used by the server on the bot's behalf.

## What stays your job

Running Inferazo on your own server changes where the data is and who can reach it. It does not, by itself, make your office meet any law or standard. These remain yours:

- Who has an account, and what role. See [Users and roles](../admin/users-and-roles.md).
- The server itself: disk encryption, operating-system updates, firewall, physical access. Inferazo encrypts the
  workspace's content itself (see [Encryption at rest](encryption-at-rest.md)), but not logs, file names or the
  operating system.
- Backups, and where the backup files are kept. See [Backups](../self-hosting/backups.md).
- Keeping the secrets safe. See [Secrets](../self-hosting/secrets.md).
- What you connect. A connector to an outside service sends that service what the bot sends.
- How long you keep the activity log, and who reads it. See [Activity log](../admin/activity-log.md).
- Your own agreements with patients, clients and regulators.
