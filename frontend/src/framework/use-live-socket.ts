import { createContext, createElement, type ReactNode, useContext, useEffect, useMemo, useRef, useState } from "react";

import { getAccessToken, handleWsRpcResponse, markWsRpcConnecting, registerWsRpcSocket } from "@/framework/api-client";
import { soundEngine } from "@/framework/sound-engine";
import { useTerminalStore } from "@/framework/terminal-store";

export type LiveWsEventType =
  | "welcome"
  | "heartbeat"
  | "pong"
  | "snapshot"
  | "trade_event"
  | "bar_update"
  | "tick"
  | "orderbook"
  | "robot_state"
  | "robot_telemetry"
  | "ea_telemetry_update"
  | "account_update"
  | "positions_update"
  | "position_tick"
  | "treasury_update"
  | "breaking_news"
  | "calendar_alert"
  | "container_event"
  | "containers.stats"
  | "drop.status"
  | "macro_quotes"
  | "mt5_zones.update"
  | "entity.changed"
  | "kill_switch.ack"
  | "alert";

export interface LiveWsEvent {
  type: LiveWsEventType;
  ts?: string;
  server_time_msc?: number;
  domain?: string;
  action?: string;
  payload?: Record<string, unknown>;
  version?: number;
  portfolio?: Record<string, unknown>;
  data?: Record<string, unknown>;
  [key: string]: unknown;
}

export type LiveSocketStatus = "connecting" | "live" | "reconnecting" | "offline";

type EventListener = (evt: LiveWsEvent) => void;

interface LiveSocketContextValue {
  connected: boolean;
  status: LiveSocketStatus;
  rttMs: number | null;
  lastEvent: LiveWsEvent | null;
  lastHeartbeatAt: number | null;
  subscribe: (listener: EventListener) => () => void;
}

const LiveSocketContext = createContext<LiveSocketContextValue | null>(null);

