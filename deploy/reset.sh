#!/usr/bin/env bash
# Rebuild the demo baseline: drop the data volume and start fresh. The
# entrypoint sees no /data/.seeded and runs seed.mjs --reset.
set -euo pipefail
cd "$(dirname "$0")"

if [ ! -f .env ]; then
  echo "[reset] deploy/.env is missing; copy .env.example and fill it first" >&2
  exit 1
fi

mkdir -p runtime/caddy-data runtime/caddy-config
docker compose down -v
docker compose up -d

echo "[reset] waiting for the pifv healthcheck"
for _ in $(seq 1 60); do
  container_id="$(docker compose ps -q pifv)"
  if [ -n "$container_id" ]; then
    state="$(docker inspect --format '{{.State.Health.Status}}' "$container_id")"
    if [ "$state" = "healthy" ]; then
      echo "[reset] pifv is healthy"
      docker compose ps
      exit 0
    fi
  fi
  sleep 3
done

echo "[reset] pifv did not report healthy; check docker compose logs pifv" >&2
docker compose ps
exit 1
