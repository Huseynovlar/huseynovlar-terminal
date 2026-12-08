#!/usr/bin/env bash
# Atomic, TOCTOU-free, SHA256-verified installer/promoter for /usr/local/bin/huseynovlar-terminal-deploy.
#
# Security & operational guarantees:
#   - Requires root (run via `sudo /usr/local/sbin/huseynovlar-install-deploy-script`);
#     `deploy-bot` NEVER receives write access to /usr/local/bin/.
#   - Independent `--expected-sha256 <64-hex>` is MANDATORY for BOTH `--from-staged` and `--from-file`
#     (NEVER trusts checksums from the staging directory alone).
#   - Eliminates TOCTOU: copies source into a root-owned 0700 temp directory on the target filesystem
#     FIRST, then verifies SHA256, shebang, `bash -n`, and mandatory manifest `deploy_script_sha256`
#     on those root-owned copies before atomically `mv -f` into place under the shared deployment lock.
#   - Verifies ownership and non-world-writable permissions on staged files & target.
#   - Creates ZERO extra backup files on MAIN unless explicitly requested.
#   - Zero dependency on git, /opt/huseynovlar-terminal being a git repo, or Runner workdir.
#   - NEVER restarts any Docker containers or MT5/trading services.
#
# Usage:
#   sudo /usr/local/sbin/huseynovlar-install-deploy-script --from-staged --expected-sha256 <64-hex>
#   sudo /usr/local/sbin/huseynovlar-install-deploy-script --from-file <path> --expected-sha256 <64-hex>
set -euo pipefail

BASE="/opt/huseynovlar-terminal"
LOCK_FILE="${TERMINAL_DEPLOY_LOCK:-${BASE}/.deploy.lock}"
TARGET="/usr/local/bin/huseynovlar-terminal-deploy"
STAGED_DIR="${TERMINAL_STAGED_DEPLOY_DIR:-${BASE}/staged-deploy}"

if [ "$(id -u)" -ne 0 ]; then
  echo "ERROR: Must be run as root (e.g. via sudo)." >&2
  exit 1
fi

MODE=""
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
    *)
      echo "Usage: $0 (--from-staged | --from-file <path>) --expected-sha256 <64-hex>" >&2
      exit 2
      ;;
  esac
done

if [ "$MODE" != "staged" ] && [ "$MODE" != "file" ]; then
  echo "ERROR: Must specify either --from-staged or --from-file <path>." >&2
  exit 2
fi

if ! [[ "$EXPECTED_SHA" =~ ^[0-9a-f]{64}$ ]]; then
  echo "ERROR: Independent --expected-sha256 <64-hex> is MANDATORY." >&2
  exit 2
fi

# Acquire the shared deployment lock so installation never races with an active deploy
mkdir -p "$(dirname "$LOCK_FILE")"
exec 9>"$LOCK_FILE"
flock -w 30 9 || { echo "ERROR: Could not acquire shared deployment lock $LOCK_FILE (deploy in progress)." >&2; exit 1; }

# Create a private root-owned (0700) workdir on the SAME filesystem as TARGET for TOCTOU-free checks & atomic mv
TMP_DIR="$(mktemp -d "/usr/local/bin/.huseynovlar-install.XXXXXX")"
chmod 0700 "$TMP_DIR"
chown root:root "$TMP_DIR"
trap 'rm -rf "$TMP_DIR"' EXIT

# Verify ownership and permissions of a source file (must be regular file, non-symlink, not group/world writable)
verify_source_file_meta() {
  local path="$1" allowed_users="$2"
  python3 - "$path" "$allowed_users" << 'PYEOF'
import os, pwd, stat, sys

path = sys.argv[1]
allowed = set(sys.argv[2].split(","))
st = os.lstat(path)
if stat.S_ISLNK(st.st_mode):
    raise SystemExit(f"ERROR: Refusing symlink: {path}")
if not stat.S_ISREG(st.st_mode):
    raise SystemExit(f"ERROR: Not a regular file: {path}")
if st.st_mode & 0o002:
    raise SystemExit(f"ERROR: Refusing world-writable file: {path} (mode={oct(st.st_mode & 0o7777)})")
try:
    owner = pwd.getpwuid(st.st_uid).pw_name
except KeyError:
    owner = str(st.st_uid)
if owner not in allowed:
    raise SystemExit(f"ERROR: Unexpected owner {owner!r} for {path} (allowed: {sorted(allowed)})")
PYEOF
}

CANDIDATE="${TMP_DIR}/deploy.sh"

if [ "$MODE" = "staged" ]; then
  # Verify staging directory itself (non-symlink, owned by root or deploy-bot, not world-writable)
  python3 - "$STAGED_DIR" << 'PYEOF'
import os, pwd, stat, sys
p = sys.argv[1]
st = os.lstat(p)
if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode):
    raise SystemExit(f"ERROR: Invalid staging directory: {p}")
if st.st_mode & 0o002:
    raise SystemExit(f"ERROR: Staging directory is world-writable: {p}")
