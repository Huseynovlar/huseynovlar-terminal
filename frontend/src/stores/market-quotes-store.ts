import { create } from "zustand";

export interface BatchedQuoteSnapshot {
  symbol: string;
  price: number;
  bid?: number;
  ask?: number;
  changePct?: number | null;
  flash?: "bull" | "bear" | null;
  source?: string;
  seq?: number | null;
  streamEpoch?: string | null;
  sourceTimeMs?: number | null;
  isReplay?: boolean;
  updatedAt: number;
}

const STICKY_PRIMARY_WINDOW_MS = 15_000;

function normalizeSourceKey(source?: string): string {
  return (source || "default").trim().toLowerCase() || "default";
}

function providerPriority(source?: string): number {
  const s = (source || "").trim().toLowerCase();
  if (!s) return 9;
  if (s === "mt5_exness" || s.startsWith("mt5") || s === "exness") return 0;
  if (s === "binance" || s === "binance_vision" || s.startsWith("binance")) return 1;
  if (s === "bybit" || s.startsWith("bybit")) return 2;
  if (s === "okx" || s === "okx_public" || s.startsWith("okx")) return 3;
  if (s === "capital_com" || s.startsWith("capital")) return 4;
  if (
    s.startsWith("tiingo") ||
    s.startsWith("alpaca") ||
    s.startsWith("itick") ||
    s.startsWith("finnhub") ||
    s.startsWith("kraken") ||
    s === "siftingio"
  ) {
    return 5;
  }
  return 9;
}

/**
 * Returns true if `incoming` is allowed to supersede `existing` for the SAME `(symbol, source)`.
 * Enforces monotonic sequence within the same stream epoch and prevents replay from rolling back live state.
 */
function shouldAcceptForSameSource(
  existing: BatchedQuoteSnapshot | undefined,
  incoming: BatchedQuoteSnapshot,
): boolean {
  if (!existing) return true;
  if (incoming.isReplay && !existing.isReplay) {
    // Replay backfill must never overwrite fresher live state
    if (
      typeof existing.seq === "number" &&
      typeof incoming.seq === "number" &&
      existing.streamEpoch === incoming.streamEpoch &&
      incoming.seq <= existing.seq
    ) {
      return false;
    }
    if (
      typeof existing.sourceTimeMs === "number" &&
      typeof incoming.sourceTimeMs === "number" &&
      incoming.sourceTimeMs <= existing.sourceTimeMs
    ) {
      return false;
    }
  }
  if (
    typeof existing.seq === "number" &&
    typeof incoming.seq === "number" &&
    existing.streamEpoch &&
    incoming.streamEpoch &&
    existing.streamEpoch === incoming.streamEpoch &&
    incoming.seq < existing.seq
  ) {
    return false;
  }
  if (
    typeof existing.sourceTimeMs === "number" &&
    typeof incoming.sourceTimeMs === "number" &&
    existing.seq == null &&
    incoming.seq == null &&
    incoming.sourceTimeMs < existing.sourceTimeMs
  ) {
    return false;
  }
  return true;
}

interface MarketQuotesStoreState {
  /** Auto/priority latest quote per canonical symbol (backward-compatible). */
  quotes: Record<string, BatchedQuoteSnapshot>;
  /** Source-isolated latest quote per `[symbol][normalizedSource]`. */
  quotesBySource: Record<string, Record<string, BatchedQuoteSnapshot>>;
  mergeBatch: (batch: Record<string, BatchedQuoteSnapshot>, sourceBatch?: BatchedQuoteSnapshot[]) => void;
}

export const useMarketQuotesStore = create<MarketQuotesStoreState>((set) => ({
  quotes: {},
  quotesBySource: {},
  mergeBatch: (batch, sourceBatch) =>
    set((state) => {
      const next = { ...state.quotes };
      const nextBySource = { ...state.quotesBySource };

      const applySourceEntry = (snap: BatchedQuoteSnapshot) => {
        const sym = snap.symbol;
        const srcKey = normalizeSourceKey(snap.source);
        const curSrcMap = nextBySource[sym] ? { ...nextBySource[sym] } : {};
        const curSrcSnap = curSrcMap[srcKey];
        if (!shouldAcceptForSameSource(curSrcSnap, snap)) {
          return false;
        }
        curSrcMap[srcKey] = snap;
        nextBySource[sym] = curSrcMap;
        return true;
      };

      const entries = sourceBatch && sourceBatch.length > 0 ? sourceBatch : Object.values(batch);
      for (const snap of entries) {
        const accepted = applySourceEntry(snap);
        if (!accepted) continue;

        const sym = snap.symbol;
        const cur = next[sym];
        if (cur && cur.source && snap.source) {
          const sameSource = normalizeSourceKey(cur.source) === normalizeSourceKey(snap.source);
          if (sameSource) {
            if (!shouldAcceptForSameSource(cur, snap)) continue;
          } else {
            const curPrio = providerPriority(cur.source);
            const nextPrio = providerPriority(snap.source);
            if (nextPrio > curPrio && snap.updatedAt - cur.updatedAt < STICKY_PRIMARY_WINDOW_MS) {
              continue;
            }
          }
        }
        next[sym] = snap;
      }
      return { quotes: next, quotesBySource: nextBySource };
    }),
}));

