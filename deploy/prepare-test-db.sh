#!/usr/bin/env bash
# Apply every migration in order to the TEST database (server-side helper).
#
# Database lifecycle uses the superuser via peer auth; the schema itself is created by the
# owner role so the test database matches production privilege shape.
set -euo pipefail

MIGRATIONS_DIR=${1:-/srv/world-harness/migrations}

if [[ ! -d "$MIGRATIONS_DIR" ]]; then
  echo "FATAL: cannot read migration directory $MIGRATIONS_DIR" >&2
  exit 1
fi

export PGPASSFILE=/root/.world-harness/pgpass

echo "--- recreating world_harness_test ---"
su - postgres -c "psql -q -c 'DROP DATABASE IF EXISTS world_harness_test;'"
su - postgres -c "psql -q -c 'CREATE DATABASE world_harness_test OWNER wh_owner;'"

echo "--- applying migrations as wh_owner ---"
for migration in "$MIGRATIONS_DIR"/*.sql; do
  [[ -r "$migration" ]] || continue
  echo "  applying $(basename "$migration")"
  psql -h 127.0.0.1 -U wh_owner -d world_harness_test -v ON_ERROR_STOP=1 -q -f "$migration"
done

count=$(psql -h 127.0.0.1 -U wh_owner -d world_harness_test -tAc \
  "select count(*) from information_schema.tables where table_schema='public' and table_type='BASE TABLE'")
echo "tables=$count"

if [[ "$count" -lt 50 ]]; then
  echo "FATAL: expected at least 50 tables, got $count" >&2
  exit 1
fi

echo "=== TEST DB READY ==="
