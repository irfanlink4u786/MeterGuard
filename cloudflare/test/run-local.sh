#!/usr/bin/env bash
# Fresh local database (+ optional sample data), start the Worker, run all tests.
set -euo pipefail
cd "$(dirname "$0")/.."
pkill -f "wrangler dev" 2>/dev/null || true; sleep 1
test/reset-local.sh "${1:-}"
(npx wrangler dev --local --port 8787 --ip 127.0.0.1 > /tmp/wrangler.log 2>&1 &)
for i in $(seq 1 30); do curl -sf http://127.0.0.1:8787/api/health >/dev/null && break; sleep 1; done
node --experimental-strip-types --no-warnings test/verdict.test.ts | tail -1
node --experimental-transform-types --no-warnings test/api.test.ts
