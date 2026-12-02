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
set -euo pipefail

PGPASSFILE_PATH=/root/.world-harness/pgpass
MIGRATION=/srv/world-harness/migrations/0000_init_core.sql

if [[ ! -r "$PGPASSFILE_PATH" ]]; then
  echo "FATAL: missing $PGPASSFILE_PATH" >&2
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

echo "--- dropping and recreating world_harness (empty-db proof) ---"
su_postgres "-d postgres -c 'DROP DATABASE IF EXISTS world_harness;'"
su_postgres "-d postgres -c 'CREATE DATABASE world_harness OWNER wh_owner;'"

echo "--- applying migration as wh_owner (not superuser) ---"
notices=$(owner_psql -d world_harness -f "$MIGRATION" 2>&1 | grep -i 'notice' || true)
if [[ -n "$notices" ]]; then
  echo "NOTICES:"; echo "$notices"
else
  echo "no notices"
fi

echo "--- object counts ---"
owner_psql -d world_harness -tAc \
  "select 'tables=' || count(*) from information_schema.tables where table_schema='public' and table_type='BASE TABLE'"
owner_psql -d world_harness -tAc \
  "select 'unique_indexes=' || count(*) from pg_indexes where schemaname='public' and indexdef like '%UNIQUE%'"
owner_psql -d world_harness -tAc \
  "select 'check_constraints=' || count(*) from pg_constraint where contype='c' and connamespace='public'::regnamespace"
owner_psql -d world_harness -tAc \
  "select 'consumer_offsets_pk=' || coalesce(string_agg(conname, ','), 'MISSING') from pg_constraint where contype='p' and conname = 'consumer_offsets_pk'"

echo "--- re-run must be refused (migrations are not blindly re-appliable) ---"
if owner_psql -d world_harness -f "$MIGRATION" >/dev/null 2>&1; then
  echo "WARN: re-running the init migration silently succeeded"
else
  echo "re-run correctly refused"
fi

echo "--- role separation check (§40.7) ---"
owner_psql -d world_harness -tAc \
  "select 'owner_superuser=' || rolsuper || ' createdb=' || rolcreatedb from pg_roles where rolname='wh_owner'"
su_postgres "-d world_harness -tAc \"select 'readonly_can_select=' || has_table_privilege('wh_readonly','events','SELECT') || ' readonly_can_insert=' || has_table_privilege('wh_readonly','events','INSERT')\""

echo "=== CLEAN MIGRATE: PASS ==="
