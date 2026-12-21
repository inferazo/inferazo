# What is in the Create render image (infra/media-render) and under which licence

The image renders Ask → Create carousels and videos (docs/create.md). Our code in it is `packages/create/src`
(Inferazo's own, same licence as the repo). It runs the other programs only as separate processes: headless
Chromium through Playwright's DevTools pipe, and ffmpeg/ffprobe as command-line programs. Nothing below is linked
into our code. No program in the image is GPL-only; the GPL-licensed fonts carry the font exception (embedding a
font in a picture or PDF does not make the document GPL).

Versions as built on 17 Dec 2026 (`dpkg-query -W`, `ffmpeg -version`, `chrome-headless-shell --version` in
`inferazo/media-render:dev`). Licence texts: `/usr/share/doc/<package>/copyright`, `/app/node_modules/*/LICENSE`,
and the ffmpeg archive's `LICENSE.txt`.

| Program                     | Version                                       | What it does here                                     | Licence                                                   |
| --------------------------- | --------------------------------------------- | ----------------------------------------------------- | --------------------------------------------------------- |
| Node.js (base image)        | node:24-bookworm-slim (24.24.0, Debian 12.15) | runs the render step                                  | MIT (Node); Debian base: DFSG free licences               |
| playwright-core             | 1.66.0 (npm)                                  | drives headless Chromium                              | Apache-2.0                                                |
| Chromium headless shell     | Chrome for Testing 160.0.8195.19 (Playwright) | turns template pages into PNG, PDF and video frames   | BSD-3-Clause plus its bundled third-party licences        |
| typebox                     | 1.4.9 (npm)                                   | checks the spec again before rendering                | MIT                                                       |
| FFmpeg (BtbN LGPL build)    | n8.1.4-41-gffe6cbcbb3, autobuild-2026-12-16   | cuts, overlays, audio mix, captions, H.264/AAC encode | LGPL-3.0-or-later (`--enable-version3`, no GPL parts)     |
| OpenH264 (inside FFmpeg)    | as built by BtbN                              | H.264 encoder (libopenh264)                           | BSD-2-Clause                                              |
| libass (inside FFmpeg)      | as built by BtbN                              | burns captions (ASS subtitles)                        | ISC                                                       |
| fontconfig                  | 2.14.1-4                                      | font lookup for Chromium and libass                   | MIT-style (fontconfig)                                    |
| Inter                       | fonts-inter 4.0~beta7                         | brand font choice                                     | SIL OFL-1.1                                               |
| Roboto                      | fonts-roboto-unhinted 0~20170802              | brand font choice                                     | Apache-2.0                                                |
| Open Sans                   | fonts-open-sans 1.11                          | brand font choice                                     | Apache-2.0                                                |
| Lato                        | fonts-lato 2.0                                | brand font choice                                     | SIL OFL-1.1                                               |
| Noto Sans / Noto Serif      | fonts-noto-core 20201225                      | brand font choice, other scripts                      | SIL OFL-1.1                                               |
| DejaVu                      | fonts-dejavu-core 2.37                        | fallback font                                         | Bitstream Vera / public domain                            |
| Liberation                  | fonts-liberation 1.07.4                       | fallback (installed by Playwright's dependency step)  | SIL OFL-1.1                                               |
| IPA Gothic                  | fonts-ipafont-gothic 00303                    | Japanese fallback (Playwright's dependency step)      | IPA Font License 1.0 (OSI-approved)                       |
| WenQuanYi Zen Hei           | fonts-wqy-zenhei 0.9.45                       | Chinese fallback (Playwright's dependency step)       | GPL-2.0 with font embedding exception                     |
| TLWG Loma                   | fonts-tlwg-loma-otf 0.7.3                     | Thai fallback (Playwright's dependency step)          | GPL-2.0 with font exception                               |
| GNU FreeFont                | fonts-freefont-ttf 20120503                   | fallback (Playwright's dependency step)               | GPL-3.0 with font exception                               |
| GNU Unifont                 | fonts-unifont 15.0.01                         | last-resort glyphs (Playwright's dependency step)     | GPL-2.0 with font exception / OFL-1.1                     |
| X scalable fonts            | xfonts-scalable 1.0.3                         | (Playwright's dependency step)                        | MIT/X11 and permissive                                    |
| Chromium's system libraries | libnss3 3.87.1 and others from Debian 12      | Chromium's runtime                                    | MPL-2.0 / LGPL / permissive (Debian packages, unmodified) |

FFmpeg is the BtbN "lgpl" build, downloaded at image build from
`github.com/BtbN/FFmpeg-Builds/releases/download/autobuild-2026-12-16-13-58/` and checked against its sha256
(both in the Dockerfile). Its source is that release's FFmpeg commit (`gffe6cbcbb3`) and BtbN's build scripts;
it is used unmodified. If the image is distributed outside our own servers (on-prem installs pull it from GHCR),
the written offer for source is this file plus those two public repositories and Debian's archive.

Not used: Remotion (its licence is not OSI-approved and needs a company licence above 3 employees), Revideo and
Motion Canvas (MIT, but not needed: see docs/DECISIONS.md, "Create renders with Chromium frames").