// Flush on every animation frame (60fps, zero multi-hundred-ms artificial delay)
let pendingBatch: Record<string, BatchedQuoteSnapshot> = {};
let pendingBySource: Record<string, BatchedQuoteSnapshot> = {};
let rafHandle: number | null = null;
let fallbackTimer: ReturnType<typeof setTimeout> | null = null;

function flushPendingQuotes() {
  rafHandle = null;
  fallbackTimer = null;
  const batch = pendingBatch;
  const sourceEntries = Object.values(pendingBySource);
  pendingBatch = {};
  pendingBySource = {};
  if (Object.keys(batch).length === 0 && sourceEntries.length === 0) return;
  useMarketQuotesStore.getState().mergeBatch(batch, sourceEntries);
}

export function enqueueMarketQuoteUpdate(
  symbol: string,
  snap: Omit<BatchedQuoteSnapshot, "symbol" | "updatedAt">,
) {
  const key = symbol.trim().toUpperCase();
  if (!key) return;
  const now = Date.now();
  const srcKey = normalizeSourceKey(snap.source);
  const fullSnap: BatchedQuoteSnapshot = {
    ...snap,
    symbol: key,
    updatedAt: now,
  };

  // Update per-source pending slot with monotonic guard
  const srcCompositeKey = `${key}::${srcKey}`;
  const existingSrc =
    pendingBySource[srcCompositeKey] ?? useMarketQuotesStore.getState().quotesBySource[key]?.[srcKey];
  if (!shouldAcceptForSameSource(existingSrc, fullSnap)) {
    return;
  }
  pendingBySource[srcCompositeKey] = fullSnap;

  // Update Auto/priority slot
  const existing = pendingBatch[key] ?? useMarketQuotesStore.getState().quotes[key];
  let acceptAuto = true;
  if (existing && existing.source && snap.source) {
    const sameSource = normalizeSourceKey(existing.source) === srcKey;
    if (!sameSource) {
      const curPrio = providerPriority(existing.source);
      const nextPrio = providerPriority(snap.source);
      if (nextPrio > curPrio && now - existing.updatedAt < STICKY_PRIMARY_WINDOW_MS) {
        acceptAuto = false;
      }
    }
  }
  if (acceptAuto) {
    pendingBatch[key] = fullSnap;
  }

  if (rafHandle === null && fallbackTimer === null) {
    if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
      rafHandle = window.requestAnimationFrame(flushPendingQuotes);
    } else {
      fallbackTimer = setTimeout(flushPendingQuotes, 16);
    }
  }
}

/**
 * Per-symbol Zustand selector: a tick on BTCUSD re-renders ONLY components
 * subscribed to BTCUSD, never the entire table or page.
 */
export function useMarketQuote(symbol: string): BatchedQuoteSnapshot | undefined {
  const key = symbol.trim().toUpperCase();
  return useMarketQuotesStore((s) => s.quotes[key]);
}

/**
 * Source-isolated Zustand selector: reads latest quote strictly for `(symbol, source)`.
 */
export function useMarketQuoteForSource(
  symbol: string,
  source: string,
): BatchedQuoteSnapshot | undefined {
  const key = symbol.trim().toUpperCase();
  const srcKey = normalizeSourceKey(source);
  return useMarketQuotesStore((s) => s.quotesBySource[key]?.[srcKey]);
}

export function getMarketQuoteForSource(
  symbol: string,
  source: string,
): BatchedQuoteSnapshot | undefined {
  const key = symbol.trim().toUpperCase();
  const srcKey = normalizeSourceKey(source);
  return useMarketQuotesStore.getState().quotesBySource[key]?.[srcKey];
}
