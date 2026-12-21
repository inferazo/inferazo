# Ask → Code workspace sandbox (docs/code-workspace.md): one long-lived container per active project. Python 3.12 +
# Node 24 + git, the pi coding agent 1.10.0 (MIT) and small helpers. Built on the GPU box and pushed to GHCR by
# infra/scripts/build-push.sh (service "code-workspace"); started only by the web app through the Docker socket proxy
# (packages/docker-proxy, checkCodeWorkspace): no network at all, read-only root, tmpfs /tmp, every capability dropped,
# no-new-privileges, uid 65534, 1 GB / 1 CPU / 512 processes, and three folders of the project on the codespace
# volume: /work (the files), /home/iz (npm/pip caches) and /sock (unix sockets the web app serves or reads: the
# model relay, the egress proxy, the preview). No git credentials and no model keys ever enter it.
FROM node:24-bookworm-slim AS node

FROM python:3.12-slim-bookworm
ENV DEBIAN_FRONTEND=noninteractive PYTHONDONTWRITEBYTECODE=1 PIP_DISABLE_PIP_VERSION_CHECK=1 \
    NPM_CONFIG_UPDATE_NOTIFIER=false NPM_CONFIG_FUND=false NPM_CONFIG_AUDIT=false DO_NOT_TRACK=1 PI_OFFLINE=1 \
    NEXT_TELEMETRY_DISABLED=1
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /usr/local/lib/node_modules /usr/local/lib/node_modules
RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
 && ln -s ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx \
 && apt-get update && apt-get install -y --no-install-recommends git socat ca-certificates curl procps make g++ ripgrep \
 && apt-get clean && rm -rf /var/lib/apt/lists/* \
 && npm install -g --omit=dev @earendil-works/pi-coding-agent@1.10.0 && npm cache clean --force \
 && git config --system --add safe.directory '*'
COPY bin/ /usr/local/bin/
RUN chmod 0555 /usr/local/bin/iz-*
USER 65534:65534
WORKDIR /work
ENTRYPOINT ["/usr/local/bin/iz-supervise"]
