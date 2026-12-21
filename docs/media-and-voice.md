# Images & video and Voice (M5)

Pages `S.media` (`/media`) and `S.voice` (`/voice`). Pictures, 5-second clips and speech are made by services on the
office's own server; Inferazo calls them over HTTP, stores the results per tenant and keeps a gallery. No model runs
inside the web app, and none is bundled: the admin points each area at a service.

## Services (packages/media)

| Area     | Kind            | What Inferazo calls                                                                                                                                                                                                                                                                                         |
| -------- | --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Pictures | `openai`        | `POST {base}/images/generations` `{model, prompt, n, size: "WxH", response_format: "b64_json"}`; edits `POST {base}/images/edits` (multipart `image`, `prompt`, `model`, `n`, `size`); `GET {base}/models`. A diffusers server exposing this API counts.                                                    |
| Pictures | `comfyui`       | ComfyUI's own API: `POST /prompt` with an API-format workflow per model, poll `GET /history/{id}`, fetch `GET /view`, `POST /upload/image` for edits; `GET /system_stats` to test. ComfyUI (GPL-3.0) runs unmodified as its own service.                                                                    |
| Video    | `openai`        | Inferazo's contract (OpenAI has no open video API): `POST {base}/videos/generations` `{model, prompt, size, seconds: 5}` → `{data: [{b64_json, mime_type?}]}`.                                                                                                                                              |
| Video    | `comfyui`       | Same as pictures, with the Wan 2.2 workflow (`SaveVideo` output).                                                                                                                                                                                                                                           |
| Speech   | `openai-speech` | `POST {base}/audio/speech` `{model, input, voice, speed, response_format: "mp3" \| "wav"}` (Kokoro-FastAPI and similar); voices from `GET {base}/audio/voices` when offered. Cloning, only when the admin marks the service as able to: `POST {base}/audio/voices` (multipart `name`, `audio`) → `{voice}`. |

ComfyUI workflows: `DEFAULT_WORKFLOWS` in `packages/media/src/images.ts` uses ComfyUI's stock nodes and the file
names of ComfyUI's own templates, with placeholders `{{prompt}}`, `{{width}}`, `{{height}}`, `{{n}}`, `{{seed}}`,
`{{image}}`. An office whose files are named differently sends its own workflows per model in the settings
(`workflows` in `PUT /api/media/settings`); an edit workflow is one that takes `{{image}}`. The default workflows have
not been run against a real ComfyUI in this milestone (tests use a fake); check them on the first install.

Served model ids are matched to the catalog by name; anything not in the catalog (e.g. `qwen-image-2.1`) is never
offered, even if the service has it.

## Models and licences

Licences read on each Hugging Face model card (`cardData.license`) on 17 Dec 2026. Speeds and quality notes are from
FACTS.md ("Media, cloud and cost results", one Tesla P40, one run per test).

| Model            | Use                       | Licence    | Measured (one P40)                                      |
| ---------------- | ------------------------- | ---------- | ------------------------------------------------------- |
| FLUX.2 klein 4B  | Fast draft                | Apache-2.0 | 24 s a picture; best faces and crowds; misspells text   |
| Z-Image-Turbo    | Text and posters          | Apache-2.0 | 70 s a picture; spelled every main word right           |
| Wan 2.2 TI2V 5B  | 5-second clips            | Apache-2.0 | ~51.5 min a clip, 832×480, no sound                     |
| Wan 2.2 T2V A14B | 5-second clips            | Apache-2.0 | 57 min a clip with 4-step LoRAs; spelled the sign right |
| Kokoro 82M       | Preset voices, read-aloud | Apache-2.0 | ~1 s for 5.6–8.6 s of audio                             |
| Qwen3-TTS 1.7B   | Voice design, cloning     | Apache-2.0 | 3.4–7.0 s a line                                        |
| Chatterbox       | Cloning                   | MIT        | 5.0–6.2 s a line                                        |
| CosyVoice 3 0.5B | Many languages, cloning   | Apache-2.0 | 4.1–5.7 s a line                                        |

Not offered: Qwen-Image 2.1 (non-commercial, as recorded in our tests), Ideogram 4.6 Dev (commercial use only under
$1M revenue, no API use), Krea 2 (own licence), LTX-2.5 (LTX-2 community licence), Fish Audio S2 Pro (research only),
Fish Audio Drama 3 (revenue cap, no hosted use), Higgs TTS 3 (YouTube use with credit), IndexTTS 2.5 (own licence).

## Settings (admins)

