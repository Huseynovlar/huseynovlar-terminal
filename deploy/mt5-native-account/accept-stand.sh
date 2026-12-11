#!/usr/bin/env bash
set -euo pipefail
umask 077

if [[ "$#" != 1 || ! -t 0 || ! -f "$1" ]]; then
  printf 'Usage: bash %s PRIVATE_STAND_JSON (interactive Linux SSH terminal)\n' "$0" >&2
  exit 2
fi
if [[ "$(uname -s)" != Linux ]]; then
  printf 'This scenario requires a Linux Docker host.\n' >&2
  exit 2
fi

here="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
state="$(mktemp -d /var/tmp/stage7-native-demo.XXXXXXXX)"
cp -- "$1" "$state/stand.json"
chmod 600 "$state/stand.json"

finish() {
  local result=$? shutdown=0
  trap - EXIT
  set +e
  if [[ -f "$state/stand-live.json" ]]; then
    if [[ -f "$state/report.json" ]]; then
      python3 "$here/stand.py" "$state" audit || shutdown=1
    fi
    python3 "$here/stand.py" "$state" down
    [[ "$?" == 0 ]] || shutdown=1
  fi
  if [[ -f "$state/report.json" ]]; then
    python3 "$here/demo_report.py" "$state" > "$state/stand-report.json" || shutdown=1
    printf 'Redacted stand report: %s/stand-report.json\n' "$state"
  fi
  printf 'Private state and retained disposable database: %s\n' "$state"
  if (( shutdown != 0 )); then exit 1; fi
  exit "$result"
}
trap finish EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

printf 'Use only approved Exness demo accounts and egress. Private directory: %s\n' "$state"
python3 "$here/stand.py" "$state" validate
read -r -p 'Type PROVISION to build and run the isolated terminal on the loopback port: ' approval
[[ "$approval" == PROVISION ]] || exit 2
python3 "$here/stand.py" "$state" prepare
printf '%s\n' 'Use the forwarded HTTPS UI to register exactly the demo accounts in stand.json. See the acceptance document.'
read -r -p 'Press Enter after registration and the duplicate-registration check: ' confirmation
python3 "$here/stand.py" "$state" bind
diagnostic=0
bash "$here/accept-demo.sh" "$state" || diagnostic=$?
if (( diagnostic != 0 )); then exit "$diagnostic"; fi
printf '%s\n' 'Native financial acceptance is blocked pending independent same-session broker evidence and verified account totals.'
exit 2
