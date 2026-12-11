import {
  createContext,
  createElement,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";

import {
  apiRequest,
  getAccessToken,
  handleWsRpcResponse,
  invalidateApiCache,
  invalidateApiCacheByEvent,
  markWsRpcConnecting,
  registerWsRpcSocket,
} from "@/framework/api-client";
import { FinancialCursors } from "@/framework/financial-cursor";
import { canonicalMarketSymbol } from "@/framework/open-market-ws";
import { soundEngine } from "@/framework/sound-engine";
import { useTerminalStore } from "@/framework/terminal-store";
import { desktopTransportCoordinator } from "@/services/desktopTransportCoordinator";
import { isTauriDesktop } from "@/services/tauriBridge";
import { useMarketQuotesStore } from "@/stores/market-quotes-store";

export type LiveWsEventType =
  | "welcome"
  | "heartbeat"
  | "pong"
  | "snapshot"
  | "ledger.updated"
  | "trade_event"
  | "bar_update"
  | "tick"
  | "orderbook"
  | "robot_state"
  | "robot_state_update"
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
  | "gex_update"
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

export function historyChanged(event: LiveWsEvent, accountId?: string | null): boolean {
  if (event.type !== "entity.changed" || (event.domain ?? event.data?.domain) !== "trade") return false;
  const payload = event.payload ?? event.data?.payload;
  if (!payload || typeof payload !== "object" || !("history_until" in payload)) return false;
  return !accountId || accountId === "ALL" || ("account_id" in payload && payload.account_id === accountId);
}

export type LiveSocketStatus = "connecting" | "live" | "reconnecting" | "offline";

type EventListener = (evt: LiveWsEvent) => void;

interface LiveSocketContextValue {
  connected: boolean;
  status: LiveSocketStatus;
  rttMs: number | null;
  lastHeartbeatAt: number | null;
  subscribe: (listener: EventListener) => () => void;
}

const COALESCIBLE_TYPES = new Set<LiveWsEventType>(["tick", "orderbook", "bar_update"]);
const MAX_LOSSLESS_QUEUE = 2000;

function extractEventKey(evt: LiveWsEvent): string {
  const d = (evt.data ?? {}) as Record<string, unknown>;
  if (evt.type === "bar_update") {
    const sym = canonicalMarketSymbol(String(d.symbol ?? d.asset_code ?? "")) || "*";
    const tf = String(d.timeframe ?? d.tf ?? "").toUpperCase() || "*";
    return `${sym}:${tf}`;
  }
  if (evt.type === "tick" || evt.type === "orderbook") {
    return canonicalMarketSymbol(String(d.symbol ?? d.asset_code ?? "")) || "*";
  }
  const explicitKey =
    d.account_id ??
    d.robot_id ??
    d.symbol ??
    d.asset_code ??
    d.entity_id ??
    d.entity ??
    d.id;
  return explicitKey != null && String(explicitKey) ? String(explicitKey) : "*";
}

/**
 * External typed event bus with QoS separation:
 * - High-frequency UI frames (`tick`, `orderbook`, `bar_update`) are coalesced per symbol / (symbol, timeframe)
 *   and flushed in batches on every animation frame (60fps, zero multi-hundred-ms artificial delay).
 * - Critical & live MT5 events (`trade_event`, `kill_switch.ack`, `account_update`, `ea_telemetry_update`,
 *   `robot_state`, `robot_state_update`, `positions_update`, `position_tick`, alerts, commands) travel through
 *   a bounded lossless ordered queue; on overflow, marks degraded and triggers full resync.
 */
class LiveEventBus {
  private wildcardListeners = new Set<EventListener>();
  private typedListeners = new Map<LiveWsEventType, Set<EventListener>>();
  private selectorListeners = new Map<string, Set<() => void>>();
  private latestByTypeAndKey = new Map<string, LiveWsEvent>();

  // Coalescible rAF queue (keyed by type::entityKey)
  private coalescedQueue = new Map<string, LiveWsEvent>();
  private rafHandle: number | null = null;
  private rafFallbackTimer: number | null = null;

  // Bounded lossless ordered FIFO queue
  private losslessQueue: LiveWsEvent[] = [];
  private drainingLossless = false;
  private degraded = false;

  subscribe(listener: EventListener): () => void {
    this.wildcardListeners.add(listener);
    return () => {
      this.wildcardListeners.delete(listener);
    };
  }

  subscribeTypes(types: readonly LiveWsEventType[], listener: EventListener): () => void {
    for (const t of types) {
      let set = this.typedListeners.get(t);
      if (!set) {
        set = new Set<EventListener>();
        this.typedListeners.set(t, set);
      }
      set.add(listener);
    }
    return () => {
      for (const t of types) {
        const set = this.typedListeners.get(t);
        if (set) {
          set.delete(listener);
          if (set.size === 0) this.typedListeners.delete(t);
        }
      }
    };
  }

  subscribeSelector(type: LiveWsEventType, key: string, onChange: () => void): () => void {
    const composite = `${type}::${key}`;
    let set = this.selectorListeners.get(composite);
    if (!set) {
      set = new Set();
      this.selectorListeners.set(composite, set);
    }
    set.add(onChange);
    return () => {
      const cur = this.selectorListeners.get(composite);
      if (cur) {
        cur.delete(onChange);
        if (cur.size === 0) this.selectorListeners.delete(composite);
      }
    };
  }

  getLatest(type: LiveWsEventType, key = "*"): LiveWsEvent | null {
    return this.latestByTypeAndKey.get(`${type}::${key}`) ?? null;
  }

  isDegraded(): boolean {
    return this.degraded;
  }

  publish(evt: LiveWsEvent): void {
    if (COALESCIBLE_TYPES.has(evt.type)) {
      const entityKey = extractEventKey(evt);
      this.coalescedQueue.set(`${evt.type}::${entityKey}`, evt);
      this.scheduleCoalescedFlush();
      return;
    }

    // Lossless critical & live MT5 events: preserve exact order, never silently drop
    if (this.losslessQueue.length >= MAX_LOSSLESS_QUEUE) {
      this.degraded = true;
      this.losslessQueue.length = 0;
      invalidateApiCache();
      if (typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent("ht:ws-resync", { detail: { ts: Date.now(), reason: "queue_overflow" } }));
      }
      return;
    }

    this.losslessQueue.push(evt);
    this.drainLossless();
  }

  private scheduleCoalescedFlush(): void {
    if (this.rafHandle !== null || this.rafFallbackTimer !== null) return;
    if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
      this.rafHandle = window.requestAnimationFrame(() => {
        this.rafHandle = null;
        this.flushCoalesced();
      });
    } else {
      this.rafFallbackTimer = window.setTimeout(() => {
        this.rafFallbackTimer = null;
        this.flushCoalesced();
      }, 16);
    }
  }

  private flushCoalesced(): void {
    if (this.coalescedQueue.size === 0) return;
    const batch = Array.from(this.coalescedQueue.values());
    this.coalescedQueue.clear();
    for (const evt of batch) {
      this.dispatchEvent(evt);
    }
  }

  private drainLossless(): void {
    if (this.drainingLossless) return;
    this.drainingLossless = true;
    try {
      while (this.losslessQueue.length > 0) {
        const evt = this.losslessQueue.shift()!;
        this.dispatchEvent(evt);
      }
      this.degraded = false;
    } finally {
      this.drainingLossless = false;
    }
  }

  private dispatchEvent(evt: LiveWsEvent): void {
    const entityKey = extractEventKey(evt);
    const exactKey = `${evt.type}::${entityKey}`;
    const wildcardKey = `${evt.type}::*`;
    this.latestByTypeAndKey.set(exactKey, evt);
    if (entityKey !== "*") {
      this.latestByTypeAndKey.set(wildcardKey, evt);
    }

    const typed = this.typedListeners.get(evt.type);
    if (typed) {
      for (const listener of typed) {
        try {
          listener(evt);
        } catch {
          // isolate subscriber errors
        }
      }
    }

    if (this.wildcardListeners.size > 0) {
      for (const listener of this.wildcardListeners) {
        try {
          listener(evt);
        } catch {
          // isolate subscriber errors
        }
      }
    }

    const exactSelectors = this.selectorListeners.get(exactKey);
    if (exactSelectors) {
      for (const notify of exactSelectors) {
        try {
          notify();
        } catch {
          // isolate selector subscriber errors
        }
      }
    }
    if (entityKey !== "*") {
      const wildcardSelectors = this.selectorListeners.get(wildcardKey);
      if (wildcardSelectors) {
        for (const notify of wildcardSelectors) {
          try {
            notify();
          } catch {
            // isolate selector subscriber errors
          }
        }
      }
    }
  }

  resetPending(): void {
    this.coalescedQueue.clear();
    if (this.rafHandle !== null && typeof window !== "undefined") {
      window.cancelAnimationFrame(this.rafHandle);
      this.rafHandle = null;
    }
    if (this.rafFallbackTimer !== null && typeof window !== "undefined") {
      window.clearTimeout(this.rafFallbackTimer);
      this.rafFallbackTimer = null;
    }
  }
}

