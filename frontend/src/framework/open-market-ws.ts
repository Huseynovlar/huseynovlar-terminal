import { getAccessToken } from "@/framework/api-client";
import { useTerminalStore } from "@/framework/terminal-store";
import { desktopTransportCoordinator } from "@/services/desktopTransportCoordinator";
import { isTauriDesktop } from "@/services/tauriBridge";

const KNOWN_BASES = new Set([
  "XAUUSD",
  "GOLD",
  "XAU",
  "XAGUSD",
  "SILVER",
  "XAG",
  "USTEC",
  "NAS100",
  "US100",
  "NDX",
  "US500",
  "SPX",
  "US30",
  "DJI",
  "DE40",
  "UK100",
  "JP225",
  "USOIL",
  "WTI",
  "UKOIL",
  "NGAS",
  "DXY",
  "VIX",
  "EURUSD",
  "GBPUSD",
  "USDJPY",
  "USDCHF",
  "USDCAD",
  "AUDUSD",
  "NZDUSD",
  "EURGBP",
  "EURJPY",
  "GBPJPY",
  "AUDJPY",
  "EURAUD",
  "EURCHF",
  "BTCUSD",
  "BTCUSDT",
  "BTCUSDC",
  "ETHUSD",
  "ETHUSDT",
  "ETHUSDC",
  "SOLUSD",
  "SOLUSDT",
  "SOLUSDC",
  "BNBUSD",
  "BNBUSDT",
  "BNBUSDC",
  "XRPUSD",
  "XRPUSDT",
  "XRPUSDC",
  "ADAUSD",
  "ADAUSDT",
  "ADAUSDC",
  "DOGEUSD",
  "DOGEUSDT",
  "DOGEUSDC",
  "TONUSD",
  "TONUSDT",
  "TONUSDC",
  "LTCUSD",
  "LTCUSDT",
  "LTCUSDC",
  "AVAXUSD",
  "AVAXUSDT",
  "AVAXUSDC",
  "LINKUSD",
  "LINKUSDT",
  "LINKUSDC",
  "DOTUSD",
  "DOTUSDT",
  "DOTUSDC",
  "SUIUSD",
  "SUIUSDT",
  "SUIUSDC",
]);

const CANONICAL_ALIASES: Record<string, string> = {
  XAU: "XAUUSD",
  GOLD: "XAUUSD",
  XAUUSD: "XAUUSD",
  XAG: "XAGUSD",
  SILVER: "XAGUSD",
  XAGUSD: "XAGUSD",
  USTEC: "USTEC",
  NAS100: "USTEC",
  US100: "USTEC",
  NDX: "USTEC",
  NASDAQ: "USTEC",
  US500: "US500",
  SPX: "US500",
  SP500: "US500",
  US30: "US30",
  DJI: "US30",
  DJ30: "US30",
  WTI: "USOIL",
  XTIUSD: "USOIL",
  BRENT: "UKOIL",
  XBRUSD: "UKOIL",
  BTC: "BTCUSD",
  XBTUSD: "BTCUSD",
  BTCUSD: "BTCUSD",
  BTCUSDT: "BTCUSDT",
  XBTUSDT: "BTCUSDT",
  BTCUSDC: "BTCUSDC",
  XBTUSDC: "BTCUSDC",
  ETH: "ETHUSD",
  ETHUSD: "ETHUSD",
  ETHUSDT: "ETHUSDT",
  ETHUSDC: "ETHUSDC",
  SOL: "SOLUSD",
  SOLUSD: "SOLUSD",
  SOLUSDT: "SOLUSDT",
  SOLUSDC: "SOLUSDC",
  BNB: "BNBUSD",
  BNBUSD: "BNBUSD",
  BNBUSDT: "BNBUSDT",
  BNBUSDC: "BNBUSDC",
  XRP: "XRPUSD",
  XRPUSD: "XRPUSD",
  XRPUSDT: "XRPUSDT",
  XRPUSDC: "XRPUSDC",
  ADA: "ADAUSD",
  ADAUSD: "ADAUSD",
  ADAUSDT: "ADAUSDT",
  ADAUSDC: "ADAUSDC",
  DOGE: "DOGEUSD",
  DOGEUSD: "DOGEUSD",
  DOGEUSDT: "DOGEUSDT",
  DOGEUSDC: "DOGEUSDC",
  TON: "TONUSD",
  TONUSD: "TONUSD",
  TONUSDT: "TONUSDT",
  TONUSDC: "TONUSDC",
  LTC: "LTCUSD",
  LTCUSD: "LTCUSD",
  LTCUSDT: "LTCUSDT",
  LTCUSDC: "LTCUSDC",
  AVAX: "AVAXUSD",
  AVAXUSD: "AVAXUSD",
  AVAXUSDT: "AVAXUSDT",
  AVAXUSDC: "AVAXUSDC",
  LINK: "LINKUSD",
  LINKUSD: "LINKUSD",
  LINKUSDT: "LINKUSDT",
  LINKUSDC: "LINKUSDC",
  DOT: "DOTUSD",
  DOTUSD: "DOTUSD",
  DOTUSDT: "DOTUSDT",
  DOTUSDC: "DOTUSDC",
  SUI: "SUIUSD",
  SUIUSD: "SUIUSD",
  SUIUSDT: "SUIUSDT",
  SUIUSDC: "SUIUSDC",
};

