ARG MONITOR_BASE_IMAGE
FROM ${MONITOR_BASE_IMAGE}
USER root
COPY --chown=0:0 worker/mt5_monitor/ /opt/monitor/
COPY --chown=0:0 deploy/mt5-monitoring-gateway/slot.sh /opt/monitor/slot.sh
RUN chmod 0555 /opt/monitor/slot.sh && test -d /opt/template/prefix && test -f /opt/template/terminal/terminal64.exe
USER 10001:10001
ENTRYPOINT ["/opt/monitor/slot.sh"]
