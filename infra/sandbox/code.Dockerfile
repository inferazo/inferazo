# Coding-agent sandbox (Inferazo M5): pi coding agent 1.10.0 (MIT) on a slim Node image, with git, socat and the
# usual build tools a repository's tests need. Build:
#   docker build -f infra/sandbox/code.Dockerfile -t inferazo/code-sandbox:1 infra/sandbox
# Started only by the web process through the Docker socket proxy (apps/web/lib/server/coding/runner.ts): no network, read-only root, tmpfs /tmp,
# no capabilities, no-new-privileges, an unprivileged user, CPU/memory/pid caps; /work = the clone's work tree,
# /sock = the turn's folder with the model socket, models.json and the prompt. No git credentials, no model keys.
FROM node:24-slim
ENV DEBIAN_FRONTEND=noninteractive NPM_CONFIG_UPDATE_NOTIFIER=false NPM_CONFIG_FUND=false DO_NOT_TRACK=1 PI_OFFLINE=1
RUN apt-get update && apt-get install -y --no-install-recommends git socat ca-certificates python3 python3-pip python3-venv make g++ \
    && apt-get clean && rm -rf /var/lib/apt/lists/*
RUN npm install -g --omit=dev @earendil-works/pi-coding-agent@1.10.0 && npm cache clean --force
COPY code-entrypoint.sh /usr/local/bin/iz-code-run
RUN chmod 0555 /usr/local/bin/iz-code-run && git config --system --add safe.directory '*'
USER 65534:65534
WORKDIR /work
ENTRYPOINT ["/usr/local/bin/iz-code-run"]
