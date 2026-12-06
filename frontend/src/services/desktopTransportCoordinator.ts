import {
  getDesktopTransportOwner,
  getDesktopWindowLabel,
  isTauriDesktop,
  listenTauriEvent,
  relaySharedWsEvent,
  relayTransportControl,
} from "@/services/tauriBridge";

export interface RelayedMarketFrame {
  type: "tick" | "orderbook" | "liquidation";
  symbol: string;
  source: string;
  data: Record<string, unknown>;
}

export interface RelayedTransportStatus {
  connected: boolean;
  status: "connecting" | "live" | "reconnecting" | "offline";
  marketHealth?: "connecting" | "live" | "reconnecting" | "stale";
}

export interface RelayedSnapshotPayload {
  livePortfolio?: {
    total_balance_usd: number;
    total_equity_usd: number;
    total_floating_pnl_usd: number;
    pnl_today_usd?: number;
    accounts_count: number;
    open_positions_count: number;
    active_robots_count: number;
  } | null;
  quotes?: Record<
    string,
    {
      price: number;
      changePct: number;
      bid?: number;
      ask?: number;
      source?: string;
    }
  >;
  connected?: boolean;
}

type LiveRelayListener = (evt: Record<string, unknown>) => void;
type MarketRelayListener = (frame: RelayedMarketFrame) => void;
type SnapshotRelayListener = (snap: RelayedSnapshotPayload) => void;
type OwnerChangeListener = (isOwner: boolean, ownerLabel: string) => void;
type StatusRelayListener = (status: RelayedTransportStatus) => void;
type VisibilityListener = (visible: boolean) => void;
type RemoteMarketSubHandler = (symbol: string, subscribe: boolean) => void;
type SnapshotProvider = (symbols?: string[]) => RelayedSnapshotPayload;

/**
 * Centralized Desktop Multi-Window Transport Coordinator (OPT-3 Section 1):
 * - In Web Browser mode: `isTransportOwner()` is unconditionally `true` (zero overhead).
 * - In Tauri Desktop mode:
 *   - ONLY the active owner window (`main`, or a promoted `monitor-*` on owner close) holds live WebSockets.
 *   - Critical & live MT5 events (`trade_event`, `account_update`, `ea_telemetry_update`, `positions_update`,
 *     `position_tick`, `robot_state*`, `entity.changed`, `kill_switch.ack`, etc.) are relayed IMMEDIATELY
 *     and LOSSLESSLY (MT5 Real-Time Zero-Degradation Rule).
 *   - High-frequency market frames (`tick`, `orderbook`) are batched per animation frame (60fps) into a single
 *     compact `market_batch` IPC frame to secondary windows (`monitor-*`, `pip`, `popover`).
 *   - Secondary windows never open duplicate `/ws/live` or `/ws/market` sockets; they forward symbol interests
 *     to the owner via `desktop:transport-control` and hydrate instantaneously from owner snapshots.
 */
class DesktopTransportCoordinator {
  private initialized = false;
  private initPromise: Promise<void> | null = null;
  private windowLabel = "main";
  private ownerLabel = "main";
  private ownerLocked = false;
  private ownerAuthenticated = false;
  private windowVisible = true;

  private liveListeners = new Set<LiveRelayListener>();
  private marketListeners = new Set<MarketRelayListener>();
  private snapshotListeners = new Set<SnapshotRelayListener>();
  private ownerListeners = new Set<OwnerChangeListener>();
  private statusListeners = new Set<StatusRelayListener>();
  private visibilityListeners = new Set<VisibilityListener>();

  // Owner-side hooks for remote market subscriptions & snapshot replies
  private remoteMarketSubHandler: RemoteMarketSubHandler | null = null;
  private snapshotProvider: SnapshotProvider | null = null;
  private remoteWindowSymbols = new Map<string, Set<string>>();
  private remoteSymbolRefCount = new Map<string, number>();

  // Owner-side rAF market batch buffer
  private pendingMarketBatch = new Map<string, RelayedMarketFrame>();
  private marketBatchRaf: number | null = null;
  private marketBatchTimer: number | null = null;

