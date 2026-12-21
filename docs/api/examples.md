# API examples

For developers who want to copy a working call. Read the [API overview](overview.md) first.

Set two variables. Use your own address and a key from **Settings → API keys**.

```bash
export INFERAZO=https://inferazo.example.com
export KEY=izapi.…
```

## List models

```bash
curl -s "$INFERAZO/api/v1/models" -H "Authorization: Bearer $KEY"
```

## Chat

```bash
curl -s "$INFERAZO/api/v1/chat/completions" \
  -H "Authorization: Bearer $KEY" -H "content-type: application/json" \
  -d '{"messages":[{"role":"user","content":"Write a two-line out-of-office reply."}]}'
```

Streaming:

```bash
curl -sN "$INFERAZO/api/v1/chat/completions" \
  -H "Authorization: Bearer $KEY" -H "content-type: application/json" \
  -d '{"stream":true,"messages":[{"role":"user","content":"Count to five."}]}'
```

## Ask the workspace's documents

```bash
curl -s "$INFERAZO/api/v1/ask" \
  -H "Authorization: Bearer $KEY" -H "content-type: application/json" \
  -d '{"question":"What is our notice period for annual leave?"}'
```

The response has `answer`, `citations`, `model` and `usage`. When the documents do not hold the answer, it says so.

The same through chat completions:

```bash
curl -s "$INFERAZO/api/v1/chat/completions" \
  -H "Authorization: Bearer $KEY" -H "content-type: application/json" \
  -d '{"use_workspace_documents":true,"messages":[{"role":"user","content":"What is our notice period for annual leave?"}]}'
```

## With an OpenAI client

```python
from openai import OpenAI

client = OpenAI(base_url="https://inferazo.example.com/api/v1", api_key="izapi.…")
reply = client.chat.completions.create(
    model="default",
    messages=[{"role": "user", "content": "Summarise the leave policy in three bullets."}],
    extra_body={"use_workspace_documents": True},
)
print(reply.choices[0].message.content)
```

## Documents

Upload (needs the `documents` scope):

```bash
curl -s "$INFERAZO/api/v1/documents" -H "Authorization: Bearer $KEY" -F "file=@handbook.pdf"
```

List, read one, delete:

```bash
curl -s "$INFERAZO/api/v1/documents" -H "Authorization: Bearer $KEY"
curl -s "$INFERAZO/api/v1/documents/DOCUMENT_ID" -H "Authorization: Bearer $KEY"
curl -s -X DELETE "$INFERAZO/api/v1/documents/DOCUMENT_ID" -H "Authorization: Bearer $KEY"
```

## Run a bot

Needs the `bots` scope.

```bash
curl -s "$INFERAZO/api/v1/bots" -H "Authorization: Bearer $KEY"

curl -s "$INFERAZO/api/v1/bots/BOT_ID/runs" \
  -H "Authorization: Bearer $KEY" -H "content-type: application/json" \
  -d '{"input":"Draft the weekly stock report."}'
# → {"run":{"id":"RUN_ID","status":"queued"}}

curl -s "$INFERAZO/api/v1/bots/runs/RUN_ID" -H "Authorization: Bearer $KEY"
```

Poll the last call until `status` is `done` or `failed`. While it runs the status is `queued`, `running` or `waiting_approval`. If the bot is waiting for an approval, a person approves it in the app.

## Read the activity log

Needs the `activity:read` scope.

```bash
curl -s "$INFERAZO/api/v1/activity?action=connector.&since=2026-12-01T00:00:00Z&limit=100" \
  -H "Authorization: Bearer $KEY"
```

## Handle the rate limit

A `429` answer carries `Retry-After` in seconds. Wait that long, then retry.
