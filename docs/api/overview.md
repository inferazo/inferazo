# API overview

For developers who want their own programs to use the workspace: chat, questions about documents, bots and the activity log.

The API lives under `/api/v1` on your Inferazo address, for example `https://inferazo.example.com/api/v1`.

- Readable reference, built from the specification: `/api/docs` (a plain page with no scripts).
- OpenAPI 3.1 specification: `/api/openapi.json`.
- The chat endpoints are OpenAI-compatible. Point an OpenAI client's base URL at `<your address>/api/v1`.

The API is the same on your own server and on app.inferazo.com. The differences are listed under [Limits](#limits).

## Keys

An owner or admin makes keys in **Settings → API keys** (`/settings`). Members do not see this card.

| Field             | Values                                                     | Default        |
| ----------------- | ---------------------------------------------------------- | -------------- |
| Name              | Up to 60 characters                                        | none, required |
| Can use (scopes)  | `chat`, `documents`, `bots`, `activity:read`; at least one | `chat`         |
| Requests a minute | 1 to 600                                                   | 60             |

- A key starts with `izapi.` and is shown once. Only a hash is stored, so a lost key cannot be recovered. Revoke it and make a new one.
- A key works in one workspace only.
- A key acts as the admin who made it. It stops working when that person leaves the workspace or stops being an admin.
- Making and revoking a key are written to the activity log.

Send the key in either header:

```
Authorization: Bearer izapi.…
x-api-key: izapi.…
```

## Endpoints

| Method | Path                | Scope           | What it does                                                                                                     |
| ------ | ------------------- | --------------- | ---------------------------------------------------------------------------------------------------------------- |
| GET    | `/models`           | `chat`          | Lists the models chat completions can use                                                                        |
| POST   | `/chat/completions` | `chat`          | OpenAI-compatible chat completion, streaming or not                                                              |
| POST   | `/ask`              | `chat`          | Asks the workspace's documents; returns an answer with citations                                                 |
| GET    | `/documents`        | `documents`     | Lists documents                                                                                                  |
| POST   | `/documents`        | `documents`     | Uploads a PDF, DOCX or image (multipart field `file`, up to 25 MB). It is parsed and indexed before the response |
| GET    | `/documents/{id}`   | `documents`     | One document                                                                                                     |
| DELETE | `/documents/{id}`   | `documents`     | Deletes a document and its search index entries                                                                  |
| GET    | `/bots`             | `bots`          | Lists bots (id, name, enabled, model, backupModel; a model is `<source>::<model>`, null = the workspace default) |
| POST   | `/bots/{id}/runs`   | `bots`          | Starts a bot run; answers `202` with the run id                                                                  |
| GET    | `/bots/runs/{id}`   | `bots`          | A run's status, result and error                                                                                 |
| GET    | `/activity`         | `activity:read` | The activity log, newest first                                                                                   |

Worked examples: [examples.md](examples.md).

### Chat completions

| Body field                              | Notes                                                                                                                             |
| --------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `messages`                              | Required. Roles `system`, `user`, `assistant`. Text only: other content parts are ignored                                         |
| `model`                                 | Leave out, or send `default`, for the workspace's model. An unknown model answers `404`                                           |
| `max_tokens` or `max_completion_tokens` | Default 1,200                                                                                                                     |
| `temperature`                           | 0 to 2, default 0.3                                                                                                               |
| `stream`                                | `true` for server-sent events in OpenAI's chunk format, ending with `data: [DONE]`                                                |
| `use_workspace_documents`               | Inferazo's addition. `true` answers from the workspace's documents with numbered citations. The last user message is the question |

The response carries `usage` with `prompt_tokens`, `completion_tokens`, `total_tokens` and `cost_usd` (`null` when the model is not priced, as with a local model). With documents, `citations` is added.

If an admin has turned off general chat for the workspace, a request without `use_workspace_documents: true` answers `403` with code `general_chat_off`.

### Bot runs

`POST /bots/{id}/runs` takes `{"input": "what the bot should do"}` (up to 8,000 characters). The run uses the bot's own tools, rules and approvals. An action that needs approval waits for a person, exactly as in the app. Poll `GET /bots/runs/{id}` for `status`, `result` and `error`. The transcript stays on the server.

### Activity

`GET /activity` takes `since` (an ISO date-time), `action` (a prefix such as `connector.` or `ask.question`) and `limit` (1 to 1,000, default 200).

## Limits

| Limit                               | Value                                                          |
| ----------------------------------- | -------------------------------------------------------------- |
| Messages in one chat completion     | 60                                                             |
| Characters in all messages together | 64,000                                                         |
| Most answer tokens, own server      | 4,096                                                          |
| Most answer tokens, hosted          | 2,000                                                          |
| Question length on `/ask`           | 4,000 characters                                               |
| Upload size                         | 25 MB                                                          |
| Rate                                | The key's own requests a minute, counted over a sliding minute |

On your own server `/models` returns the one model set for Ask. On app.inferazo.com it returns the hosted models, and each call counts against the plan's AI allowance. A workspace without an active plan answers `402` on model calls and bot runs.

Model calls made with a key count against the workspace's [usage and spending limits](../admin/spending-and-limits.md).

## Errors

Errors use OpenAI's shape:

```json
{ "error": { "message": "Rate limit: 60 requests a minute", "type": "invalid_request_error", "code": "rate_limited" } }
```

| Status   | Meaning                                                                                                                                       |
| -------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| 400      | The request is malformed                                                                                                                      |
| 401      | Missing, invalid or revoked key, or its maker is no longer an admin (`invalid_api_key`)                                                       |
| 402      | A spending limit is reached (`spend_limit_reached`), the AI allowance is used up (`spend_cap_reached`), or no plan is active (`trial_ended`) |
| 415, 422 | An uploaded file could not be read (`parse_failed`)                                                                                           |
| 403      | The key lacks the scope (`scope`), or general chat is off                                                                                     |
| 404      | Unknown model (`model_not_found`), bot, run or document                                                                                       |
| 413      | Too much text                                                                                                                                 |
| 429      | Rate limit reached (`rate_limited`); see the `Retry-After` header                                                                             |

## What is recorded

Each chat completion or question writes an `ask.question` entry and a `model.call` entry to the activity log, marked as made through the API with the key's name. The question text is stored only if the workspace has turned on prompt logging. Answers are not stored.

## Other ways in

- Webhooks that start a routine, bot email and chat apps are covered in [Bots](../guides/bots.md) and [Chat apps](../guides/chat-apps.md).
- User provisioning uses SCIM, with its own token: [SCIM](../admin/scim.md).
