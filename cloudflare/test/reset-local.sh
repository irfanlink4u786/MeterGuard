#!/usr/bin/env bash
# Rebuilds the local D1 database: schema + optional sample data file ($1).
set -euo pipefail
cd "$(dirname "$0")/.."
rm -rf .wrangler/state/v3/d1 .wrangler/state/v3/r2
npx wrangler d1 migrations apply meterguard --local >/dev/null
if [ -n "${1:-}" ]; then
  npx wrangler d1 execute meterguard --local --file "$1" >/dev/null
  python3 -c "import re;s=open('migrations/0001_schema.sql').read();open('/tmp/mg_trigger.sql','w').write(re.search(r'CREATE TRIGGER IF NOT EXISTS meter_readings_validate[\s\S]*?END;',s).group(0))"
  npx wrangler d1 execute meterguard --local --file /tmp/mg_trigger.sql >/dev/null
fi
echo "local database ready"
