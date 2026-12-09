type Range = [number, number];

// Broker milliseconds encode a wall clock. Local timezone conversion would shift the displayed bounds.
export function brokerTime(ms?: number) {
  if (ms == null) return "—";
  const date = new Date(ms);
  return Number.isFinite(date.valueOf()) ? date.toISOString().slice(0, 23).replace("T", " ") : "—";
}
export function period(range?: Range) {
  return range ? range.map(brokerTime).join(" — ") : "—";
}

export function balanceDifference(native?: string, currency?: string, usd?: string, privacy = false) {
  if (native == null) return "—";
  if (privacy) return "••••";
  return `${native} ${currency}${currency === "USC" && usd != null ? ` (${usd} USD)` : ""}`;
}

export function coveredTime(available: Range, confirmed: Range[]): string {
  const duration = available[1] - available[0];
  if (duration <= 0) return "—";
  const covered = confirmed.reduce(
    (sum, [start, end]) => sum + Math.max(0, Math.min(end, available[1]) - Math.max(start, available[0])),
    0,
  );
  return `${Math.floor(covered / 1000)} / ${Math.floor(duration / 1000)} с`;
}
