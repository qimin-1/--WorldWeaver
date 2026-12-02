#!/usr/bin/env bash
# Start the centre for local development against a database URL supplied by the caller.
#
# The database password is read from WH_DB_URL or the environment, never echoed. Intended for a
# local check, not production (production uses the systemd unit with the vault).
set -euo pipefail

if [[ -z "${WH_DB_URL:-}" ]]; then
  echo "WH_DB_URL is required (postgres://user:pass@host:port/db)" >&2
  exit 1
fi

export NODE_ENV="${NODE_ENV:-development}"
export WH_SESSION_SECRET="${WH_SESSION_SECRET:-dev-session-secret-value-0123456789}"
export WH_SERVER_PORT="${WH_SERVER_PORT:-8080}"

# Split the URL into the parts the config loader expects, without printing it.
python - "$WH_DB_URL" <<'PY'
import os, sys, urllib.parse as u
parsed = u.urlparse(sys.argv[1])
out = {
    'WH_DB_HOST': parsed.hostname or '127.0.0.1',
    'WH_DB_PORT': str(parsed.port or 5432),
    'WH_DB_NAME': (parsed.path or '/world_harness').lstrip('/'),
    'WH_DB_USER': parsed.username or 'wh_owner',
    'WH_DB_PASSWORD': parsed.password or '',
}
with open(os.path.join(os.environ.get('TMPDIR', '/tmp'), 'wh-db-env.sh'), 'w') as handle:
    for key, value in out.items():
        handle.write(f'export {key}={value!r}\n')
PY
# shellcheck disable=SC1090
. "${TMPDIR:-/tmp}/wh-db-env.sh"
rm -f "${TMPDIR:-/tmp}/wh-db-env.sh"

exec node apps/server/dist/main.js