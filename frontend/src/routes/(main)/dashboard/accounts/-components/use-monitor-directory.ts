import { useCallback, useEffect, useRef, useState } from "react";

import { apiRequestRaw } from "@/framework/api-client";

import { type MonitorConnection, monitoringPath, pollMonitoringDirectory } from "./monitor-directory";

export function useMonitorDirectory(enabled: boolean) {
  const [connections, setConnections] = useState<MonitorConnection[]>([]);
  const [failed, setFailed] = useState(false);
  const [now, setNow] = useState(Date.now);
  const [revision, setRevision] = useState(0);
  const stop = useRef<(() => void) | undefined>(undefined);
  const refresh = useCallback(() => {
    stop.current?.();
    setRevision((value) => value + 1);
  }, []);

  useEffect(() => {
    if (!enabled) return;
    stop.current = pollMonitoringDirectory(
      async (signal) => {
        const response = await apiRequestRaw(`${monitoringPath}?view=terminal`, { cache: "no-store", signal });
        if (response.status === 404) return null;
        if (!response.ok) throw new Error(String(response.status));
        return (await response.json()) as MonitorConnection[];
      },
      (rows) => {
        const receivedAt = Date.now();
        setConnections(rows.map((row) => ({ ...row, status_received_at_ms: receivedAt })));
        setFailed(false);
        setNow(receivedAt);
      },
      () => {
        setFailed(true);
        setNow(Date.now());
      },
    );
    return stop.current;
  }, [enabled, revision]);

  const addConnection = useCallback(
    (connection: MonitorConnection) => {
      setConnections((rows) => (rows.some(({ id }) => id === connection.id) ? rows : [...rows, connection]));
      refresh();
    },
    [refresh],
  );

  return { connections, monitoringFailed: failed, monitorNow: now, refreshMonitoring: refresh, addConnection };
}