export const liveEventBus = new LiveEventBus();

const LiveSocketContext = createContext<LiveSocketContextValue | null>(null);

export function LiveSocketProvider({ children }: { children: ReactNode }) {
  const [connected, setConnected] = useState(false);
  const [status, setStatus] = useState<LiveSocketStatus>("connecting");
  const [rttMs, setRttMs] = useState<number | null>(null);
  const [lastHeartbeatAt, setLastHeartbeatAt] = useState<number | null>(null);

  const pingSentAtRef = useRef<number | null>(null);
  const lastHeartbeatRef = useRef<number | null>(null);

  if (typeof window !== "undefined" && !connected) {
    markWsRpcConnecting();
  }

  // Stable subscribe function: created once, never changes identity across renders
  const subscribe = useCallback((listener: EventListener) => {
    return liveEventBus.subscribe(listener);
  }, []);

  useEffect(() => {
    if (typeof window === "undefined") return;

    let ws: WebSocket | null = null;
    let reconnectTimer: number | undefined;
    let pingTimer: number | undefined;
    let disposed = false;
    let attempt = 0;
    let isOwner = desktopTransportCoordinator.isTransportOwner();

    const buildWsUrl = () => {
      const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
      const token = getAccessToken();
      const qs = token ? `?token=${encodeURIComponent(token)}` : "";
      return `${proto}//${window.location.host}/api/v1/ws/live${qs}`;
    };

    const isAuthRoute = () => window.location.pathname.startsWith("/auth");

    const financialCursors = new FinancialCursors();
    const sourceEpochs = new Map<string, number>();
    let recovering = false;
    const recoverFinancialState = async () => {
      if (recovering || disposed || isAuthRoute()) return;
      recovering = true;
      try {
        const snapshot = await apiRequest<{ accounts: Record<string, unknown>[] }>(
          "/accounts/monitoring/financial-snapshot", { cache: "no-store" }
        );
        if (disposed) return;
        for (const data of snapshot.accounts) {
          processIncomingEvent({ type: "account_update", data }, true, true);
        }
      } catch {
        // The endpoint is unavailable while monitoring is disabled or transport is offline.
      } finally {
        recovering = false;
      }
    };

    let portfolioCursor = 0;
    const applyPortfolio = (p: Record<string, unknown>) => {
      const cursor = p.portfolio_cursor;
      if (typeof cursor === "number" && cursor <= portfolioCursor) return;
      const previous = useTerminalStore.getState().livePortfolio;
      const amount = (value: unknown, fallback?: number) =>
        typeof value === "number" && Number.isFinite(value) ? value : fallback;
      const balance = amount(p.total_balance_usd, previous?.total_balance_usd);
      const equity = amount(p.total_equity_usd, previous?.total_equity_usd);
      const floating = amount(p.total_floating_pnl_usd ?? p.floating_pnl_usd, previous?.total_floating_pnl_usd);
      const accounts = amount(p.accounts_count, previous?.accounts_count);
      const positions = amount(p.open_positions_count, previous?.open_positions_count);
      const robots = amount(p.active_robots_count, previous?.active_robots_count);
      if (balance === undefined || equity === undefined || floating === undefined ||
          accounts === undefined || positions === undefined || robots === undefined) return;
      if (typeof cursor === "number") portfolioCursor = cursor;
      useTerminalStore.getState().setLivePortfolio({
        observed_at_ms: amount(p.observed_at_ms),
        portfolio_cursor: typeof cursor === "number" ? cursor : undefined,
        receivedPerfMs: typeof cursor === "number" ? performance.now() : undefined,
        total_balance_usd: balance, total_equity_usd: equity, total_floating_pnl_usd: floating,
        accounts_count: accounts, open_positions_count: positions, active_robots_count: robots,
        pnl_today_usd: p.pnl_today_usd === null ? undefined : amount(p.pnl_today_usd, previous?.pnl_today_usd),
      });
    };

    const processIncomingEvent = (raw: LiveWsEvent, fromRelay: boolean, recovery = false) => {
      if (raw.type === "position_tick" && typeof raw.data?.source_epoch === "number" &&
          sourceEpochs.get(String(raw.data.account_id)) !== raw.data.source_epoch) return;
      if ((raw.type === "snapshot" || raw.type === "positions_update") && typeof raw.data?.financial_cursor === "number") return;
      const portfolio = raw.portfolio ?? raw.data?.portfolio;
      if (portfolio && typeof portfolio === "object") {
        const projection = portfolio as Record<string, unknown>;
        if (typeof projection.portfolio_cursor === "number" && projection.portfolio_cursor <= portfolioCursor) {
          raw = { ...raw, portfolio: undefined, data: { ...raw.data, portfolio: undefined } };
        } else {
          applyPortfolio(projection);
        }
      }
      if (raw.type === "account_update" && typeof raw.data?.financial_cursor === "number") {
        const id = String(raw.data.account_id);
        const cursor = raw.data.financial_cursor;
        const decision = financialCursors.accept(id, cursor);
        if (decision === "ignore") return;
        if (typeof raw.data.source_epoch === "number") sourceEpochs.set(id, raw.data.source_epoch);
        if (!recovery && decision === "gap") void recoverFinancialState();
      }
      if ((raw.type as string) === "app.frontend_updated" || (raw as { event?: string }).event === "app.frontend_updated") {
        window.dispatchEvent(new CustomEvent("ht:frontend-updated", { detail: raw }));
      }
      const evt: LiveWsEvent = {
        ...raw,
        data: raw.data ?? (raw.portfolio ? raw.portfolio : {}),
      };

      // Targeted SWR cache invalidation on live backend mutations/events
      invalidateApiCacheByEvent(evt.type, evt.data);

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
        if (!fromRelay) {
          try {
            const bc = new BroadcastChannel("ht_terminal_sync");
            bc.postMessage({ type: "entity.changed", detail });
            bc.close();
          } catch {
            // BroadcastChannel unavailable
          }
        }
      }

      // Only the owner plays sounds & native OS notifications to prevent duplicate chimes across windows
      if (!fromRelay) {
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
            notify.highImpactNews(`HIGH IMPACT · ${tickerPrefix}${sourceLabel}`, rawTitle, openNews);
          });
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

        // Lossless immediate relay to secondary desktop windows (MT5 Real-Time Zero-Degradation Rule)
        if (isTauriDesktop() && isOwner) {
          desktopTransportCoordinator.relayLiveEvent(raw as Record<string, unknown>);
        }
      }

      liveEventBus.publish(evt);
      if (evt.type === "account_update" && typeof evt.data?.financial_cursor === "number") {
        liveEventBus.publish({ ...evt, type: "snapshot" });
        liveEventBus.publish({ ...evt, type: "positions_update" });
      }
    };

    const connect = () => {
      if (disposed || !isOwner) return;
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
          void recoverFinancialState();
          const wasReconnect = attempt > 0;
          attempt = 0;
          registerWsRpcSocket(socket);
          setConnected(true);
          setStatus("live");
          desktopTransportCoordinator.relayTransportStatus({ connected: true, status: "live" });
          const openTs = Date.now();
          lastHeartbeatRef.current = openTs;
          setLastHeartbeatAt(openTs);
          if (wasReconnect) {
            invalidateApiCache();
            window.dispatchEvent(new CustomEvent("ht:ws-resync", { detail: { ts: openTs } }));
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
          if (!disposed && isOwner) {
            attempt += 1;
            setStatus("reconnecting");
            desktopTransportCoordinator.relayTransportStatus({ connected: false, status: "reconnecting" });
            const backoff = attempt === 1 ? 1000 : attempt === 2 ? 2000 : 5000;
            if (ev.code === 1008) {
              void import("@/framework/api-client")
                .then(({ authApi }) => authApi.refresh())
                .catch(() => null)
                .finally(() => {
                  if (!disposed && isOwner) {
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
            // Handle RPC responses completely separately from broadcast events
            if (handleWsRpcResponse(raw as Record<string, unknown>)) {
              return;
            }

            // Throttle lastHeartbeatAt state updates to >=20s intervals so LIVE freshness checks stay accurate without re-render churn
            if (evtTypeOf(raw) === "pong") {
              const now = Date.now();
              const prevHb = lastHeartbeatRef.current ?? 0;
              lastHeartbeatRef.current = now;
              if (now - prevHb >= 20_000) {
                setLastHeartbeatAt(now);
              }
              if (pingSentAtRef.current !== null) {
                const measured = Math.max(1, Math.round(performance.now() - pingSentAtRef.current));
                pingSentAtRef.current = null;
                setRttMs((prev) => (prev === null || Math.abs(measured - prev) >= 5 ? measured : prev));
              }
              return;
            }

            if (evtTypeOf(raw) === "welcome" || evtTypeOf(raw) === "heartbeat") {
              const now = Date.now();
              const prevHb = lastHeartbeatRef.current ?? 0;
              lastHeartbeatRef.current = now;
              if (evtTypeOf(raw) === "welcome" || now - prevHb >= 20_000) {
                setLastHeartbeatAt(now);
              }
              if (evtTypeOf(raw) === "heartbeat") {
                liveEventBus.publish({ ...raw, data: raw.data ?? {} });
              }
              return;
            }

            processIncomingEvent(raw, false);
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

    const evtTypeOf = (raw: LiveWsEvent) => raw.type;

    const registerOwnerSnapshotProvider = () => {
      desktopTransportCoordinator.registerSnapshotProvider((symbols) => {
        const lp = useTerminalStore.getState().livePortfolio;
        const allQuotes = useMarketQuotesStore.getState().quotes;
        const quotes: Record<string, { price: number; changePct: number; bid?: number; ask?: number; source?: string }> = {};
        const targetSyms = symbols && symbols.length > 0 ? symbols : Object.keys(allQuotes).slice(0, 40);
        for (const sym of targetSyms) {
          const canon = canonicalMarketSymbol(sym);
          const q = allQuotes[canon] ?? allQuotes[sym];
          if (q && q.price > 0) {
            quotes[canon] = {
              price: q.price,
              changePct: q.changePct ?? 0,
              bid: q.bid,
              ask: q.ask,
              source: q.source,
            };
          }
        }
        return {
          livePortfolio: lp,
          quotes,
          connected: ws?.readyState === WebSocket.OPEN,
        };
      });
    };

    const unsubRelayLive = desktopTransportCoordinator.onRelayedLiveEvent((raw) => {
      if (!disposed && !isOwner) {
        processIncomingEvent(raw as LiveWsEvent, true);
      }
    });

    const unsubRelayStatus = desktopTransportCoordinator.onTransportStatus((st) => {
      if (!disposed && !isOwner) {
        setConnected(st.connected);
        setStatus(st.status);
      }
    });

    const unsubOwner = desktopTransportCoordinator.onOwnerChange((nowOwner) => {
      if (disposed) return;
      const wasOwner = isOwner;
      isOwner = nowOwner;
      if (nowOwner && !wasOwner) {
        registerOwnerSnapshotProvider();
        attempt = 0;
        connect();
        invalidateApiCache();
        window.dispatchEvent(new CustomEvent("ht:ws-resync", { detail: { ts: Date.now(), reason: "owner_promoted" } }));
      } else if (!nowOwner && wasOwner) {
        desktopTransportCoordinator.registerSnapshotProvider(null);
        registerWsRpcSocket(null);
        if (ws && ws.readyState === WebSocket.OPEN) ws.close();
        ws = null;
      }
    });

    const onAuthReady = () => {
      if (isOwner) connect();
    };
    const onForceReconnect = () => {
      if (!isOwner) {
        desktopTransportCoordinator.requestSnapshot();
        void recoverFinancialState();
        return;
      }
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

    void desktopTransportCoordinator.init().then(() => {
      if (disposed) return;
      isOwner = desktopTransportCoordinator.isTransportOwner();
      if (isOwner) {
        registerOwnerSnapshotProvider();
        connect();
      } else {
        const st = desktopTransportCoordinator.getLastTransportStatus();
        setConnected(st.connected);
        setStatus(st.connected ? "live" : st.status);
        desktopTransportCoordinator.requestSnapshot();
        void recoverFinancialState();
      }
    });

    return () => {
      disposed = true;
      unsubRelayLive();
      unsubRelayStatus();
      unsubOwner();
      if (isOwner) desktopTransportCoordinator.registerSnapshotProvider(null);
      window.removeEventListener("ht:auth-ready", onAuthReady);
      window.removeEventListener("ht:ws-force-reconnect", onForceReconnect);
      registerWsRpcSocket(null);
      liveEventBus.resetPending();
      if (reconnectTimer !== undefined) window.clearTimeout(reconnectTimer);
      if (pingTimer !== undefined) window.clearInterval(pingTimer);
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.close();
      }
    };
  }, []);

  // Context strictly holds rare connection state + stable subscribe (never lastEvent)
  const value = useMemo<LiveSocketContextValue>(
    () => ({
      connected,
      status,
      rttMs,
      lastHeartbeatAt,
      subscribe,
    }),
    [connected, status, rttMs, lastHeartbeatAt, subscribe],
  );

  return createElement(LiveSocketContext.Provider, { value }, children);
}

const FALLBACK_CONTEXT: LiveSocketContextValue = {
  connected: false,
  status: "offline",
  rttMs: null,
  lastHeartbeatAt: null,
  subscribe: (listener) => liveEventBus.subscribe(listener),
};

export function useLiveSocket(): LiveSocketContextValue {
  const ctx = useContext(LiveSocketContext);
  return ctx ?? FALLBACK_CONTEXT;
}

/**
 * Filtered subscription to specific WebSocket event types via the external event bus.
 * Handler is stored in a ref so subscriptions never tear down or re-attach on component re-renders.
 */
export function useLiveEvents(
  types: LiveWsEventType | LiveWsEventType[],
  handler: (evt: LiveWsEvent) => void,
) {
  const handlerRef = useRef(handler);
  handlerRef.current = handler;

  const typeKey = Array.isArray(types) ? types.join(",") : types;

  useEffect(() => {
    const typeList = typeKey.split(",").filter(Boolean) as LiveWsEventType[];
    if (typeList.length === 0) return;
    return liveEventBus.subscribeTypes(typeList, (evt) => {
      handlerRef.current(evt);
    });
  }, [typeKey]);
}

/**
 * Fine-grained selector over the latest event for a given `(type, key)` pair.
 * Re-renders the caller ONLY when the selected value changes (Object.is equality).
 */
export function useLiveSelector<T>(
  type: LiveWsEventType,
  key: string,
  selector: (evt: LiveWsEvent | null) => T,
): T {
  const selectorRef = useRef(selector);
  selectorRef.current = selector;

  const cachedEventRef = useRef<LiveWsEvent | null | undefined>(undefined);
  const cachedValueRef = useRef<T>(undefined as T);

  const subscribe = useCallback(
    (onStoreChange: () => void) => liveEventBus.subscribeSelector(type, key || "*", onStoreChange),
    [type, key],
  );

  const getSnapshot = useCallback((): T => {
    const evt = liveEventBus.getLatest(type, key || "*");
    if (cachedEventRef.current === evt) {
      return cachedValueRef.current;
    }
    const nextVal = selectorRef.current(evt);
    cachedEventRef.current = evt;
    if (!Object.is(cachedValueRef.current, nextVal)) {
      cachedValueRef.current = nextVal;
    }
    return cachedValueRef.current;
  }, [type, key]);

  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/**
 * Backwards-compatible wrapper for any legacy consumer.
 * Uses the external event bus directly; does NOT pollute LiveSocketContext.
 */
export function useLiveTerminalSocket(onEvent?: (evt: LiveWsEvent) => void) {
  const { connected, status, rttMs } = useLiveSocket();
  const [lastEvent, setLastEvent] = useState<LiveWsEvent | null>(null);
  const onEventRef = useRef(onEvent);
  onEventRef.current = onEvent;

  useEffect(() => {
    return liveEventBus.subscribe((evt) => {
      setLastEvent(evt);
      onEventRef.current?.(evt);
    });
  }, []);

  return { connected, status, rttMs, lastEvent };
}
