import {
  getDesktopTransportOwner,
  getDesktopWindowLabel,
  isTauriDesktop,
  listenTauriEvent,
  relaySharedWsEvent,
  relayTransportControl,
} from "@/services/tauriBridge";

export interface RelayedMarketFrame {
  type: "tick" | "tick_batch" | "orderbook" | "bar_update" | "liquidation" | "gap";
  symbol: string;
  source: string;
  data: Record<string, unknown>;
  seq?: number | null;
  stream_epoch?: string | null;
  lane?: "analytical" | "visual";
}

export interface ReplayCursorEntry {
  symbol: string;
  source?: string;
  after_seq: number;
  stream_epoch?: string | null;
}

export interface RelayedReplayResponse {
  window?: string;
  symbol: string;
  source?: string;
  expired: boolean;
  frames: RelayedMarketFrame[];
}

export interface RelayedTransportStatus {
  connected: boolean;
  status: "connecting" | "live" | "reconnecting" | "offline";
  marketHealth?: "connecting" | "live" | "reconnecting" | "stale";
}

export interface RelayedSnapshotPayload {
  livePortfolio?: {
    portfolio_cursor?: number;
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
      changePct: number | null;
      bid?: number;
      ask?: number;
      source?: string;
      seq?: number;
      streamEpoch?: string;
    }
  >;
  connected?: boolean;
}

type LiveRelayListener = (evt: Record<string, unknown>) => void;
type MarketRelayListener = (frame: RelayedMarketFrame) => void;
type AnalyticalRelayListener = (frames: RelayedMarketFrame[]) => void;
type ReplayResponseListener = (resp: RelayedReplayResponse) => void;
type SnapshotRelayListener = (snap: RelayedSnapshotPayload) => void;
type OwnerChangeListener = (isOwner: boolean, ownerLabel: string) => void;
type StatusRelayListener = (status: RelayedTransportStatus) => void;
type VisibilityListener = (visible: boolean) => void;
type RemoteMarketSubHandler = (symbol: string, subscribe: boolean) => void;
type SnapshotProvider = (symbols?: string[]) => RelayedSnapshotPayload;

const MAX_OWNER_REPLAY_PER_SYMBOL = 500;
const MAX_ANALYTICAL_BATCH_SIZE = 256;

/**
 * Centralized Desktop Multi-Window Transport Coordinator (OPT-3 + Market Data Engine V2 WP4):
 * - In Web Browser mode: `isTransportOwner()` is unconditionally `true` (zero overhead).
 * - In Tauri Desktop mode:
 *   - ONLY the active owner window (`main`, or a promoted `monitor-*` on owner close) holds live WebSockets.
 *   - Critical & live MT5 events (`trade_event`, `account_update`, `ea_telemetry_update`, `positions_update`,
 *     `position_tick`, `robot_state*`, `entity.changed`, `kill_switch.ack`, etc.) are relayed IMMEDIATELY
 *     and LOSSLESSLY (MT5 Real-Time Zero-Degradation Rule).
 *   - Analytical market events (`bar_update`, ordered `tick` events, `gap`) are relayed in bounded ordered
 *     batches (`market_analytical_batch`) WITHOUT dropping intermediate extremes, and retained in a bounded
 *     per-symbol replay ring so hidden/secondary windows can resume seamlessly on visibility restore.
 *   - High-frequency visual snapshots (`tick`, `orderbook`) are coalesced per animation frame (60fps) into
 *     a compact `market_batch` IPC frame for lightweight windows (`pip`, `popover`).
 *   - Strict Lock Screen gate: when `ownerLocked || !ownerAuthenticated`, zero sensitive frames or replay
 *     batches are relayed and all pending relay queues are purged immediately.
 */
export class DesktopTransportCoordinator {
  private initialized = false;
  private initPromise: Promise<void> | null = null;
  private windowLabel = "main";
  private ownerLabel = "main";
  private ownerLocked = false;
  private ownerAuthenticated = false;
  private windowVisible = true;

