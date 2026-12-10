#!/usr/bin/env bash
# Container entrypoint: seed the demo baseline once, start the API, wait for
# health, then optionally bootstrap the L4 mock plugin. Node stays PID 1's only
# long-lived child so SIGTERM from `docker stop` reaches it directly.
set -euo pipefail

DATA_DIR="${PIFV_DATA_DIR:-/data}"
CONFIG_DIR="/app/deploy/config"
HOST_URL="http://127.0.0.1:4317"
SERVER_PID=""
L4_PLUGIN_PID=""
L4_BOOTSTRAP_PID=""

log() {
  echo "[entrypoint] $*"
}

PUBLIC_ORIGIN="${PUBLIC_ORIGIN:-https://${DEMO_DOMAIN:-}}"

if [ -z "${PIFV_API_TOKEN:-}" ]; then
  echo "[entrypoint] PIFV_API_TOKEN is required" >&2
  exit 1
fi
if [ -z "$PUBLIC_ORIGIN" ]; then
  echo "[entrypoint] PUBLIC_ORIGIN or DEMO_DOMAIN is required" >&2
  exit 1
fi

mkdir -p "$DATA_DIR"

if [ "${DEMO_RESET:-0}" = "1" ] || [ ! -f "$DATA_DIR/.seeded" ]; then
  log "seeding demo baseline"
  node /app/deploy/seed.mjs --reset
fi

wait_for_health() {
  node -e '
const deadline = Date.now() + 60000;
const tick = async () => {
  try {
    const response = await fetch("http://127.0.0.1:4317/api/v1/health");
    const body = await response.json();
    if (response.ok && body?.data?.status === "ok") process.exit(0);
  } catch {
    // The socket is not listening yet.
  }
  if (Date.now() > deadline) process.exit(1);
  setTimeout(tick, 500);
};
tick();
'
}

shutdown() {
  trap - TERM INT
  log "shutdown signal received"
  for pid in "$L4_BOOTSTRAP_PID" "$L4_PLUGIN_PID"; do
    if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
      kill -TERM "$pid" 2>/dev/null || true
    fi
  done
  if [ -n "$SERVER_PID" ] && kill -0 "$SERVER_PID" 2>/dev/null; then
    kill -TERM "$SERVER_PID" 2>/dev/null || true
    wait "$SERVER_PID" 2>/dev/null || true
  fi
  exit 0
}
trap shutdown TERM INT

log "starting PiFileVault on 0.0.0.0:4317"
node /app/packages/cli/dist/index.js --config-dir "$CONFIG_DIR" serve \
  --host 0.0.0.0 \
  --port 4317 \
  --allow-non-loopback \
  --token "$PIFV_API_TOKEN" \
  --cors-origin "$PUBLIC_ORIGIN" &
SERVER_PID=$!

if ! wait_for_health; then
  echo "[entrypoint] API did not become healthy in time" >&2
  shutdown
fi
log "health check passed"

if [ "${DEMO_L4:-1}" = "1" ]; then
  load_l4_token() {
    local name="$1"
    local current="${!name:-}"
    if [ -n "$current" ]; then
      return
    fi
    if [ -f "$DATA_DIR/.l4-secrets" ]; then
      local stored
      stored="$(grep -m1 "^${name}=" "$DATA_DIR/.l4-secrets" | cut -d= -f2- || true)"
      if [ -n "$stored" ]; then
        export "${name}=${stored}"
      fi
    fi
  }
  load_l4_token L4_PLUGIN_TOKEN
  load_l4_token L4_INGEST_TOKEN

  if [ -z "${L4_PLUGIN_TOKEN:-}" ]; then
    L4_PLUGIN_TOKEN="$(node -e 'console.log(require("node:crypto").randomBytes(24).toString("hex"))')"
  fi
  if [ -z "${L4_INGEST_TOKEN:-}" ]; then
    L4_INGEST_TOKEN="$(node -e 'console.log(require("node:crypto").randomBytes(24).toString("hex"))')"
  fi
  export L4_PLUGIN_TOKEN L4_INGEST_TOKEN

  if [ ! -f "$DATA_DIR/.l4-secrets" ]; then
    umask 077
    {
      printf 'L4_PLUGIN_TOKEN=%s\n' "$L4_PLUGIN_TOKEN"
      printf 'L4_INGEST_TOKEN=%s\n' "$L4_INGEST_TOKEN"
    } >"$DATA_DIR/.l4-secrets"
    chmod 600 "$DATA_DIR/.l4-secrets"
  fi

  log "starting L4 mock plugin and bootstrap"
  node /app/scripts/l4-mock-plugin.mjs \
    --host-url "$HOST_URL" \
    --plugin-token "$L4_PLUGIN_TOKEN" \
    --ingest-token "$L4_INGEST_TOKEN" >"$DATA_DIR/l4-plugin.log" 2>&1 &
  L4_PLUGIN_PID=$!

  node /app/deploy/l4-bootstrap.mjs >>"$DATA_DIR/l4-bootstrap.log" 2>&1 &
  L4_BOOTSTRAP_PID=$!
else
  log "DEMO_L4=0: skipping L4 bootstrap"
fi

set +e
wait "$SERVER_PID"
STATUS=$?
set -e
log "API exited with code $STATUS"
for pid in "$L4_BOOTSTRAP_PID" "$L4_PLUGIN_PID"; do
  if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
    kill -TERM "$pid" 2>/dev/null || true
  fi
done
exit "$STATUS"
