/**
 * Truthful DOM & Tick/Trade classification helpers for Market Data Engine V2 (WP4).
 *
 * Enforces U07 / A02 / A07:
 * - Unknown DOM level sizes remain `null` and render as "—" (never fabricated 0.01 or 1.00).
 * - Confirmed trades (`trade_side` / trade flags) are strictly separated from quote changes
 *   (`quote_direction`). Aggressor side is NEVER inferred from mid-price movement.
 * - Session age formatting for closed / stale markets.
 */

export interface TruthfulDepthLevel {
  price: number;
  qty: number | null;
  bookType?: string | null;
}

export type QuoteDirection = "up" | "down" | "unchanged" | null;
export type ConfirmedTradeSide = "buy" | "sell" | null;

export interface TruthfulTickPoint {
  ts: number;
  bid: number;
  ask: number;
  last: number | null;
  kind: "trade" | "quote";
  tradeSide: ConfirmedTradeSide;
  quoteDirection: QuoteDirection;
  volumeReal: number | null;
  source: string;
}

/**
 * Parses a raw DOM level tuple or object without fabricating missing/unknown sizes.
 * Returns `qty: null` when the broker/L1 feed did not provide a valid liquidity size.
 */
export function parseDepthLevel(
  raw: [unknown, unknown] | { price?: unknown; size?: unknown; qty?: unknown; book_type?: unknown },
): TruthfulDepthLevel | null {
  let rawPrice: unknown;
  let rawQty: unknown;
  let bookType: string | null = null;

  if (Array.isArray(raw)) {
    rawPrice = raw[0];
    rawQty = raw[1];
  } else if (raw && typeof raw === "object") {
    rawPrice = raw.price;
    rawQty = raw.size !== undefined ? raw.size : raw.qty;
    bookType = typeof raw.book_type === "string" ? raw.book_type : null;
  } else {
    return null;
  }

  const price = Number(rawPrice);
  if (!Number.isFinite(price) || price <= 0) return null;

  if (rawQty === null || rawQty === undefined || rawQty === "") {
    return { price, qty: null, bookType };
  }
  const qtyNum = Number(rawQty);
  if (!Number.isFinite(qtyNum) || qtyNum < 0) {
    return { price, qty: null, bookType };
  }
  return { price, qty: qtyNum, bookType };
}

/**
 * Formats a DOM level size for display.
 * Unknown/null sizes ALWAYS render as "—" (never "0.01" or "1.00").
 */
export function formatDomSize(qty: number | null | undefined): string {
  if (qty === null || qty === undefined || !Number.isFinite(qty)) {
    return "—";
  }
  if (qty >= 1000) return qty.toFixed(0);
  if (qty >= 100) return qty.toFixed(1);
  return qty.toFixed(2);
}

/**
 * Extracts confirmed trade aggressor side ONLY when explicitly provided by broker flags
 * or explicit `trade_side`. Never infers trade aggressor from bid/ask mid movement.
 */
export function extractConfirmedTradeSide(raw: Record<string, unknown>): ConfirmedTradeSide {
  const ts = raw.trade_side;
  if (ts === "buy" || ts === "sell") return ts;
  const flags = typeof raw.flags === "number" && Number.isFinite(raw.flags) ? raw.flags : null;
  if (flags !== null) {
    // MT5 TICK_FLAG_BUY = 32 (0x20), TICK_FLAG_SELL = 64 (0x40)
    const isBuy = (flags & 32) !== 0;
    const isSell = (flags & 64) !== 0;
    if (isBuy && !isSell) return "buy";
    if (isSell && !isBuy) return "sell";
  }
  return null;
}

/**
 * Extracts or computes quote direction ("up" | "down" | "unchanged") strictly as a quote-change
 * indicator, completely separate from confirmed trade aggressor side.
 */
export function resolveQuoteDirection(
  raw: Record<string, unknown>,
  prevMid: number | null,
  curMid: number,
): QuoteDirection {
  const qd = raw.quote_direction;
  if (qd === "up" || qd === "down" || qd === "unchanged") return qd;
  if (prevMid === null || !Number.isFinite(prevMid) || !Number.isFinite(curMid)) return null;
  if (curMid > prevMid) return "up";
  if (curMid < prevMid) return "down";
  return "unchanged";
}

/**
 * Formats elapsed session age since the last real broker tick (for closed/quiet markets).
 */
export function formatSessionAgeRu(lastTickMs: number | null, nowMs: number = Date.now()): string | null {
  if (lastTickMs === null || !Number.isFinite(lastTickMs) || lastTickMs <= 0) return null;
  const deltaSec = Math.max(0, Math.floor((nowMs - lastTickMs) / 1000));
  if (deltaSec < 60) return `${deltaSec}с назад`;
  const mins = Math.floor(deltaSec / 60);
  if (mins < 60) return `${mins}м назад`;
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  if (hrs < 24) return `${hrs}ч ${remMins}м назад`;
  const days = Math.floor(hrs / 24);
  const remHrs = hrs % 24;
  return `${days}д ${remHrs}ч назад`;
}

/**
 * Resolves a percentage change without confusing true `0` with missing (`null`/`undefined`/`NaN`).
 * Enforces U09 / `test_zero_change_not_missing`.
 */
export function resolveChangePct(
  liveChangePct: number | null | undefined,
  fallbackChangePct: number | null | undefined,
): number | null {
  if (typeof liveChangePct === "number" && Number.isFinite(liveChangePct)) {
    return liveChangePct === 0 ? 0 : liveChangePct;
  }
  if (typeof fallbackChangePct === "number" && Number.isFinite(fallbackChangePct)) {
    return fallbackChangePct === 0 ? 0 : fallbackChangePct;
  }
  return null;
}
