#!/usr/bin/env sh
# Push the Drizzle schema to DATABASE_URL. Dev only — no migration history.
set -e
. "$(dirname "$0")/_load-env.sh"

cd "$REPO_ROOT"
exec pnpm --filter @workspace/db run push
