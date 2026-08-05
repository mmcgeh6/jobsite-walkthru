#!/usr/bin/env sh
# Reset one existing account's password. See
# artifacts/api-server/src/scripts/set-password.ts for what it does and why.
#
#   ./scripts/set-password.sh someone@tmeco.com
#
# The script prints the target database and the resolved account name and asks
# before changing anything. Pass --yes to skip the prompt (required when stdin is
# not a terminal, e.g. from CI or a pipe).
#
# The plaintext password is written to artifacts/api-server/password-reset-credentials.txt,
# NOT to the directory you ran this from: `pnpm --filter` runs in the package
# directory and the file lands there. It is gitignored and dockerignored; read it,
# hand the password over out of band, then delete it.
set -e
REPO_ROOT=$(cd "$(dirname "$0")/.." && pwd)
export REPO_ROOT

if [ -z "$1" ]; then
  echo "Usage: ./scripts/set-password.sh <email> [--yes]" >&2
  exit 1
fi

# If DATABASE_URL is already exported it is used as-is; otherwise it is loaded
# from the repo-root .env. That order matters more here than in seed-users.sh: an
# ambient production URL left over from an earlier psql session silently wins
# over .env, and unlike seeding, this script is destructive and irreversible. Say
# which one won, so the operator can catch it at the confirmation prompt.
if [ -z "$DATABASE_URL" ]; then
  . "$REPO_ROOT/scripts/_load-env.sh"
else
  echo "note: using DATABASE_URL from the environment, not .env" >&2
fi

cd "$REPO_ROOT"
exec pnpm --filter @workspace/api-server run set:password "$@"
