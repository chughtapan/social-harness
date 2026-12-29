#!/usr/bin/env bash
# Run the spike with a disposable database, separate from the installed Harness.
set -euo pipefail
: "${SHARNESS_SALON_DIR:?Set SHARNESS_SALON_DIR to the prepared Salon checkout}"
SHARNESS_SALON_DIR=$(cd "$SHARNESS_SALON_DIR" && pwd)
export SHARNESS_SALON_DIR
cd "$(dirname "$0")/../.."
if [[ ! -x "$SHARNESS_SALON_DIR/.venv/bin/python" ]]; then
  echo "Prepare the Salon checkout with uv sync --locked first." >&2
  exit 1
fi
if [[ ! -f dist/conversations/index.js ]]; then
  pnpm build
fi
bin="${PGBIN:-}"
if [[ -z "$bin" ]] && command -v pg_config >/dev/null; then
  bin=$(pg_config --bindir)
fi
if [[ -z "$bin" && -d /opt/homebrew/opt/postgresql@15/bin ]]; then
  bin=/opt/homebrew/opt/postgresql@15/bin
fi
if [[ ! -x "$bin/initdb" || ! -x "$bin/pg_ctl" ]]; then
  echo "Set PGBIN to the PostgreSQL directory containing initdb and pg_ctl." >&2
  exit 1
fi
if [[ -z "${SHARNESS_DECISION_PROVIDER_KEY:-}" ]]; then
  if [[ ! -r "$HOME/.config/social-harness/jev-api-key" ]]; then
    echo "Set SHARNESS_DECISION_PROVIDER_KEY to your Jev credential." >&2
    exit 1
  fi
  SHARNESS_DECISION_PROVIDER_KEY=$(< "$HOME/.config/social-harness/jev-api-key")
  export SHARNESS_DECISION_PROVIDER_KEY
fi
export SHARNESS_DECISION_PROVIDER_MODEL="${SHARNESS_DECISION_PROVIDER_MODEL:-jev-1.13.0}"
export SHARNESS_PLAIN_TEXT=true
demo=$(mktemp -d /tmp/sh-verify.XXXXXXXX)
pid=""
cleanup() {
  if [[ -n "$pid" ]] && kill -0 "$pid" 2>/dev/null; then
    kill -TERM "$pid"
    wait "$pid" || true
  fi
  if [[ -f "$demo/db/postmaster.pid" ]]; then
    "$bin/pg_ctl" -D "$demo/db" -m fast -w stop >/dev/null || return
  fi
  rm -rf -- "$demo"
}
trap cleanup EXIT
trap 'exit 130' INT TERM HUP
echo "Opening a private event store…"
"$bin/initdb" -D "$demo/db" -U review --auth-local=trust --auth-host=scram-sha-256 -E UTF8 --no-locale > "$demo/init.log"
"$bin/pg_ctl" -D "$demo/db" -l "$demo/postgres.log" -o "-h '' -k $demo" -w start >/dev/null
export SHARNESS_DATABASE_URL="postgresql://review@localhost/postgres?host=$demo"
echo "Preparing the Juniper Lane console…"
node spikes/verification/server.ts &
pid=$!
wait "$pid"
