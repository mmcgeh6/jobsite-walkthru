#!/usr/bin/env sh
# Apply versioned Drizzle migrations to DATABASE_URL. Safe for production —
# migrations have history and are idempotent, unlike `db-push.sh` (dev only).
#
# This is the local / manual migration entrypoint. On Render the same step runs
# as the service's preDeployCommand, which calls `pnpm --filter @workspace/db
# run migrate` directly (see render.yaml) — no shell or .env needed there.
#
# DATABASE_URL resolution: if it is already in the environment (CI / Render /
# an exported shell), it is used as-is and .env is NOT required; otherwise it is
# loaded from the repo-root .env.
set -e
REPO_ROOT=$(cd "$(dirname "$0")/.." && pwd)
export REPO_ROOT

if [ -z "$DATABASE_URL" ]; then
  . "$REPO_ROOT/scripts/_load-env.sh"
fi

cd "$REPO_ROOT"
exec pnpm --filter @workspace/db run migrate
