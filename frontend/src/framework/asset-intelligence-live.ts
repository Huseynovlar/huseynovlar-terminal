import { isLiveDataFresh } from "../design-system/primitives/freshness.ts";

/**
 * Asset Intelligence live-update helpers (Stage 5.2 §12).
 * Pure / JSX-free so Node tests and the browser share identical logic.
 * No transport here: ticks come from the shared `marketWsHub` via `useMarketStream`.
 */

export const INTELLIGENCE_TICK_THROTTLE_MS = 1_000;
export const INTELLIGENCE_MTF_REFRESH_MS = 60_000;
export const INTELLIGENCE_STALE_AFTER_MS = 30_000;

export interface IntelBar {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume?: number;
  tick_volume?: number;
  real_volume?: number | null;
}

/** Chart engine emits milliseconds; historical bundle bars use Unix seconds.
 * The caller owns this buffer and publishes immutable copies at display cadence. */
export function recordCanonicalBar(history: IntelBar[], bar: Omit<IntelBar, "time"> & { timestamp: number }): void {
  const tail = history.at(-1);
  const time = bar.timestamp / 1000;
  if (!tail || time < tail.time) return;
  const next = { time, open: bar.open, high: bar.high, low: bar.low, close: bar.close,
    tick_volume: bar.tick_volume, real_volume: bar.real_volume };
  if (time === tail.time) history[history.length - 1] = next;
  else history.push(next);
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
  const fresh = isLiveDataFresh({ connected: input.feedHealth === "live", lastUpdatedAt: input.lastTickAt, nowMs: now, maxAgeMs: INTELLIGENCE_STALE_AFTER_MS });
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

/** Chart bundle times are Unix seconds. VWAP resets at UTC midnight. */
export function computeBarDerivedMetrics(bars: readonly IntelBar[] | null) {
  if (!bars || bars.length === 0) {
    return {
      open: null as number | null,
      high: null as number | null,
      low: null as number | null,
      prevClose: null as number | null,
      atr14: null as number | null,
      vwap: null as number | null,
    };
  }
  const latest = bars[bars.length - 1]!;

  const latestDay = Math.floor(latest.time / 86_400);
  const dayBars = bars.filter((b) => Math.floor(b.time / 86_400) === latestDay);

  const open = dayBars[0]?.open ?? null;
  let high = -Infinity;
  let low = Infinity;
  let pvSum = 0;
  let volSum = 0;
  let hasCompleteVolume = true;
  for (const b of dayBars) {
    if (Number.isFinite(b.high) && b.high > high) high = b.high;
    if (Number.isFinite(b.low) && b.low < low) low = b.low;
    const vol = b.tick_volume ?? NaN;
    if (!Number.isFinite(vol) || vol < 0) hasCompleteVolume = false;
    if (Number.isFinite(vol) && vol > 0) {
      const typical = (b.high + b.low + b.close) / 3;
      pvSum += typical * vol;
      volSum += vol;
    }
  }

  let prevClose: number | null = null;
  if (dayBars.length > 0 && dayBars.length < bars.length) {
    const prevIdx = bars.length - dayBars.length - 1;
    if (prevIdx >= 0 && Number.isFinite(bars[prevIdx]!.close)) {
      prevClose = bars[prevIdx]!.close;
    }
  }

  let atr14: number | null = null;
  if (bars.length >= 15) {
    let trSum = 0;
    const start = bars.length - 14;
    for (let i = start; i < bars.length; i++) {
      const cur = bars[i]!;
      const prev = bars[i - 1]!;
      const tr = Math.max(
        cur.high - cur.low,
        Math.abs(cur.high - prev.close),
        Math.abs(cur.low - prev.close),
      );
      trSum += tr;
    }
    atr14 = trSum / 14;
  }

  return {
    open: open && Number.isFinite(open) ? open : null,
    high: Number.isFinite(high) ? high : null,
    low: Number.isFinite(low) ? low : null,
    prevClose,
    atr14: atr14 !== null && Number.isFinite(atr14) && atr14 >= 0 ? atr14 : null,
    vwap: hasCompleteVolume && volSum > 0 && Number.isFinite(pvSum / volSum) ? pvSum / volSum : null,
  };
}
