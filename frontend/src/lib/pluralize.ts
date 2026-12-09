/**
 * Russian & English institutional pluralization helpers (Stage 5 — COPY-02 / BUG-15).
 * Eliminates grammar defects like "1 сделок" or "42 бумаг".
 */
export function pluralizeRu(count: number, one: string, few: string, many: string): string {
  const n = Math.abs(Math.trunc(count));
  const mod100 = n % 100;
  const mod10 = n % 10;
  if (mod100 >= 11 && mod100 <= 14) return many;
  if (mod10 === 1) return one;
  if (mod10 >= 2 && mod10 <= 4) return few;
  return many;
}

export function formatRuCount(count: number, one: string, few: string, many: string): string {
  return `${count} ${pluralizeRu(count, one, few, many)}`;
}

export function formatTradesCountRu(count: number): string {
  return formatRuCount(count, "сделка", "сделки", "сделок");
}

export function formatSecuritiesCountRu(count: number): string {
  return formatRuCount(count, "бумага", "бумаги", "бумаг");
}

/**
 * Normalizes negative zero (-0) before formatting so "-0.00R" / "-0.00%" never renders.
 */
export function normalizeSignedZero(value: number, epsilon = 0.0005): number {
  if (!Number.isFinite(value)) return value;
  return Math.abs(value) < epsilon ? 0 : value;
}
