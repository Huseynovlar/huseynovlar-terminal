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
  pendingBatch[key] = {
    ...snap,
    symbol: key,
    updatedAt: Date.now(),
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