try:
    owner = pwd.getpwuid(st.st_uid).pw_name
except KeyError:
    owner = str(st.st_uid)
if owner not in {"root", "deploy-bot"}:
    raise SystemExit(f"ERROR: Unexpected staging directory owner {owner!r}: {p}")
PYEOF

  SRC_FILE="${STAGED_DIR}/deploy.sh"
  SHA_FILE="${STAGED_DIR}/deploy.sh.sha256"
  MANIFEST_FILE="${STAGED_DIR}/release-manifest.json"

  verify_source_file_meta "$SRC_FILE" "root,deploy-bot"
  verify_source_file_meta "$SHA_FILE" "root,deploy-bot"
  verify_source_file_meta "$MANIFEST_FILE" "root,deploy-bot"

  # Copy all three into root-owned 0700 TMP_DIR FIRST (eliminates TOCTOU against deploy-bot)
  install -o root -g root -m 0755 "$SRC_FILE" "$CANDIDATE"
  install -o root -g root -m 0600 "$SHA_FILE" "${TMP_DIR}/deploy.sh.sha256"
  install -o root -g root -m 0600 "$MANIFEST_FILE" "${TMP_DIR}/release-manifest.json"

  # Verify staged SHA file & mandatory manifest deploy_script_sha256 against the independent EXPECTED_SHA
  STAGED_SHA="$(awk '{print $1}' "${TMP_DIR}/deploy.sh.sha256")"
  if [ "$STAGED_SHA" != "$EXPECTED_SHA" ]; then
    echo "ERROR: Staged deploy.sh.sha256 ($STAGED_SHA) != independent --expected-sha256 ($EXPECTED_SHA)." >&2
    exit 1
  fi

  python3 - "${TMP_DIR}/release-manifest.json" "$EXPECTED_SHA" << 'PYEOF'
import json, re, sys
with open(sys.argv[1], encoding="utf-8") as fh:
    m = json.load(fh)
exp = sys.argv[2]
m_sha = str(m.get("deploy_script_sha256") or "").strip()
if not re.fullmatch(r"[0-9a-f]{64}", m_sha):
    raise SystemExit("ERROR: Manifest missing mandatory 64-hex deploy_script_sha256.")
if m_sha != exp:
    raise SystemExit(f"ERROR: Manifest deploy_script_sha256 ({m_sha}) != --expected-sha256 ({exp}).")
print(f"Manifest verified: tag={m.get('tag')} commit={m.get('commit_sha')}")
PYEOF
else
  if [ -z "$SRC_FILE" ]; then
    echo "ERROR: --from-file requires a path." >&2
    exit 2
  fi
  verify_source_file_meta "$SRC_FILE" "root,deploy-bot,${SUDO_USER:-root}"
  # Copy into root-owned 0700 TMP_DIR FIRST (eliminates TOCTOU)
  install -o root -g root -m 0755 "$SRC_FILE" "$CANDIDATE"
fi

# Verify SHA256, shebang, and bash syntax strictly on the root-owned copy ($CANDIDATE)
ACTUAL_SHA="$(sha256sum "$CANDIDATE" | awk '{print $1}')"
if [ "$ACTUAL_SHA" != "$EXPECTED_SHA" ]; then
  echo "ERROR: SHA256 mismatch on root-owned copy (actual=$ACTUAL_SHA expected=$EXPECTED_SHA)." >&2
  exit 1
fi

FIRST_LINE="$(head -n 1 "$CANDIDATE")"
if [ "$FIRST_LINE" != "#!/usr/bin/env bash" ]; then
  echo "ERROR: Unexpected shebang in candidate script: $FIRST_LINE" >&2
  exit 1
fi

bash -n "$CANDIDATE"

CUR_SHA="none"
if [ -e "$TARGET" ]; then
  if [ -L "$TARGET" ]; then
    echo "ERROR: Target $TARGET is a symlink; refusing to overwrite." >&2
    exit 1
  fi
  CUR_SHA="$(sha256sum "$TARGET" | awk '{print $1}')"
  if [ "$CUR_SHA" = "$ACTUAL_SHA" ]; then
    chown root:root "$TARGET"
    chmod 0755 "$TARGET"
    echo "INFO: $TARGET is already up to date (sha256=$ACTUAL_SHA, root:root 0755)."
    exit 0
  fi
fi

# Atomic same-filesystem replacement under shared deployment lock (zero extra backup files created)
mv -f "$CANDIDATE" "$TARGET"
chown root:root "$TARGET"
chmod 0755 "$TARGET"

FINAL_META="$(stat -c '%U:%G %a' "$TARGET")"
if [ "$FINAL_META" != "root:root 755" ]; then
  echo "ERROR: Unexpected final target ownership/mode: $FINAL_META" >&2
  exit 1
fi

echo "Atomically installed $TARGET (prev=$CUR_SHA -> new=$ACTUAL_SHA, $FINAL_META). Zero backup files created; zero containers restarted."
