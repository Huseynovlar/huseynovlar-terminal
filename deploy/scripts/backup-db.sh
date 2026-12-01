#!/usr/bin/env bash
# Huseynovlar Terminal — Nightly Encrypted PostgreSQL Backup (Section 8.2)
# - Runs pg_dump + gzip + age/gpg encryption using keys from /etc/huseynovlar/config.env
# - Retention: 14 daily + 4 weekly backups
# - Optional S3/R2 offsite upload if BACKUP_S3_ENDPOINT & BACKUP_S3_BUCKET are configured
set -euo pipefail

CONFIG_FILE="${INTEGRATIONS_ENV_PATH:-/etc/huseynovlar/config.env}"
if [[ -f "$CONFIG_FILE" ]]; then
  set -a
  # shellcheck disable=SC1090
  source "$CONFIG_FILE"
  set +a
fi

BACKUP_DIR="${BACKUP_DIR:-/var/backups/huseynovlar}"
POSTGRES_CONTAINER="${POSTGRES_CONTAINER:-terminal-postgres}"
POSTGRES_USER="${POSTGRES_USER:-terminal_app}"
POSTGRES_DB="${POSTGRES_DB:-huseynovlar_terminal}"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
DOW="$(date -u +%u)"

mkdir -p "$BACKUP_DIR/daily" "$BACKUP_DIR/weekly"
chmod 700 "$BACKUP_DIR"

RAW_DUMP="$BACKUP_DIR/daily/huseynovlar_${STAMP}.sql.gz"
docker exec "$POSTGRES_CONTAINER" pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" --no-owner --no-acl | gzip -9 > "$RAW_DUMP"

FINAL_FILE="$RAW_DUMP"
if [[ -n "${BACKUP_AGE_RECIPIENT:-}" ]] && command -v age >/dev/null 2>&1; then
  age -r "$BACKUP_AGE_RECIPIENT" -o "${RAW_DUMP}.age" "$RAW_DUMP"
  shred -u "$RAW_DUMP" 2>/dev/null || rm -f "$RAW_DUMP"
  FINAL_FILE="${RAW_DUMP}.age"
elif [[ -n "${BACKUP_GPG_RECIPIENT:-}" ]] && command -v gpg >/dev/null 2>&1; then
  gpg --batch --yes --encrypt --recipient "$BACKUP_GPG_RECIPIENT" -o "${RAW_DUMP}.gpg" "$RAW_DUMP"
  shred -u "$RAW_DUMP" 2>/dev/null || rm -f "$RAW_DUMP"
  FINAL_FILE="${RAW_DUMP}.gpg"
fi

# Copy to top-level for /api/v1/ops/backup/status inspection and weekly retention on Sundays
cp -f "$FINAL_FILE" "$BACKUP_DIR/$(basename "$FINAL_FILE")"
if [[ "$DOW" == "7" ]]; then
  cp -f "$FINAL_FILE" "$BACKUP_DIR/weekly/$(basename "$FINAL_FILE")"
fi

# Retention: 14 daily + 4 weekly
find "$BACKUP_DIR/daily" -type f -mtime +14 -delete
find "$BACKUP_DIR/weekly" -type f -mtime +28 -delete
find "$BACKUP_DIR" -maxdepth 1 -type f -mtime +14 -delete

# Optional S3 / Cloudflare R2 offsite sync
if [[ -n "${BACKUP_S3_ENDPOINT:-}" && -n "${BACKUP_S3_BUCKET:-}" ]] && command -v aws >/dev/null 2>&1; then
  aws s3 cp "$FINAL_FILE" "s3://${BACKUP_S3_BUCKET}/postgres/$(basename "$FINAL_FILE")" --endpoint-url "$BACKUP_S3_ENDPOINT"
fi

echo "[OK] Backup complete: $(basename "$FINAL_FILE") ($(du -h "$FINAL_FILE" | cut -f1))"
