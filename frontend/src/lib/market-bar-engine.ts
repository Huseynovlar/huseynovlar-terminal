/**
 * Pure, deterministic OHLCV & bar reconciliation engine for Market Data Engine V2 (WP4).
 *
 * Enforces Section 9 invariants:
 * - Respects instrument `chart_mode` ("BID" | "LAST"); never mixes Mid into BID/LAST broker bars.
 * - First valid tick in a new bucket sets `open` (never copies `prev.close`).
 * - Tracks `tick_volume` and `real_volume` separately (never `volume += bid_size`).
 * - Preserves intrabar extremes across rAF bursts when fed ordered analytical ticks.
 * - Reconciles provisional bars with authoritative server/CopyRates `bar_update` messages.
 * - Uses UTC / explicit broker bucket boundaries without timezone-absorption hacks.
 */

export type ChartMode = "BID" | "LAST";

export interface AnalyticalTickInput {
  symbol: string;
  bid: number | null;
  ask: number | null;
  last?: number | null;
  price?: number | null;
  bid_size?: number | null;
  ask_size?: number | null;
  volume_integer?: number | null;
  volume_real?: number | null;
  flags?: number | null;
  ts_ms: number;
  source_time_utc_ms?: number | null;
  source: string;
  seq?: number | null;
  stream_epoch?: string | null;
  is_replay?: boolean;
  quality_flags?: string[];
}

export interface AuthoritativeBarUpdate {
  symbol: string;
  instrument_id?: string;
  timeframe: string;
  open_time_utc_ms: number;
  close_time_utc_ms?: number | null;
  chart_mode: ChartMode;
  open: number;
  high: number;
  low: number;
  close: number;
  tick_volume: number;
  real_volume?: number | null;
  revision: number;
  final: boolean;
  authoritative: boolean;
  through_seq?: number | null;
  quality_flags?: string[];
  source: string;
}

export interface TrackedBar {
  last_tick_time_ms?: number;
  timestamp: number;
  open: number;
  high: number;
  low: number;
  close: number;
  /** Displayed KLineChart volume — equals tick_volume unless real_volume is explicitly positive. */
  volume: number;
  tick_volume: number;
  real_volume: number | null;
  chart_mode: ChartMode;
  revision: number;
  final: boolean;
  authoritative: boolean;
  through_seq: number | null;
  quality_flags?: string[];
}

export interface BrokerBarBoundary {
  open_time_utc_ms: number;
  close_time_utc_ms: number;
}

export function normalizeChartMode(raw?: string | null): ChartMode {
  const up = (raw || "").trim().toUpperCase();
  if (up === "LAST" || up === "TRADE") return "LAST";
  return "BID";
}

/**
 * Selects the exact price basis for bar construction according to `chart_mode`.
 * - BID mode: strictly `tick.bid` (never Mid).
 * - LAST mode: strictly `tick.last` (returns null if broker did not provide a valid Last trade price).
 */
export function selectBarBasisPrice(tick: AnalyticalTickInput, chartMode: ChartMode): number | null {
  if (chartMode === "LAST") {
    const last = tick.last;
    if (typeof last === "number" && Number.isFinite(last) && last > 0) {
      return last;
    }
    return null;
  }
  const bid = tick.bid;
  if (typeof bid === "number" && Number.isFinite(bid) && bid > 0) {
    return bid;
  }
  return null;
}

/**
 * Computes the bar open timestamp (ms UTC) for a tick timestamp.
 * If explicit broker bar boundaries (e.g. DST-shifted D1/H4 sessions) are provided,
 * matches the containing `[open_time_utc_ms, close_time_utc_ms)` interval first.
 * Otherwise aligns cleanly to UTC multiples of `timeframeSec * 1000`.
 */
