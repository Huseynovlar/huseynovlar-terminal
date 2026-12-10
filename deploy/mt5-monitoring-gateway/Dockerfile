ARG MONITOR_BASE_IMAGE
FROM ${MONITOR_BASE_IMAGE}
USER root
COPY --chown=0:0 worker/mt5_monitor/ /opt/monitor/
COPY --chown=0:0 deploy/mt5-monitoring-gateway/slot.sh /opt/monitor/slot.sh
RUN chmod 0555 /opt/monitor/slot.sh \
    && test -f /opt/template/prefix/drive_c/monitor-python/python.exe \
    && test -f /opt/template/terminal/terminal64.exe \
    && test -z "$(find /opt/template -type f \( -iname 'accounts.dat' -o -ipath '*/bases/*/history/*' \
       -o -ipath '*/config/certificates/*' -o -ipath '*/logs/*.log' \) -print -quit)"
USER 10001:10001
ENTRYPOINT ["/opt/monitor/slot.sh"]