  private liveListeners = new Set<LiveRelayListener>();
  private marketListeners = new Set<MarketRelayListener>();
  private analyticalListeners = new Set<AnalyticalRelayListener>();
  private replayListeners = new Set<ReplayResponseListener>();
  private snapshotListeners = new Set<SnapshotRelayListener>();
  private ownerListeners = new Set<OwnerChangeListener>();
  private statusListeners = new Set<StatusRelayListener>();
  private visibilityListeners = new Set<VisibilityListener>();

  // Owner-side hooks for remote market subscriptions & snapshot replies
  private remoteMarketSubHandler: RemoteMarketSubHandler | null = null;
  private snapshotProvider: SnapshotProvider | null = null;
  private remoteWindowSymbols = new Map<string, Set<string>>();
  private remoteSymbolRefCount = new Map<string, number>();

  // Owner-side rAF visual market batch buffer (coalesced latest-only)
  private pendingMarketBatch = new Map<string, RelayedMarketFrame>();
  private marketBatchRaf: number | null = null;
  private marketBatchTimer: number | null = null;

  // Owner-side ordered analytical batch buffer (lossless within bounded capacity) + replay ring
  private pendingAnalyticalBatch: RelayedMarketFrame[] = [];
  private analyticalFlushTimer: number | null = null;
  private ownerReplayRing = new Map<string, RelayedMarketFrame[]>();

  // Secondary-side replay cursors per `${symbol}::${source}` for hidden-window resume
  private secondaryCursors = new Map<string, ReplayCursorEntry>();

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
          if (this.ownerLocked || !this.ownerAuthenticated) {
            this.purgePendingRelays();
          }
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

          if (channel === "market_analytical_batch") {
            const frames = (payload as { frames?: RelayedMarketFrame[] })?.frames;
            if (Array.isArray(frames) && frames.length > 0) {
              this.dispatchRelayedAnalyticalFrames(frames);
            }
            return;
          }

          if (channel === "replay") {
            const resp = payload as RelayedReplayResponse | undefined;
            if (resp && typeof resp === "object" && (!resp.window || resp.window === this.windowLabel)) {
              if (Array.isArray(resp.frames) && resp.frames.length > 0) {
                this.dispatchRelayedAnalyticalFrames(resp.frames);
              }
              for (const cb of this.replayListeners) {
                try {
                  cb(resp);
                } catch {
                  // isolate
                }
              }
            }
            return;
          }

