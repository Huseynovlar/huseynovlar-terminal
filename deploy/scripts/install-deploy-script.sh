#!/usr/bin/env bash
# Atomic, SHA256-verified installer/promoter for /usr/local/bin/huseynovlar-terminal-deploy.
#
# Security & operational guarantees:
#   - Requires root (run via `sudo /usr/local/sbin/huseynovlar-install-deploy-script`);
#     `deploy-bot` NEVER receives write access to /usr/local/bin/.
#   - Zero dependency on git, /opt/huseynovlar-terminal being a git repo, or Runner workdir.
#   - Rejects symlinks, verifies exact SHA256 + manifest consistency + `bash -n` syntax.
#   - Atomic same-filesystem install (`install` to temp + `mv -f`) with `.prev` backup.
#   - NEVER restarts any Docker containers or MT5/trading services.
#
# Usage:
#   sudo bash deploy/scripts/install-deploy-script.sh --from-staged [--expected-sha256 <hex>]
#   sudo bash deploy/scripts/install-deploy-script.sh --from-file <path> --expected-sha256 <hex>
#   sudo bash deploy/scripts/install-deploy-script.sh --rollback
set -euo pipefail

TARGET="/usr/local/bin/huseynovlar-terminal-deploy"
BACKUP="${TARGET}.prev"
STAGED_DIR="${TERMINAL_STAGED_DEPLOY_DIR:-/opt/huseynovlar-terminal/staged-deploy}"

if [ "$(id -u)" -ne 0 ]; then
  echo "ERROR: Must be run as root (e.g. via sudo)." >&2
  exit 1
fi

MODE="staged"
SRC_FILE=""
EXPECTED_SHA=""

while [ "$#" -gt 0 ]; do
  case "$1" in
    --from-staged)
      MODE="staged"
      shift
      ;;
    --from-file)
      MODE="file"
      SRC_FILE="${2:-}"
      shift 2
      ;;
    --expected-sha256)
      EXPECTED_SHA="${2:-}"
      shift 2
      ;;
    --rollback)
      MODE="rollback"
      shift
      ;;
    *)
      echo "Usage: $0 [--from-staged [--expected-sha256 <hex>]] | [--from-file <path> --expected-sha256 <hex>] | [--rollback]" >&2
      exit 2
      ;;
  esac
done

if [ "$MODE" = "rollback" ]; then
  if [ ! -f "$BACKUP" ] || [ -L "$BACKUP" ]; then
    echo "ERROR: Backup $BACKUP not found or is a symlink." >&2
    exit 1
  fi
  bash -n "$BACKUP"
  TMP_RB="$(mktemp "${TARGET}.rb.XXXXXX")"
  trap 'rm -f "$TMP_RB"' EXIT
  install -o root -g root -m 0755 "$BACKUP" "$TMP_RB"
  mv -f "$TMP_RB" "$TARGET"
  trap - EXIT
  echo "Rolled back $TARGET from $BACKUP (sha256=$(sha256sum "$TARGET" | awk '{print $1}'))."
  exit 0
fi

if [ "$MODE" = "staged" ]; then
  SRC_FILE="${STAGED_DIR}/deploy.sh"
  SHA_FILE="${STAGED_DIR}/deploy.sh.sha256"
  MANIFEST_FILE="${STAGED_DIR}/release-manifest.json"
  if [ ! -f "$SRC_FILE" ] || [ -L "$SRC_FILE" ]; then
    echo "ERROR: Staged deploy script $SRC_FILE missing or is a symlink." >&2
    exit 1
  fi
  if [ ! -f "$SHA_FILE" ] || [ -L "$SHA_FILE" ]; then
    echo "ERROR: Staged SHA256 file $SHA_FILE missing or is a symlink." >&2
    exit 1
  fi
  STAGED_SHA="$(awk '{print $1}' "$SHA_FILE")"
  if ! [[ "$STAGED_SHA" =~ ^[0-9a-f]{64}$ ]]; then
    echo "ERROR: Invalid SHA256 format in $SHA_FILE." >&2
    exit 1
  fi
  if [ -n "$EXPECTED_SHA" ] && [ "$EXPECTED_SHA" != "$STAGED_SHA" ]; then
    echo "ERROR: --expected-sha256 ($EXPECTED_SHA) does not match staged SHA256 ($STAGED_SHA)." >&2
    exit 1
  fi
  EXPECTED_SHA="$STAGED_SHA"
  if [ -f "$MANIFEST_FILE" ] && [ ! -L "$MANIFEST_FILE" ]; then
    python3 - "$MANIFEST_FILE" "$EXPECTED_SHA" << 'PYEOF'
import json, sys
m = json.load(open(sys.argv[1], encoding="utf-8"))
exp = sys.argv[2]
m_sha = (m.get("deploy_script_sha256") or "").strip()
if m_sha and m_sha != exp:
    raise SystemExit(f"ERROR: Manifest deploy_script_sha256 ({m_sha}) != staged sha256 ({exp})")
print(f"Manifest verified: tag={m.get('tag')} commit={m.get('commit_sha')}")
PYEOF
  fi
else
  if [ -z "$SRC_FILE" ] || [ ! -f "$SRC_FILE" ] || [ -L "$SRC_FILE" ]; then
    echo "ERROR: Source file '$SRC_FILE' missing or is a symlink." >&2
    exit 1
  fi
  if ! [[ "$EXPECTED_SHA" =~ ^[0-9a-f]{64}$ ]]; then
    echo "ERROR: --from-file requires a valid 64-hex --expected-sha256." >&2
    exit 1
  fi
fi

ACTUAL_SHA="$(sha256sum "$SRC_FILE" | awk '{print $1}')"
if [ "$ACTUAL_SHA" != "$EXPECTED_SHA" ]; then
  echo "ERROR: SHA256 mismatch for $SRC_FILE (actual=$ACTUAL_SHA expected=$EXPECTED_SHA)." >&2
  exit 1
fi

FIRST_LINE="$(head -n 1 "$SRC_FILE")"
if [ "$FIRST_LINE" != "#!/usr/bin/env bash" ]; then
  echo "ERROR: Unexpected shebang in $SRC_FILE: $FIRST_LINE" >&2
  exit 1
fi

bash -n "$SRC_FILE"

CUR_SHA="none"
if [ -f "$TARGET" ] && [ ! -L "$TARGET" ]; then
  CUR_SHA="$(sha256sum "$TARGET" | awk '{print $1}')"
  if [ "$CUR_SHA" = "$ACTUAL_SHA" ]; then
    echo "INFO: $TARGET is already up to date (sha256=$ACTUAL_SHA)."
    exit 0
  fi
  install -o root -g root -m 0755 "$TARGET" "$BACKUP"
fi

TMP_NEW="$(mktemp "${TARGET}.new.XXXXXX")"
trap 'rm -f "$TMP_NEW"' EXIT
install -o root -g root -m 0755 "$SRC_FILE" "$TMP_NEW"
mv -f "$TMP_NEW" "$TARGET"
trap - EXIT

echo "Atomically installed $TARGET (prev=$CUR_SHA -> new=$ACTUAL_SHA). Backup at $BACKUP. Zero containers restarted."
