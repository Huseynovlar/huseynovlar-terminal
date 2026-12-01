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
  const abs = Math.abs(value);
  const sign = value < 0 ? "-" : signed && value > 0 ? "+" : "";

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
