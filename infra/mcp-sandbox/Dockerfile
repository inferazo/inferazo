# Hand-added stdio MCP servers (Settings → Connectors → Add MCP server, on-prem only).
#   docker build -t inferazo/mcp-sandbox:dev infra/mcp-sandbox
# Node 24 (npx) and Python 3 with uv (uvx), nothing else. At run time (packages/gateway/src/custom/sandbox.ts) the
# container is created through the Docker socket proxy as role "mcp-server": uid 65534, read-only root, tmpfs /tmp
# and /home/mcp only (no host mounts), every capability dropped, 512 MB, half a CPU, 128 processes, and network
# "none" unless the operator allow-lists one (MCP_SANDBOX_NETWORKS + DOCKER_PROXY_NETWORKS). With no network,
# npx/uvx can only run packages baked into an image: an office that wants a server fetched at start gives it a
# network, or builds its own image FROM this one with the server installed and allow-lists that image.
FROM node:24-trixie-slim
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get install -y --no-install-recommends python3 ca-certificates \
    && apt-get clean && rm -rf /var/lib/apt/lists/* /usr/share/man/*
COPY --from=ghcr.io/astral-sh/uv:0.9 /uv /uvx /usr/local/bin/
ENV HOME=/home/mcp NPM_CONFIG_CACHE=/tmp/npm UV_CACHE_DIR=/tmp/uv NPM_CONFIG_UPDATE_NOTIFIER=false \
    DO_NOT_TRACK=1 NEXT_TELEMETRY_DISABLED=1
RUN mkdir -p /home/mcp && chown 65534:65534 /home/mcp
USER 65534:65534
WORKDIR /home/mcp
