#!/usr/bin/env bash
# Run the spike with a disposable database, separate from the installed Harness.
set -euo pipefail
if [[ -z "${SALON_URL:-}" ]]; then
  : "${SHARNESS_SALON_DIR:?Set SHARNESS_SALON_DIR to the prepared Salon checkout}"
  SHARNESS_SALON_DIR=$(cd "$SHARNESS_SALON_DIR" && pwd)
  export SHARNESS_SALON_DIR
  if [[ ! -x "$SHARNESS_SALON_DIR/.venv/bin/python" ]]; then
    echo "Prepare the Salon checkout with uv sync --locked first." >&2
    exit 1
  fi
fi
if [[ -n "${SHARNESS_OPERATOR_DIR:-}" ]]; then
  operator=$(cd "$SHARNESS_OPERATOR_DIR" && pwd)
fi
cd "$(dirname "$0")/../.."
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
if [[ "${1:-}" != live && -z "${SHARNESS_DECISION_PROVIDER_KEY:-}" ]]; then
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
operator_pid=""
cleanup() {
  for child in "$pid" "$operator_pid"; do
    [[ -n "$child" ]] || continue
    kill -TERM "$child" 2>/dev/null || true
    wait "$child" || true
  done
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
unset SHARNESS_OPERATOR_SOCKET SHARNESS_OPERATOR_PASSWORD
if [[ -n "${operator:-}" ]]; then
  echo "Connecting the operator dashboard…"
  export SHARNESS_OPERATOR_SOCKET="$demo/operator.sock"
  SHARNESS_OPERATOR_PASSWORD=$(openssl rand -hex 24)
  export SHARNESS_OPERATOR_PASSWORD
  UV_PROJECT_ENVIRONMENT="$demo/operator-env" uv sync --directory "$operator" --locked --quiet
  OPERATOR_PASSWORD="$SHARNESS_OPERATOR_PASSWORD" OPERATOR_OTLP_KEY="$(openssl rand -hex 24)" \
    OPERATOR_NAME="Juniper Lane" OPERATOR_DATABASE_URL="$SHARNESS_DATABASE_URL" \
    "$demo/operator-env/bin/python" -B -m uvicorn dashboard:app --app-dir "$operator" \
    --uds "$SHARNESS_OPERATOR_SOCKET" --no-access-log --log-level warning &
  operator_pid=$!
  for ((i=0; i<100; i++)); do
    [[ -S "$SHARNESS_OPERATOR_SOCKET" ]] && break
    kill -0 "$operator_pid" 2>/dev/null || break
    sleep .1
  done
  [[ -S "$SHARNESS_OPERATOR_SOCKET" ]] || { echo "Dashboard failed to start." >&2; exit 1; }
fi
echo "Preparing the Juniper Lane console…"
if [[ "${1:-}" == live ]]; then
  SALON_PROVIDER=anthropic node spikes/verification/live.ts &
elif [[ "${1:-}" == device ]]; then
  SALON_PROVIDER=anthropic node spikes/verification/device/service.mjs &
else
  node spikes/verification/server.ts &
fi
pid=$!
wait "$pid"
