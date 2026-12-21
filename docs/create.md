# Ask → Create: carousels and short videos

People pick what to make, say what they want in plain words, attach files, and get a draft they change by asking.
Nobody needs to know how the files are made: the page never names the tools.

## What it makes

| Template                 | Output                                                               | Needs                          |
| ------------------------ | -------------------------------------------------------------------- | ------------------------------ |
| Carousel                 | 2-12 PNG slides, 1080×1350 or 1080×1080; a PDF too for LinkedIn      | a request (documents optional) |
| Short video              | 9:16 MP4 up to 90 s, captions, optional narration and sound          | a request                      |
| Product or feature video | 16:9 MP4 from screenshots                                            | pictures                       |
| Slideshow                | MP4 from photos, no sound or a chosen sound                          | pictures                       |
| Clips from a recording   | up to 6 clips (5-90 s) of the best moments, 9:16 or square, captions | a video                        |
| Captions on a video      | the same video with captions burned in                               | a video                        |

Packs add templates on top of these (same layouts, their own guidance): Marketing → weekly update carousel, Clinic →
patient education slides, Law firm → legal explainer (`createTemplates` in `apps/web/lib/packs.ts`).

Results are listed in the Library ("Carousels & videos"), download per file, and can be shared by link (read-only
page at `/share/create/<token>`, the version shown; stopping sharing removes the link).

## How it works

1. **Draft.** The workspace's Ask model writes a JSON spec (`packages/create/src/schema.ts`): slides or scenes with
   short text, a layout from a fixed list, picture ids, timings. The prompt (`prompt.ts`) fences attached documents
   and transcripts as data. The answer is cleaned (`normalise.ts`: cut, clamp, drop unknown fields; never invents
   content) and validated against the schema; one retry with the problems listed, then a plain failure.
   No code from the model is ever run: only our own templates read the spec.