export function LiveSocketProvider({ children }: { children: ReactNode }) {
  const [connected, setConnected] = useState(false);
  const [status, setStatus] = useState<LiveSocketStatus>("connecting");
  const [rttMs, setRttMs] = useState<number | null>(null);
  const [lastEvent, setLastEvent] = useState<LiveWsEvent | null>(null);
  const [lastHeartbeatAt, setLastHeartbeatAt] = useState<number | null>(null);

  const listenersRef = useRef<Set<EventListener>>(new Set());
  const pingSentAtRef = useRef<number | null>(null);

  if (typeof window !== "undefined" && !connected) {
    markWsRpcConnecting();
  }

  useEffect(() => {
    if (typeof window === "undefined") return;

    let ws: WebSocket | null = null;
    let reconnectTimer: number | undefined;
    let pingTimer: number | undefined;
    let disposed = false;
    let attempt = 0;

    const buildWsUrl = () => {
      const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
      const token = getAccessToken();
      const qs = token ? `?token=${encodeURIComponent(token)}` : "";
      return `${proto}//${window.location.host}/api/v1/ws/live${qs}`;
    };

    const isAuthRoute = () => window.location.pathname.startsWith("/auth");

    const connect = () => {
      if (disposed) return;
      if (isAuthRoute() && !getAccessToken()) {
        setStatus("offline");
        return;
      }
      if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
        return;
      }
      markWsRpcConnecting();
      setStatus(attempt === 0 ? "connecting" : "reconnecting");
      try {
        const socket = new WebSocket(buildWsUrl());
        ws = socket;

        socket.onopen = () => {
          if (disposed) {
            socket.close();
            return;
          }
          const wasReconnect = attempt > 0;
          attempt = 0;
          registerWsRpcSocket(socket);
          setConnected(true);
          setStatus("live");
          if (wasReconnect) {
            window.dispatchEvent(new CustomEvent("ht:ws-resync", { detail: { ts: Date.now() } }));
          }
          pingSentAtRef.current = performance.now();
          try {
            socket.send(JSON.stringify({ type: "ping", client_ts: Date.now() }));
          } catch {
            // ignore
          }
          pingTimer = window.setInterval(() => {
            if (socket.readyState === WebSocket.OPEN) {
              pingSentAtRef.current = performance.now();
              try {
                socket.send(JSON.stringify({ type: "ping", client_ts: Date.now() }));
              } catch {
                // ignore
              }
            }
          }, 15000);
        };

        socket.onclose = (ev) => {
          registerWsRpcSocket(null);
          setConnected(false);
          if (pingTimer !== undefined) window.clearInterval(pingTimer);
          if (!disposed) {
            attempt += 1;
            setStatus("reconnecting");
            const backoff = attempt === 1 ? 1000 : attempt === 2 ? 2000 : 5000;
            if (ev.code === 1008) {
              void import("@/framework/api-client")
                .then(({ authApi }) => authApi.refresh())
                .catch(() => null)
                .finally(() => {
                  if (!disposed) {
                    reconnectTimer = window.setTimeout(connect, Math.min(backoff, 2000));
                  }
                });
              return;
            }
            reconnectTimer = window.setTimeout(connect, backoff);
          } else {
            setStatus("offline");
          }
        };

        socket.onerror = () => {
          void import("@/lib/error-logger").then(({ logTerminalError }) => {
            logTerminalError({
              category: "WebSocket",
              message: "Live WebSocket (/ws/account) connection error",
              context: `readyState=${socket.readyState}`,
            });
          });
          if (socket.readyState === WebSocket.OPEN) {
            socket.close();
          }
        };

        socket.onmessage = (msg) => {
          try {
            const raw = JSON.parse(msg.data) as LiveWsEvent;
            if (handleWsRpcResponse(raw as Record<string, unknown>)) {
              return;
            }
            if ((raw.type as string) === "app.frontend_updated" || (raw as { event?: string }).event === "app.frontend_updated") {
              window.dispatchEvent(new CustomEvent("ht:frontend-updated", { detail: raw }));
            }
            const evt: LiveWsEvent = {
              ...raw,
              data: raw.data ?? (raw.portfolio ? raw.portfolio : {}),
            };

            if (evt.type === "pong") {
              if (pingSentAtRef.current !== null) {
                setRttMs(Math.max(1, Math.round(performance.now() - pingSentAtRef.current)));
                pingSentAtRef.current = null;
              }
              setLastHeartbeatAt(Date.now());
              return;
            }

            if (evt.type === "welcome" || evt.type === "heartbeat") {
              setLastHeartbeatAt(Date.now());
            }

            if (evt.type === "entity.changed") {
              const detail = {
                domain: evt.domain ?? evt.data?.domain,
                action: evt.action ?? evt.data?.action,
                payload: evt.payload ?? evt.data?.payload ?? evt.data,
                version: evt.version ?? evt.data?.version,
              };
              window.dispatchEvent(new CustomEvent("ht:entity-changed", { detail }));
              if (detail.domain === "profile" && detail.payload && typeof detail.payload === "object") {
                window.dispatchEvent(new CustomEvent("ht:profile-updated", { detail: detail.payload }));
              }
              try {
                const bc = new BroadcastChannel("ht_terminal_sync");
                bc.postMessage({ type: "entity.changed", detail });
                bc.close();
              } catch {
                // BroadcastChannel unavailable
              }
            }

            const portfolio = raw.portfolio ?? (evt.data?.portfolio as Record<string, unknown> | undefined);
            if (portfolio && typeof portfolio === "object") {
              const p = portfolio;
              const previous = useTerminalStore.getState().livePortfolio;
              const liveNumber = (key: string, fallback: number) => {
                const value = p[key];
                return value == null || !Number.isFinite(Number(value)) ? fallback : Number(value);
              };
              const floatingRaw = p.total_floating_pnl_usd ?? p.floating_pnl_usd;
              const floatingVal =
                floatingRaw == null || !Number.isFinite(Number(floatingRaw))
                  ? (previous?.total_floating_pnl_usd ?? 0)
                  : Number(floatingRaw);
              useTerminalStore.getState().setLivePortfolio({
                total_balance_usd: liveNumber("total_balance_usd", previous?.total_balance_usd ?? 0),
                total_equity_usd: liveNumber("total_equity_usd", previous?.total_equity_usd ?? 0),
                total_floating_pnl_usd: floatingVal,
                pnl_today_usd:
                  p.pnl_today_usd == null
                    ? previous?.pnl_today_usd
                    : liveNumber("pnl_today_usd", previous?.pnl_today_usd ?? 0),
                accounts_count: liveNumber("accounts_count", previous?.accounts_count ?? 0),
                open_positions_count: liveNumber("open_positions_count", previous?.open_positions_count ?? 0),
                active_robots_count: liveNumber("active_robots_count", previous?.active_robots_count ?? 0),
              });
            }

            setLastEvent(evt);

            const soundEnabled = useTerminalStore.getState().soundEnabled;
            if (evt.type === "trade_event") {
              const payload = evt.data ?? {};
              const pnl = Number(payload.net_profit_usd ?? 0);
              const entryType = Number(payload.entry_type ?? 0);
              if (entryType === 0) {
                soundEngine.tradeOpen(soundEnabled);
              } else if (pnl >= 100) {
                soundEngine.bigProfit(soundEnabled);
              } else if (pnl > 0) {
                soundEngine.tradeProfit(soundEnabled);
              }
            } else if (evt.type === "breaking_news") {
              soundEngine.breakingNews(soundEnabled);
              const payload = evt.data ?? {};
              const newsId = String(payload.id ?? "");
              const rawTitle = String(payload.title ?? "Важная новость (HIGH IMPACT)");
              const tickers = Array.isArray(payload.affected_assets)
                ? (payload.affected_assets as unknown[]).map(String).slice(0, 3)
                : [];
              const tickerPrefix = tickers.length > 0 ? `[${tickers.join(", ")}] ` : "";
              const sourceLabel = String(payload.source ?? "Лента новостей");
              const openNews = () => {
                const targetUrl = newsId ? `/news?selected=${encodeURIComponent(newsId)}` : "/news";
                window.dispatchEvent(new CustomEvent("ht:open-news-toast", { detail: { id: newsId, url: targetUrl } }));
                window.history.pushState({}, "", targetUrl);
                window.dispatchEvent(new PopStateEvent("popstate"));
              };
              void import("@/components/ui/toast").then(({ notify }) => {
                notify.highImpactNews(
                  `HIGH IMPACT · ${tickerPrefix}${sourceLabel}`,
                  rawTitle,
                  openNews,
                );
              });
              // Native desktop notification (Tauri / Browser) if permission granted & enabled in Settings
              const nativeEnabled =
                typeof window === "undefined" || window.localStorage.getItem("ht_native_notifications_v1") !== "0";
              if (nativeEnabled && typeof Notification !== "undefined" && Notification.permission === "granted") {
                try {
                  const n = new Notification(`HIGH IMPACT · ${tickerPrefix}${sourceLabel}`, {
                    body: rawTitle,
                  });
                  n.onclick = () => {
                    window.focus();
                    openNews();
                  };
                } catch {
                  // ignore native notification error
                }
              }
            } else if (evt.type === "alert" || evt.type === "calendar_alert") {
              soundEngine.alertWarn(soundEnabled);
            }

            for (const listener of listenersRef.current) {
              try {
                listener(evt);
              } catch {
                // isolate subscriber errors
              }
            }
          } catch {
            // ignore malformed frame
          }
        };
      } catch {
        attempt += 1;
        setStatus("reconnecting");
        reconnectTimer = window.setTimeout(connect, 3000);
      }
    };

    const onAuthReady = () => {
      connect();
    };
    const onForceReconnect = () => {
      attempt = 0;
      if (reconnectTimer !== undefined) window.clearTimeout(reconnectTimer);
      if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
        ws.close();
      } else {
        connect();
      }
    };
    window.addEventListener("ht:auth-ready", onAuthReady);
    window.addEventListener("ht:ws-force-reconnect", onForceReconnect);
    connect();

    return () => {
      disposed = true;
      window.removeEventListener("ht:auth-ready", onAuthReady);
      window.removeEventListener("ht:ws-force-reconnect", onForceReconnect);
      registerWsRpcSocket(null);
      if (reconnectTimer !== undefined) window.clearTimeout(reconnectTimer);
      if (pingTimer !== undefined) window.clearInterval(pingTimer);
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.close();
      }
    };
  }, []);

  const value = useMemo<LiveSocketContextValue>(
    () => ({
      connected,
      status,
      rttMs,
      lastEvent,
      lastHeartbeatAt,
      subscribe: (listener: EventListener) => {
        listenersRef.current.add(listener);
        return () => {
          listenersRef.current.delete(listener);
        };
      },
    }),
    [connected, status, rttMs, lastEvent, lastHeartbeatAt],
  );

  return createElement(LiveSocketContext.Provider, { value }, children);
}

