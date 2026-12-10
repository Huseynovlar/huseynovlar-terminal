#!/bin/sh
set -eu
umask 077
mkdir -p "$HOME" /state/checkpoints
if [ ! -d "$WINEPREFIX" ]; then
    staging=$(mktemp -d /state/seed.XXXXXX)
    # Create Wine's registry, user directories and device links from scratch.
    WINEPREFIX="$staging" timeout 90 xvfb-run -a sh -ec 'wineboot --init && wineserver -w'
    cp -a /opt/template/prefix/drive_c/monitor-python "$staging/drive_c/monitor-python"
    terminal="$staging/drive_c/monitor-terminal"
    mkdir "$terminal"
    cp /opt/template/terminal/terminal64.exe "$terminal/"
    for lib in /opt/template/terminal/*.dll; do
        [ ! -f "$lib" ] || cp "$lib" "$terminal/"
    done
    mv "$staging" "$WINEPREFIX"
fi
mkdir -p "$WINEPREFIX/drive_c/monitor-tools"
cp /opt/monitor/collector.py /opt/monitor/first_run.py /opt/monitor/monitor.ini "$WINEPREFIX/drive_c/monitor-tools/"
exec python3 /opt/monitor/supervisor.py
