#!/usr/bin/env bash
set -euo pipefail
umask 077

if [[ "$#" != 1 || ! -t 0 ]]; then
  printf 'Usage: bash %s PRIVATE_DEMO_STATE (interactive SSH terminal)\n' "$0" >&2
  exit 2
fi

here="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
state="$(cd -- "$1" && pwd -P)"
run_acceptance() {
  python3 "$here/demo_acceptance.py" "$state" "$@"
}

run_acceptance validate
for evidence in runtime-acceptance.json live-observation.json runtime-final.json final-cleanup.json report.json; do
  if [[ -e "$state/$evidence" || -L "$state/$evidence" ]]; then
    printf 'Use a fresh demo state directory for a consolidated acceptance.\n' >&2
    exit 2
  fi
done
read -r -p 'Type DEMO after verifying the isolated backend, demo accounts and scoped egress: ' approval
[[ "$approval" == DEMO ]] || exit 2

write_report() {
  ( set -o noclobber; python3 "$here/demo_report.py" "$state" > "$state/report.json" )
}

finish() {
  local result=$?
  trap - EXIT
  set +e
  run_acceptance finish
  local cleanup=$?
  write_report
  local report=$?
  if (( cleanup != 0 || report != 0 )); then exit 1; fi
  printf 'Redacted report: %s/report.json\n' "$state"
  if (( result != 0 )); then exit "$result"; fi
  python3 -c 'import json,sys; value=json.load(open(sys.argv[1], encoding="utf-8"))["diagnostic_acceptance"]; print(value); sys.exit({"PASS": 0, "FAIL": 1, "BLOCKED": 2, "UNVERIFIED": 2}[value])' "$state/report.json"
}

if ! run_acceptance runtime; then
  write_report
  exit 1
fi
trap finish EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
run_acceptance start
run_acceptance observe
run_acceptance matrix
printf 'Complete the UI and reference checks in docs/MT5_NATIVE_ACCOUNT_DEMO_ACCEPTANCE.md.\n'
read -r -p 'Stop the test account assignments in the demo UI, then press Enter: ' confirmation
( set -o noclobber; run_acceptance status > "$state/runtime-final.json" )
