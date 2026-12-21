# Build context: repo root.  docker build -f apps/web/Dockerfile -t inferazo/web .
FROM node:24-slim AS build
ENV NEXT_TELEMETRY_DISABLED=1 PNPM_HOME=/pnpm COREPACK_ENABLE_DOWNLOAD_PROMPT=0 CI=1
RUN corepack enable
WORKDIR /src
COPY . .
RUN pnpm install --frozen-lockfile \
 && pnpm --filter @inferazo/web build \
 && pnpm exec esbuild packages/db/src/migrate.ts --bundle --platform=node --format=esm \
      --outfile=/out/db/src/migrate.mjs \
      --banner:js="import { createRequire } from 'module'; const require = createRequire(import.meta.url);" \
 && cp packages/db/src/rls.sql packages/db/src/functions.sql /out/db/src/ && cp -r packages/db/migrations /out/db/migrations \
 && pnpm --filter @inferazo/desk-host bundle && mkdir -p /out/desk-host && cp apps/desk-host/dist/*.mjs /out/desk-host/

FROM node:24-slim
# git: Ask → Code keeps each project's history, snapshots and pull-request branches with git in this process (the
# sandbox never sees the repository's git folder or a token).
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates \
 && rm -rf /var/lib/apt/lists/*
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 BETTER_AUTH_TELEMETRY=0 DO_NOT_TRACK=1 PORT=3000 HOSTNAME=0.0.0.0
WORKDIR /app
COPY --from=build --chown=node /src/apps/web/.next/standalone ./
COPY --from=build --chown=node /src/apps/web/.next/static ./apps/web/.next/static
COPY --from=build --chown=node /src/apps/web/public ./apps/web/public
COPY --from=build --chown=node /out/db ./db
# The desk host and its egress proxy run on the host, not in this image (docs/security/desk-isolation.md):
# infra/desk-host/install.sh copies these two bundles out with `docker create` + `docker cp`.
COPY --from=build /out/desk-host ./desk-host
COPY --chown=node infra/update-keys ./infra/update-keys
# Product documentation shown at /help (lib/server/help.ts reads /app/docs; .dockerignore leaves the internal notes out).
COPY --chown=node docs ./docs
COPY --chown=node apps/web/docker-entrypoint.sh /usr/local/bin/entrypoint
# Agent computers' screen proxy (optional compose profile "computers"); Node 24 runs the .ts directly.
COPY --chown=node packages/desk/src ./packages/desk/src
# The Docker socket proxy (its own compose service; the only container that mounts /var/run/docker.sock).
COPY --chown=node packages/docker-proxy/src ./packages/docker-proxy/src
RUN mkdir -p /data/files /data/keys /backups /updates /scratch /codespace /remote-config && chown node /data/files /data/keys /backups /updates /scratch /codespace /remote-config && chmod 700 /data/keys && chmod +x /usr/local/bin/entrypoint
USER node
# The release's git short SHA (infra/scripts/build-push.sh passes it); the Status page shows it under Versions.
# Last, so a new SHA rebuilds only this layer.
ARG GIT_SHA=dev
ENV GIT_SHA=${GIT_SHA}
EXPOSE 3000
ENTRYPOINT ["/usr/local/bin/entrypoint"]
