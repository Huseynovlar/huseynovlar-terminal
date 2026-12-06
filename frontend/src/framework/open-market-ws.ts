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
  "ETHUSD",
  "SOLUSD",
  "BNBUSD",
  "XRPUSD",
  "ADAUSD",
  "DOGEUSD",
  "TONUSD",
  "LTCUSD",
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
  BTCUSDT: "BTCUSD",
  BTCUSD: "BTCUSD",
  ETH: "ETHUSD",
  ETHUSDT: "ETHUSD",
  ETHUSD: "ETHUSD",
  SOL: "SOLUSD",
  SOLUSDT: "SOLUSD",
  SOLUSD: "SOLUSD",
  BNB: "BNBUSD",
  BNBUSDT: "BNBUSD",
  BNBUSD: "BNBUSD",
  XRP: "XRPUSD",
  XRPUSDT: "XRPUSD",
  XRPUSD: "XRPUSD",
  ADA: "ADAUSD",
  ADAUSDT: "ADAUSD",
  ADAUSD: "ADAUSD",
  DOGE: "DOGEUSD",
  DOGEUSDT: "DOGEUSD",
  DOGEUSD: "DOGEUSD",
  TON: "TONUSD",
  TONUSDT: "TONUSD",
  TONUSD: "TONUSD",
  LTC: "LTCUSD",
  LTCUSDT: "LTCUSD",
  LTCUSD: "LTCUSD",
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

  if (up.length >= 4 && /[CMZ]$/.test(up)) {
    const stem = up.slice(0, -1);
    if (stem.length >= 6 || KNOWN_BASES.has(stem)) {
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
  type: "tick" | "orderbook" | "liquidation";
  symbol: string;
  source: string;
  data: Record<string, unknown>;
}

export interface MarketWsStatusSnapshot {
  health: SharedMarketHealth;
  latencyMs: number | null;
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
 * Shared reference-counted `/api/v1/ws/market` WebSocket multiplexer.
 * - One underlying WebSocket connection per runtime identity.
 * - Ref-counted `(symbol, provider)` subscriptions: sends `subscribe` on 0->1,
 *   sends `unsubscribe` on 1->0, restores all active subscriptions + triggers resync on reconnect.
 * - Coalesces high-frequency `tick` and `orderbook` frames per `(type, symbol, source)`
 *   and flushes in batches on every `requestAnimationFrame` (60fps, zero artificial delay).
 * - Dispatches `liquidation` frames losslessly and immediately.
 */
class MarketWsMultiplexer {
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
  // Active explicit provider hint per symbol (e.g. "mt5_exness") so reconnects & generic list subs never clobber it
  private symbolProviderHints = new Map<string, string>();
  // Symbol-indexed frame listeners: symbol -> Set<FrameSubscriber>
  private symbolListeners = new Map<string, Set<FrameSubscriber>>();
  private statusListeners = new Set<StatusSubscriber>();
  private resyncListeners = new Set<ResyncSubscriber>();

  // rAF coalesced batch buffer for tick / orderbook
  private pendingCoalesced = new Map<string, MarketWsFrame>();
  private rafId: number | null = null;
  private rafFallbackTimer: number | null = null;
  private desktopBound = false;
  private remoteOwnerUnsubs = new Map<string, () => void>();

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
            const unsub = this.subscribeSymbol(canon, () => {
              // Owner relays all incoming market frames via relayMarketFrame
            });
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
      };
      if (!typedFrame.symbol) return;
      if (typedFrame.type === "liquidation") {
        this.dispatchFrame(typedFrame);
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
          this.sendJson({
            type: "subscribe",
            channel: "market",
            symbol: sym,
            ...(prov ? { provider: prov } : {}),
          });
        }

        if (wasReconnect) {
          for (const cb of this.resyncListeners) {
            try {
              cb();
            } catch {
              // isolate
            }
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

          if (type !== "tick" && type !== "orderbook" && type !== "liquidation") return;

          const d = (raw.data && typeof raw.data === "object" ? raw.data : raw) as Record<string, unknown>;
          const sym = canonicalMarketSymbol(String(d.symbol || d.asset_code || ""));
          if (!sym) return;

          const src = String(d.source || "");
          const frame: MarketWsFrame = {
            type,
            symbol: sym,
            source: src,
            data: d,
          };

          if (this.health !== "live") {
            this.health = "live";
            this.emitStatus();
          }

          // Relay to secondary desktop windows (batched at 60fps on rAF; liquidation immediate)
          if (isTauriDesktop() && desktopTransportCoordinator.isTransportOwner()) {
            desktopTransportCoordinator.relayMarketFrame(frame);
          }

          if (type === "liquidation") {
            // Lossless immediate dispatch
            this.dispatchFrame(frame);
            return;
          }

          // Coalescible high-frequency UI frame: keep latest per (type, symbol, source), flush on rAF (60fps)
          this.pendingCoalesced.set(`${type}::${sym}::${src}`, frame);
          this.scheduleFlush();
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

  private scheduleFlush() {
    if (this.rafId !== null || this.rafFallbackTimer !== null) return;
    // Pause visual animation loops while hidden; latest values stay in pendingCoalesced until shown
    if (isTauriDesktop() && !desktopTransportCoordinator.isWindowVisible()) return;
    if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
      this.rafId = window.requestAnimationFrame(() => {
        this.rafId = null;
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
    const batch = Array.from(this.pendingCoalesced.values());
    this.pendingCoalesced.clear();
    for (const frame of batch) {
      this.dispatchFrame(frame);
    }
  }

  private dispatchFrame(frame: MarketWsFrame) {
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

  subscribeSymbol(
    rawSymbol: string,
    listener: FrameSubscriber,
    options?: { provider?: string; onResync?: ResyncSubscriber },
  ): () => void {
    const sym = canonicalMarketSymbol(rawSymbol);
    if (!sym) return () => {};

    this.ensureDesktopTransportBound();

    const provider = options?.provider?.trim() || undefined;
    if (provider) {
      this.symbolProviderHints.set(sym, provider);
    }
    const key = this.subKey(sym, provider);

    let set = this.symbolListeners.get(sym);
    if (!set) {
      set = new Set();
      this.symbolListeners.set(sym, set);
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
      if (provider && !isSecondaryDesktop) {
        this.sendJson({
          type: "subscribe",
          channel: "market",
          symbol: sym,
          provider,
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
        });
      }
    }

    this.ensureConnected();
    this.updateTelemetry();

    let released = false;
    return () => {
      if (released) return;
      released = true;

      const curSet = this.symbolListeners.get(sym);
      if (curSet) {
        curSet.delete(listener);
        if (curSet.size === 0) this.symbolListeners.delete(sym);
      }

      if (options?.onResync) {
        this.resyncListeners.delete(options.onResync);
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
    if (normProv && normProv.toLowerCase() !== "auto") {
      this.symbolProviderHints.set(sym, normProv);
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
