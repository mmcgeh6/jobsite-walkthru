#!/usr/bin/env sh
# Seed the PM user accounts (see artifacts/api-server/scripts/seed-users.ts).
# Idempotent — existing accounts are skipped. Prints a temporary password for
# each newly created user ONCE; capture it, hand it out of band, discard the log.
#
# DATABASE_URL resolution mirrors db-migrate.sh: if it is already exported
# (CI / Render / an exported shell) it is used as-is; otherwise it is loaded from
# the repo-root .env. On Render, run instead:
#   pnpm --filter @workspace/api-server run seed:users
set -e
REPO_ROOT=$(cd "$(dirname "$0")/.." && pwd)
export REPO_ROOT

if [ -z "$DATABASE_URL" ]; then
  . "$REPO_ROOT/scripts/_load-env.sh"
fi

cd "$REPO_ROOT"
exec pnpm --filter @workspace/api-server run seed:users