export function normalizeCleanSymbol(raw: string): string {
  let trimmed = raw.trim();
  if (!trimmed) return "";
  // Strip explicit lowercase broker account suffix (e.g. XAUUSDc, USTECm, AAPLm)
  if (trimmed.length >= 5 && /[mcz]$/.test(trimmed) && /[A-Z0-9]$/.test(trimmed.slice(0, -1))) {
    trimmed = trimmed.slice(0, -1);
  }
  let up = trimmed
    .toUpperCase()
    .replace(/(\.[A-Z0-9]{1,4}|_[A-Z0-9]{1,3}|#+|=X)$/g, "")
    .replace(/[^A-Z0-9]/g, "");

  for (const suf of ["MICRO", "ZERO", "CENT", "PRO", "RAW", "ECN"]) {
    if (up.endsWith(suf) && up.length - suf.length >= 3) {
      up = up.slice(0, -suf.length);
      break;
    }
  }

  // Never strip the trailing 'C' from a USDC-quoted crypto instrument (e.g. BTCUSDC, PEPEUSDC),
  // while still normalizing FX/metal uppercase cent symbols (EURUSDC -> EURUSD, XAUUSDC -> XAUUSD).
  if (up.length >= 4 && /[CMZ]$/.test(up)) {
    const stem = up.slice(0, -1);
    const isFxMetalUsdCent =
      up.endsWith("USDC") &&
      (stem === "EURUSD" ||
        stem === "GBPUSD" ||
        stem === "AUDUSD" ||
        stem === "NZDUSD" ||
        stem === "XAUUSD" ||
        stem === "XAGUSD" ||
        stem === "XPTUSD" ||
        stem === "XPDUSD");
    if ((!up.endsWith("USDC") || isFxMetalUsdCent) && (stem.length >= 6 || KNOWN_BASES.has(stem))) {
      up = stem;
    }
  }
  return up;
}

/**
 * Maps broker/UI symbol aliases (e.g. XAUUSDc, XAUUSDm, GOLD, BTCUSDT, USTECm, NAS100) to the
 * canonical symbol broadcast by the server-side Market WS Hub over /api/v1/ws/live & /api/v1/ws/market.
 */
export function canonicalMarketSymbol(raw: string): string {
  const norm = normalizeCleanSymbol(raw);
  return CANONICAL_ALIASES[norm] ?? norm;
}

export type SharedMarketHealth = "connecting" | "live" | "reconnecting" | "stale";

export interface MarketWsFrame {
  type: "tick" | "tick_batch" | "orderbook" | "bar_update" | "liquidation" | "gap";
  symbol: string;
  source: string;
  data: Record<string, unknown>;
  seq?: number | null;
  stream_epoch?: string | null;
}

export interface MarketWsStatusSnapshot {
  health: SharedMarketHealth;
  latencyMs: number | null;
}

export interface ClientRenderPerfMetrics {
  fps: number | null;
  frameTimeP50Ms: number | null;
  frameTimeP95Ms: number | null;
  frameTimeP99Ms: number | null;
  renderLatencyP50Ms: number | null;
  renderLatencyP95Ms: number | null;
  renderLatencyP99Ms: number | null;
  droppedFrames: number;
  longTasks: number;
  samples: number;
}

function perfPercentile(samples: number[], pct: number): number | null {
  if (samples.length === 0) return null;
  const sorted = [...samples].sort((a, b) => a - b);
  const idx = Math.max(0, Math.min(sorted.length - 1, Math.ceil((pct / 100) * sorted.length) - 1));
  return Math.round(sorted[idx]! * 100) / 100;
}

export interface ReplayCursorState {
  symbol: string;
  provider: string;
  instrument_id?: string;
  stream_epoch?: string | null;
  last_seq: number;
}

type FrameSubscriber = (frame: MarketWsFrame) => void;
type StatusSubscriber = (status: MarketWsStatusSnapshot) => void;
type ResyncSubscriber = () => void;

interface RefCountedSub {
  symbol: string;
  provider?: string;
  count: number;
}

/**
 * Shared reference-counted `/api/v1/ws/market` WebSocket multiplexer (Market Data Engine V2).
 * - One underlying WebSocket connection per runtime identity.
 * - Ref-counted `(symbol, provider)` subscriptions: sends `subscribe` on 0->1,
 *   sends `unsubscribe` on 1->0, restores all active subscriptions + sends `resume` cursors on reconnect.
 * - Dual-lane dispatch:
 *   1. Analytical lane (`subscribeAnalytical` / `lane: "analytical"`): delivers ordered `tick`, expanded
 *      `tick_batch` events, `bar_update`, `orderbook`, `liquidation`, and `gap` IMMEDIATELY BEFORE
 *      visual rAF coalescing (never drops intrabar extremes, works even while tab/window is hidden).
 *   2. Visual lane (`subscribeSymbol` default): coalesces high-frequency `tick` and `orderbook` frames
 *      per `(type, symbol, source)` and flushes on every `requestAnimationFrame` (60fps).
 * - `bar_update`, `liquidation`, and `gap` are ALWAYS dispatched immediately and losslessly.
 */
export class MarketWsMultiplexer {
  private ws: WebSocket | null = null;
  private reconnectTimer: number | null = null;
  private idleCloseTimer: number | null = null;
  private pingTimer: number | null = null;
  private staleTimer: number | null = null;
  private pingSentAt: number | null = null;
  private lastFrameAt = 0;
  private attempt = 0;
  private health: SharedMarketHealth = "connecting";
  private latencyMs: number | null = null;
  private boundWindowListeners = false;

  // Ref-counted server subscriptions: key = `${symbol}::${provider || ""}`
  private refCounts = new Map<string, RefCountedSub>();
  // Ref-counted ACTIVE priority subscriptions (chart/asset views; never includes entire Watchlist)
  private activeRefCounts = new Map<string, RefCountedSub>();
  private activeLeaseTimer: number | null = null;
  // Active explicit provider hint per symbol (e.g. "mt5_exness") so reconnects & generic list subs never clobber it
  private symbolProviderHints = new Map<string, string>();
  // Visual (rAF-coalesced) symbol-indexed frame listeners: symbol -> Set<FrameSubscriber>
  private symbolListeners = new Map<string, Set<FrameSubscriber>>();
  // Analytical (ordered, pre-coalesce) symbol-indexed frame listeners: symbol -> Set<FrameSubscriber>
  private analyticalListeners = new Map<string, Set<FrameSubscriber>>();
  private statusListeners = new Set<StatusSubscriber>();
  private resyncListeners = new Set<ResyncSubscriber>();

  // Per-(symbol, provider) replay cursors for ordered resume after reconnect
  private replayCursors = new Map<string, ReplayCursorState>();
  // In-flight replay streams buffering live frames until Replay -> Live seam completes
  private resumingStreams = new Map<string, { buffered: MarketWsFrame[]; pages: number }>();

  // rAF coalesced batch buffer for visual tick / orderbook
  private pendingCoalesced = new Map<string, MarketWsFrame>();
  private pendingEnqueuedPerfMs = new Map<string, number>();
  private rafId: number | null = null;
  private rafFallbackTimer: number | null = null;
  private desktopBound = false;
  private remoteOwnerUnsubs = new Map<string, () => void>();

  // Client render performance telemetry (FPS, frame time, dropped frames, long tasks, render latency)
  private lastRafTs = 0;
  private frameIntervalsMs: number[] = [];
  private renderLatenciesMs: number[] = [];
  private droppedFramesCount = 0;
  private longTasksCount = 0;
  private longTaskObserverBound = false;

  private buildUrl(): string {
    const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
    const token = getAccessToken();
    const qs = token ? `?token=${encodeURIComponent(token)}` : "";
    return `${proto}//${window.location.host}/api/v1/ws/market${qs}`;
  }

  private subKey(symbol: string, provider?: string): string {
    return `${symbol}::${(provider ?? "").trim().toLowerCase()}`;
  }

  private ensureDesktopTransportBound() {
    if (this.desktopBound || typeof window === "undefined" || !isTauriDesktop()) return;
    this.desktopBound = true;
    void desktopTransportCoordinator.init();

    const bindOwnerRemoteSubs = () => {
      desktopTransportCoordinator.registerRemoteMarketSubHandler((sym, subscribe) => {
        if (!desktopTransportCoordinator.isTransportOwner()) return;
        const canon = canonicalMarketSymbol(sym);
        if (!canon) return;
        if (subscribe) {
          if (!this.remoteOwnerUnsubs.has(canon)) {
            const unsub = this.subscribeSymbol(
              canon,
              () => {
                // Owner relays all incoming market frames via relayMarketFrame / relayAnalyticalFrame
              },
              { priority: "active" },
            );
            this.remoteOwnerUnsubs.set(canon, unsub);
          }
        } else {
          const existing = this.remoteOwnerUnsubs.get(canon);
          if (existing) {
            existing();
            this.remoteOwnerUnsubs.delete(canon);
          }
        }
      });
    };

    if (desktopTransportCoordinator.isTransportOwner()) {
      bindOwnerRemoteSubs();
    }

    desktopTransportCoordinator.onRelayedAnalyticalFrames((frames) => {
      if (desktopTransportCoordinator.isTransportOwner()) return;
      this.lastFrameAt = Date.now();
      if (this.health !== "live") {
        this.health = "live";
        this.emitStatus();
      }
      for (const frame of frames) {
        const canon = canonicalMarketSymbol(frame.symbol);
        if (!canon) continue;
        const typedFrame: MarketWsFrame = {
          type: frame.type,
          symbol: canon,
          source: frame.source,
          data: frame.data,
          seq: frame.seq ?? null,
          stream_epoch: frame.stream_epoch ?? null,
        };
        this.recordReplayCursor(typedFrame);
        this.dispatchAnalyticalFrame(typedFrame);
        if (typedFrame.type === "bar_update" || typedFrame.type === "gap") {
          this.dispatchVisualFrame(typedFrame);
        }
      }
    });

    desktopTransportCoordinator.onRelayedMarketFrame((frame) => {
      if (desktopTransportCoordinator.isTransportOwner()) return;
      this.lastFrameAt = Date.now();
      if (this.health !== "live") {
        this.health = "live";
        this.emitStatus();
      }
      const typedFrame: MarketWsFrame = {
        type: frame.type,
        symbol: canonicalMarketSymbol(frame.symbol),
        source: frame.source,
        data: frame.data,
        seq: frame.seq ?? null,
        stream_epoch: frame.stream_epoch ?? null,
      };
      if (!typedFrame.symbol) return;
      if (typedFrame.type === "liquidation" || typedFrame.type === "bar_update" || typedFrame.type === "gap") {
        this.dispatchVisualFrame(typedFrame);
        return;
      }
      this.pendingCoalesced.set(`${typedFrame.type}::${typedFrame.symbol}::${typedFrame.source}`, typedFrame);
      this.scheduleFlush();
    });

    desktopTransportCoordinator.onOwnerChange((nowOwner) => {
      if (nowOwner) {
        bindOwnerRemoteSubs();
        if (this.refCounts.size > 0) {
          this.attempt = 0;
          this.ensureConnected();
          for (const cb of this.resyncListeners) {
            try {
              cb();
            } catch {
              // isolate
            }
          }
        }
      } else {
        desktopTransportCoordinator.registerRemoteMarketSubHandler(null);
        for (const unsub of this.remoteOwnerUnsubs.values()) unsub();
        this.remoteOwnerUnsubs.clear();
        if (this.ws) {
          const sock = this.ws;
          this.ws = null;
          sock.close();
        }
        // Re-forward active local subscriptions to the new owner
        for (const sub of this.refCounts.values()) {
          desktopTransportCoordinator.requestMarketSymbol(sub.symbol, true);
        }
      }
    });

    desktopTransportCoordinator.onVisibilityChange((visible) => {
      if (visible && this.pendingCoalesced.size > 0) {
        this.scheduleFlush();
      }
    });
  }

  private emitStatus() {
    const snap: MarketWsStatusSnapshot = { health: this.health, latencyMs: this.latencyMs };
    for (const cb of this.statusListeners) {
      try {
        cb(snap);
      } catch {
        // isolate subscriber errors
      }
    }
  }

  private updateTelemetry() {
    try {
      const uniqueSyms = new Set<string>();
      for (const entry of this.refCounts.values()) {
        uniqueSyms.add(entry.symbol);
      }
      useTerminalStore.getState().setWsTelemetry({
        marketSubscribed: uniqueSyms.size > 0,
        marketActiveCount: this.health === "live" ? uniqueSyms.size : 0,
      });
    } catch {
      // ignore outside store lifecycle
    }
  }

  private sendJson(payload: Record<string, unknown>) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      try {
        this.ws.send(JSON.stringify(payload));
      } catch {
        // ignore transient send errors
      }
    }
  }

  private ensureWindowListeners() {
    if (this.boundWindowListeners || typeof window === "undefined") return;
    this.boundWindowListeners = true;
    const onReconnectRequest = () => {
      if (this.refCounts.size === 0) return;
      if (isTauriDesktop() && !desktopTransportCoordinator.isTransportOwner()) {
        for (const sub of this.refCounts.values()) {
          desktopTransportCoordinator.requestMarketSymbol(sub.symbol, true);
        }
        return;
      }
      this.attempt = 0;
      if (this.reconnectTimer !== null) {
        window.clearTimeout(this.reconnectTimer);
        this.reconnectTimer = null;
      }
      if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
        this.ws.close();
      } else {
        this.ensureConnected();
      }
    };
    window.addEventListener("ht:auth-ready", onReconnectRequest);
    window.addEventListener("ht:ws-force-reconnect", onReconnectRequest);
  }

  private ensureConnected() {
    if (typeof window === "undefined") return;
    this.ensureWindowListeners();
    this.ensureDesktopTransportBound();

    // Secondary desktop windows never open their own /ws/market connection
    if (isTauriDesktop() && !desktopTransportCoordinator.isTransportOwner()) {
      if (this.health !== "live") {
        this.health = "live";
        this.emitStatus();
      }
      return;
    }

    if (this.idleCloseTimer !== null) {
      window.clearTimeout(this.idleCloseTimer);
      this.idleCloseTimer = null;
    }
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
      return;
    }
    this.health = this.attempt === 0 ? "connecting" : "reconnecting";
    this.emitStatus();

    try {
      const socket = new WebSocket(this.buildUrl());
      this.ws = socket;

      socket.onopen = () => {
        if (this.ws !== socket) {
          socket.close();
          return;
        }
        const wasReconnect = this.attempt > 0;
        this.attempt = 0;
        this.lastFrameAt = Date.now();
        this.health = "live";
        this.emitStatus();
        this.updateTelemetry();

        // Restore all active ref-counted subscriptions (deduplicated per symbol with active provider hint)
        const restoredSymbols = new Map<string, string | undefined>();
        for (const sub of this.refCounts.values()) {
          const hint = this.symbolProviderHints.get(sub.symbol) ?? sub.provider;
          if (!restoredSymbols.has(sub.symbol) || hint) {
            restoredSymbols.set(sub.symbol, hint);
          }
        }
        for (const [sym, prov] of restoredSymbols.entries()) {
          const hasAnalytical = (this.analyticalListeners.get(sym)?.size ?? 0) > 0;
          this.sendJson({
            type: "subscribe",
            channel: "market",
            symbol: sym,
            ...(prov ? { provider: prov } : {}),
            ...(hasAnalytical ? { lane: "analytical" } : {}),
          });
        }
        this.syncActiveSubscriptionsToServer();
        this.ensureActiveLeaseTimer();

        if (wasReconnect) {
          // Request ordered replay from server for any tracked (symbol, provider) cursors
          let requestedAnyResume = false;
          for (const cursor of this.replayCursors.values()) {
            if (restoredSymbols.has(cursor.symbol) && cursor.last_seq > 0) {
              const prov = (cursor.provider || "mt5_exness").trim().toLowerCase();
              const streamKey = `${cursor.symbol}::${prov}`;
              this.resumingStreams.set(streamKey, { buffered: [], pages: 0 });
              requestedAnyResume = true;
              this.sendJson({
                type: "resume",
                provider: prov,
                symbol: cursor.symbol,
                instrument_id: cursor.instrument_id || cursor.symbol,
                after_seq: cursor.last_seq,
                ...(cursor.stream_epoch ? { stream_epoch: cursor.stream_epoch } : {}),
              });
            }
          }
          if (!requestedAnyResume) {
            this.triggerResyncListeners();
          }
        }

        this.pingSentAt = performance.now();
        this.sendJson({ type: "ping", client_ts: Date.now() });

        if (this.pingTimer !== null) window.clearInterval(this.pingTimer);
        this.pingTimer = window.setInterval(() => {
          if (socket.readyState === WebSocket.OPEN) {
            this.pingSentAt = performance.now();
            this.sendJson({ type: "ping", client_ts: Date.now() });
          }
        }, 12_000);

        if (this.staleTimer === null) {
          this.staleTimer = window.setInterval(() => {
            if (this.health === "live" && Date.now() - this.lastFrameAt > 15_000) {
              this.health = "stale";
              this.emitStatus();
            }
          }, 5_000);
        }
      };

      socket.onmessage = (msg) => {
        if (this.ws !== socket) return;
        try {
          const raw = JSON.parse(String(msg.data)) as Record<string, unknown>;
          this.ingestRawMessage(raw);
        } catch {
          // ignore malformed frames
        }
      };

      socket.onclose = () => {
        if (this.ws === socket) {
          this.ws = null;
        }
        if (this.pingTimer !== null) {
          window.clearInterval(this.pingTimer);
          this.pingTimer = null;
        }
        if (this.refCounts.size > 0 && (!isTauriDesktop() || desktopTransportCoordinator.isTransportOwner())) {
          this.attempt += 1;
          this.health = "reconnecting";
          this.emitStatus();
          this.updateTelemetry();
          const backoff = Math.min(12_000, 1200 * Math.min(this.attempt, 6));
          this.reconnectTimer = window.setTimeout(() => {
            this.reconnectTimer = null;
            if (this.refCounts.size > 0) this.ensureConnected();
          }, backoff);
        } else {
          this.health = "connecting";
          this.updateTelemetry();
        }
      };

      socket.onerror = () => {
        if (socket.readyState === WebSocket.OPEN) {
          socket.close();
        }
      };
    } catch {
      this.attempt += 1;
      this.health = "reconnecting";
      this.emitStatus();
      this.reconnectTimer = window.setTimeout(() => {
        this.reconnectTimer = null;
        if (this.refCounts.size > 0) this.ensureConnected();
      }, 2500);
    }
  }

  /**
   * Routes a parsed WebSocket JSON message through the dual-lane pipeline:
   * 1. Analytical listeners receive ordered events (`tick`, expanded `tick_batch`, `bar_update`,
   *    `orderbook`, `liquidation`, `gap`, `resume_response` events) IMMEDIATELY BEFORE visual rAF coalescing.
   * 2. Visual listeners receive 60fps rAF-coalesced `tick`/`orderbook` snapshots and immediate
   *    `bar_update`/`liquidation`/`gap` frames.
   */
  ingestRawMessage(raw: Record<string, unknown>): void {
    const type = String(raw.type || "");
    this.lastFrameAt = Date.now();

    if (type === "pong") {
      if (this.pingSentAt !== null) {
        const measured = Math.max(1, Math.round(performance.now() - this.pingSentAt));
        this.pingSentAt = null;
        if (this.latencyMs === null || Math.abs(measured - this.latencyMs) >= 5) {
          this.latencyMs = measured;
          this.emitStatus();
        }
      }
      if (this.health !== "live") {
        this.health = "live";
        this.emitStatus();
      }
      return;
    }

    if (type === "welcome" || type === "heartbeat" || type === "subscribed" || type === "unsubscribed") {
      if (this.health !== "live") {
        this.health = "live";
        this.emitStatus();
      }
      return;
    }

    if (type === "resume_response") {
      const events = Array.isArray(raw.events) ? (raw.events as Array<Record<string, unknown>>) : [];
      const defaultProv = String(raw.provider_id || raw.provider || "").trim().toLowerCase();
      const rawInstId = String(raw.instrument_id || "");
      const instTail = rawInstId.includes(":") ? rawInstId.split(":").pop() || "" : rawInstId;
      const defaultSym = canonicalMarketSymbol(String(raw.symbol || instTail || ""));
      const streamKey = defaultSym ? `${defaultSym}::${defaultProv}` : "";
      const isExpired = Boolean(raw.expired) || raw.error_code === "REPLAY_EXPIRED";
      const hasMore = Boolean(raw.has_more);
      const hasGap = Boolean(raw.has_gap);

      if (isExpired) {
        if (streamKey) {
          this.resumingStreams.delete(streamKey);
          this.replayCursors.delete(streamKey);
        }
        if (defaultSym) {
          this.deliverValidatedFrame({
            type: "gap",
            symbol: defaultSym,
            source: defaultProv || "mt5_exness",
            data: {
              symbol: defaultSym,
              instrument_id: rawInstId || undefined,
              reason: "REPLAY_EXPIRED",
              recoverable: false,
              oldest_seq: raw.oldest_seq ?? null,
              highest_seq: raw.highest_seq ?? null,
            },
            seq: null,
            stream_epoch: typeof raw.stream_epoch === "string" ? raw.stream_epoch : null,
          });
        }
        this.triggerResyncListeners();
        return;
      }

      let lastPageSeq: number | null = null;
      let lastPageEpoch: string | null = typeof raw.stream_epoch === "string" ? raw.stream_epoch : null;

      for (const ev of events) {
        const inner =
          ev.payload && typeof ev.payload === "object" ? (ev.payload as Record<string, unknown>) : ev;
        const evType = String(ev.event_type || ev.type || inner.type || "tick");
        if (evType === "tick" || evType === "bar_update" || evType === "orderbook" || evType === "gap") {
          const evSeqRaw = ev.seq ?? inner.seq;
          const evSeq = typeof evSeqRaw === "number" && Number.isFinite(evSeqRaw) ? evSeqRaw : null;
          if (evSeq !== null) {
            lastPageSeq = lastPageSeq === null ? evSeq : Math.max(lastPageSeq, evSeq);
          }
          const evEpoch =
            typeof ev.stream_epoch === "string"
              ? ev.stream_epoch
              : typeof inner.stream_epoch === "string"
                ? inner.stream_epoch
                : lastPageEpoch;
          if (evEpoch) lastPageEpoch = evEpoch;

          const evSym = canonicalMarketSymbol(
            String(inner.symbol || inner.asset_code || ev.symbol || defaultSym),
          );
          if (!evSym) continue;
          const evSrc = String(inner.source || inner.provider_id || ev.provider_id || defaultProv);
          this.deliverValidatedFrame({
            type: evType,
            symbol: evSym,
            source: evSrc,
            data: {
              ...inner,
              symbol: evSym,
              source: evSrc,
              ...(rawInstId && !inner.instrument_id ? { instrument_id: rawInstId } : {}),
              ...(evSeq !== null && inner.seq === undefined ? { seq: evSeq } : {}),
              ...(evEpoch && !inner.stream_epoch ? { stream_epoch: evEpoch } : {}),
              is_replay: true,
            },
            seq: evSeq,
            stream_epoch: evEpoch,
          });
        }
      }

      if (hasGap && defaultSym) {
        this.deliverValidatedFrame({
          type: "gap",
          symbol: defaultSym,
          source: defaultProv || "mt5_exness",
          data: {
            symbol: defaultSym,
            instrument_id: rawInstId || undefined,
            reason: "REPLAY_INTERNAL_GAP",
            recoverable: false,
            gap_ranges: Array.isArray(raw.gap_ranges) ? raw.gap_ranges : [],
          },
          seq: null,
          stream_epoch: lastPageEpoch,
        });
      }

      const resumeState = streamKey ? this.resumingStreams.get(streamKey) : undefined;
      if (hasMore && lastPageSeq !== null && defaultSym && (!resumeState || resumeState.pages < 20)) {
        if (resumeState) {
          resumeState.pages += 1;
        }
        this.sendJson({
          type: "resume",
          provider: defaultProv || "mt5_exness",
          symbol: defaultSym,
          instrument_id: rawInstId || defaultSym,
          after_seq: lastPageSeq,
          ...(lastPageEpoch ? { stream_epoch: lastPageEpoch } : {}),
        });
        return;
      }

      // Replay finished: flush buffered live frames strictly after the last replayed seq (seamless handoff)
      if (streamKey && resumeState) {
        this.resumingStreams.delete(streamKey);
        for (const bufferedFrame of resumeState.buffered) {
          this.deliverValidatedFrame(bufferedFrame);
        }
      }
      return;
    }

    if (type === "tick_batch") {
      const batchSym = canonicalMarketSymbol(
        String(raw.symbol || raw.broker_symbol || raw.instrument_id || ""),
      );
      const batchSrc = String(raw.provider_id || raw.source || "");
      const batchEpoch = typeof raw.stream_epoch === "string" ? raw.stream_epoch : null;
      const events = Array.isArray(raw.events) ? (raw.events as Array<Record<string, unknown>>) : [];
      for (const ev of events) {
        const evSym = canonicalMarketSymbol(String(ev.symbol || batchSym));
        if (!evSym) continue;
        const mergedData: Record<string, unknown> = {
          ...ev,
          symbol: evSym,
          source: String(ev.source || batchSrc),
          ...(batchEpoch && !ev.stream_epoch ? { stream_epoch: batchEpoch } : {}),
          ...(raw.instrument_id && !ev.instrument_id ? { instrument_id: raw.instrument_id } : {}),
        };
        const seqVal = typeof mergedData.seq === "number" && Number.isFinite(mergedData.seq) ? mergedData.seq : null;
        const frame: MarketWsFrame = {
          type: "tick",
          symbol: evSym,
          source: String(mergedData.source || batchSrc),
          data: mergedData,
          seq: seqVal,
          stream_epoch: batchEpoch,
        };
        this.routeValidatedFrame(frame);
      }
      return;
    }

    if (
      type !== "tick" &&
      type !== "orderbook" &&
      type !== "bar_update" &&
      type !== "liquidation" &&
      type !== "gap"
    ) {
      return;
    }

    const d = (raw.data && typeof raw.data === "object" ? raw.data : raw) as Record<string, unknown>;
    const sym = canonicalMarketSymbol(String(d.symbol || d.asset_code || raw.symbol || raw.broker_symbol || ""));
    if (!sym) return;

    const src = String(d.source || d.provider_id || raw.source || raw.provider_id || "");
    const seqRaw = d.seq ?? raw.seq ?? d.through_seq;
    const seq = typeof seqRaw === "number" && Number.isFinite(seqRaw) ? seqRaw : null;
    const epochRaw = d.stream_epoch ?? raw.stream_epoch;
    const streamEpoch = typeof epochRaw === "string" && epochRaw.length > 0 ? epochRaw : null;

    const frame: MarketWsFrame = {
      type,
      symbol: sym,
      source: src,
      data: d,
      seq,
      stream_epoch: streamEpoch,
    };

    this.routeValidatedFrame(frame);
  }

  private triggerResyncListeners(): void {
    for (const cb of this.resyncListeners) {
      try {
        cb();
      } catch {
        // isolate
      }
    }
  }

  private routeValidatedFrame(frame: MarketWsFrame): void {
    const prov = (frame.source || "").trim().toLowerCase();
    const streamKey = `${frame.symbol}::${prov}`;
    const resumeState = this.resumingStreams.get(streamKey);
    if (resumeState && !frame.data.is_replay && frame.type !== "gap") {
      // Buffer live frames while Replay pages are in-flight so Replay -> Live has zero out-of-order/loss
      if (resumeState.buffered.length < 2048) {
        resumeState.buffered.push(frame);
      }
      return;
    }
    this.deliverValidatedFrame(frame);
  }

  private deliverValidatedFrame(frame: MarketWsFrame): void {
    if (this.health !== "live") {
      this.health = "live";
      this.emitStatus();
    }

    // Deduplicate sequenced tick frames already delivered in the same stream_epoch
    if (frame.type === "tick" && frame.seq !== null && frame.seq !== undefined && Number.isFinite(frame.seq)) {
      const prov = (frame.source || "").trim().toLowerCase();
      const prev = this.replayCursors.get(`${frame.symbol}::${prov}`);
      if (
        prev &&
        frame.stream_epoch &&
        prev.stream_epoch === frame.stream_epoch &&
        frame.seq <= prev.last_seq
      ) {
        return;
      }
    }

    // 1. Track monotonic replay cursor per (symbol, source)
    this.recordReplayCursor(frame);

    // 2. ANALYTICAL LANE FIRST: dispatch ordered events BEFORE visual rAF coalescing (even while hidden!)
    this.dispatchAnalyticalFrame(frame);

    // 3. Relay to secondary desktop windows when transport owner
    if (isTauriDesktop() && desktopTransportCoordinator.isTransportOwner()) {
      if (frame.type === "bar_update" || frame.type === "gap" || frame.type === "tick") {
        desktopTransportCoordinator.relayAnalyticalFrame(frame);
      }
      desktopTransportCoordinator.relayMarketFrame(frame);
    }

    // 4. Lossless immediate visual dispatch for bar_update, liquidation, gap
    if (frame.type === "liquidation" || frame.type === "bar_update" || frame.type === "gap") {
      this.dispatchVisualFrame(frame);
      return;
    }

    // 5. Visual lane coalescing: keep latest per (type, symbol, source), flush on rAF (60fps)
    const coalKey = `${frame.type}::${frame.symbol}::${frame.source}`;
    this.pendingCoalesced.set(coalKey, frame);
    if (!this.pendingEnqueuedPerfMs.has(coalKey)) {
      this.pendingEnqueuedPerfMs.set(coalKey, typeof performance !== "undefined" ? performance.now() : Date.now());
    }
    this.scheduleFlush();
  }

  private recordReplayCursor(frame: MarketWsFrame): void {
    const seq = frame.seq;
    if (seq === null || seq === undefined || !Number.isFinite(seq)) return;
    const prov = (frame.source || "").trim().toLowerCase();
    const key = `${frame.symbol}::${prov}`;
    const prev = this.replayCursors.get(key);
    const instId = typeof frame.data.instrument_id === "string" ? frame.data.instrument_id : undefined;
    if (!prev || prev.stream_epoch !== frame.stream_epoch || seq > prev.last_seq) {
      this.replayCursors.set(key, {
        symbol: frame.symbol,
        provider: prov,
        instrument_id: instId ?? prev?.instrument_id,
        stream_epoch: frame.stream_epoch ?? prev?.stream_epoch ?? null,
        last_seq: seq,
      });
    }
  }

  getReplayCursor(rawSymbol: string, provider?: string): ReplayCursorState | undefined {
    const sym = canonicalMarketSymbol(rawSymbol);
    if (!sym) return undefined;
    const prov = (provider || "").trim().toLowerCase();
    return this.replayCursors.get(`${sym}::${prov}`);
  }

  resetReplayCursor(rawSymbol: string, provider?: string): void {
    const sym = canonicalMarketSymbol(rawSymbol);
    if (!sym) return;
    const prov = (provider || "").trim().toLowerCase();
    for (const key of Array.from(this.replayCursors.keys())) {
      if (prov ? key === `${sym}::${prov}` : key.startsWith(`${sym}::`)) {
        this.replayCursors.delete(key);
        this.resumingStreams.delete(key);
      }
    }
    // Also clear any pending visual coalesced frames for this symbol so stale provider frames never flush
    for (const key of Array.from(this.pendingCoalesced.keys())) {
      if (key.includes(`::${sym}::`)) {
        this.pendingCoalesced.delete(key);
      }
    }
    desktopTransportCoordinator.resetSecondaryCursor(sym, provider);
  }

  private ensureLongTaskObserver() {
    if (this.longTaskObserverBound || typeof window === "undefined") return;
    this.longTaskObserverBound = true;
    try {
      const w = window as unknown as Record<string, unknown>;
      w.__htRenderPerf = () => this.getRenderPerfMetrics();
      if (typeof PerformanceObserver !== "undefined") {
        const obs = new PerformanceObserver((list) => {
          this.longTasksCount += list.getEntries().length;
        });
        obs.observe({ entryTypes: ["longtask"] });
      }
    } catch {
      // PerformanceObserver longtask not supported in all engines (e.g. unit tests)
    }
  }

  getRenderPerfMetrics(): ClientRenderPerfMetrics {
    const p50Frame = perfPercentile(this.frameIntervalsMs, 50);
    const fps = p50Frame !== null && p50Frame > 0 ? Math.round((1000 / p50Frame) * 10) / 10 : null;
    return {
      fps,
      frameTimeP50Ms: p50Frame,
      frameTimeP95Ms: perfPercentile(this.frameIntervalsMs, 95),
      frameTimeP99Ms: perfPercentile(this.frameIntervalsMs, 99),
      renderLatencyP50Ms: perfPercentile(this.renderLatenciesMs, 50),
      renderLatencyP95Ms: perfPercentile(this.renderLatenciesMs, 95),
      renderLatencyP99Ms: perfPercentile(this.renderLatenciesMs, 99),
      droppedFrames: this.droppedFramesCount,
      longTasks: this.longTasksCount,
      samples: this.renderLatenciesMs.length,
    };
  }

  private scheduleFlush() {
    this.ensureLongTaskObserver();
    if (this.rafId !== null || this.rafFallbackTimer !== null) return;
    // Pause visual animation loops while hidden; latest values stay in pendingCoalesced until shown
    // (Analytical listeners already received every event synchronously in routeValidatedFrame!)
    if (isTauriDesktop() && !desktopTransportCoordinator.isWindowVisible()) return;
    if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
      this.rafId = window.requestAnimationFrame((rafTs) => {
        this.rafId = null;
        if (this.lastRafTs > 0 && rafTs > this.lastRafTs) {
          const dt = rafTs - this.lastRafTs;
          if (dt < 500) {
            this.frameIntervalsMs.push(dt);
            if (this.frameIntervalsMs.length > 240) this.frameIntervalsMs.shift();
            if (dt > 34) this.droppedFramesCount += 1;
          }
        }
        this.lastRafTs = rafTs;
        this.flushPending();
      });
    } else if (typeof window !== "undefined") {
      this.rafFallbackTimer = window.setTimeout(() => {
        this.rafFallbackTimer = null;
        this.flushPending();
      }, 16);
    }
  }

  private flushPending() {
    if (this.pendingCoalesced.size === 0) return;
    const flushStart = typeof performance !== "undefined" ? performance.now() : Date.now();
    const batch = Array.from(this.pendingCoalesced.entries());
    this.pendingCoalesced.clear();
    for (const [k, frame] of batch) {
      this.dispatchVisualFrame(frame);
      const enq = this.pendingEnqueuedPerfMs.get(k);
      if (enq !== undefined) {
        const doneTs = typeof performance !== "undefined" ? performance.now() : Date.now();
        const lat = Math.max(0, doneTs - enq);
        this.renderLatenciesMs.push(lat);
        if (this.renderLatenciesMs.length > 240) this.renderLatenciesMs.shift();
        this.pendingEnqueuedPerfMs.delete(k);
      }
    }
    const flushDur = (typeof performance !== "undefined" ? performance.now() : Date.now()) - flushStart;
    if (flushDur >= 0 && batch.length > 0 && this.renderLatenciesMs.length === 0) {
      this.renderLatenciesMs.push(flushDur);
    }
  }

  private dispatchAnalyticalFrame(frame: MarketWsFrame) {
    const listeners = this.analyticalListeners.get(frame.symbol);
    if (!listeners || listeners.size === 0) return;
    for (const cb of listeners) {
      try {
        cb(frame);
      } catch {
        // isolate subscriber errors
      }
    }
  }

  private dispatchVisualFrame(frame: MarketWsFrame) {
    const listeners = this.symbolListeners.get(frame.symbol);
    if (!listeners || listeners.size === 0) return;
    for (const cb of listeners) {
      try {
        cb(frame);
      } catch {
        // isolate subscriber errors
      }
    }
  }

  private maybeScheduleIdleClose() {
    if (this.refCounts.size > 0 || typeof window === "undefined") return;
    if (this.idleCloseTimer !== null) return;
    // Brief grace period so fast route switches reuse the existing connection
    this.idleCloseTimer = window.setTimeout(() => {
      this.idleCloseTimer = null;
      if (this.refCounts.size === 0) {
        if (this.reconnectTimer !== null) {
          window.clearTimeout(this.reconnectTimer);
          this.reconnectTimer = null;
        }
        if (this.pingTimer !== null) {
          window.clearInterval(this.pingTimer);
          this.pingTimer = null;
        }
        if (this.staleTimer !== null) {
          window.clearInterval(this.staleTimer);
          this.staleTimer = null;
        }
        if (this.ws) {
          const sock = this.ws;
          this.ws = null;
          sock.close();
        }
        this.updateTelemetry();
      }
    }, 2500);
  }

  /**
   * Subscribes to the ordered, pre-coalesce analytical lane for a symbol.
   * Receives every `tick`, expanded `tick_batch` event, `bar_update`, `orderbook`, `liquidation`,
   * and `gap` in arrival order BEFORE rAF coalescing (and even while hidden).
   */
  private syncActiveSubscriptionsToServer(): void {
    if (isTauriDesktop() && !desktopTransportCoordinator.isTransportOwner()) return;
    const dedup = new Map<string, { symbol: string; instrument_id: string; provider_id?: string }>();
    for (const sub of this.activeRefCounts.values()) {
      if (sub.count <= 0) continue;
      const hint = this.symbolProviderHints.get(sub.symbol) ?? sub.provider;
      dedup.set(sub.symbol, {
        symbol: sub.symbol,
        instrument_id: sub.symbol,
        ...(hint ? { provider_id: hint } : {}),
      });
    }
    this.sendJson({
      type: "active_subscriptions_sync",
      subscriptions: Array.from(dedup.values()),
      ttl_sec: 90,
    });
  }

  private ensureActiveLeaseTimer(): void {
    if (typeof window === "undefined" || this.activeLeaseTimer !== null) return;
    this.activeLeaseTimer = window.setInterval(() => {
      if (this.activeRefCounts.size === 0) {
        if (this.activeLeaseTimer !== null) {
          window.clearInterval(this.activeLeaseTimer);
          this.activeLeaseTimer = null;
        }
        return;
      }
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        this.syncActiveSubscriptionsToServer();
      }
    }, 45_000);
  }

  subscribeAnalytical(
    rawSymbol: string,
    listener: FrameSubscriber,
    options?: { provider?: string; onResync?: ResyncSubscriber; priority?: "active" | "background" },
  ): () => void {
    return this.subscribeSymbol(rawSymbol, listener, { ...options, lane: "analytical" });
  }

  subscribeSymbol(
    rawSymbol: string,
    listener: FrameSubscriber,
    options?: {
      provider?: string;
      onResync?: ResyncSubscriber;
      lane?: "visual" | "analytical";
      priority?: "active" | "background";
    },
  ): () => void {
    const sym = canonicalMarketSymbol(rawSymbol);
    if (!sym) return () => {};

    this.ensureDesktopTransportBound();

    const lane = options?.lane ?? "visual";
    const isActivePriority = options?.priority === "active";
    const provider = options?.provider?.trim() || undefined;
    if (provider) {
      this.symbolProviderHints.set(sym, provider);
    }
    const key = this.subKey(sym, provider);

    const targetMap = lane === "analytical" ? this.analyticalListeners : this.symbolListeners;
    let set = targetMap.get(sym);
    if (!set) {
      set = new Set();
      targetMap.set(sym, set);
    }
    set.add(listener);

    if (options?.onResync) {
      this.resyncListeners.add(options.onResync);
    }

    const isSecondaryDesktop = isTauriDesktop() && !desktopTransportCoordinator.isTransportOwner();
    const existing = this.refCounts.get(key);
    const effectiveProvider = provider ?? this.symbolProviderHints.get(sym);
    if (existing) {
      existing.count += 1;
      if ((provider || lane === "analytical") && !isSecondaryDesktop) {
        this.sendJson({
          type: "subscribe",
          channel: "market",
          symbol: sym,
          ...(effectiveProvider ? { provider: effectiveProvider } : {}),
          ...(lane === "analytical" ? { lane: "analytical" } : {}),
        });
      }
    } else {
      this.refCounts.set(key, { symbol: sym, provider: effectiveProvider, count: 1 });
      if (isSecondaryDesktop) {
        desktopTransportCoordinator.requestMarketSymbol(sym, true);
      } else {
        this.sendJson({
          type: "subscribe",
          channel: "market",
          symbol: sym,
          ...(effectiveProvider ? { provider: effectiveProvider } : {}),
          ...(lane === "analytical" ? { lane: "analytical" } : {}),
        });
      }
    }

    // Explicit ref-counted ACTIVE priority promotion (independent of DOM, never promotes entire Watchlist)
    if (isActivePriority) {
      const existingActive = this.activeRefCounts.get(key);
      if (existingActive) {
        existingActive.count += 1;
      } else {
        this.activeRefCounts.set(key, { symbol: sym, provider: effectiveProvider, count: 1 });
        if (!isSecondaryDesktop) {
          this.sendJson({
            type: "subscribe_active",
            symbol: sym,
            instrument_id: sym,
            ...(effectiveProvider ? { provider_id: effectiveProvider } : {}),
            ttl_sec: 90,
          });
          this.ensureActiveLeaseTimer();
        }
      }
    }

    this.ensureConnected();
    this.updateTelemetry();

    let released = false;
    return () => {
      if (released) return;
      released = true;

      const curSet = targetMap.get(sym);
      if (curSet) {
        curSet.delete(listener);
        if (curSet.size === 0) targetMap.delete(sym);
      }

      if (options?.onResync) {
        this.resyncListeners.delete(options.onResync);
      }

      if (isActivePriority) {
        const activeSub = this.activeRefCounts.get(key);
        if (activeSub) {
          activeSub.count -= 1;
          if (activeSub.count <= 0) {
            this.activeRefCounts.delete(key);
            let stillActiveForSymbol = false;
            for (const other of this.activeRefCounts.values()) {
              if (other.symbol === sym && other.count > 0) {
                stillActiveForSymbol = true;
                break;
              }
            }
            if (!stillActiveForSymbol && !(isTauriDesktop() && !desktopTransportCoordinator.isTransportOwner())) {
              this.sendJson({
                type: "unsubscribe_active",
                symbol: sym,
                instrument_id: sym,
                ...(effectiveProvider ? { provider_id: effectiveProvider } : {}),
              });
            }
          }
        }
      }

      const sub = this.refCounts.get(key);
      if (sub) {
        sub.count -= 1;
        if (sub.count <= 0) {
          this.refCounts.delete(key);
          // Only send server-side unsubscribe when NO other provider entry still holds this symbol
          let stillHeldForSymbol = false;
          for (const other of this.refCounts.values()) {
            if (other.symbol === sym && other.count > 0) {
              stillHeldForSymbol = true;
              break;
            }
          }
          if (!stillHeldForSymbol) {
            this.symbolProviderHints.delete(sym);
            this.resetReplayCursor(sym);
            if (isTauriDesktop() && !desktopTransportCoordinator.isTransportOwner()) {
              desktopTransportCoordinator.requestMarketSymbol(sym, false);
            } else {
              this.sendJson({
                type: "unsubscribe",
                channel: "market",
                symbol: sym,
              });
            }
          }
        }
      }

      this.updateTelemetry();
      this.maybeScheduleIdleClose();
    };
  }

  updateProviderHint(rawSymbol: string, provider?: string): void {
    const sym = canonicalMarketSymbol(rawSymbol);
    if (!sym) return;
    const normProv = provider?.trim() || undefined;
    const prevHint = this.symbolProviderHints.get(sym);
    const nextHint = normProv && normProv.toLowerCase() !== "auto" ? normProv : undefined;

    if (prevHint !== nextHint) {
      // Clear replay cursor & pending coalesced frames when provider changes (prevents cross-source mixing)
      this.resetReplayCursor(sym);
    }

    if (nextHint) {
      this.symbolProviderHints.set(sym, nextHint);
    } else {
      this.symbolProviderHints.delete(sym);
    }
    // Update stored provider on matching refCounts so reconnects restore the latest provider
    for (const sub of this.refCounts.values()) {
      if (sub.symbol === sym) {
        sub.provider = normProv;
      }
    }
    if (isTauriDesktop() && !desktopTransportCoordinator.isTransportOwner()) return;
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.sendJson({
        type: "subscribe",
        channel: "market",
        symbol: sym,
        provider: normProv ?? "auto",
      });
    }
  }

  subscribeStatus(listener: StatusSubscriber): () => void {
    this.statusListeners.add(listener);
    try {
      listener({ health: this.health, latencyMs: this.latencyMs });
    } catch {
      // ignore
    }
    return () => {
      this.statusListeners.delete(listener);
    };
  }
}

export const marketWsHub = new MarketWsMultiplexer();