export function useLiveSocket() {
  const ctx = useContext(LiveSocketContext);
  if (!ctx) {
    return {
      connected: false,
      status: "offline" as LiveSocketStatus,
      rttMs: null as number | null,
      lastEvent: null as LiveWsEvent | null,
      lastHeartbeatAt: null as number | null,
      subscribe: () => () => {},
    };
  }
  return ctx;
}

export function useLiveEvents(
  types: LiveWsEventType | LiveWsEventType[],
  handler: (evt: LiveWsEvent) => void,
) {
  const { subscribe } = useLiveSocket();
  const handlerRef = useRef(handler);
  handlerRef.current = handler;

  const typeKey = Array.isArray(types) ? types.join(",") : types;

  useEffect(() => {
    const allowed = new Set(typeKey.split(","));
    return subscribe((evt) => {
      if (allowed.has(evt.type)) {
        handlerRef.current(evt);
      }
    });
  }, [subscribe, typeKey]);
}

/**
 * Backwards-compatible hook used by existing M5 pages.
 */
export function useLiveTerminalSocket(onEvent?: (evt: LiveWsEvent) => void) {
  const { connected, status, rttMs, lastEvent, subscribe } = useLiveSocket();
  const onEventRef = useRef(onEvent);
  onEventRef.current = onEvent;

  useEffect(() => {
    if (!onEventRef.current) return;
    return subscribe((evt) => {
      onEventRef.current?.(evt);
    });
  }, [subscribe]);

  return { connected, status, rttMs, lastEvent };
}
