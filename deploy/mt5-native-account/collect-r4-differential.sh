#!/usr/bin/env bash
set +x
set -euo pipefail
umask 077

if [[ $# != 5 || ! -t 0 || "$(uname -s):$(uname -m)" != Linux:x86_64 ]]; then
  printf 'Usage on interactive Linux/AMD64: bash %s SERVER APPROVED_ADDRESS TLS_NAME HISTORY_FROM_UTC HISTORY_UNTIL_UTC\n' "$0" >&2
  exit 2
fi

bundle="$(cd -- "$(dirname -- "$0")" && pwd -P)"
probe="$bundle/bin/account-probe-linux-amd64"
if [[ ! -x "$probe" ]]; then
  printf 'Use the verified differential bundle.\n' >&2
  exit 1
fi

report="$(mktemp -d /var/tmp/native-r4-differential.XXXXXXXX)"
install -d -m 0700 "$report/private" "$report/review"
case_key="${R4_CASE_KEY_FILE:-$report/private/case.key}"
if [[ -z "${R4_CASE_KEY_FILE:-}" ]]; then
  dd if=/dev/urandom of="$case_key" bs=32 count=1 status=none
fi
printf 'Evidence directory: %s\n' "$report" >&2
IFS= read -r -s -p 'Approved DEMO login: ' probe_login </dev/tty
printf '\n' >&2
IFS= read -r -s -p 'Investor Password: ' probe_password </dev/tty
printf '\n' >&2
set +e
printf '%s\n%s\n' "$probe_login" "$probe_password" | "$probe" -differential -case-key "$case_key" \
  -server "$1" -address "$2" -tls-name "$3" -observe 20s -overlap \
  -history-from "$4" -history-until "$5" \
  -output "$report/private/broker-observations.json" -wire-output "$report/review/probe-wire.json" \
  2> "$report/review/probe-status.json" >&2
probe_result=$?
set -e
unset probe_login probe_password
if (( probe_result == 0 )); then
  printf '%s\n' '{"status":"collected","stage":"evidence"}' > "$report/review/probe-status.json"
fi
if [[ -s "$report/private/broker-observations.json" ]]; then
  "$probe" -compare-capture "$report/private/broker-observations.json" -reference-template \
    > "$report/private/webterminal-reference.json"
  "$probe" -compare-capture "$report/private/broker-observations.json" > "$report/review/coverage.json"
fi
printf '%s\n' "$report"
if (( probe_result != 0 )); then
  printf 'Probe did not complete all criteria. Preserve review and any private capture.\n' >&2
  exit "$probe_result"
fi
