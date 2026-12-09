import * as React from "react";

import { cn } from "cn";

import {
  formatFinancialCurrency,
  formatPrice,
  formatSignedPnL,
  MISSING_VALUE,
  type SupportedCurrency,
} from "./formatters";
import { getMotionDurationMs } from "@/lib/motion";

export interface FinancialNumberProps {
  value: number | null | undefined;
  formatted?: string;
  currency?: SupportedCurrency;
  decimals?: number;
  signed?: boolean;
  compact?: boolean;
  privacyMasked?: boolean;
  /** Semantic color mode: 'neutral' | 'signed' */
  tone?: "neutral" | "signed";
  /** Full uncompacted value for title tooltip */
  fullTitle?: string;
  className?: string;
}

/**
 * Tabular financial number display (MD §4, §18, §31.4):
 * - Inter + `tabular-nums lining-nums`, zero count-up lag.
 * - Missing values render `—`, never fake `0.00`.
 */
export function FinancialNumber({
  value,
  formatted,
  currency,
  decimals = 2,
  signed = false,
  compact = false,
  privacyMasked = false,
  tone = "neutral",
  fullTitle,
  className,
}: FinancialNumberProps) {
  const isMissing = value === null || value === undefined || !Number.isFinite(value);
  const text =
    formatted ??
    (currency
      ? formatFinancialCurrency(value, { currency, decimals, signed, compact, privacyMasked })
      : isMissing
        ? MISSING_VALUE
        : formatPrice(value, decimals));

  const toneClass =
    tone === "signed" && !isMissing && !privacyMasked
      ? value > 0
        ? "text-[var(--color-profit)]"
        : value < 0
          ? "text-[var(--color-loss)]"
          : "text-[var(--text-secondary)]"
      : isMissing
        ? "text-[var(--text-secondary)]"
        : "text-[var(--text-primary)]";

  return (
    <span title={fullTitle} className={cn("financial-number", toneClass, className)}>
      {text}
    </span>
  );
}

export interface PriceDisplayProps {
  value: number | null | undefined;
  precision?: number;
  /** Flash background briefly on price tick change when quote_flash=on and motion allows */
  flash?: boolean;
  className?: string;
}

/**
 * Live PriceDisplay with optional 300ms cell flash (MD §7, §31.2) — value updates immediately (0ms).
 */
export function PriceDisplay({ value, precision = 2, flash = true, className }: PriceDisplayProps) {
  const prevRef = React.useRef<number | null | undefined>(value);
  const [flashDir, setFlashDir] = React.useState<"up" | "down" | null>(null);

  React.useEffect(() => {
    const prev = prevRef.current;
    prevRef.current = value;
    if (!flash || typeof value !== "number" || !Number.isFinite(value) || typeof prev !== "number" || !Number.isFinite(prev)) {
      return;
    }
    if (value === prev) return;

    const quoteFlashOff =
      typeof document !== "undefined" && document.documentElement.getAttribute("data-quote-flash") === "off";
    const durMs = getMotionDurationMs("priceFlash");
    if (quoteFlashOff || durMs <= 0) return;

    setFlashDir(value > prev ? "up" : "down");
    const timer = window.setTimeout(() => setFlashDir(null), durMs);
    return () => window.clearTimeout(timer);
  }, [value, flash]);

  const text = formatPrice(value, precision);
  return (
    <span
      className={cn(
        "financial-number inline-block rounded-[2px] px-0.5 transition-colors duration-[var(--motion-price-flash)]",
        flashDir === "up" && "bg-[var(--bg-flash-up)] text-[var(--color-profit)]",
        flashDir === "down" && "bg-[var(--bg-flash-down)] text-[var(--color-loss)]",
        !flashDir && (text === MISSING_VALUE ? "text-[var(--text-secondary)]" : "text-[var(--text-primary)]"),
        className,
      )}
    >
      {text}
    </span>
  );
}

export interface PnLDisplayProps {
  value: number | null | undefined;
  currency?: SupportedCurrency;
  decimals?: number;
  compact?: boolean;
  privacyMasked?: boolean;
  className?: string;
}

/**
 * Signed P&L display with explicit +/- sign + semantic color (never color-only).
 */
export function PnLDisplay({
  value,
  currency = "USD",
  decimals = 2,
  compact = false,
  privacyMasked = false,
  className,
}: PnLDisplayProps) {
  const { text, direction, fullValue } = formatSignedPnL(value, { currency, decimals, compact, privacyMasked });
  const colorClass =
    direction === "up"
      ? "text-[var(--color-profit)]"
      : direction === "down"
        ? "text-[var(--color-loss)]"
        : "text-[var(--text-secondary)]";

  return (
    <span
      title={compact && fullValue !== text ? fullValue : undefined}
      className={cn("financial-number font-medium", colorClass, className)}
    >
      {text}
    </span>
  );
}
