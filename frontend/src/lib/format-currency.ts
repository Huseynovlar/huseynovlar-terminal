/**
 * Institutional currency formatting helpers for Huseynovlar Terminal.
 * Every monetary figure in tables, KPIs, chart axes, and tooltips includes `$` (or currency symbol).
 */

export interface FormatCurrencyOptions {
  currency?: string;
  decimals?: number;
  signed?: boolean;
  compact?: boolean;
  privacyMasked?: boolean;
}

const CURRENCY_SYMBOLS: Record<string, string> = {
  USD: "$",
  USC: "$",
  EUR: "€",
  GBP: "£",
  JPY: "¥",
  AZN: "₼",
  CHF: "CHF ",
};

export function getCurrencySymbol(currency = "USD"): string {
  return CURRENCY_SYMBOLS[currency.toUpperCase()] ?? `${currency.toUpperCase()} `;
}

/**
 * Formats a numeric value as currency with `$` (e.g. `$1,240.50`, `+$45.20`, `-$12.00`).
 */
export function formatCurrency(value: number | null | undefined, options: FormatCurrencyOptions = {}): string {
  const { currency = "USD", decimals = 2, signed = false, compact = false, privacyMasked = false } = options;
  if (privacyMasked) return `${getCurrencySymbol(currency)}••••`;
  if (value === null || value === undefined || !Number.isFinite(value)) return `${getCurrencySymbol(currency)}0.00`;

  const symbol = getCurrencySymbol(currency);
  const epsilon = 0.5 * 10 ** -decimals;
  const normalized = Math.abs(value) < epsilon ? 0 : value;
  const abs = Math.abs(normalized);
  const sign = normalized < 0 ? "-" : signed && normalized > 0 ? "+" : "";

  if (compact) {
    if (abs >= 1_000_000_000) return `${sign}${symbol}${(abs / 1_000_000_000).toFixed(2)}B`;
    if (abs >= 1_000_000) return `${sign}${symbol}${(abs / 1_000_000).toFixed(2)}M`;
    if (abs >= 1_000) return `${sign}${symbol}${(abs / 1_000).toFixed(1)}K`;
  }

  const formatted = abs.toLocaleString("en-US", {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  });

  return `${sign}${symbol}${formatted}`;
}

/**
 * Formats a signed PnL value (`+$45.20` / `-$12.00` / `$0.00`).
 */
export function formatSignedUsd(value: number | null | undefined, decimals = 2, privacyMasked = false): string {
  return formatCurrency(value, { currency: "USD", decimals, signed: true, privacyMasked });
}

/**
 * Formats an unsigned USD value (`$1,240.50`).
 */
export function formatUsd(value: number | null | undefined, decimals = 2, privacyMasked = false): string {
  return formatCurrency(value, { currency: "USD", decimals, signed: false, privacyMasked });
}

/**
 * Exact USC -> USD conversion truncated toward zero to whole cents (4305.00..4305.99 USC -> 43.05 USD).
 */
export function uscToUsd(rawUsc: number | null | undefined): number {
  if (rawUsc === null || rawUsc === undefined || !Number.isFinite(rawUsc)) return 0;
  return Math.trunc(rawUsc) / 100;
}

/**
 * Convert raw account amount to USD, truncating USC toward zero via exact divisor 100.
 */
export function accountAmountToUsd(
  rawAmount: number | null | undefined,
  currency?: string | null,
  divisor?: number | null,
): number {
  if (rawAmount === null || rawAmount === undefined || !Number.isFinite(rawAmount)) return 0;
  const isUsc = (currency ?? "").trim().toUpperCase() === "USC" || (divisor !== undefined && divisor !== null && Math.abs(divisor - 100) < 1e-6);
  if (isUsc) return uscToUsd(rawAmount);
  const div = divisor && divisor > 0 ? divisor : 1;
  return Math.round((rawAmount / div) * 100) / 100;
}

/**
 * Format a USC amount alongside its exact truncated USD equivalent, e.g. `¢4,305 ($43.05)` or `+¢145 (+$1.45)`.
 */
export function formatUscWithUsd(rawUsc: number | null | undefined, signed = false, privacyMasked = false): string {
  if (privacyMasked) return "¢•••• ($••••)";
  if (rawUsc === null || rawUsc === undefined || !Number.isFinite(rawUsc)) return "¢0 ($0.00)";
  const normalized = Math.abs(rawUsc) < 0.005 ? 0 : rawUsc;
  const sign = normalized < 0 ? "-" : signed && normalized > 0 ? "+" : "";
  const absRaw = Math.abs(normalized);
  const centsStr = absRaw.toLocaleString("en-US", { minimumFractionDigits: 0, maximumFractionDigits: 2 });
  const usdVal = uscToUsd(normalized);
  const usdStr = signed ? formatSignedUsd(usdVal, 2, false) : formatUsd(usdVal, 2, false);
  return `${sign}¢${centsStr} (${usdStr})`;
}
