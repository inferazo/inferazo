# Models on your own server

For the person who runs the language model that Inferazo answers with.

Inferazo talks to models over the OpenAI API (`/v1/chat/completions`, `/v1/models`). It does not download, load or
run a language model itself. You run the model server; Inferazo is pointed at it.

## The model server

Any server with an OpenAI-compatible API works:

| Server                   | Address to give Inferazo  | When to use it                                            |
| ------------------------ | ------------------------- | --------------------------------------------------------- |
| llama.cpp `llama-server` | `http://<host>:<port>/v1` | 1–4 people at once; older cards such as the Tesla P40     |
| vLLM                     | `http://<host>:<port>/v1` | 8 or more people at once on a card from 2017 or later     |
| Ollama                   | `http://<host>:11434/v1`  | Quick start; slower with many people at once in our tests |

In our tests with Qwen4 35B-A3B and 16 people asking at once on one A40 card, vLLM produced 505 tokens a second in
total, llama.cpp 129 (174 tuned) and Ollama 61 (95 tuned). One run each, December 2026.

Set the address and name in `infra/.env.onprem`:

```bash
LOCAL_MODEL_URL=http://192.168.10.40:8000/v1
LOCAL_MODEL_NAME=qwen4-35b-a3b       # exactly as /v1/models lists it
LOCAL_MODEL_API_KEY=                 # only if your server wants a key
```

This is the model shown as "This server" in the app. The setup wizard's model choices are in
[Requirements](requirements.md#picking-a-model-for-the-number-of-people).

## Tool calls and thinking

- Bots, the coding agent and agent computers need a server that supports **tool calls** in the OpenAI format. Turn
  tool calling on in your model server as its own documentation says.
- Some models think at length before answering. Where Inferazo needs a short answer (Scribe notes, computer steps,
  some checks) it asks the server not to think, in the way that server understands: `chat_template_kwargs: {enable_thinking:
  false}` for llama.cpp and vLLM, `reasoning_effort: "none"` for Ollama (which ignores the first). A server it
  cannot tell apart gets the first; if the server refuses the field, the call is sent again without it, and a call
  that still ran out while thinking is tried once more with more room. Thinking text never reaches the answer. If
  answers still come back empty, turn thinking off in the model server's chat template.
- Context length: give the server enough context for documents and bot runs. Our Qwen4 35B-A3B measurements on
  Tesla P40 cards used a 64K context.

## Mistral 5 Nano on an H100 (optional)

Mistral 5 Nano is offered in the hosted trial through OpenRouter. An office can also run it itself:

- **Weights:** `mistralai/NemoChonk-Nano-95B-A7B-Preview` on Hugging Face: 95B parameters in all, 6.7B active per
  token (mixture of experts), FP8 with MXFP4 experts, 63 GB. It needs one H100 or H200 (80 GB or more); older cards
  such as the A40 or P40 cannot run these number formats.
- **Server:** vLLM, as an OpenAI-compatible server, for example:

  ```bash
  vllm serve mistralai/NemoChonk-Nano-95B-A7B-Preview --served-model-name mistral-5-nano \
    --max-model-len 131072 --enable-auto-tool-choice --tool-call-parser mistral --port 8000
  ```

  Check the model card for the vLLM version and any Mistral-specific flags it asks for; we have not run it on our
  own hardware yet. Then set `LOCAL_MODEL_URL=http://<host>:8000/v1` and `LOCAL_MODEL_NAME=mistral-5-nano`, or add
  it in **Settings → Model sources** as another computer on the office network.
- **Licence, plainly:** the "Mistral 5 Ecosystem Open-Weight License" is based on MIT and is free for business use,
  **except** for (i) companies whose business is selling access to models ("Model as a Service") and (ii) companies
  with more than $1B in yearly revenue: they need a commercial licence from Mistral. Using it inside your own
  products and tools, with the model's abilities built into features, is allowed, and so is sending requests to a
  model that someone else hosts. It is **not** an OSI-approved licence. Inferazo does not ship or download these
  weights; whether your office may run them is between your office and Mistral.

## More than one model

Admins can add more model servers in **Settings → Model sources** (`/settings/models`), choose which one each use
takes, and set backup models that take over when the first one fails. See
[Model sources](../admin/model-sources.md).

## OpenRouter on your own server

OpenRouter is off on your own server. An admin can add it with the office's own key, but it is then allowed for no
use until the admin ticks each one. Every OpenRouter call is sent with zero-data-retention routing that cannot be
switched off. The Status page shows a red **Cloud on** badge whenever OpenRouter is allowed for any use. Details in
[Model sources](../admin/model-sources.md).

## Speech to text

The `stt` service (faster-whisper small.en, English, on the CPU) transcribes Scribe recordings, Voice and voice
calls. To use a faster server, point `STT_URL` at any service with the OpenAI-shaped `/v1/audio/transcriptions`
endpoint.

## Search embeddings

The `embedder` service runs BAAI/bge-base-en-v1.5 (768 dimensions) on the CPU. Changing the embedding model means
re-indexing every document; that is not supported as a setting today.