export function computeBarBucketUtcMs(
  tickMs: number,
  timeframeSec: number,
  brokerBoundaries?: BrokerBarBoundary[],
): number | null {
  if (!Number.isFinite(tickMs) || tickMs <= 0 || !Number.isFinite(timeframeSec) || timeframeSec <= 0) {
    return null;
  }
  if (brokerBoundaries && brokerBoundaries.length > 0) {
    for (const b of brokerBoundaries) {
      if (tickMs >= b.open_time_utc_ms && tickMs < b.close_time_utc_ms) {
        return b.open_time_utc_ms;
      }
    }
  }
  const tfMs = timeframeSec * 1000;
  return Math.floor(tickMs / tfMs) * tfMs;
}

export interface TickBarMergeResult {
  bar: TrackedBar | null;
  isNewBar: boolean;
  anomalyFlagged?: string;
}

/**
 * Merges a single ordered analytical tick into the current tracked bar.
 *
 * Guarantees:
 * 1. Uses `selectBarBasisPrice(tick, chartMode)` (BID or LAST, never Mid).
 * 2. New bar `open` is the first valid tick's basis price (NEVER `prev.close`).
 * 3. `tick_volume` increments by 1 per valid tick; `real_volume` accumulates `tick.volume_real`
 *    separately; `bid_size` / `ask_size` are NEVER added to bar volume.
 * 4. Rejects older ticks whose bucket is `< prev.timestamp` (no timezone-absorption kludge).
 * 5. Never overwrites a `final && authoritative` bar for the same bucket.
 */
export function applyTickToBar(
  prev: TrackedBar | null,
  tick: AnalyticalTickInput,
  timeframeSec: number,
  chartMode: ChartMode,
  options?: {
    brokerBoundaries?: BrokerBarBoundary[];
    outlierThresholdRatio?: number;
  },
): TickBarMergeResult {
  const basisPrice = selectBarBasisPrice(tick, chartMode);
  if (basisPrice === null) {
    return { bar: prev, isNewBar: false };
  }

  const rawTs = tick.source_time_utc_ms ?? tick.ts_ms;
  if (typeof rawTs !== "number" || !Number.isFinite(rawTs) || rawTs <= 0) {
    return { bar: prev, isNewBar: false };
  }

  const bucketMs = computeBarBucketUtcMs(rawTs, timeframeSec, options?.brokerBoundaries);
  if (bucketMs === null) {
    return { bar: prev, isNewBar: false };
  }

  // Flag extreme single-tick outlier without corrupting bar OHLC
  const outlierRatio = options?.outlierThresholdRatio ?? 0.25;
  if (prev && prev.close > 0 && Math.abs(basisPrice - prev.close) / prev.close > outlierRatio) {
    return { bar: prev, isNewBar: false, anomalyFlagged: "price_outlier_quarantined" };
  }

  const realDelta =
    typeof tick.volume_real === "number" && Number.isFinite(tick.volume_real) && tick.volume_real >= 0
      ? tick.volume_real
      : null;

  // No previous bar: initialize provisional bar from this first valid tick
  if (!prev) {
    const tv = 1;
    const rv = realDelta;
    return {
      isNewBar: true,
      bar: {
        last_tick_time_ms: rawTs,
        timestamp: bucketMs,
        open: basisPrice,
        high: basisPrice,
        low: basisPrice,
        close: basisPrice,
        volume: tv,
        tick_volume: tv,
        real_volume: rv,
        chart_mode: chartMode,
        revision: 0,
        final: false,
        authoritative: false,
        through_seq: typeof tick.seq === "number" ? tick.seq : null,
      },
    };
  }

  // Never absorb an older tick into a newer/future bar (eliminates U05 timezone workaround)
  if (bucketMs < prev.timestamp) {
    return { bar: prev, isNewBar: false };
  }

  // Same bucket
  if (bucketMs === prev.timestamp) {
    // Do not mutate an already finalized authoritative bar from a stale tick
    if (prev.final && prev.authoritative) {
      return { bar: prev, isNewBar: false };
    }
    // Avoid double-counting ticks already covered by server bar watermark
    if (
      prev.through_seq !== null &&
      typeof tick.seq === "number" &&
      tick.seq <= prev.through_seq
    ) {
      return { bar: prev, isNewBar: false };
    }
    const nextTickVol = prev.tick_volume + 1;
    const nextRealVol =
      realDelta !== null ? (prev.real_volume ?? 0) + realDelta : prev.real_volume;
    return {
      isNewBar: false,
      bar: {
        ...prev,
        last_tick_time_ms: Math.max(prev.last_tick_time_ms ?? rawTs, rawTs),
        high: Math.max(prev.high, basisPrice),
        low: Math.min(prev.low, basisPrice),
        close: rawTs < (prev.last_tick_time_ms ?? rawTs) ? prev.close : basisPrice,
        tick_volume: nextTickVol,
        real_volume: nextRealVol,
        volume: nextTickVol,
        through_seq:
          typeof tick.seq === "number"
            ? Math.max(prev.through_seq ?? 0, tick.seq)
            : prev.through_seq,
      },
    };
  }

  // New bucket: honest open = first valid tick's basis price (NEVER prev.close!)
  const tv = 1;
  const rv = realDelta;
  return {
    isNewBar: true,
    bar: {
      last_tick_time_ms: rawTs,
      timestamp: bucketMs,
      open: basisPrice,
      high: basisPrice,
      low: basisPrice,
      close: basisPrice,
      volume: tv,
      tick_volume: tv,
      real_volume: rv,
      chart_mode: chartMode,
      revision: 0,
      final: false,
      authoritative: false,
      through_seq: typeof tick.seq === "number" ? tick.seq : null,
    },
  };
}

