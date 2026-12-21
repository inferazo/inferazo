#!/bin/sh
set -e
# Migrations run as the owner role; the server then connects as the RLS-bound app role.
if [ -n "$DATABASE_OWNER_URL" ]; then node /app/db/src/migrate.mjs; fi
exec node /app/apps/web/server.js
