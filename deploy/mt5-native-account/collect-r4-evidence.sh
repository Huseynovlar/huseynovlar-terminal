#!/usr/bin/env bash
set +x
set -euo pipefail
umask 077

if [[ $# != 5 ]]; then
  printf 'Usage: bash %s RUNNING_GATEWAY APPROVED_ADDRESS TLS_NAME HISTORY_FROM_UTC HISTORY_UNTIL_UTC\n' "$0" >&2
  exit 2
fi

bundle="$(cd -- "$(dirname -- "$0")" && pwd -P)"
probe="$bundle/bin/account-probe-linux-amd64"
discover="$bundle/bin/discover-linux-amd64"
if [[ "$(uname -s):$(uname -m)" != Linux:x86_64 || ! -x "$probe" || ! -x "$discover" || ! -t 0 ]]; then
  printf 'Run the verified bundle from an interactive Linux/AMD64 operator shell.\n' >&2
  exit 1
fi

gateway="$1"
address="$2"
tls_name="$3"
from="$4"
until="$5"
report="$(mktemp -d /var/tmp/native-r4-evidence.XXXXXXXX)"
install -d -m 0700 "$report/private" "$report/review"
printf '%s\n' 'case,utc,source,mode,currency,digits,server_matches,company_matches,login_matches,investor_journal,record_kind,record_alias,field,value' \
  > "$report/review/webterminal-comparison.csv"
printf '%s\n' 'utc,server,mode,company,address,tls_name,tls_webterminal_upgrade,source' \
  > "$report/review/directory-evidence.csv"
printf 'Evidence directory: %s\n' "$report"

docker exec "$gateway" /native-account-gateway diagnostic-report > "$report/review/gateway.json"
if ! docker exec "$gateway" /native-account-gateway wire-report /run/native-diagnostics \
    > "$report/review/gateway-wire.json" 2>/dev/null; then
  rm "$report/review/gateway-wire.json"
  printf 'The running container has no current wire report. The isolated probe will collect the startup trace.\n'
fi
"$probe" -check-endpoint -address "$address" -tls-name "$tls_name" > "$report/review/tls.json"
if ! "$discover" -company Exness -exact-server Exness-MT5Trial15 \
    > "$report/review/metaquotes-candidate.json" 2>/dev/null; then
  rm "$report/review/metaquotes-candidate.json"
  printf 'The public MetaQuotes discovery source did not return a unique candidate.\n'
fi

IFS= read -r -s -p 'Approved Exness-MT5Trial15 DEMO login: ' probe_login </dev/tty
printf '\n' >&2
IFS= read -r -s -p 'Investor Password: ' probe_password </dev/tty
printf '\n' >&2
set +e
printf '%s\n%s\n' "$probe_login" "$probe_password" | "$probe" -server Exness-MT5Trial15 \
  -address "$address" -tls-name "$tls_name" -observe 25s -overlap \
  -history-from "$from" -history-until "$until" \
  -output "$report/private/broker-observations.json" -wire-output "$report/review/probe-wire.json" \
  2> "$report/review/probe-status.json"
probe_result=$?
set -e
unset probe_login probe_password
if (( probe_result != 0 )); then
  printf 'Probe stopped. Preserve the review directory with the diagnostic status.\n' >&2
  exit "$probe_result"
fi
printf 'Capture finished. Use the review and private directories as described in MT5_NATIVE_ACCOUNT_R4_RUNTIME.md.\n'