2. **Material.** Documents are re-read through the parser; recordings are transcribed once by our own STT service
   (word timings kept on the upload); narration is spoken per scene (trial: Kokoro via OpenRouter, metered; on-prem:
   the server's speech service) and timed by STT; pictures the draft asks for (`gen:`, at most 3, only when allowed)
   are made like the Images tab makes them and kept in the Library with their label.
3. **Render.** The web app writes `job.json` and the inputs into a job folder and starts the render container
   (`infra/media-render`) through the Docker socket proxy (role `media-render`). The container gets the folder's
   `in` (read-only) and `out`, no network, a read-only root, 4 GB / 2 CPU / 512 processes, uid 65534, all
   capabilities dropped, and is killed at 10 minutes. Inside, slides are our HTML/CSS templates turned into PNG and
   PDF by headless Chromium; video scenes are the same templates with CSS animations, captured frame by frame and
   encoded by ffmpeg, which also cuts recordings, mixes sound and burns captions (ASS from STT word timings).
4. **Store.** Files go to tenant storage (`tenants/<id>/create/<creation>/v<n>-<file>`), the version is marked
   ready with its cost and time, and the activity log gets `create.ready` (or `create.failed`).

Every change by asking makes a new version from the one shown; older versions stay and can be restored.

## Bots, chat and packs

- Bots: tools `create.list_templates`, `create.make_carousel`, `create.make_video`, `create.cut_clips`,
  `create.add_captions` and `create.check` (`packages/bots/src/create-tool.ts`), with the same templates and limits.
  Admins switch "Create (carousels and videos)" on per bot in the bot editor (not on by default). A tool call makes a
  creation in the Library and waits up to 2 minutes for it; `create.check` reads it later. A routine ("post a
  carousel every Monday from last week's notes") makes the carousel; posting it outside is a separate tool call
  through a connector and waits for approval like any other send.
- Ask chat: under a long answer, "Make a carousel from this · a short video" opens Create with that template and the
  answer as the material.
- Packs add templates built on the built-in ones (`PACK_CREATE_TEMPLATES` in `packages/create/src/templates.ts`):
  Marketing (weekly carousel), Clinic (patient education), Law firm (explainer). They show only when the pack is
  installed.

## Limits and settings

- Hosted trial: off until `CREATE_IN_SAAS=1`; one render at a time per workspace; `TRIAL_CREATE_PER_DAY` drafts and
  changes a day (default 10); model, narration and pictures are reserved and settled against the $2 cap.
- On-prem: on when `CREATE_RENDER_IMAGE` is set (the compose file sets it; `CREATE=0` turns it off). Renders at once
  per workspace: default `CREATE_RENDER_DEFAULT` (2), admins set 1..`CREATE_RENDER_MAX` (4) under Ask → Create →
  Brand. The proxy enforces its own ceiling (`DOCKER_PROXY_RENDER_PER_TENANT`).
- Brand (admins): two colours, a font from Inter, Roboto, Open Sans, Lato, Noto Sans, Noto Serif, and a logo.
- Uploads: up to 200 MB (trial) / 500 MB (on-prem) through the chunked upload API (kind `create`).

## Environment

| Variable                                                                        | Where        | Meaning                                                          |
| ------------------------------------------------------------------------------- | ------------ | ---------------------------------------------------------------- |
| `CREATE_RENDER`                                                                 | web          | `docker` (default when an image is set), `local`, `fake` (tests) |
| `CREATE_RENDER_IMAGE`                                                           | web          | render image                                                     |
| `CREATE_RENDER_DIR` / `CREATE_RENDER_VOLUME`                                    | web          | job folders in this process / the named volume they live in      |
| `CREATE_RENDER_MINUTES`                                                         | web          | time cap per render (10)                                         |
| `DOCKER_PROXY_RENDER_IMAGES`                                                    | docker-proxy | images allowed for role `media-render`                           |
| `DOCKER_PROXY_RENDER_MAX_MEMORY_MB` / `_MAX_CPUS` / `_MAX_PIDS` / `_PER_TENANT` | docker-proxy | 4096 / 2 / 512 / 2                                               |

Licences of everything in the render image: `infra/media-render/LICENSES.md`.

## Tests

- `packages/create/test/spec.test.ts`: schema, normalising, escaping, captions, templates and prompts.
- `packages/create/test/render-golden.test.ts`: real renders (PNG sizes, PDF page count, H.264/AAC, length via
  ffprobe); skipped where Chromium or ffmpeg is missing, `CREATE_GOLDEN=1` makes them required.
- `packages/docker-proxy/test/media-render.test.ts`: the proxy policy for the role and the per-workspace cap.
- `tests/integration/create.test.ts`: the API end to end with the fake renderer (versions, restore, share, Library,
  tenant isolation, daily and spend caps, narration, clips through the real STT service, the bot tools).

## Demo (17 Dec 2026, GPU box, local Qwen4)

Drafted by Ollama `qwen4-64k` with the app's prompts, normaliser and schema check; narration by Kokoro 82M on the
GPU; word timings by our STT; rendered in `inferazo/media-render` with the proxy's limits (no network, read-only,
4 GB / 2 CPU). Output in `~/Documents/qwen4-vs-claude/inferazo_create_demo/index.html` (not in the repo).

| Job                                          | Draft                              | Render | Result                                      |
| -------------------------------------------- | ---------------------------------- | ------ | ------------------------------------------- |
| 7-slide LinkedIn carousel from a report      | 1 call, 18 s                       | 1.1 s  | 7 PNG 1080×1350 + 7-page PDF                |
| 30 s 9:16 video from 4 screenshots, captions | 2 calls (one repair), 13 s         | 14.7 s | H.264/AAC 1080×1920, 30.7 s                 |
| 3 clips from a 3-minute recording            | 1 call, 5 s (+ STT 22 s for 3 min) | 18.2 s | 3 × H.264/AAC 1080×1920: 26.4, 16.2, 23.9 s |

Seen: the model kept every number from the report; one clip (16 s) was shorter than the 20-45 s asked (inside the
schema, not checked against the request); clips crop 16:9 to the 9:16 centre, which cuts the sides of screen
recordings.
