import * as React from "react";

import { cn } from "cn";

export type PriceTickDirection = "up" | "down" | null;

/**
 * Tracks the previous numeric price tick for a given symbol and returns
 * a brief MT5-style flash direction (`"up"` | `"down"` | `null`) lasting `durationMs` (default 260ms).
 */
export function usePriceTickFlash(
  symbol: string,
  price: number | null | undefined,
  durationMs = 260,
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
 * - Price ticks UP -> brief green text + subtle green background flash (`220ms`).
 * - Price ticks DOWN -> brief red text + subtle red background flash (`220ms`).
 * - Strictly `font-mono tabular-nums`.
 */
export function LivePriceCell({
  symbol,
  price,
  formatted,
  prefix = "",
  suffix = "",
  fallback = "—",
  className,
}: LivePriceCellProps) {
  const { direction, flashKey } = usePriceTickFlash(symbol, price);

  const display =
    formatted !== undefined
      ? formatted
      : price != null && Number.isFinite(price) && price > 0
        ? `${prefix}${defaultFormatPrice(price)}${suffix}`
        : fallback;

  return (
    <span
      key={direction ? `${symbol}-${flashKey}` : symbol}
      className={cn(
        "inline-block rounded-[2px] px-1 py-px font-mono tabular-nums transition-colors duration-150",
        direction === "up" && "ht-tick-up",
        direction === "down" && "ht-tick-down",
        className,
      )}
    >
      {display}
    </span>
  );
}
