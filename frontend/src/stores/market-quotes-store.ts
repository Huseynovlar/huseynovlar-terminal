import { create } from "zustand";

export interface BatchedQuoteSnapshot {
  symbol: string;
  price: number;
  bid?: number;
  ask?: number;
  changePct?: number;
  flash?: "bull" | "bear" | null;
  source?: string;
  updatedAt: number;
}

const STICKY_PRIMARY_WINDOW_MS = 15_000;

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

interface MarketQuotesStoreState {
  quotes: Record<string, BatchedQuoteSnapshot>;
  mergeBatch: (batch: Record<string, BatchedQuoteSnapshot>) => void;
}

export const useMarketQuotesStore = create<MarketQuotesStoreState>((set) => ({
  quotes: {},
  mergeBatch: (batch) =>
    set((state) => {
      const next = { ...state.quotes };
      for (const [sym, snap] of Object.entries(batch)) {
        const cur = next[sym];
        if (cur && cur.source && snap.source) {
          const curPrio = providerPriority(cur.source);
          const nextPrio = providerPriority(snap.source);
          if (nextPrio > curPrio && snap.updatedAt - cur.updatedAt < STICKY_PRIMARY_WINDOW_MS) {
            continue;
          }
        }
        next[sym] = snap;
      }
      return { quotes: next };
    }),
}));

// Flush on every animation frame (60fps, zero multi-hundred-ms artificial delay)
let pendingBatch: Record<string, BatchedQuoteSnapshot> = {};
let rafHandle: number | null = null;
let fallbackTimer: ReturnType<typeof setTimeout> | null = null;

function flushPendingQuotes() {
  rafHandle = null;
  fallbackTimer = null;
  const batch = pendingBatch;
  pendingBatch = {};
  if (Object.keys(batch).length === 0) return;
  useMarketQuotesStore.getState().mergeBatch(batch);
}

export function enqueueMarketQuoteUpdate(symbol: string, snap: Omit<BatchedQuoteSnapshot, "symbol" | "updatedAt">) {
  const key = symbol.trim().toUpperCase();
  if (!key) return;
  const now = Date.now();
  const existing = pendingBatch[key] ?? useMarketQuotesStore.getState().quotes[key];
  if (existing && existing.source && snap.source) {
    const curPrio = providerPriority(existing.source);
    const nextPrio = providerPriority(snap.source);
    if (nextPrio > curPrio && now - existing.updatedAt < STICKY_PRIMARY_WINDOW_MS) {
      return;
    }
  }
  pendingBatch[key] = {
    ...snap,
    symbol: key,
    updatedAt: now,
  };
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