  // Secondary-side latest known transport status
  private lastStatus: RelayedTransportStatus = {
    connected: false,
    status: "connecting",
    marketHealth: "connecting",
  };

  init(): Promise<void> {
    if (this.initialized) return Promise.resolve();
    if (this.initPromise) return this.initPromise;

    if (!isTauriDesktop()) {
      this.initialized = true;
      this.windowLabel = "main";
      this.ownerLabel = "main";
      return Promise.resolve();
    }

    this.initPromise = (async () => {
      const [label, owner] = await Promise.all([
        getDesktopWindowLabel().catch(() => "main"),
        getDesktopTransportOwner().catch(() => "main"),
      ]);
      this.windowLabel = label || "main";
      this.ownerLabel = owner || "main";
      this.initialized = true;

      // Track document visibility to pause visual animations in hidden windows & resync on show
      if (typeof document !== "undefined") {
        this.windowVisible = document.visibilityState !== "hidden";
        document.addEventListener("visibilitychange", () => {
          const vis = document.visibilityState !== "hidden";
          this.handleVisibilityChange(vis);
        });
      }

      await listenTauriEvent<{ owner?: string }>("desktop:transport-owner-changed", (evt) => {
        const nextOwner = evt?.owner || "main";
        if (nextOwner === this.ownerLabel) return;
        this.ownerLabel = nextOwner;
        const nowOwner = this.isTransportOwner();
        for (const cb of this.ownerListeners) {
          try {
            cb(nowOwner, nextOwner);
          } catch {
            // isolate
          }
        }
      });

      await listenTauriEvent<{ locked?: boolean; authenticated?: boolean }>(
        "desktop:lock-state-changed",
        (evt) => {
          if (!evt) return;
          if (typeof evt.locked === "boolean") this.ownerLocked = evt.locked;
          if (typeof evt.authenticated === "boolean") this.ownerAuthenticated = evt.authenticated;
        },
      );

      await listenTauriEvent<{ label?: string; visible?: boolean }>(
        "desktop:window-visibility-changed",
        (evt) => {
          if (!evt || evt.label !== this.windowLabel) return;
          this.handleVisibilityChange(Boolean(evt.visible));
        },
      );

      // Shared WS frame receiver (for secondary windows: monitor-*, pip, popover)
      await listenTauriEvent<{ channel?: string; payload?: unknown }>(
        "desktop:shared-ws-frame",
        (evt) => {
          if (this.isTransportOwner() || !evt?.channel) return;
          const { channel, payload } = evt;

          if (channel === "live" || channel === "account") {
            if (payload && typeof payload === "object") {
              for (const cb of this.liveListeners) {
                try {
                  cb(payload as Record<string, unknown>);
                } catch {
                  // isolate
                }
              }
            }
            return;
          }

          if (channel === "market_batch") {
            const frames = (payload as { frames?: RelayedMarketFrame[] })?.frames;
            if (Array.isArray(frames)) {
              for (const frame of frames) {
                this.dispatchRelayedMarketFrame(frame);
              }
            }
            return;
          }

          if (channel === "market") {
            if (payload && typeof payload === "object") {
              this.dispatchRelayedMarketFrame(payload as RelayedMarketFrame);
            }
            return;
          }

          if (channel === "snapshot") {
            if (payload && typeof payload === "object") {
              for (const cb of this.snapshotListeners) {
                try {
                  cb(payload as RelayedSnapshotPayload);
                } catch {
                  // isolate
                }
              }
            }
            return;
          }

          if (channel === "transport_status") {
            if (payload && typeof payload === "object") {
              this.lastStatus = { ...this.lastStatus, ...(payload as RelayedTransportStatus) };
              for (const cb of this.statusListeners) {
                try {
                  cb(this.lastStatus);
                } catch {
                  // isolate
                }
              }
            }
          }
        },
      );

      // Control plane receiver (handled by owner window)
      await listenTauriEvent<{
        action?: string;
        symbol?: string;
        symbols?: string[];
        window?: string;
      }>("desktop:transport-control", (evt) => {
        if (!this.isTransportOwner() || !evt?.action) return;
        const winId = evt.window || "secondary";

        if (evt.action === "subscribe_market" && evt.symbol) {
          this.trackRemoteMarketSub(winId, evt.symbol.toUpperCase(), true);
        } else if (evt.action === "unsubscribe_market" && evt.symbol) {
          this.trackRemoteMarketSub(winId, evt.symbol.toUpperCase(), false);
        } else if (evt.action === "request_snapshot") {
          if (this.canRelaySensitiveData() && this.snapshotProvider) {
            const snap = this.snapshotProvider(evt.symbols);
            void relaySharedWsEvent("snapshot", snap);
          }
        }
      });

      // Notify initial owner resolution to any early subscribers
      const isOwner = this.isTransportOwner();
      for (const cb of this.ownerListeners) {
        try {
          cb(isOwner, this.ownerLabel);
        } catch {
          // isolate
        }
      }
    })();

    return this.initPromise;
  }

