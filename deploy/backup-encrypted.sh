#!/usr/bin/env bash
# Encrypted, self-verifying World Harness backup (WH-SPEC-001 §33.4–§33.6).
# No credential appears in the unit, command line, source or backup manifest.
set -euo pipefail

DB_NAME=${WH_DB_NAME:-world_harness}
BACKUP_DIR=${WH_BACKUP_DIR:-/var/backups/world-harness}
PASSPHRASE_FILE=${WH_BACKUP_PASSPHRASE_FILE:-/root/.world-harness/backup-passphrase}
ARTIFACT_DIR=${WH_ARTIFACT_DIR:-/srv/world-harness/app/.data/artifacts}
PGPASSFILE=${PGPASSFILE:-/root/.world-harness/pgpass}
export PGPASSFILE

if [[ ! "$DB_NAME" =~ ^[a-zA-Z0-9_]+$ ]]; then
  echo "FATAL: WH_DB_NAME must be a plain database identifier" >&2
  exit 1
fi
if [[ ! -r "$PASSPHRASE_FILE" || ! -r "$PGPASSFILE" ]]; then
  echo "FATAL: backup credential files are missing or unreadable" >&2
  exit 1
fi

install -d -m 700 "$BACKUP_DIR"
WORK=$(mktemp -d "$BACKUP_DIR/.running.XXXXXXXX")
trap 'rm -rf -- "$WORK"' EXIT
TIMESTAMP=$(date -u +%Y%m%dT%H%M%SZ)
OUTPUT="$BACKUP_DIR/world-harness-$TIMESTAMP.tar.gpg"

pg_dump -h 127.0.0.1 -U wh_owner -d "$DB_NAME" -Fc -f "$WORK/database.dump"
if [[ -d "$ARTIFACT_DIR" ]]; then
  tar -C "$(dirname "$ARTIFACT_DIR")" -cf "$WORK/artifacts.tar" "$(basename "$ARTIFACT_DIR")"
else
  tar -cf "$WORK/artifacts.tar" --files-from /dev/null
fi
printf '{"format":"world-harness-backup/1","created_at":"%s","database":"%s","encrypted":true,"includes":["postgresql","artifact-bytes"]}\n' \
  "$TIMESTAMP" "$DB_NAME" > "$WORK/manifest.json"
tar -C "$WORK" -cf "$WORK/bundle.tar" database.dump artifacts.tar manifest.json

gpg --batch --yes --symmetric --cipher-algo AES256 \
  --passphrase-file "$PASSPHRASE_FILE" --output "$OUTPUT" "$WORK/bundle.tar"
chmod 600 "$OUTPUT"

# A backup is not evidence until the encrypted payload decrypts to the same bytes.
gpg --batch --yes --decrypt --passphrase-file "$PASSPHRASE_FILE" \
  --output "$WORK/restored.tar" "$OUTPUT" >/dev/null 2>&1
cmp "$WORK/bundle.tar" "$WORK/restored.tar"
printf 'BACKUP_OK path=%s bytes=%s sha256=%s\n' \
  "$OUTPUT" "$(stat -c%s "$OUTPUT")" "$(sha256sum "$OUTPUT" | cut -d' ' -f1)"
# Deliberately no pruning: retention/deletion is an operator decision, not a hidden side effect.
