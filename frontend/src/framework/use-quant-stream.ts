import { useEffect, useRef, useState } from "react";

import { getAccessToken } from "@/framework/api-client";

export interface QuantWsEvent {
  type: "quant_signal" | "stat_arb_update" | "gex_update" | "rvol_alert" | string;
  data: Record<string, unknown>;
}

function buildQuantWsUrl(): string {
  const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
  const token = getAccessToken();
  const base = `${proto}//${window.location.host}/api/v1/ws/quant`;
  return token ? `${base}?token=${encodeURIComponent(token)}` : base;
}

/**
 * Dedicated `/api/v1/ws/quant` stream hook for /macro, /ownership, /onchain, /stat-arb.
 * Always sends explicit `unsubscribe` and closes on unmount.
 */
export function useQuantStream(onEvent?: (evt: QuantWsEvent) => void): { connected: boolean } {
  const [connected, setConnected] = useState(false);
  const onEventRef = useRef(onEvent);
  onEventRef.current = onEvent;

  useEffect(() => {
    if (typeof window === "undefined") return;
    let alive = true;
    let ws: WebSocket | null = null;
    let retryTimer: number | null = null;

    const connect = () => {
      if (!alive) return;
      if (!getAccessToken()) return;
      const socket = new WebSocket(buildQuantWsUrl());
      ws = socket;

      socket.onopen = () => {
        if (!alive) {
          socket.close();
          return;
        }
        setConnected(true);
        try {
          socket.send(JSON.stringify({ type: "subscribe", channel: "quant" }));
        } catch {
          // ignore
        }
      };

      socket.onmessage = (ev) => {
        if (!alive) return;
        try {
          const msg = JSON.parse(String(ev.data)) as Record<string, unknown>;
          const t = String(msg.type ?? "");
          if (t && t !== "welcome" && t !== "heartbeat" && t !== "pong" && t !== "subscribed") {
            const data = (msg.data && typeof msg.data === "object" ? msg.data : msg) as Record<string, unknown>;
            onEventRef.current?.({ type: t, data });
          }
        } catch {
          // ignore malformed frames
        }
      };

      socket.onclose = () => {
        setConnected(false);
        ws = null;
        if (!alive) return;
        retryTimer = window.setTimeout(connect, 4000);
      };

      socket.onerror = () => {
        if (socket.readyState === WebSocket.OPEN) socket.close();
      };
    };

    const forceReconnect = () => {
      if (!alive) return;
      if (retryTimer !== null) {
        window.clearTimeout(retryTimer);
        retryTimer = null;
      }
      if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
        ws.close();
      } else {
        connect();
      }
    };

    window.addEventListener("ht:ws-force-reconnect", forceReconnect);
    window.addEventListener("ht:auth-ready", forceReconnect);
    connect();

    return () => {
      alive = false;
      window.removeEventListener("ht:ws-force-reconnect", forceReconnect);
      window.removeEventListener("ht:auth-ready", forceReconnect);
      if (retryTimer !== null) window.clearTimeout(retryTimer);
      if (ws) {
        if (ws.readyState === WebSocket.OPEN) {
          try {
            ws.send(JSON.stringify({ type: "unsubscribe", channel: "quant" }));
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