  private handleVisibilityChange(visible: boolean) {
    if (this.windowVisible === visible) return;
    this.windowVisible = visible;
    for (const cb of this.visibilityListeners) {
      try {
        cb(visible);
      } catch {
        // isolate
      }
    }
    if (visible && !this.isTransportOwner()) {
      this.requestSnapshot();
    }
  }

  private dispatchRelayedMarketFrame(frame: RelayedMarketFrame) {
    if (!frame?.symbol) return;
    for (const cb of this.marketListeners) {
      try {
        cb(frame);
      } catch {
        // isolate
      }
    }
  }

  private trackRemoteMarketSub(winId: string, symbol: string, subscribe: boolean) {
    let winSet = this.remoteWindowSymbols.get(winId);
    if (subscribe) {
      if (!winSet) {
        winSet = new Set();
        this.remoteWindowSymbols.set(winId, winSet);
      }
      if (winSet.has(symbol)) return;
      winSet.add(symbol);
      const nextCount = (this.remoteSymbolRefCount.get(symbol) ?? 0) + 1;
      this.remoteSymbolRefCount.set(symbol, nextCount);
      if (nextCount === 1) {
        this.remoteMarketSubHandler?.(symbol, true);
      }
    } else {
      if (!winSet || !winSet.has(symbol)) return;
      winSet.delete(symbol);
      const nextCount = Math.max(0, (this.remoteSymbolRefCount.get(symbol) ?? 1) - 1);
      if (nextCount === 0) {
        this.remoteSymbolRefCount.delete(symbol);
        this.remoteMarketSubHandler?.(symbol, false);
      } else {
        this.remoteSymbolRefCount.set(symbol, nextCount);
      }
    }
  }

  setSessionGateState(authenticated: boolean, locked: boolean): void {
    this.ownerAuthenticated = authenticated;
    this.ownerLocked = locked;
  }

  private canRelaySensitiveData(): boolean {
    if (!isTauriDesktop() || !this.isTransportOwner()) return false;
    return this.ownerAuthenticated && !this.ownerLocked;
  }

  getWindowLabel(): string {
    return this.windowLabel;
  }

  getOwnerLabel(): string {
    return this.ownerLabel;
  }

  isWindowVisible(): boolean {
    return this.windowVisible;
  }

  /**
   * Returns `true` in Web Browser mode and in the single desktop transport owner window.
   * Returns `false` in secondary desktop windows (`monitor-*`, `pip`, `menubar-popover`).
   */
  isTransportOwner(): boolean {
    if (!isTauriDesktop()) return true;
    if (!this.initialized) {
      // Heuristic before async label fetch completes: `/pip` and `/popover` are NEVER owners.
      if (typeof window !== "undefined") {
        const path = window.location.pathname;
        if (path.startsWith("/pip") || path.startsWith("/popover")) {
          return false;
        }
      }
      return true;
    }
    return this.windowLabel === this.ownerLabel;
  }

  isLightweightSecondaryRoute(): boolean {
    if (typeof window === "undefined") return false;
    const p = window.location.pathname;
    return p === "/pip" || p.startsWith("/pip/") || p === "/popover" || p.startsWith("/popover/");
  }

  // --- Owner-side relay APIs ---

  registerRemoteMarketSubHandler(handler: RemoteMarketSubHandler | null): void {
    this.remoteMarketSubHandler = handler;
  }

  registerSnapshotProvider(provider: SnapshotProvider | null): void {
    this.snapshotProvider = provider;
  }

