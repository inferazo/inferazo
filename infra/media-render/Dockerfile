# Create's render container (docs/create.md): one short-lived container per render, started only by the web app
# through the Docker socket proxy (packages/docker-proxy, checkMediaRender: role "media-render", no network, read-only
# root, tmpfs /tmp, every capability dropped, no-new-privileges, uid 65534, 4 GB / 2 CPU / 512 processes, the job's
# "in" folder read-only at /in and its "out" folder at /out). It reads /in/job.json (a checked spec, never code) and
# writes pictures, a PDF or videos to /out. Built on the GPU box and pushed to GHCR by infra/scripts/build-push.sh
# (service "media-render"). Build context: the repo root.
#
# What is in it, and the licences (all OSI; recorded in docs/create.md):
#   - Node 24 (MIT) running packages/create/src directly; typebox (MIT); playwright-core 1.66.0 (Apache-2.0)
#   - Chromium headless shell from Playwright (BSD-3-Clause plus the usual Chromium third-party notices)
#   - FFmpeg 8.1.4 LGPL build from BtbN/FFmpeg-Builds (LGPL-2.1-or-later; no GPL parts: H.264 through OpenH264
#     (BSD-2-Clause), captions through libass (ISC)), a separate, unmodified program, pinned by release and sha256
#   - Fonts from Debian: Inter, Open Sans, Lato, Noto Sans, Noto Serif (SIL OFL 1.1), Roboto (Apache-2.0), DejaVu
#     (free licence) as the last fallback
FROM node:24-bookworm-slim
ARG TARGETARCH
ARG FFMPEG_RELEASE=autobuild-2026-12-16-13-58
ARG FFMPEG_NAME=ffmpeg-n8.1.4-41-gffe6cbcbb3
ENV DEBIAN_FRONTEND=noninteractive NPM_CONFIG_UPDATE_NOTIFIER=false NPM_CONFIG_FUND=false NPM_CONFIG_AUDIT=false \
    DO_NOT_TRACK=1 PLAYWRIGHT_BROWSERS_PATH=/ms-playwright PLAYWRIGHT_SKIP_BROWSER_GC=1

RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl xz-utils fontconfig \
      fonts-inter fonts-roboto-unhinted fonts-open-sans fonts-lato fonts-noto-core fonts-dejavu-core \
 && set -eu; case "${TARGETARCH:-amd64}" in \
      amd64) a=linux64; sum=b7d79cfe520335bcf036cb1acb12ffed9007dfda6af37f5c7be657e34cf188ae ;; \
      arm64) a=linuxarm64; sum=b0e1fd24c751b24c6feb7247509281ab4f862f0c00b70995fe7b38d74be7e1e1 ;; \
      *) echo "unsupported arch ${TARGETARCH}"; exit 1 ;; esac \
 && curl -fsSL -o /tmp/ffmpeg.tar.xz "https://github.com/BtbN/FFmpeg-Builds/releases/download/${FFMPEG_RELEASE}/${FFMPEG_NAME}-${a}-lgpl-8.1.tar.xz" \
 && echo "${sum}  /tmp/ffmpeg.tar.xz" | sha256sum -c - \
 && mkdir -p /opt/ffmpeg && tar -xJf /tmp/ffmpeg.tar.xz -C /opt/ffmpeg --strip-components=1 \
 && install -m 0555 /opt/ffmpeg/bin/ffmpeg /opt/ffmpeg/bin/ffprobe /usr/local/bin/ \
 && mkdir -p /usr/share/licenses/ffmpeg && cp /opt/ffmpeg/LICENSE.txt /usr/share/licenses/ffmpeg/ \
 && rm -rf /opt/ffmpeg /tmp/ffmpeg.tar.xz

WORKDIR /app
RUN echo '{"name":"iz-render","private":true,"type":"module"}' > package.json \
 && npm install --no-package-lock --ignore-scripts playwright-core@1.66.0 typebox@1.4.9 \
 && node node_modules/playwright-core/cli.js install --with-deps chromium-headless-shell \
 && rm -rf /ms-playwright/ffmpeg-* && apt-get purge -y curl xz-utils && apt-get autoremove -y \
 && apt-get clean && rm -rf /var/lib/apt/lists/* /root/.npm /root/.cache \
 && chmod -R a+rX /ms-playwright && fc-cache -f >/dev/null
COPY packages/create/src /app/src
ENV FFMPEG_PATH=/usr/local/bin/ffmpeg FFPROBE_PATH=/usr/local/bin/ffprobe XDG_CACHE_HOME=/tmp/.cache
USER 65534:65534
WORKDIR /tmp
ENTRYPOINT ["node", "/app/src/render/main.ts", "/in", "/out"]