`PUT /api/media/settings` `{images?, video?: {kind, url, apiKey?, workflows?} | null, realPeople?: boolean}` and
`PUT /api/voice/settings` `{speech: {kind: "openai-speech", url, apiKey?, cloning?} | null}`; `POST …/settings/test`
checks the saved service and lists which offered models it has. Addresses are any http(s) URL (the office network is
where these services live); keys go in the key field, are sealed with the install key bound to the tenant and the
feature (`feature_settings.secrets_enc`) and are never returned.

## Generating

`POST /api/media` `{kind: "image" | "edit" | "video", prompt, model, size: "16:9" | "1:1" | "9:16", n ≤ 4, sourceId?}`
(or multipart with `file` for an uploaded picture to edit) and `POST /api/voice` `{text ≤ 4000 chars, voice, model,
speed: 0.9 | 1 | 1.1, format: "mp3" | "wav", title?}` return 202 at once; rows start `running` and the work continues
in the web process; the pages poll `GET /api/media/items?ids=` and `GET /api/voice/items?ids=`. At most 4 running
items per tenant per area. Files live under `tenants/<tenant_id>/media/<id>/file` and `tenants/<tenant_id>/voice/<id>/file`
and are served only through the tenant's session (another tenant's id is 404, like everything else).

Activity log: `media.generate`, `media.delete`, `voice.generate`, `voice.delete`, `voice.clone` (with who the speaker is
and that an admin confirmed their consent), `admin.media_settings`, `admin.voice_settings`. Prompt and speech text are
stored in the log only when the tenant turned on "keep question text".

**Real people.** Pictures of named real people are off by default (a tenant setting). The check catches prompts that
name a person ("portrait of Jane Smith", "Barack Obama shaking hands"); it is a guard, not a guarantee.

**Cloning** is admin-only, needs the service to support it, and needs a tick that the speaker agreed, recorded in the
Activity log.

## Where it lives: Ask → Voice and Ask → Images

Both areas are tabs of Ask (`/ask/voice`, `/ask/images`; `apps/web/app/(app)/ask/voice-tab.tsx`,
`images-tab.tsx`). The old `/voice` and `/media` URLs redirect there. On an install the tabs show the same
on-server views as before (`ask/voice-server.tsx`, `ask/images-server.tsx`).

Speech to text (both modes): `POST /api/voice/transcribe` (multipart `file`, up to 25 MB) sends the recording to
our own STT service (`services/stt`, `STT_URL`, compose `http://stt:8092`), returns the text and keeps no audio.
One recording at a time per web process (`STT_MAX_CONCURRENT`, default 1) because the service shares the CPU.
Each transcription is an activity entry `voice.transcribe` {seconds, characters}.

## Hosted trial (saas)

Owner decisions, 17 Dec 2026: the trial makes real media so people can try every tab, with open models as much as
possible. Pictures and clips go through kie.ai, speech through OpenRouter. On in saas when the operator has not
switched an area to its own service (below), the provider's key is set (`KIE_API_KEY` for Images, `OPENROUTER_API_KEY`
for Voice) and `TRIAL_MEDIA` is not `0` (`apps/web/lib/server/trial-media.ts`; clients `packages/media/src/kie.ts`
and `packages/media/src/openrouter.ts`, with the API and licence links).

| Kind     | Model                                                    | Licence (checked 17 Dec 2026)                                                                         | Data                                                       | Price                     |
| -------- | -------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- | ------------------------- |
| Pictures | kie.ai `z-image` (Tongyi-MAI Z-Image Turbo)              | Apache-2.0 (huggingface.co/Tongyi-MAI/Z-Image-Turbo), the same model an install runs                  | kie keeps files 14 days, logs 2 months; not zero-retention | ~$0.004 each              |
| Speech   | OpenRouter `hexgrad/kokoro-82m` (Kokoro 82M)             | Apache-2.0, the same model an install runs                                                            | zero-data-retention providers (DeepInfra, Together)        | $0.99-4 per M characters  |
| Clips    | kie.ai `ltx/2-5-fast-text-to-video` (Lightricks LTX 2.5) | open weights under the LTX-2.x Community License: free under $10M yearly revenue, paid above; not OSI | as pictures                                                | $0.054/s at 720p, 6 s min |

- kie.ai's terms (section 3) let it use what it is sent "for the purpose of operating and improving our services";
  they don't say whether that includes training. kie.ai has no open text-to-speech model, so speech stays on
  OpenRouter. Not used: FLUX 3 Klein (needs a commercial licence), Qwen Image 2.1 (non-commercial).
