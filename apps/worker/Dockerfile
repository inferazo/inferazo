# Build context: repo root.  docker build -f apps/worker/Dockerfile -t inferazo/worker .
FROM node:24-slim AS build
ENV PNPM_HOME=/pnpm COREPACK_ENABLE_DOWNLOAD_PROMPT=0 CI=1
RUN corepack enable
WORKDIR /src
COPY . .
RUN pnpm install --frozen-lockfile --filter @inferazo/worker... && pnpm --filter @inferazo/worker build

FROM node:24-slim
ENV NODE_ENV=production DO_NOT_TRACK=1 PI_OFFLINE=1
WORKDIR /app
COPY --from=build /src/apps/worker/dist/ /app/
# Content encryption key store (shared volume with the web app, which runs as node, uid 1000).
RUN mkdir -p /data/keys && chown 1000:1000 /data/keys && chmod 700 /data/keys
# Runs as root only to reach the Docker socket it is given (see docs/DECISIONS.md, bot sandbox).
EXPOSE 8095
CMD ["node", "/app/worker.mjs"]