  /**
   * Relays live MT5 / account / trade events IMMEDIATELY and LOSSLESSLY to secondary windows.
   * Never throttled or dropped (MT5 Real-Time Zero-Degradation Rule).
   */
  relayLiveEvent(evt: Record<string, unknown>): void {
    if (!this.canRelaySensitiveData()) return;
    void relaySharedWsEvent("live", evt);
  }

  /**
   * Relays market frames to secondary windows:
   * - `liquidation` is relayed immediately and losslessly.
   * - `tick` / `orderbook` are coalesced per animation frame (60fps) into a single compact batch.
   */
  relayMarketFrame(frame: RelayedMarketFrame): void {
    if (!this.canRelaySensitiveData()) return;
    if (frame.type === "liquidation") {
      void relaySharedWsEvent("market", frame);
      return;
    }
    this.pendingMarketBatch.set(`${frame.type}::${frame.symbol}::${frame.source}`, frame);
    this.scheduleMarketBatchFlush();
  }

  private scheduleMarketBatchFlush(): void {
    if (this.marketBatchRaf !== null || this.marketBatchTimer !== null) return;
    if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
      this.marketBatchRaf = window.requestAnimationFrame(() => {
        this.marketBatchRaf = null;
        this.flushMarketBatch();
      });
    } else if (typeof window !== "undefined") {
      this.marketBatchTimer = window.setTimeout(() => {
        this.marketBatchTimer = null;
        this.flushMarketBatch();
      }, 16);
    }
  }

  private flushMarketBatch(): void {
    if (this.pendingMarketBatch.size === 0) return;
    if (!this.canRelaySensitiveData()) {
      this.pendingMarketBatch.clear();
      return;
    }
    const frames = Array.from(this.pendingMarketBatch.values());
    this.pendingMarketBatch.clear();
    void relaySharedWsEvent("market_batch", { frames });
  }

  relayTransportStatus(status: RelayedTransportStatus): void {
    if (!isTauriDesktop() || !this.isTransportOwner()) return;
    this.lastStatus = status;
    void relaySharedWsEvent("transport_status", status);
  }

  // --- Secondary-side control & subscription APIs ---

  requestMarketSymbol(symbol: string, subscribe: boolean): void {
    if (!isTauriDesktop() || this.isTransportOwner()) return;
    const sym = symbol.trim().toUpperCase();
    if (!sym) return;
    void relayTransportControl({
      action: subscribe ? "subscribe_market" : "unsubscribe_market",
      symbol: sym,
      window: this.windowLabel,
    });
  }

  requestSnapshot(symbols?: string[]): void {
    if (!isTauriDesktop() || this.isTransportOwner()) return;
    void relayTransportControl({
      action: "request_snapshot",
      symbols: symbols?.map((s) => s.trim().toUpperCase()).filter(Boolean),
      window: this.windowLabel,
    });
  }

  getLastTransportStatus(): RelayedTransportStatus {
    return this.lastStatus;
  }

  onRelayedLiveEvent(listener: LiveRelayListener): () => void {
    this.liveListeners.add(listener);
    return () => {
      this.liveListeners.delete(listener);
    };
  }

  onRelayedMarketFrame(listener: MarketRelayListener): () => void {
    this.marketListeners.add(listener);
    return () => {
      this.marketListeners.delete(listener);
    };
  }

  onRelayedSnapshot(listener: SnapshotRelayListener): () => void {
    this.snapshotListeners.add(listener);
    return () => {
      this.snapshotListeners.delete(listener);
    };
  }

  onOwnerChange(listener: OwnerChangeListener): () => void {
    this.ownerListeners.add(listener);
    return () => {
      this.ownerListeners.delete(listener);
    };
  }

  onTransportStatus(listener: StatusRelayListener): () => void {
    this.statusListeners.add(listener);
    return () => {
      this.statusListeners.delete(listener);
    };
  }

  onVisibilityChange(listener: VisibilityListener): () => void {
    this.visibilityListeners.add(listener);
    return () => {
      this.visibilityListeners.delete(listener);
    };
  }
}

export const desktopTransportCoordinator = new DesktopTransportCoordinator();