- kie's result URLs expire after about 14 days: each result is downloaded at once into the tenant's storage and
  served from there; the browser never gets a kie URL.
- Every result and the tab carry the label from `lib/privacy.ts` (`kieTrialLabel` for kie, `trialPreviewLabel` for
  OpenRouter): e.g. "Trial preview: made by Z-Image Turbo (open weights, Apache-2.0) via kie.ai, a third-party API:
  kie keeps the files for 14 days and its logs for 2 months, and its terms let it use what you send to run and
  improve its service without saying whether that includes training. On your own server this runs on the same open
  model (Z-Image Turbo) and nothing leaves your office." Above the inputs: "Trial only: don't use real client data
  here."
- Limits per workspace per UTC day: `TRIAL_IMAGES_PER_DAY` (10), `TRIAL_VIDEOS_PER_DAY` (1), `TRIAL_SPEECH_PER_DAY`
  (20). Clips are 6 s at 720p (LTX 2.5 fast's shortest; `TRIAL_VIDEO_SECONDS` may raise it to 8 or 10). Model
  overrides `TRIAL_IMAGE_MODEL` / `TRIAL_SPEECH_MODEL` / `TRIAL_VIDEO_MODEL` are treated as closed and not
  zero-retention.
- Each generation is reserved against the tenant's spend cap before the call (a clip, ~$0.33, runs only when the
  remaining cap covers it), then settled to the provider's cost (kie: credits used x $0.005; OpenRouter speech
  reports none, so the conservative estimate is charged). One activity entry per generation: `media.generate` or
  `voice.generate` with detail {kind, model, costUsd, status, via} and the cost in `cost_usd`.
- On an install nothing is sent to kie.ai or OpenRouter for media: `assertTrialMedia` refuses anything but saas.
- The Images tab also shows real results from our P40 tests (FLUX.2 klein 4B, Z-Image-Turbo, Wan 2.2 14B;
  `apps/web/public/samples`, ~0.5 MB) with P40 times and modern-GPU estimates.

The operator can instead switch an area to a service of its own with `MEDIA_IN_SAAS=1` / `VOICE_IN_SAAS=1`:
`MEDIA_SAAS_IMAGES_URL`/`_KIND`/`_KEY`, `MEDIA_SAAS_VIDEO_URL`/`_KIND`/`_KEY`, `VOICE_SAAS_URL`/`_KEY`/`_CLONING=1`.
Tenants in saas never set addresses.

## Tests

- `packages/media/test/media.test.ts`: both picture providers, the video contract, speech and cloning against an
  in-process fake (`packages/media/test/fake-media.ts`), catalog matching, the real-people guard.
- `apps/web/test/media-gate.test.ts`: the saas demo state and the operator switch; settings validation.
- `tests/integration/m5-media.test.ts`: over HTTP on the saas server (areas switched on, fake services) and the
  on-prem connectors install: generation, gallery, downloads, edits, clips, failures, real-people guard, cloning
  with consent, admin-only settings, saas tenants can't set addresses, keys sealed, tenant isolation.

- `packages/media/test/openrouter.test.ts` and `apps/web/test/trial-media.test.ts`: the OpenRouter client against
  fake OpenRouter endpoints, the onprem guard, limits, labels, byte-range serving.
- `tests/integration/trial-media.test.ts`: a fourth web server runs the trial as shipped against the fake
  OpenRouter: picture, clip, speech, labels, spend and activity cost, the daily clip limit, the cap check, and
  speech to text on the stack's real STT service.
- `tests/integration/trial-media.live.test.ts` (gated, `RUN_OPENROUTER_LIVE=1`): one real picture, sentence and
  3 s 360p clip, about $0.09, asserted under $0.20.

No image, video or speech model is downloaded or run anywhere in the tests (STT runs in the test stack).

## Left for later

- A licence-clean CPU Kokoro for installs: the `kokoro` package needs `misaki[en]`, which pulls
  `phonemizer-fork` (GPL-3.0+), `espeakng-loader` (bundles espeak-ng, GPL-3.0) and `num2words` (LGPL). Shipping it
  needs misaki's dictionary G2P without the espeak fallback and our own number reading; until then installs point
  Voice at the office's own speech server.
- Generation runs inside the web process; work cut off by a restart is marked failed after 3 h (pictures, clips) or 30 min (speech). A job queue is the proper fix.
- The default ComfyUI workflows need checking against a real ComfyUI with these models.
