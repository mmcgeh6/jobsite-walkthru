#!/usr/bin/env sh
# Seed the PM user accounts (see artifacts/api-server/src/scripts/seed-users.ts).
# Idempotent — existing accounts are skipped. Writes each new user's temporary
# password to an owner-only ./seed-credentials.txt (not stdout); read it, hand the
# passwords out of band, then delete the file.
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
