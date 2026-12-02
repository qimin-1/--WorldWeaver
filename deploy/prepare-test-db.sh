#!/usr/bin/env bash
# Apply the core migration to the TEST database (server-side helper).
#
# Database lifecycle uses the superuser via peer auth; the schema itself is created by the
# owner role so the test database matches production privilege shape.
set -euo pipefail

MIGRATION=${1:-/srv/world-harness/migrations/0000_init_core.sql}

if [[ ! -r "$MIGRATION" ]]; then
  echo "FATAL: cannot read $MIGRATION" >&2
  exit 1
fi

export PGPASSFILE=/root/.world-harness/pgpass

echo "--- recreating world_harness_test ---"
su - postgres -c "psql -q -c 'DROP DATABASE IF EXISTS world_harness_test;'"
su - postgres -c "psql -q -c 'CREATE DATABASE world_harness_test OWNER wh_owner;'"

echo "--- applying schema as wh_owner ---"
psql -h 127.0.0.1 -U wh_owner -d world_harness_test -v ON_ERROR_STOP=1 -q -f "$MIGRATION" 2>&1 |
  grep -i 'error' && { echo "MIGRATION FAILED" >&2; exit 1; } || true

count=$(psql -h 127.0.0.1 -U wh_owner -d world_harness_test -tAc \
  "select count(*) from information_schema.tables where table_schema='public' and table_type='BASE TABLE'")
echo "tables=$count"

if [[ "$count" -lt 50 ]]; then
  echo "FATAL: expected at least 50 tables, got $count" >&2
  exit 1
fi

echo "=== TEST DB READY ==="