/**
 * Reconciles a server/broker authoritative `bar_update` against the current tracked bar.
 * - Rejects non-finite or non-positive OHLC.
 * - Ignores stale revisions for the same bucket.
 * - Never allows an older bucket to roll back a newer live bucket.
 */
export function reconcileAuthoritativeBar(
  prev: TrackedBar | null,
  update: AuthoritativeBarUpdate,
): { bar: TrackedBar | null; applied: boolean; isNewBar: boolean } {
  const { open_time_utc_ms, open, high, low, close } = update;
  if (
    !Number.isFinite(open_time_utc_ms) ||
    open_time_utc_ms <= 0 ||
    !Number.isFinite(open) ||
    !Number.isFinite(high) ||
    !Number.isFinite(low) ||
    !Number.isFinite(close) ||
    open <= 0 ||
    high <= 0 ||
    low <= 0 ||
    close <= 0
  ) {
    return { bar: prev, applied: false, isNewBar: false };
  }

  const hi = Math.max(high, open, close, low);
  const lo = Math.min(low, open, close, high);
  const tickVol =
    Number.isFinite(update.tick_volume) && update.tick_volume >= 0 ? Math.trunc(update.tick_volume) : 0;
  const realVol =
    typeof update.real_volume === "number" && Number.isFinite(update.real_volume) && update.real_volume >= 0
      ? update.real_volume
      : null;

  if (prev) {
    if (open_time_utc_ms < prev.timestamp) {
      // Do not roll back current latest bar with an older bar_update
      return { bar: prev, applied: false, isNewBar: false };
    }
    if (open_time_utc_ms === prev.timestamp) {
      if (prev.authoritative && update.revision < prev.revision) {
        return { bar: prev, applied: false, isNewBar: false };
      }
      if (prev.final && prev.authoritative && !update.authoritative) {
        return { bar: prev, applied: false, isNewBar: false };
      }
    }
  }

  const isNewBar = !prev || open_time_utc_ms > prev.timestamp;
  const nextBar: TrackedBar = {
    timestamp: open_time_utc_ms,
    open,
    high: hi,
    low: lo,
    close,
    volume: tickVol,
    tick_volume: tickVol,
    real_volume: realVol,
    chart_mode: normalizeChartMode(update.chart_mode),
    revision: Number.isFinite(update.revision) ? update.revision : 0,
    final: Boolean(update.final),
    authoritative: Boolean(update.authoritative),
    through_seq: typeof update.through_seq === "number" ? update.through_seq : null,
    quality_flags: Array.isArray(update.quality_flags) ? update.quality_flags : undefined,
  };

  return { bar: nextBar, applied: true, isNewBar };
}
