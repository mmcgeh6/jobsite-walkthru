#!/usr/bin/env sh
# Sourced by the dev-* scripts. Exports the variables defined in the repo-root
# .env. Values are read LITERALLY (not evaluated by the shell), so a connection
# string containing & ? = or spaces survives intact — e.g. a managed-Postgres
# URL like ...?sslmode=require&channel_binding=require. Replit injected these as
# Secrets; locally they live in .env (gitignored).
#
# Expected .env format: one KEY=VALUE per line; # comments and blank lines are
# ignored; a single layer of surrounding "double" or 'single' quotes on the
# value is stripped.

REPO_ROOT=$(cd "$(dirname "$0")/.." && pwd)
export REPO_ROOT

if [ ! -f "$REPO_ROOT/.env" ]; then
  echo "Missing $REPO_ROOT/.env — copy .env.example to .env and fill it in." >&2
  exit 1
fi

while IFS= read -r _line || [ -n "$_line" ]; do
  case "$_line" in
    ''|'#'*) continue ;;   # skip blank lines and comments
    *=*) ;;                # a KEY=VALUE line — process below
    *) continue ;;         # anything else — ignore
  esac
  _key=${_line%%=*}
  _val=${_line#*=}
  case "$_val" in
    \"*\") _val=${_val#\"}; _val=${_val%\"} ;;   # strip surrounding "..."
    \'*\') _val=${_val#\'}; _val=${_val%\'} ;;   # strip surrounding '...'
  esac
  export "$_key=$_val"
done < "$REPO_ROOT/.env"

unset _line _key _val
