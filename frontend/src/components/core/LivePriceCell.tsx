import * as React from "react";

import { cn } from "cn";

import { isReducedMotionEnabled } from "@/lib/motion";

export type PriceTickDirection = "up" | "down" | null;

/**
 * Tracks the previous numeric price tick for a given symbol and returns
 * a brief MT5-style flash direction (`"up"` | `"down"` | `null`) lasting `durationMs` (default 380ms).
 */
export function usePriceTickFlash(
  symbol: string,
  price: number | null | undefined,
  durationMs = 380,
): { direction: PriceTickDirection; flashKey: number } {
  const prevRef = React.useRef<{ sym: string; price: number } | null>(null);
  const [state, setState] = React.useState<{ direction: PriceTickDirection; flashKey: number }>({
    direction: null,
    flashKey: 0,
  });

  React.useEffect(() => {
    if (price == null || !Number.isFinite(price) || price <= 0) return;

    const prev = prevRef.current;
    if (!prev || prev.sym !== symbol) {
      prevRef.current = { sym: symbol, price };
      setState({ direction: null, flashKey: 0 });
      return;
    }

    if (price !== prev.price) {
      const dir: PriceTickDirection = price > prev.price ? "up" : "down";
      prevRef.current = { sym: symbol, price };
      setState((s) => ({ direction: dir, flashKey: s.flashKey + 1 }));

      const timer = window.setTimeout(() => {
        setState((s) => ({ ...s, direction: null }));
      }, durationMs);
      return () => window.clearTimeout(timer);
    }
  }, [symbol, price, durationMs]);

  return state;
}

export interface LivePriceCellProps {
  symbol: string;
  price: number | null | undefined;
  formatted?: string;
  prefix?: string;
  suffix?: string;
  fallback?: string;
  className?: string;
}

function defaultFormatPrice(val: number): string {
  if (val >= 1000) return val.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  if (val >= 10) return val.toFixed(2);
  if (val >= 1) return val.toFixed(4);
  if (val >= 0.01) return val.toFixed(5);
  return val.toFixed(7);
}

/**
 * MT5-style Live Price Cell (`<LivePriceCell />`):
 * - Price ticks UP -> clean emerald flash (`380ms ease-out`, GPU CSS animation).
 * - Price ticks DOWN -> clean rose flash (`380ms ease-out`, GPU CSS animation).
 * - Triggers CSS animation directly via DOM ref with ZERO extra React re-renders per tick.
 * - Strictly `font-mono tabular-nums`.
 */
export const LivePriceCell = React.memo(function LivePriceCell({
  symbol,
  price,
  formatted,
  prefix = "",
  suffix = "",
  fallback = "—",
  className,
}: LivePriceCellProps) {
  const spanRef = React.useRef<HTMLSpanElement | null>(null);
  const prevRef = React.useRef<{ sym: string; price: number } | null>(null);

  React.useEffect(() => {
    const el = spanRef.current;
    if (!el || price == null || !Number.isFinite(price) || price <= 0) return;

    const prev = prevRef.current;
    if (!prev || prev.sym !== symbol) {
      prevRef.current = { sym: symbol, price };
      el.classList.remove("ht-tick-up", "ht-tick-down");
      return;
    }

    if (price !== prev.price) {
      const cls = price > prev.price ? "ht-tick-up" : "ht-tick-down";
      prevRef.current = { sym: symbol, price };
      if (isReducedMotionEnabled()) {
        el.classList.remove("ht-tick-up", "ht-tick-down");
        return;
      }
      el.classList.remove("ht-tick-up", "ht-tick-down");
      // Force single reflow on this inline cell to restart CSS keyframe without React state churn
      void el.offsetWidth;
      el.classList.add(cls);
    }
  }, [symbol, price]);

  const display =
    formatted !== undefined
      ? formatted
      : price != null && Number.isFinite(price) && price > 0
        ? `${prefix}${defaultFormatPrice(price)}${suffix}`
        : fallback;

  return (
    <span
      ref={spanRef}
      className={cn(
        "inline-block rounded-[2px] px-1 py-px font-mono tabular-nums",
        className,
      )}
    >
      {display}
    </span>
  );
});
