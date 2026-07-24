#!/usr/bin/env sh
# Apply versioned Drizzle migrations to DATABASE_URL. Safe for production —
# migrations have history and are idempotent, unlike `db-push.sh` (dev only).
# On Render this runs as the service's preDeployCommand (see render.yaml).
set -e
. "$(dirname "$0")/_load-env.sh"

cd "$REPO_ROOT"
exec pnpm --filter @workspace/db run migrate
