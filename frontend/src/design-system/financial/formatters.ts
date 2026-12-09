/**
 * Semantic Financial Formatters — TERMINAL_DESIGN_SYSTEM.md v1.2 (§18).
 * Presentation-only: NEVER alters underlying calculations, rounding of order execution,
 * or UTC query boundaries. Distinguishes missing data ("—") from real zero ("0.00").
 */

export const MISSING_VALUE = "—";
const MINUS_SIGN = "−"; // U+2212 typographic minus for institutional clarity

export type SupportedCurrency = "USD" | "USC" | "EUR" | "GBP" | "JPY" | "AZN" | "CHF" | (string & {});

export interface FinancialCurrencyOptions {
  currency?: SupportedCurrency;
  decimals?: number;
  signed?: boolean;
  compact?: boolean;
  privacyMasked?: boolean;
  /** When true, uses ASCII '-' instead of typographic '−' (e.g. for CSV export). */
  asciiMinus?: boolean;
}

const CURRENCY_PREFIX: Record<string, string> = {
  USD: "$",
  EUR: "€",
  GBP: "£",
  JPY: "¥",
  AZN: "₼",
  CHF: "CHF ",
  USC: "¢",
};

export function getFinancialCurrencyPrefix(currency: SupportedCurrency = "USD"): string {
  const code = String(currency || "USD").trim().toUpperCase();
  return CURRENCY_PREFIX[code] ?? `${code} `;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/**
 * Formats currency values while strictly preserving USD vs USC distinction and missing != zero.
 * Examples: `$128,491.84`, `+$1,350.27`, `−$284.60`, `¢4,305.00`, `€1,250.00`, `—`.
 */
export function formatFinancialCurrency(
  value: number | null | undefined,
  options: FinancialCurrencyOptions = {},
): string {
  const {
    currency = "USD",
    decimals = 2,
    signed = false,
    compact = false,
    privacyMasked = false,
    asciiMinus = false,
  } = options;
  const prefix = getFinancialCurrencyPrefix(currency);
  if (privacyMasked) return `${prefix}••••`;
  if (!isFiniteNumber(value)) return MISSING_VALUE;

  const safeDecimals = Math.max(0, Math.min(8, Math.trunc(decimals)));
  const epsilon = 0.5 * 10 ** -safeDecimals;
  // Never display "-0.00" when value rounds to zero
  const normalized = Math.abs(value) < epsilon ? 0 : value;
  const abs = Math.abs(normalized);
  const minus = asciiMinus ? "-" : MINUS_SIGN;
  const sign = normalized < 0 ? minus : signed && normalized > 0 ? "+" : "";

  if (compact) {
    if (abs >= 1_000_000_000_000) return `${sign}${prefix}${(abs / 1_000_000_000_000).toFixed(2)}T`;
    if (abs >= 1_000_000_000) return `${sign}${prefix}${(abs / 1_000_000_000).toFixed(2)}B`;
    if (abs >= 1_000_000) return `${sign}${prefix}${(abs / 1_000_000).toFixed(2)}M`;
    if (abs >= 1_000) return `${sign}${prefix}${(abs / 1_000).toFixed(1)}K`;
  }

  const formatted = abs.toLocaleString("en-US", {
    minimumFractionDigits: safeDecimals,
    maximumFractionDigits: safeDecimals,
  });

  return `${sign}${prefix}${formatted}`;
}

export interface FormattedPnL {
  text: string;
  direction: "up" | "down" | "flat" | "missing";
  fullValue: string;
}

/**
 * Formats signed P&L with semantic direction so color is never the sole indicator.
 */
export function formatSignedPnL(
  value: number | null | undefined,
  options: Omit<FinancialCurrencyOptions, "signed"> = {},
): FormattedPnL {
  if (options.privacyMasked) {
    const masked = formatFinancialCurrency(0, { ...options, signed: true, privacyMasked: true });
    return { text: masked, direction: "flat", fullValue: masked };
  }
  if (!isFiniteNumber(value)) {
    return { text: MISSING_VALUE, direction: "missing", fullValue: MISSING_VALUE };
  }
  const decimals = options.decimals ?? 2;
  const epsilon = 0.5 * 10 ** -decimals;
  const normalized = Math.abs(value) < epsilon ? 0 : value;
  const direction: FormattedPnL["direction"] = normalized > 0 ? "up" : normalized < 0 ? "down" : "flat";
  const text = formatFinancialCurrency(normalized, { ...options, signed: true });
  const fullValue = formatFinancialCurrency(normalized, { ...options, compact: false, signed: true });
  return { text, direction, fullValue };
}

/**
 * Formats instrument price using explicit instrument precision (e.g. XAUUSD 2, EURUSD 5).
 */
export function formatPrice(value: number | null | undefined, precision = 2): string {
  if (!isFiniteNumber(value)) return MISSING_VALUE;
  const digits = Math.max(0, Math.min(8, Math.trunc(precision)));
  const epsilon = 0.5 * 10 ** -digits;
  const normalized = Math.abs(value) < epsilon ? 0 : value;
  const sign = normalized < 0 ? MINUS_SIGN : "";
  return `${sign}${Math.abs(normalized).toLocaleString("en-US", {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  })}`;
}

/**
 * Formats percentage return (e.g. `+1.63%`, `−0.45%`, `0.00%`, `—`).
 */
export function formatPercent(
  value: number | null | undefined,
  options: { decimals?: number; signed?: boolean } = {},
): string {
  if (!isFiniteNumber(value)) return MISSING_VALUE;
  const { decimals = 2, signed = true } = options;
  const digits = Math.max(0, Math.min(6, Math.trunc(decimals)));
  const epsilon = 0.5 * 10 ** -digits;
  const normalized = Math.abs(value) < epsilon ? 0 : value;
  const sign = normalized < 0 ? MINUS_SIGN : signed && normalized > 0 ? "+" : "";
  return `${sign}${Math.abs(normalized).toFixed(digits)}%`;
}

/**
 * Formats trading lot volume (e.g. `0.10`, `1.25`, `—`).
 */
export function formatLots(value: number | null | undefined, precision = 2): string {
  if (!isFiniteNumber(value)) return MISSING_VALUE;
  const digits = Math.max(0, Math.min(4, Math.trunc(precision)));
  return Math.max(0, value).toFixed(digits);
}

/**
 * Formats volume or count with optional compact suffix and full value for tooltips/exports.
 */
export function formatVolume(
  value: number | null | undefined,
  options: { compact?: boolean; decimals?: number } = {},
): { text: string; fullValue: string } {
  if (!isFiniteNumber(value)) return { text: MISSING_VALUE, fullValue: MISSING_VALUE };
  const { compact = true, decimals = 2 } = options;
  const abs = Math.abs(value);
  const sign = value < 0 ? MINUS_SIGN : "";
  const fullValue = `${sign}${abs.toLocaleString("en-US", { maximumFractionDigits: decimals })}`;
  if (!compact) return { text: fullValue, fullValue };
  if (abs >= 1_000_000_000_000) return { text: `${sign}${(abs / 1_000_000_000_000).toFixed(2)}T`, fullValue };
  if (abs >= 1_000_000_000) return { text: `${sign}${(abs / 1_000_000_000).toFixed(2)}B`, fullValue };
  if (abs >= 1_000_000) return { text: `${sign}${(abs / 1_000_000).toFixed(2)}M`, fullValue };
  if (abs >= 1_000) return { text: `${sign}${(abs / 1_000).toFixed(1)}K`, fullValue };
  return { text: fullValue, fullValue };
}

/**
 * Formats network/execution latency (e.g. `24 ms`, `—`).
 */
export function formatLatency(ms: number | null | undefined): string {
  if (!isFiniteNumber(ms) || ms < 0) return MISSING_VALUE;
  return `${Math.round(ms)} ms`;
}

/**
 * Formats ISO date (`YYYY-MM-DD`) in the chosen display timezone without altering UTC query bounds.
 */
export function formatTerminalDate(
  input: Date | string | number | null | undefined,
  timezone = "UTC",
): string {
  if (input === null || input === undefined || input === "") return MISSING_VALUE;
  const d = input instanceof Date ? input : new Date(input);
  if (Number.isNaN(d.getTime())) return MISSING_VALUE;
  try {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: timezone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).formatToParts(d);
    const y = parts.find((p) => p.type === "year")?.value ?? "";
    const m = parts.find((p) => p.type === "month")?.value ?? "";
    const day = parts.find((p) => p.type === "day")?.value ?? "";
    return `${y}-${m}-${day}`;
  } catch {
    return d.toISOString().slice(0, 10);
  }
}

/**
 * Formats time (`HH:MM:SS`) with explicit timezone label when requested.
 */
export function formatTerminalTime(
  input: Date | string | number | null | undefined,
  options: { timezone?: string; includeZone?: boolean } = {},
): string {
  if (input === null || input === undefined || input === "") return MISSING_VALUE;
  const d = input instanceof Date ? input : new Date(input);
  if (Number.isNaN(d.getTime())) return MISSING_VALUE;
  const { timezone = "UTC", includeZone = false } = options;
  try {
    const time = new Intl.DateTimeFormat("en-GB", {
      timeZone: timezone,
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    }).format(d);
    return includeZone ? `${time} ${timezone === "UTC" ? "UTC" : timezone.split("/").pop()}` : time;
  } catch {
    return d.toISOString().slice(11, 19);
  }
}
