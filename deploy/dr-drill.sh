#!/usr/bin/env bash
# Disaster-recovery drill (WH-SPEC-001 §35.13, §47.x).
#
# What it proves, in order:
#   1. a backup of a live database can be taken with the project's own tooling;
#   2. that backup restores into a fresh database without the application's help;
#   3. the restored database has the same facts — per-table row counts, event count, event-id
#      checksum, outbox published/unpublished split — so nothing was silently dropped;
#   4. the dump does not contain the database password in clear text (SC-06);
#   5. the restored centre would not re-publish already-published outbox rows, because the state
#      that drives publishing is part of the restored data (the counts are compared, and the
#      application's publisher only selects `published_at is null`).
#
# It does NOT execute any business logic against the restored copy: a drill that runs tasks would
# itself be an unreviewed side effect.
#
# Usage: bash /srv/world-harness/deploy/dr-drill.sh [source_db] [drill_db]
set -euo pipefail

SOURCE_DB=${1:-world_harness_test}
DRILL_DB=${2:-world_harness_drill}
# The dump is written where the postgres account can write, not /tmp: it contains hashed
# credentials and must not be world-readable.
DUMP=/var/lib/postgresql/world-harness-${SOURCE_DB}.dump
CREDENTIALS=/root/.world-harness/db-credentials.env

# Exported once: the owner role authenticates through .pgpass, never a password on the command line.
export PGPASSFILE=/root/.world-harness/pgpass

owner_psql() {
  local db=$1
  shift
  psql -h 127.0.0.1 -U wh_owner -d "$db" -v ON_ERROR_STOP=1 -q "$@"
}

su_postgres() {
  su - postgres -c "psql -v ON_ERROR_STOP=1 -q $*"
}

# The drill database is temporary, so it needs a .pgpass entry for the duration of the run. The
# password is read from the credentials file into a shell variable and written straight into
# .pgpass — it never appears in a command line or in this script.
add_pgpass_entry() {
  local db=$1
  local password
  password=$(grep '^WH_DB_OWNER_PASSWORD=' "$CREDENTIALS" | cut -d= -f2-)
  printf '127.0.0.1:5432:%s:wh_owner:%s\n' "$db" "$password" >> "$PGPASSFILE"
  chmod 600 "$PGPASSFILE"
}

remove_pgpass_entry() {
  local db=$1
  grep -v ":${db}:wh_owner:" "$PGPASSFILE" > "${PGPASSFILE}.tmp" || true
  mv "${PGPASSFILE}.tmp" "$PGPASSFILE"
  chmod 600 "$PGPASSFILE"
}

echo "--- 1. dump ${SOURCE_DB} ---"
start=$(date +%s)
su - postgres -c "pg_dump -Fc -f ${DUMP} ${SOURCE_DB}"
end=$(date +%s)
echo "dump: $((end - start)) s, $(stat -c%s "$DUMP") bytes"

echo "--- 2. restore into ${DRILL_DB} ---"
su_postgres "-d postgres -c 'DROP DATABASE IF EXISTS ${DRILL_DB};'"
su_postgres "-d postgres -c 'CREATE DATABASE ${DRILL_DB} OWNER wh_owner;'"
add_pgpass_entry "$DRILL_DB"
start=$(date +%s)
su - postgres -c "pg_restore --no-owner --no-privileges -d ${DRILL_DB} ${DUMP}"
end=$(date +%s)
echo "restore: $((end - start)) s"

# pg_restore --no-owner creates the objects as the restoring superuser. The drill only reads, so
# granting SELECT is enough — and it is deliberately narrower than handing over ownership.
su_postgres "-d ${DRILL_DB} -c 'GRANT SELECT ON ALL TABLES IN SCHEMA public TO wh_owner;'"

echo "--- 3. compare facts ---"
TABLES=(events outbox consumer_offsets tasks task_attempts approvals regions region_versions
        region_blueprints region_packages sandbox_runs news_items project_proposals feedback
        optimization_proposals devices device_authorisations secrets_metadata secret_grants
        discovery_queries discovery_candidates discovery_search_runs replica_specs replica_reports
        data_deletion_requests data_transfers)

fail=0
for table in "${TABLES[@]}"; do
  source_count=$(owner_psql "$SOURCE_DB" -tAc "select count(*) from ${table}")
  drill_count=$(owner_psql "$DRILL_DB" -tAc "select count(*) from ${table}")
  if [[ "$source_count" != "$drill_count" ]]; then
    echo "MISMATCH ${table}: source=${source_count} drill=${drill_count}"
    fail=1
  else
    printf 'ok  %-26s %s\n' "$table" "$source_count"
  fi
done

source_events=$(owner_psql "$SOURCE_DB" -tAc "select count(*) || ':' || coalesce(max(global_seq),0) || ':' || coalesce(md5(string_agg(event_id, ',' order by event_id)),'') from events")
drill_events=$(owner_psql "$DRILL_DB" -tAc "select count(*) || ':' || coalesce(max(global_seq),0) || ':' || coalesce(md5(string_agg(event_id, ',' order by event_id)),'') from events")
if [[ "$source_events" != "$drill_events" ]]; then
  echo "MISMATCH events fingerprint: ${source_events} vs ${drill_events}"
  fail=1
else
  echo "ok  events fingerprint ${source_events%%:*} rows"
fi

source_outbox=$(owner_psql "$SOURCE_DB" -tAc "select count(*) filter (where published_at is null) || '/' || count(*) from outbox")
drill_outbox=$(owner_psql "$DRILL_DB" -tAc "select count(*) filter (where published_at is null) || '/' || count(*) from outbox")
if [[ "$source_outbox" != "$drill_outbox" ]]; then
  echo "MISMATCH outbox unpublished/total: ${source_outbox} vs ${drill_outbox}"
  fail=1
else
  # The publisher selects only unpublished rows, so an identical split means a restored centre
  # re-publishes nothing that was already published.
  echo "ok  outbox unpublished/total ${source_outbox} (published rows stay published)"
fi

echo "--- 4. dump contains no clear-text database password (SC-06) ---"
password=$(grep '^WH_DB_OWNER_PASSWORD=' "$CREDENTIALS" | cut -d= -f2-)
# Only the length is printed; the value never reaches the terminal.
if [[ -n "$password" ]] && strings "$DUMP" | grep -Fq -- "$password"; then
  echo "FAIL the dump contains the owner password in clear text"
  fail=1
else
  echo "ok  owner password (length ${#password}) does not appear in the dump"
fi

echo "--- 5. cleanup ---"
remove_pgpass_entry "$DRILL_DB"
su_postgres "-d postgres -c 'DROP DATABASE ${DRILL_DB};'"
rm -f "$DUMP"

if [[ "$fail" -ne 0 ]]; then
  echo "=== DR DRILL: FAIL ==="
  exit 1
fi
echo "=== DR DRILL: PASS ==="