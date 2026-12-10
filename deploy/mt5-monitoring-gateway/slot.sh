#!/bin/sh
set -eu
umask 077
if [ "${1:-}" != "--seed" ]; then
    exec python3 /opt/monitor/supervisor.py "$@"
fi

mkdir -p "$HOME" /state/checkpoints
if [ ! -d "$WINEPREFIX" ]; then
    staging=$(mktemp -d /state/seed.XXXXXX)
    cleanup_seed() {
        if [ -n "$staging" ]; then
            WINEPREFIX="$staging" timeout 10 wineserver -k >/dev/null 2>&1 || :
            WINEPREFIX="$staging" timeout 15 wineserver -w >/dev/null 2>&1 || return 1
            rm -rf -- "$staging"
        fi
    }
    trap cleanup_seed EXIT
    trap 'exit 1' HUP INT TERM
    # Create Wine's registry, user directories and device links from scratch.
    WINEPREFIX="$staging" timeout -k 5 90 xvfb-run -a sh -ec 'wineboot --init && wineserver -w'
    cp -a /opt/template/prefix/drive_c/monitor-python "$staging/drive_c/monitor-python"
    terminal="$staging/drive_c/monitor-terminal"
    mkdir "$terminal"
    cp /opt/template/terminal/terminal64.exe "$terminal/"
    for lib in /opt/template/terminal/*.dll; do
        [ ! -f "$lib" ] || cp "$lib" "$terminal/"
    done
    mv "$staging" "$WINEPREFIX"
    staging=
fi
mkdir -p "$WINEPREFIX/drive_c/monitor-tools"
cp /opt/monitor/collector.py /opt/monitor/first_run.py /opt/monitor/runtime_diagnostics.py /opt/monitor/probe.py \
    /opt/monitor/monitor.ini "$WINEPREFIX/drive_c/monitor-tools/"
