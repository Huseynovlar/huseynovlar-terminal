const ORDER_TYPES = new Map([
  [2, "BUY LIMIT"], [3, "SELL LIMIT"], [4, "BUY STOP"], [5, "SELL STOP"],
  [6, "BUY STOP LIMIT"], [7, "SELL STOP LIMIT"],
]);

export interface ChartPendingOrder {
  ticket: string;
  symbol: string;
  type: string;
  price: number;
  volume: number;
}

export interface PendingOrderObservation {
  cursor: number;
  timestamp: number;
  orders: ChartPendingOrder[];
}

export function updateOrderObservations(
  previous: ReadonlyMap<string, PendingOrderObservation>,
  updates: readonly Record<string, unknown>[],
): ReadonlyMap<string, PendingOrderObservation> {
  let current: Map<string, PendingOrderObservation> | undefined;
  for (const frame of updates) {
    const { account_id: account, financial_cursor: cursor } = frame;
    if (typeof account !== "string" || !account || typeof cursor !== "number" ||
        !Number.isSafeInteger(cursor) || cursor <= ((current ?? previous).get(account)?.cursor ?? 0)) continue;
    const timestamp = typeof frame.ts === "string" ? Date.parse(frame.ts) : NaN;
    const orders = new Map<string, ChartPendingOrder>();
    if (frame.source === "MT5_MONITORING" && frame.terminal_connected === true && Array.isArray(frame.pending_orders)) {
      for (const row of frame.pending_orders) {
        if (row === null || typeof row !== "object") continue;
        const { ticket_key, ticket, symbol, type, state, price_open, volume_current } = row;
        const key = typeof ticket_key === "string" && /^[1-9][0-9]{0,19}$/.test(ticket_key)
          ? ticket_key : Number.isSafeInteger(ticket) && ticket > 0 ? String(ticket) : null;
        const label = ORDER_TYPES.get(type);
        if (key && typeof symbol === "string" && symbol && label && (state === 1 || state === 3) &&
            Number.isFinite(price_open) && price_open > 0 && Number.isFinite(volume_current) && volume_current > 0) {
          orders.set(key, { ticket: key, symbol, type: label, price: price_open, volume: volume_current });
        }
      }
    }
    current ??= new Map(previous);
    current.set(account, { cursor, timestamp, orders: [...orders.values()] });
  }
  return current ?? previous;
}
