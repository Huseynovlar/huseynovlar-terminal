#!/bin/sh
set -eu
umask 077
mkdir -p "$HOME" /state/checkpoints
# An interrupted copy is never promoted to an active prefix.
if [ ! -d "$WINEPREFIX" ]; then
    staging=$(mktemp -d /state/seed.XXXXXX)
    cp -a /opt/template/prefix/. "$staging/"
    mkdir -p "$staging/drive_c/monitor-terminal"
    cp -a /opt/template/terminal/. "$staging/drive_c/monitor-terminal/"
    mv "$staging" "$WINEPREFIX"
fi
mkdir -p "$WINEPREFIX/drive_c/monitor-tools"
cp /opt/monitor/collector.py "$WINEPREFIX/drive_c/monitor-tools/collector.py"
exec python3 /opt/monitor/supervisor.py
