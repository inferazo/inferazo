# Bot sandbox image (one container per bot run; see packages/bots/src/sandbox.ts for how it is locked).
# Build context: repo root.  docker build -f packages/bots/sandbox/Dockerfile -t inferazo/bot-sandbox .
# Holds only node and one bundled file: pi agent core's loop and the broker client. No shell tools are
# added, npm is removed, and it runs as nobody on a read-only root with no network but the broker.
FROM node:24-slim AS build
ENV PNPM_HOME=/pnpm COREPACK_ENABLE_DOWNLOAD_PROMPT=0 CI=1
RUN corepack enable
WORKDIR /src
COPY . .
RUN pnpm install --frozen-lockfile --filter @inferazo/bots... && pnpm --filter @inferazo/bots build:runner

FROM node:24-alpine
RUN rm -rf /home/node /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx /opt/yarn* /usr/local/bin/yarn* \
 && mkdir /app
COPY --from=build /src/packages/bots/sandbox/dist/ /app/
ENV NODE_ENV=production PI_OFFLINE=1 HOME=/tmp
USER 65534:65534
WORKDIR /tmp
CMD ["node", "/app/runner.mjs"]
