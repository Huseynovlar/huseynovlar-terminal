/**
 * Asset Intelligence live-update helpers (Stage 5.2 §12).
 * Pure / JSX-free so Node tests and the browser share identical logic.
 * No transport here: ticks come from the shared `marketWsHub` via `useMarketStream`.
 */

export const INTELLIGENCE_TICK_THROTTLE_MS = 1_000;
export const INTELLIGENCE_MTF_REFRESH_MS = 60_000;
export const INTELLIGENCE_STALE_AFTER_MS = 30_000;

export interface IntelBar {
  time: number; // epoch ms
  open: number;
  high: number;
  low: number;
  close: number;
  volume?: number;
  tick_volume?: number;
  real_volume?: number | null;
}

const TF_MS: Record<string, number> = {
  M1: 60_000,
  M5: 300_000,
  M15: 900_000,
  M30: 1_800_000,
  H1: 3_600_000,
  H4: 14_400_000,
  D1: 86_400_000,
  W1: 604_800_000,
};

export function timeframeToMs(tf: string | null | undefined): number | null {
  if (!tf) return null;
  return TF_MS[tf.toUpperCase()] ?? null;
}

/**
 * Folds one live tick into the forming candle (same OHLC semantics as the chart) without REST.
 * Returns the same array reference when nothing changes. Never fabricates a bar from invalid input.
 */
export function mergeTickIntoBars<T extends IntelBar>(
  bars: readonly T[] | null,
  price: number | null | undefined,
  tickTimeMs: number | null | undefined,
  tfMs: number | null,
): readonly T[] | null {
  if (!bars || bars.length === 0) return bars;
  if (price == null || !Number.isFinite(price) || price <= 0) return bars;
  if (tickTimeMs == null || !Number.isFinite(tickTimeMs) || tfMs == null) return bars;
  const last = bars[bars.length - 1]!;
  if (tickTimeMs < last.time) return bars; // late tick for a closed bar
  if (tickTimeMs < last.time + tfMs) {
    if (last.close === price && price <= last.high && price >= last.low) return bars;
    const next = {
      ...last,
      close: price,
      high: Math.max(last.high, price),
      low: Math.min(last.low, price),
    };
    return [...bars.slice(0, -1), next];
  }
  const openTime = last.time + Math.floor((tickTimeMs - last.time) / tfMs) * tfMs;
  const fresh = { ...last, time: openTime, open: price, high: price, low: price, close: price } as T;
  if ("volume" in fresh) fresh.volume = 0;
  if ("tick_volume" in fresh) fresh.tick_volume = 0;
  if ("real_volume" in fresh) fresh.real_volume = null;
  return [...bars, fresh];
}

export type IntelligenceFreshness = "LIVE" | "STALE" | "SNAPSHOT" | "NO_DATA";

/** Honest freshness: LIVE requires a connected feed AND a recent tick; otherwise last values stay as STALE. */
export function resolveIntelligenceFreshness(input: {
  feedHealth: "connecting" | "live" | "reconnecting" | "stale";
  lastTickAt: number | null;
  hasValue: boolean;
  nowMs?: number;
}): IntelligenceFreshness {
  const now = input.nowMs ?? Date.now();
  if (!input.hasValue) return "NO_DATA";
  if (input.lastTickAt == null) return input.feedHealth === "live" ? "SNAPSHOT" : "STALE";
  const fresh = input.feedHealth === "live" && now - input.lastTickAt <= INTELLIGENCE_STALE_AFTER_MS;
  return fresh ? "LIVE" : "STALE";
}

/** Context key: data of another symbol/account must never be rendered. */
export function intelligenceContextKey(symbol: string, accountId: string): string {
  return `${symbol.toUpperCase()}::${accountId}`;
}

/** Leading+trailing throttle; returns controller so the owner can cancel on context change/unmount. */
export function createTickThrottle<T>(emit: (v: T) => void, intervalMs = INTELLIGENCE_TICK_THROTTLE_MS) {
  let lastEmit = 0;
  let pending: T | undefined;
  let hasPending = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const flush = () => {
    timer = null;
    if (!hasPending) return;
    hasPending = false;
    lastEmit = Date.now();
    emit(pending as T);
  };
  return {
    push(v: T) {
      pending = v;
      hasPending = true;
      const wait = intervalMs - (Date.now() - lastEmit);
      if (wait <= 0) {
        if (timer) clearTimeout(timer);
        flush();
      } else if (!timer) {
        timer = setTimeout(flush, wait);
      }
    },
    cancel() {
      if (timer) clearTimeout(timer);
      timer = null;
      hasPending = false;
    },
  };
}
