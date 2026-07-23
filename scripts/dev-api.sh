#!/usr/bin/env sh
# Run the API server locally on API_PORT (default 5000).
set -e
. "$(dirname "$0")/_load-env.sh"

export PORT="${API_PORT:-5000}"
export NODE_ENV="${NODE_ENV:-development}"

# reports.ts resolves UPLOADS_DIR from process.cwd(), so the cwd must be the
# api-server package or uploads land in the wrong place.
cd "$REPO_ROOT/artifacts/api-server"
exec pnpm run dev
