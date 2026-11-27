#!/usr/bin/env bash
# Block until the Flagsmith API answers, without assuming curl is present.
set -euo pipefail

API="${1:-http://localhost:8000}"
DEADLINE=$((SECONDS + 180))

until curl -fsS -o /dev/null "$API/health/liveness/" 2>/dev/null; do
  if [ "$SECONDS" -ge "$DEADLINE" ]; then
    echo "Flagsmith did not become healthy within 180s." >&2
    docker compose ps >&2 || true
    docker compose logs --tail=40 flagsmith >&2 || true
    exit 1
  fi
  printf '.'
  sleep 2
done

echo ""
echo "  API healthy at $API"
