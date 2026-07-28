#!/usr/bin/env sh
# Deploy one Render service and wait for it to finish, or fail loudly.
#
#   render-deploy.sh <service-id> <label> [commit-sha]
#
# This lives in a script rather than inline workflow YAML because it is the only
# thing standing between a merge and production: it can be read, shellchecked,
# and run by hand from a laptop when CI is not the right tool.
#
# IMPORTANT, and the thing to remember at 2am: this script WATCHES a deploy, it
# does not own one. Render keeps deploying whether or not anyone is polling, so
# a red workflow means "we stopped watching", NOT "nothing shipped". Always look
# at the Render dashboard before assuming a failed run left production alone.
set -eu

# Overridable so the polling and failure-classification logic can be exercised
# against a local fake API. That logic is the part that decides whether a broken
# deploy reports green, and it is otherwise only observable in production.
RENDER_API="${RENDER_API_BASE:-https://api.render.com/v1}"

SERVICE_ID="${1:?usage: render-deploy.sh <service-id> <label> [commit-sha]}"
LABEL="${2:?usage: render-deploy.sh <service-id> <label> [commit-sha]}"
COMMIT="${3:-}"

if [ -z "${RENDER_API_KEY:-}" ]; then
  echo "RENDER_API_KEY is not set." >&2
  echo "In CI this comes from the repository secret of the same name." >&2
  exit 1
fi

# Observed builds on this account finish in about two minutes. Render allows a
# preDeploy command up to thirty minutes, so 20 leaves generous headroom for the
# normal case without making a genuinely wedged deploy hold a runner for an hour.
TIMEOUT_SECONDS="${DEPLOY_TIMEOUT_SECONDS:-1200}"
POLL_SECONDS="${DEPLOY_POLL_SECONDS:-10}"
# A blip on api.render.com must not fail a deploy that is going fine. Only give
# up after several consecutive failures, not the first one.
MAX_CONSECUTIVE_ERRORS="${DEPLOY_MAX_ERRORS:-5}"

BODY_FILE=$(mktemp)
cleanup() { rm -f "$BODY_FILE"; }
trap cleanup EXIT

# Echoes the HTTP status code; leaves the response body in $BODY_FILE.
# The API key is passed as a header and never printed. Do not add `set -x`.
render_api() {
  _method="$1"
  _path="$2"
  _payload="${3:-}"
  if [ -n "$_payload" ]; then
    curl -sS -X "$_method" \
      -o "$BODY_FILE" -w '%{http_code}' \
      -H "Authorization: Bearer $RENDER_API_KEY" \
      -H 'Accept: application/json' \
      -H 'Content-Type: application/json' \
      -d "$_payload" \
      "$RENDER_API$_path"
  else
    curl -sS -X "$_method" \
      -o "$BODY_FILE" -w '%{http_code}' \
      -H "Authorization: Bearer $RENDER_API_KEY" \
      -H 'Accept: application/json' \
      "$RENDER_API$_path"
  fi
}

# The commit is pinned on purpose. Deploys are serialised by the workflow's
# concurrency group, so without pinning a queued run would deploy whatever is at
# the branch tip by the time it starts rather than the commit it was triggered
# for, and the run log would name a commit that was never deployed.
if [ -n "$COMMIT" ]; then
  payload=$(printf '{"clearCache":"do_not_clear","commitId":"%s"}' "$COMMIT")
  echo "==> Deploying $LABEL ($SERVICE_ID) at commit $COMMIT"
else
  payload='{"clearCache":"do_not_clear"}'
  echo "==> Deploying $LABEL ($SERVICE_ID) at branch tip"
fi

# `|| code=000` outside the substitution, never inside it: curl already prints
# "000" on a connection failure, so a `|| echo 000` within `$(...)` would
# concatenate the two into "000\n000" and garble the error message.
code=$(render_api POST "/services/$SERVICE_ID/deploys" "$payload") || code="000"
if [ "$code" != "201" ] && [ "$code" != "202" ]; then
  echo "Failed to start the $LABEL deploy (HTTP $code):" >&2
  cat "$BODY_FILE" >&2
  exit 1
fi

# jq exits non-zero on a body that is not JSON at all, for instance an HTML
# error page from a proxy. Swallow that here so the check below reports it with
# the body attached, rather than set -e killing the script on a bare jq error.
deploy_id=$(jq -r '.id // empty' "$BODY_FILE" 2>/dev/null) || deploy_id=""
if [ -z "$deploy_id" ]; then
  # Render answers 202 rather than 201 when it queues a request behind another
  # deploy, and a queued response may carry no deploy object. Failing here is
  # right, because we cannot watch what we cannot name, but it is NOT the same
  # as nothing happening: Render may well run this deploy anyway. Say so.
  echo "Render accepted the $LABEL deploy (HTTP $code) but returned no deploy id:" >&2
  cat "$BODY_FILE" >&2
  echo >&2
  echo "It may still deploy. Check the dashboard before re-running:" >&2
  echo "https://dashboard.render.com/web/$SERVICE_ID/deploys" >&2
  exit 1
fi

echo "    deploy $deploy_id started, polling every ${POLL_SECONDS}s"

# Elapsed time is measured against the clock, not by accumulating the sleeps.
# Summing sleeps ignores however long each API call itself took, so a slow
# Render API would stretch a "20 minute" timeout well past twenty minutes.
started_at=$(date +%s)
errors=0
while :; do
  elapsed=$(( $(date +%s) - started_at ))
  code=$(render_api GET "/services/$SERVICE_ID/deploys/$deploy_id") || code="000"
  if [ "$code" = "200" ]; then
    errors=0
    # An unparseable 200 is treated as an unknown status, not as a crash: the
    # deploy is still running and one bad response should not stop us watching.
    # A body that never becomes parseable is caught by the timeout.
    status=$(jq -r '.status // empty' "$BODY_FILE" 2>/dev/null) || status=""
  else
    errors=$((errors + 1))
    echo "    poll failed (HTTP $code), attempt $errors of $MAX_CONSECUTIVE_ERRORS"
    if [ "$errors" -ge "$MAX_CONSECUTIVE_ERRORS" ]; then
      echo "Gave up polling the $LABEL deploy after $errors consecutive errors." >&2
      echo "The deploy itself may still be running: $deploy_id" >&2
      exit 1
    fi
    status=""
  fi

  case "$status" in
    live)
      echo "==> $LABEL is live (${elapsed}s)"
      exit 0
      ;;
    build_failed | update_failed | pre_deploy_failed | canceled | deactivated)
      # `deactivated` on a deploy we just created means it was superseded or
      # rolled back before going live, which is a failure from here.
      echo "The $LABEL deploy ended in status '$status'." >&2
      echo "Logs: https://dashboard.render.com/web/$SERVICE_ID/deploys/$deploy_id" >&2
      exit 1
      ;;
    *)
      # created, queued, build_in_progress, pre_deploy_in_progress,
      # update_in_progress, and anything Render adds later. Unknown statuses keep
      # waiting rather than being guessed at: an unknown status that never
      # resolves is caught by the timeout below, whereas guessing "probably fine"
      # would report green over a failed deploy, which is worse than the bug this
      # whole workflow exists to fix.
      [ -n "$status" ] && echo "    ${elapsed}s: $status"
      ;;
  esac

  if [ "$elapsed" -ge "$TIMEOUT_SECONDS" ]; then
    echo "The $LABEL deploy did not reach 'live' within ${TIMEOUT_SECONDS}s." >&2
    echo "Last status: ${status:-unknown}. It may still be running: $deploy_id" >&2
    exit 1
  fi

  sleep "$POLL_SECONDS"
done
