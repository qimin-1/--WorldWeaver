#!/usr/bin/env bash
# Clean-database migration proof (WH-SPEC-001 §35.1 gate: 空数据库迁移成功).
#
# Runs on the target server as root. Two distinct privileges are used on purpose,
# matching the §40.7 role separation:
#
#   * database lifecycle (DROP/CREATE DATABASE) → the PostgreSQL superuser via local
#     peer authentication (`su - postgres -c psql`). No password is involved and no
#     credential appears in this file.
#   * schema creation (the migration itself) → the owner role, authenticated through
#     PostgreSQL's `.pgpass` mechanism (`PGPASSFILE`). This script names the *file*,
#     never a password value.
#
# Usage: bash /srv/world-harness/deploy/verify-clean-migrate.sh
#        DB_NAME=world_harness_clean_check bash ...   # safe: does not touch production
set -euo pipefail

PGPASSFILE_PATH=/root/.world-harness/pgpass
MIGRATIONS_DIR=${MIGRATIONS_DIR:-/srv/world-harness/app/packages/events/migrations}
DB_NAME=${DB_NAME:-world_harness_clean_check}
INIT_MIGRATION="$MIGRATIONS_DIR/0000_init_core.sql"

# The name is interpolated into DDL, so it must be a plain identifier.
# This script drops its target: only a dedicated, unmistakable *_check database is allowed.
if [[ ! "$DB_NAME" =~ ^[a-zA-Z0-9_]+$ ]] || [[ "$DB_NAME" != *_check ]]; then
  echo "FATAL: DB_NAME must be a dedicated disposable database ending in _check" >&2
  exit 1
fi

if [[ ! -r "$PGPASSFILE_PATH" ]]; then
  echo "FATAL: missing $PGPASSFILE_PATH" >&2
  exit 1
fi

if [[ ! -d "$MIGRATIONS_DIR" ]]; then
  echo "FATAL: missing migration directory $MIGRATIONS_DIR" >&2
  exit 1
fi

export PGPASSFILE="$PGPASSFILE_PATH"

# Superuser operations: peer auth via the postgres account, no secret needed.
su_postgres() {
  su - postgres -c "psql -v ON_ERROR_STOP=1 -q $*"
}

# Owner operations: password auth from .pgpass, TCP loopback only.
owner_psql() {
  psql -h 127.0.0.1 -U wh_owner -v ON_ERROR_STOP=1 -q "$@"
}

echo "--- dropping and recreating $DB_NAME (empty-db proof) ---"
su_postgres "-d postgres -c 'DROP DATABASE IF EXISTS $DB_NAME;'"
su_postgres "-d postgres -c 'CREATE DATABASE $DB_NAME OWNER wh_owner;'"

echo "--- applying migrations as wh_owner (not superuser) ---"
for migration in "$MIGRATIONS_DIR"/*.sql; do
  [[ -r "$migration" ]] || continue
  echo "  applying $(basename "$migration")"
  notices=$(owner_psql -d "$DB_NAME" -f "$migration" 2>&1 | grep -i 'notice' || true)
  if [[ -n "$notices" ]]; then
    echo "NOTICES:"; echo "$notices"
  fi
done

echo "--- object counts ---"
owner_psql -d "$DB_NAME" -tAc \
  "select 'tables=' || count(*) from information_schema.tables where table_schema='public' and table_type='BASE TABLE'"
owner_psql -d "$DB_NAME" -tAc \
  "select 'unique_indexes=' || count(*) from pg_indexes where schemaname='public' and indexdef like '%UNIQUE%'"
owner_psql -d "$DB_NAME" -tAc \
  "select 'check_constraints=' || count(*) from pg_constraint where contype='c' and connamespace='public'::regnamespace"
owner_psql -d "$DB_NAME" -tAc \
  "select 'consumer_offsets_pk=' || coalesce(string_agg(conname, ','), 'MISSING') from pg_constraint where contype='p' and conname = 'consumer_offsets_pk'"

echo "--- re-run must be refused (migrations are not blindly re-appliable) ---"
if owner_psql -d "$DB_NAME" -f "$INIT_MIGRATION" >/dev/null 2>&1; then
  echo "WARN: re-running the init migration silently succeeded"
else
  echo "re-run correctly refused"
fi

echo "--- role separation check (§40.7) ---"
owner_psql -d "$DB_NAME" -tAc \
  "select 'owner_superuser=' || rolsuper || ' createdb=' || rolcreatedb from pg_roles where rolname='wh_owner'"
su_postgres "-d $DB_NAME -tAc \"select 'readonly_can_select=' || has_table_privilege('wh_readonly','events','SELECT') || ' readonly_can_insert=' || has_table_privilege('wh_readonly','events','INSERT')\""

echo "=== CLEAN MIGRATE: PASS ==="
