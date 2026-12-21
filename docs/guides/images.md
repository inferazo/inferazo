# Images and video

For anyone who makes or edits pictures and short clips, and admins who set up the image service.

**Ask → Images** (`/ask/images`). Three tabs: **Picture**, **Edit a picture** and **Short video**. Prompts up to 2,000
characters. Sizes 16:9, 1:1 or 9:16, up to 4 pictures at a time, at most 4 being made at once per workspace. To edit,
pick a picture from the gallery or upload one (PNG, JPEG or WebP, up to 10 MB); editing needs a picture service that
does edits. Clips are 5 seconds. Results are kept in the **Gallery** and the [Library](library.md).

## On your own server

Nothing runs until an admin points Images (and, separately, video) at a service on the office network:

- **OpenAI-style image server** (`/images/generations`, `/images/edits`), or
- **ComfyUI**, with a workflow per model (ComfyUI runs unmodified as its own service).

Models we list, with licences and what we measured on one Tesla P40:

| Model            | Use                | Licence    | Time on one P40     |
| ---------------- | ------------------ | ---------- | ------------------- |
| FLUX.2 klein 4B  | fast drafts, faces | Apache-2.0 | 24 s a picture      |
| Z-Image-Turbo    | text and posters   | Apache-2.0 | 70 s a picture      |
| Wan 2.2 TI2V 5B  | 5-second clips     | Apache-2.0 | about 51 min a clip |
| Wan 2.2 T2V A14B | 5-second clips     | Apache-2.0 | 57 min a clip       |

The default ComfyUI workflows have not yet been run against a real ComfyUI with these models; check them on the first
install. Models outside this list are not offered even if your service has them.

## Real people

Pictures of named real people are off by default. An admin can switch on **Allow pictures of named real people**
in the Images settings. The check catches prompts that name a person; it is a guard, not a guarantee.

## Inferazo Cloud

The trial has two tabs, **Picture** and **Short video**, one result at a time; editing a picture is not part of the
trial. Pictures (Z-Image Turbo, Apache-2.0) and clips (LTX 2.5 Fast, 6 seconds at 720p; open weights under
Lightricks' community licence, which is not an OSI licence) are made through kie.ai, a third-party API: kie keeps the
files for 14 days and its logs for 2 months, and its terms let it use what you send to run and improve its service
without saying whether that includes training. Limits: 10 pictures and 1 clip a day per workspace (the day is counted
in UTC), counted against the spend cap. Don't use real client data in the trial. On your own server nothing is sent
to kie.ai.
