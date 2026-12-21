#!/usr/bin/env bash
# Brings up the docker-compose test stack (Postgres, Qdrant, parser, embedder, STT), builds the web app,
# runs the integration suite (two `next start` servers, saas + onprem, against a fake model server),
# then tears the stack down. KEEP_STACK=1 leaves it running. TEST_PROJECT names the compose project
# (default inferazo-test) so two checkouts can keep separate stacks.
set -euo pipefail
cd "$(dirname "$0")/.."
COMPOSE="docker compose -p ${TEST_PROJECT:-inferazo-test} -f infra/docker-compose.test.yml"
export NEXT_TELEMETRY_DISABLED=1 BETTER_AUTH_TELEMETRY=0 DO_NOT_TRACK=1

$COMPOSE up -d --build --wait
trap '[ "${KEEP_STACK:-0}" = 1 ] || $COMPOSE down -v' EXIT

# The one external MCP server the suite runs (pinned commit, built locally; skipped if docker can't build it).
bash scripts/build-mcp-images.sh twenty-crm || echo "twenty-crm image not built; its test is skipped"
pnpm --filter @inferazo/web build
pnpm exec vitest run --project integration "$@"
