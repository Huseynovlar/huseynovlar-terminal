import * as React from "react";

import { cn } from "cn";

import { getMotionDurationMs, isQuoteFlashEnabled } from "@/lib/motion";

export type PriceTickDirection = "up" | "down" | null;

/**
 * Tracks the previous numeric price tick for a given symbol and returns
 * a brief MT5-style flash direction (`"up"` | `"down"` | `null`) lasting
 * the normative `--motion-price-flash` duration (300ms standard, 150ms fast, 0ms reduced/off).
 */
export function usePriceTickFlash(
  symbol: string,
  price: number | null | undefined,
  durationMs?: number,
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
      if (!isQuoteFlashEnabled()) return;
      const effectiveMs = durationMs ?? getMotionDurationMs("priceFlash");
      if (effectiveMs <= 0) return;
      setState((s) => ({ direction: dir, flashKey: s.flashKey + 1 }));

      const timer = window.setTimeout(() => {
        setState((s) => ({ ...s, direction: null }));
      }, effectiveMs);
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
 * - Price ticks UP/DOWN -> brief 300ms (`--motion-price-flash`) visual flash, 0ms number update.
 * - Alternates twin CSS keyframes (`.ht-tick-up` / `.ht-tick-up-alt`) via DOM ref for
 *   ZERO forced synchronous reflow (`offsetWidth` eliminated) and ZERO extra React re-renders.
 * - Respects `quote_flash="off"` and `reduced`/`off` motion modes (MD §31.3–31.4).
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
  const altToggleRef = React.useRef(false);

  React.useEffect(() => {
    const el = spanRef.current;
    if (!el || price == null || !Number.isFinite(price) || price <= 0) return;

    const prev = prevRef.current;
    if (!prev || prev.sym !== symbol) {
      prevRef.current = { sym: symbol, price };
      el.classList.remove("ht-tick-up", "ht-tick-up-alt", "ht-tick-down", "ht-tick-down-alt");
      return;
    }

    if (price !== prev.price) {
      const up = price > prev.price;
      prevRef.current = { sym: symbol, price };
      if (!isQuoteFlashEnabled()) {
        el.classList.remove("ht-tick-up", "ht-tick-up-alt", "ht-tick-down", "ht-tick-down-alt");
        return;
      }
      altToggleRef.current = !altToggleRef.current;
      const nextCls = up
        ? altToggleRef.current
          ? "ht-tick-up-alt"
          : "ht-tick-up"
        : altToggleRef.current
          ? "ht-tick-down-alt"
          : "ht-tick-down";
      el.classList.remove("ht-tick-up", "ht-tick-up-alt", "ht-tick-down", "ht-tick-down-alt");
      el.classList.add(nextCls);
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
