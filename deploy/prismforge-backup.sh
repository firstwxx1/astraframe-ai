#!/usr/bin/env bash
set -euo pipefail

DB_FILE="/opt/prismforge-ai/server/data/prismforge.db"
BACKUP_DIR="/opt/prismforge-ai/backups"
RETENTION_DAYS=7

if [[ ! -f "$DB_FILE" ]]; then
  echo "[prismforge-backup] Database file not found at $DB_FILE, skipping."
  exit 0
fi

mkdir -p "$BACKUP_DIR"
STAMP="$(date -u +%Y%m%d-%H%M%S)"
TMP_DB="$(mktemp "${BACKUP_DIR}/.prismforge-${STAMP}.XXXXXX.db")"
FINAL_GZ="${BACKUP_DIR}/prismforge-${STAMP}.db.gz"

cleanup() {
  rm -f "$TMP_DB"
}
trap cleanup EXIT

sqlite3 "$DB_FILE" ".timeout 10000" ".backup '${TMP_DB}'"

INTEGRITY="$(sqlite3 "$TMP_DB" "PRAGMA integrity_check;")"
if [[ "$INTEGRITY" != "ok" ]]; then
  echo "[prismforge-backup] ERROR: Backup integrity check failed: $INTEGRITY" >&2
  exit 1
fi

gzip -9 -c "$TMP_DB" > "$FINAL_GZ"
chmod 0600 "$FINAL_GZ"

find "$BACKUP_DIR" -maxdepth 1 -type f -name 'prismforge-*.db.gz' -mtime +"$RETENTION_DAYS" -delete
echo "[prismforge-backup] OK: Created $FINAL_GZ ($(stat -c%s "$FINAL_GZ") bytes)"
