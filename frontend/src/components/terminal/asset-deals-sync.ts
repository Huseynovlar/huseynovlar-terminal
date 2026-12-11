/**
 * Normalize broker symbol suffixes (e.g. XAUUSDm, EURUSD.pro, BTCUSDc -> XAUUSD, EURUSD, BTCUSD).
 */
export function canonicalizeSymbol(raw: string): string {
  const trimmed = String(raw || "").trim().toUpperCase();
  if (!trimmed) return "";
  const noDot = trimmed.replace(/\.(PRO|RAW|ECN|STD|CENT|MICRO|M|C)$/i, "");
  return noDot.replace(/^([A-Z]{6})(M|C|E|R|I)$/, "$1");
}

export interface RoundTripDealLike {
  id: string;
  symbol?: string | null;
  account_id?: string | null;
  position_id?: number | null;
  magic_number?: number | null;
  close_time_msc?: number | null;
  open_time_utc?: string | null;
  close_time_utc?: string | null;
}

export interface ChartMarkerDealLike {
  id: string;
  account_id?: string | null;
  position_id?: number | null;
  magic_number?: number | null;
  symbol?: string | null;
  time_msc?: number | null;
  time_sec?: number | null;
}

export interface DealsFilterScope {
  symbol?: string | null;
  accountId?: string | null;
  magicNumber?: number | null;
}

/**
 * Filter and deduplicate round-trip deals by canonical symbol, account, and robot (magic_number).
 * Both the top chart toggle button ("Сделки (N)") and the bottom dock tab ("Сделки (N)")
 * MUST consume this exact filtered set so both counters always agree for the same scope (ASSET-04).
 */
export function filterRoundTripDeals<T extends RoundTripDealLike>(
  deals: ReadonlyArray<T>,
  scope: DealsFilterScope,
): T[] {
  const canonTarget = scope.symbol ? canonicalizeSymbol(scope.symbol) : "";
  const accountFilter = scope.accountId && scope.accountId !== "ALL" ? scope.accountId : null;
  const magicFilter =
    typeof scope.magicNumber === "number" && Number.isFinite(scope.magicNumber) ? scope.magicNumber : null;

  const seen = new Set<string>();
  const out: T[] = [];

  for (const deal of deals) {
    if (!deal) continue;
    if (canonTarget && deal.symbol) {
      if (canonicalizeSymbol(deal.symbol) !== canonTarget) continue;
    }
    if (accountFilter && deal.account_id !== accountFilter) continue;
    if (magicFilter !== null && deal.magic_number !== magicFilter) continue;

    const dedupeKey =
      deal.id ||
      (deal.position_id != null && Number(deal.position_id) > 0
        ? `${deal.account_id ?? ""}:${deal.position_id}:${deal.close_time_msc ?? ""}`
        : `${deal.account_id ?? ""}:${deal.open_time_utc ?? ""}:${deal.close_time_utc ?? ""}`);
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    out.push(deal);
  }

  return out;
}

/**
 * Format the "Сделки (...)" label without fabricating a synthetic 0 while data is loading (ASSET-04).
 */
export function formatDealsCounterLabel(count: number | null | undefined, loading: boolean): string {
  if (loading && (count === null || count === undefined)) {
    return "Сделки (…)";
  }
  if (loading && count === 0) {
    return "Сделки (…)";
  }
  const safe = typeof count === "number" && Number.isFinite(count) && count >= 0 ? Math.floor(count) : 0;
  return `Сделки (${safe})`;
}

/**
 * Merge and deduplicate chart marker legs while enforcing active account/robot filters.
 */
export function mergeChartMarkerDeals<T extends ChartMarkerDealLike>(
  prev: ReadonlyArray<T>,
  incoming: ReadonlyArray<T>,
  scope?: Omit<DealsFilterScope, "symbol">,
): T[] {
  const accountFilter = scope?.accountId && scope.accountId !== "ALL" ? scope.accountId : null;
  const magicFilter =
    typeof scope?.magicNumber === "number" && Number.isFinite(scope.magicNumber) ? scope.magicNumber : null;

  const byId = new Map<string, T>();
  for (const deal of prev) {
    if (!deal?.id) continue;
    if (accountFilter && deal.account_id !== accountFilter) continue;
    if (magicFilter !== null && deal.magic_number !== magicFilter) continue;
    byId.set(deal.id, deal);
  }
  for (const deal of incoming) {
    if (!deal?.id) continue;
    if (accountFilter && deal.account_id !== accountFilter) continue;
    if (magicFilter !== null && deal.magic_number !== magicFilter) continue;
    byId.set(deal.id, deal);
  }
  return Array.from(byId.values());
}

export function replaceChartMarkersInWindow<T extends ChartMarkerDealLike>(
  previous: ReadonlyArray<T>,
  incoming: ReadonlyArray<T>,
  window: { from: number; until: number; accountId?: string },
  scope: Omit<DealsFilterScope, "symbol">,
): T[] {
  const retained = previous.filter((deal) => {
    if (window.accountId && deal.account_id !== window.accountId) return true;
    const timestamp = deal.time_msc ?? (deal.time_sec == null ? null : deal.time_sec * 1000);
    return timestamp == null || timestamp < window.from || timestamp >= window.until;
  });
  return mergeChartMarkerDeals(retained, incoming, scope);
}

/**
 * Build `/charts/markers/{symbol}` query string preserving account_id, magic_number, and time window.
 */
export function buildChartMarkersQuery(params: {
  fromTs?: number | null;
  toTs?: number | null;
  accountId?: string | null;
  magicNumber?: number | null;
  limit?: number;
}): URLSearchParams {
  const qs = new URLSearchParams();
  qs.set("limit", String(params.limit ?? 1000));
  if (typeof params.fromTs === "number" && Number.isFinite(params.fromTs) && params.fromTs > 0) {
    qs.set("from_ts", String(Math.floor(params.fromTs)));
  }
  if (typeof params.toTs === "number" && Number.isFinite(params.toTs) && params.toTs > 0) {
    qs.set("to_ts", String(Math.floor(params.toTs)));
  }
  if (params.accountId && params.accountId !== "ALL") {
    qs.set("account_id", params.accountId);
  }
  if (typeof params.magicNumber === "number" && Number.isFinite(params.magicNumber)) {
    qs.set("magic_number", String(params.magicNumber));
  }
  return qs;
}
