#!/bin/sh
# Reset one existing account's password. See
# artifacts/api-server/src/scripts/set-password.ts for what it does and why.
#
#   ./scripts/set-password.sh someone@tmeco.com
set -e
REPO_ROOT=$(cd "$(dirname "$0")/.." && pwd)
export REPO_ROOT

if [ -z "$1" ]; then
  echo "Usage: ./scripts/set-password.sh <email>" >&2
  exit 1
fi

if [ -z "$DATABASE_URL" ]; then
  . "$REPO_ROOT/scripts/_load-env.sh"
fi

cd "$REPO_ROOT"
exec pnpm --filter @workspace/api-server run set:password "$@"
