#!/usr/bin/env sh
# Run the site-readiness frontend on WEB_PORT (default 5173).
# The generated API client calls /api relative to the page origin, so the Vite
# dev server proxies /api to the API server (see vite.config.ts).
set -e
. "$(dirname "$0")/_load-env.sh"

export PORT="${WEB_PORT:-5173}"
export BASE_PATH="${BASE_PATH:-/}"
export API_PROXY_TARGET="${API_PROXY_TARGET:-http://localhost:${API_PORT:-5000}}"

cd "$REPO_ROOT/artifacts/site-readiness"
exec pnpm run dev
