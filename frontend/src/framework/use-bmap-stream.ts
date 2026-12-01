import { useEffect, useRef, useState } from "react";

import { getAccessToken } from "@/framework/api-client";

export interface BmapDeltaPayload {
  ts?: string;
  vessels?: Array<Record<string, unknown>>;
  aircraft?: Array<Record<string, unknown>>;
}

function buildBmapWsUrl(): string {
  const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
  const token = getAccessToken();
  const base = `${proto}//${window.location.host}/api/v1/ws/bmap`;
  return token ? `${base}?token=${encodeURIComponent(token)}` : base;
}

/**
 * Dedicated `/api/v1/ws/bmap` WebSocket hook for real-time AIS vessel & ADS-B aircraft movement.
 * Always sends explicit `unsubscribe` and closes on unmount.
 */
export function useBmapStream(onDelta: (payload: BmapDeltaPayload) => void): { connected: boolean } {
  const [connected, setConnected] = useState(false);
  const onDeltaRef = useRef(onDelta);
  onDeltaRef.current = onDelta;

  useEffect(() => {
    if (typeof window === "undefined") return;
    let alive = true;
    let ws: WebSocket | null = null;
    let retryTimer: number | null = null;

    const connect = () => {
      if (!alive) return;
      const socket = new WebSocket(buildBmapWsUrl());
      ws = socket;

      socket.onopen = () => {
        if (!alive) {
          socket.close();
          return;
        }
        setConnected(true);
        try {
          socket.send(JSON.stringify({ type: "subscribe", channel: "bmap" }));
        } catch {
          // ignore
        }
      };

      socket.onmessage = (ev) => {
        if (!alive) return;
        try {
          const msg = JSON.parse(String(ev.data)) as Record<string, unknown>;
          const t = String(msg.type ?? "");
          if (t === "bmap_snapshot" || t === "bmap_vessel" || t === "bmap_aircraft") {
            const data = (msg.data && typeof msg.data === "object" ? msg.data : msg) as BmapDeltaPayload;
            onDeltaRef.current(data);
          }
        } catch {
          // ignore malformed frames
        }
      };

      socket.onclose = () => {
        setConnected(false);
        ws = null;
        if (!alive) return;
        retryTimer = window.setTimeout(connect, 3500);
      };

      socket.onerror = () => {
        if (socket.readyState === WebSocket.OPEN) socket.close();
      };
    };

    connect();

    return () => {
      alive = false;
      if (retryTimer !== null) window.clearTimeout(retryTimer);
      if (ws) {
        if (ws.readyState === WebSocket.OPEN) {
          try {
            ws.send(JSON.stringify({ type: "unsubscribe", channel: "bmap" }));
          } catch {
            // ignore
          }
        }
        ws.close();
        ws = null;
      }
    };
  }, []);

  return { connected };
}