          if (channel === "bar_update") {
            if (payload && typeof payload === "object") {
              const barFrame = payload as RelayedMarketFrame;
              this.dispatchRelayedAnalyticalFrames([barFrame]);
              this.dispatchRelayedMarketFrame(barFrame);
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
        cursors?: ReplayCursorEntry[];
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
        } else if (evt.action === "request_replay") {
          if (!this.canRelaySensitiveData() || !Array.isArray(evt.cursors)) return;
          for (const cursor of evt.cursors) {
            const resp = this.buildReplayResponse(cursor, winId);
            void relaySharedWsEvent("replay", resp);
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

  private purgePendingRelays(): void {
    this.pendingMarketBatch.clear();
    this.pendingAnalyticalBatch = [];
    if (this.marketBatchRaf !== null && typeof window !== "undefined") {
      window.cancelAnimationFrame(this.marketBatchRaf);
      this.marketBatchRaf = null;
    }
    if (this.marketBatchTimer !== null && typeof window !== "undefined") {
      window.clearTimeout(this.marketBatchTimer);
      this.marketBatchTimer = null;
    }
    if (this.analyticalFlushTimer !== null && typeof window !== "undefined") {
      window.clearTimeout(this.analyticalFlushTimer);
      this.analyticalFlushTimer = null;
    }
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
      const cursors = Array.from(this.secondaryCursors.values());
      if (cursors.length > 0) {
        this.requestReplay(cursors);
      }
    }
  }

  private recordSecondaryCursor(frame: RelayedMarketFrame) {
    if (!frame?.symbol) return;
    const seq = typeof frame.seq === "number" ? frame.seq : typeof frame.data?.seq === "number" ? frame.data.seq : null;
    if (seq === null || !Number.isFinite(seq)) return;
    const src = (frame.source || "").trim().toLowerCase();
    const key = `${frame.symbol.toUpperCase()}::${src}`;
    const epoch =
      (typeof frame.stream_epoch === "string" ? frame.stream_epoch : null) ??
      (typeof frame.data?.stream_epoch === "string" ? frame.data.stream_epoch : null);
    const prev = this.secondaryCursors.get(key);
    if (!prev || prev.stream_epoch !== epoch || seq > prev.after_seq) {
      this.secondaryCursors.set(key, {
        symbol: frame.symbol.toUpperCase(),
        source: src || undefined,
        after_seq: seq,
        stream_epoch: epoch,
      });
    }
  }

  private dispatchRelayedAnalyticalFrames(frames: RelayedMarketFrame[]) {
    const valid = frames.filter((f) => Boolean(f?.symbol));
    if (valid.length === 0) return;
    for (const f of valid) {
      this.recordSecondaryCursor(f);
    }
    for (const cb of this.analyticalListeners) {
      try {
        cb(valid);
      } catch {
        // isolate
      }
    }
  }

  private dispatchRelayedMarketFrame(frame: RelayedMarketFrame) {
    if (!frame?.symbol) return;
    this.recordSecondaryCursor(frame);
    for (const cb of this.marketListeners) {
      try {
        cb(frame);
      } catch {
        // isolate
      }
    }
  }

  /**
   * Builds an ordered replay response from the owner's bounded per-symbol analytical ring.
   * Marks `expired: true` if the requested `after_seq` fell off the ring or `stream_epoch` changed.
   */
  buildReplayResponse(cursor: ReplayCursorEntry, targetWindow?: string): RelayedReplayResponse {
    const sym = cursor.symbol.trim().toUpperCase();
    const srcFilter = (cursor.source || "").trim().toLowerCase();
    const ring = this.ownerReplayRing.get(sym) ?? [];
    const matching = srcFilter
      ? ring.filter((f) => (f.source || "").trim().toLowerCase() === srcFilter)
      : ring;

    if (matching.length === 0) {
      return {
        window: targetWindow,
        symbol: sym,
        source: srcFilter || undefined,
        expired: false,
        frames: [],
      };
    }

    const firstSeq = this.extractFrameSeq(matching[0]!);
    const latestEpoch = this.extractFrameEpoch(matching[matching.length - 1]!);
    const epochMismatch =
      Boolean(cursor.stream_epoch && latestEpoch && cursor.stream_epoch !== latestEpoch);
    const seqExpired =
      firstSeq !== null && cursor.after_seq > 0 && firstSeq > cursor.after_seq + 1;

    const frames = epochMismatch
      ? matching.slice()
      : matching.filter((f) => {
          const s = this.extractFrameSeq(f);
          return s === null || s > cursor.after_seq;
        });

    return {
      window: targetWindow,
      symbol: sym,
      source: srcFilter || undefined,
      expired: epochMismatch || seqExpired,
      frames,
    };
  }

  private extractFrameSeq(frame: RelayedMarketFrame): number | null {
    const s = frame.seq ?? frame.data?.seq;
    return typeof s === "number" && Number.isFinite(s) ? s : null;
  }

  private extractFrameEpoch(frame: RelayedMarketFrame): string | null {
    const ep = frame.stream_epoch ?? frame.data?.stream_epoch;
    return typeof ep === "string" && ep.length > 0 ? ep : null;
  }

  private appendToOwnerReplayRing(frame: RelayedMarketFrame): void {
    const sym = frame.symbol.trim().toUpperCase();
    if (!sym) return;
    let ring = this.ownerReplayRing.get(sym);
    if (!ring) {
      ring = [];
      this.ownerReplayRing.set(sym, ring);
    }
    ring.push(frame);
    if (ring.length > MAX_OWNER_REPLAY_PER_SYMBOL) {
      ring.splice(0, ring.length - MAX_OWNER_REPLAY_PER_SYMBOL);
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
    if (locked || !authenticated) {
      this.purgePendingRelays();
    }
  }

  canRelaySensitiveData(): boolean {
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

  getSecondaryCursors(): ReplayCursorEntry[] {
    return Array.from(this.secondaryCursors.values());
  }

  resetSecondaryCursor(symbol: string, source?: string): void {
    const sym = symbol.trim().toUpperCase();
    if (!sym) return;
    const srcFilter = (source || "").trim().toLowerCase();
    for (const key of Array.from(this.secondaryCursors.keys())) {
      if (srcFilter ? key === `${sym}::${srcFilter}` : key.startsWith(`${sym}::`)) {
        this.secondaryCursors.delete(key);
      }
    }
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
   * Relays an ordered analytical market frame (`bar_update`, ordered `tick`, `gap`) to secondary
   * windows without coalescing away intermediate extremes, and retains it in the bounded owner
   * replay ring for hidden-window resume.
   */
  relayAnalyticalFrame(frame: RelayedMarketFrame): void {
    if (!this.canRelaySensitiveData()) return;
    const tagged: RelayedMarketFrame = { ...frame, lane: "analytical" };
    this.appendToOwnerReplayRing(tagged);

    if (tagged.type === "bar_update" || tagged.type === "gap") {
      void relaySharedWsEvent("bar_update", tagged);
      return;
    }

    this.pendingAnalyticalBatch.push(tagged);
    if (this.pendingAnalyticalBatch.length >= MAX_ANALYTICAL_BATCH_SIZE) {
      this.flushAnalyticalBatch();
      return;
    }
    if (this.analyticalFlushTimer === null && typeof window !== "undefined") {
      this.analyticalFlushTimer = window.setTimeout(() => {
        this.analyticalFlushTimer = null;
        this.flushAnalyticalBatch();
      }, 4);
    }
  }

  private flushAnalyticalBatch(): void {
    if (this.pendingAnalyticalBatch.length === 0) return;
    if (!this.canRelaySensitiveData()) {
      this.pendingAnalyticalBatch = [];
      return;
    }
    const frames = this.pendingAnalyticalBatch;
    this.pendingAnalyticalBatch = [];
    void relaySharedWsEvent("market_analytical_batch", { frames });
  }

  /**
   * Relays market frames to secondary windows:
   * - `liquidation` / `bar_update` / `gap` are relayed immediately and losslessly.
   * - `tick` / `orderbook` are coalesced per animation frame (60fps) into a compact visual batch.
   */
  relayMarketFrame(frame: RelayedMarketFrame): void {
    if (!this.canRelaySensitiveData()) return;
    if (frame.type === "liquidation") {
      void relaySharedWsEvent("market", frame);
      return;
    }
    if (frame.type === "bar_update" || frame.type === "gap") {
      this.relayAnalyticalFrame(frame);
      return;
    }
    this.pendingMarketBatch.set(`${frame.type}::${frame.symbol}::${frame.source}`, frame);
    this.scheduleMarketBatchFlush();
  }

  private scheduleMarketBatchFlush(): void {
    if (this.marketBatchRaf !== null || this.marketBatchTimer !== null) return;
    // Dispatch active quotes to secondary Tauri windows via microtask/0ms timer instead of
    // main-window requestAnimationFrame so occluded/throttled main windows never stall secondary charts.
    if (typeof queueMicrotask === "function") {
      this.marketBatchRaf = 1;
      queueMicrotask(() => {
        this.marketBatchRaf = null;
        this.flushMarketBatch();
      });
    } else if (typeof window !== "undefined") {
      this.marketBatchTimer = window.setTimeout(() => {
        this.marketBatchTimer = null;
        this.flushMarketBatch();
      }, 0);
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

  requestReplay(cursors: ReplayCursorEntry[]): void {
    if (!isTauriDesktop() || this.isTransportOwner() || cursors.length === 0) return;
    void relayTransportControl({
      action: "request_replay",
      cursors,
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

  onRelayedAnalyticalFrames(listener: AnalyticalRelayListener): () => void {
    this.analyticalListeners.add(listener);
    return () => {
      this.analyticalListeners.delete(listener);
    };
  }

  onRelayedReplay(listener: ReplayResponseListener): () => void {
    this.replayListeners.add(listener);
    return () => {
      this.replayListeners.delete(listener);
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
