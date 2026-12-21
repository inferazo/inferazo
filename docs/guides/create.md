# Create: carousels and short videos

For anyone who makes carousels, short videos, clips or captions, and admins who set the brand and the limits.

**Ask → Create** (`/ask/create`). Pick what to make, say what you want in plain words, attach files, and press
**Make a draft**. It takes a minute or two and you can leave the page. Everything made is listed under **Made here**
and in the [Library](library.md) under **Carousels & videos**.

## What it makes

| Card                     | Result                                                                                              | Needs                                           |
| ------------------------ | --------------------------------------------------------------------------------------------------- | ----------------------------------------------- |
| Carousel                 | 2 to 12 PNG slides, 1080×1350 or 1080×1080, for LinkedIn, Instagram or X. LinkedIn also gets a PDF. | A request. Documents and pictures are optional. |
| Short video              | An MP4 up to 90 seconds, vertical 9:16 or square, with captions and an optional voice.              | A request.                                      |
| Product or feature video | A 16:9 or 9:16 MP4 built from your screenshots.                                                     | Pictures.                                       |
| Photo slideshow          | An MP4 of your photos with titles and an optional sound.                                            | Pictures.                                       |
| Clips from a recording   | Up to 6 clips of 5 to 90 seconds each, 9:16, square or the recording's own shape, with captions.    | A video.                                        |
| Captions on a video      | The same video with captions burned in.                                                             | A video.                                        |

Packs add cards marked **From a pack** while the pack is switched on: Marketing adds **Weekly update carousel**,
Clinic adds **Patient education slides**, Law firm adds **Legal explainer**.

Under a long answer in Chat, **Make a carousel from this · a short video** opens Create with the answer as the
material.

## Inputs and limits

- The request: up to 4,000 characters.
- Up to 20 attached files: pictures (PNG, JPEG, WebP), videos (MP4, MOV, WebM), sounds (MP3, WAV, M4A), and
  workspace documents for the facts. Up to 500 MB each on your own server, 200 MB on Inferazo Cloud.
- Style: Bold, Clean or Editorial.
- A video has up to 20 scenes of 2 to 15 seconds each.
- Without pictures, it may make up to 3 itself (labelled as made), only where Images works.
- Narration (**A voice**) is offered only where Voice works.
- A render is stopped after 10 minutes.

## Changing and sharing

Open a result and use **Change by asking**. Each change makes a new version from the one shown; older ones stay
under **Versions** and can be restored. **Share by link** gives an address where anyone can see and download the
version shown, without signing in. **Stop sharing** removes it.

Everyone in the workspace sees what was made. Only the person who made it, or an admin, can change, restore, share
or delete it.

## Brand (admins)

**Workspace brand** on the Create tab sets two colours, a font (Inter, Roboto, Open Sans, Lato, Noto Sans or Noto
Serif) and a logo, used on every carousel and video. Until it is set, the colours come from the workspace's look
for files. On your own server the same card has **Renders at once for this workspace**: 2 by default, 1 to 4. Each
render uses up to 2 CPU cores and 4 GB of memory.

## Where the work runs

The request is turned into a plan of slides or scenes by the model. The model writes no code; Inferazo's own
templates draw the result. Each render runs on the server in a sealed container with no network.

**On your own server.** Drafted by your office's own model and rendered on your office's server. Narration, captions
and pictures are made on the same server, by the speech service and picture service an admin set up in
[Voice](voice.md) and [Images](images.md). Nothing leaves your office. If your admin chose OpenRouter for Ask, the
draft's text is written by an open model through OpenRouter's zero-data-retention providers (they agree not to store
or train on it); pictures, narration, captions and the render stay on your server.

**On Inferazo Cloud.** Create is off unless the operator switched it on; the tab then says so. When it is on:

- The draft is written by an open model through OpenRouter's zero-data-retention providers, and rendered on
  Inferazo's server.
- Narration is spoken by Kokoro 82M (open weights) through OpenRouter's zero-data-retention providers.
- Pictures it makes are made by Z-Image Turbo (open weights) via kie.ai, a third-party API. kie keeps the files for
  14 days and its logs for 2 months, and its terms let it use what you send to run and improve its service without
  saying whether that includes training.
- Captions come from Inferazo's own speech to text. Your audio does not go to an outside AI company.
- One render at a time per workspace, and 10 drafts and changes a day per workspace (the day is counted in UTC).
  The model, narration and pictures count against the spend cap.
- Don't use real client data in the trial.

## Bots

An admin can give a bot **Create (carousels and videos)** in its "Can reach" list (off for new bots) to make
carousels and videos, cut clips and add captions, with the same limits. See [Bots](bots.md). The bot asks and
the web app renders, so bots get Create wherever the web app has it.

## Setting it up (own server)

The on-prem compose file turns Create on; there is no profile to add. Its `media-render` service only pulls the
render image and exits at once. The web app starts one container per render through the Docker socket proxy.
Settings: [Configuration](../self-hosting/configuration.md#create-carousels-and-videos).
