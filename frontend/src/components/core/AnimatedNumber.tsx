import * as React from "react";

import { isReducedMotionEnabled } from "@/lib/motion";

export interface AnimatedNumberProps {
  value: number;
  format: (value: number) => string;
  durationMs?: number;
  className?: string;
}

/**
 * Apple-style smooth KPI number interpolation (`240ms cubicOut`, strictly `tabular-nums`).
 * - Used for large portfolio/account totals (`Total Net Worth`, `Balance`, `Equity`, `PnL`)
 *   when switching accounts, periods, or receiving summary updates.
 * - Never used on high-frequency MT5 ticks/DOM (which stay strictly 0ms).
 * - Instant snap when `reduced-motion` is active.
 */
export const AnimatedNumber = React.memo(function AnimatedNumber({
  value,
  format,
  durationMs = 240,
  className,
}: AnimatedNumberProps) {
  const safeTarget = Number.isFinite(value) ? value : 0;
  const [displayValue, setDisplayValue] = React.useState<number>(safeTarget);
  const currentRef = React.useRef<number>(safeTarget);
  const rafRef = React.useRef<number | null>(null);

  React.useEffect(() => {
    const startVal = currentRef.current;
    if (
      startVal === safeTarget ||
      !Number.isFinite(startVal) ||
      isReducedMotionEnabled() ||
      durationMs <= 0
    ) {
      currentRef.current = safeTarget;
      setDisplayValue(safeTarget);
      return;
    }

    if (rafRef.current !== null) {
      window.cancelAnimationFrame(rafRef.current);
    }

    const startTime = performance.now();
    const delta = safeTarget - startVal;

    const tick = (now: number) => {
      const t = Math.min(1, (now - startTime) / durationMs);
      // Cubic-out deceleration matching Apple motion curve
      const eased = 1 - Math.pow(1 - t, 3);
      const next = t >= 1 ? safeTarget : startVal + delta * eased;
      currentRef.current = next;
      setDisplayValue(next);
      if (t < 1) {
        rafRef.current = window.requestAnimationFrame(tick);
      } else {
        rafRef.current = null;
      }
    };

    rafRef.current = window.requestAnimationFrame(tick);
    return () => {
      if (rafRef.current !== null) {
        window.cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    };
  }, [safeTarget, durationMs]);

  return <span className={className ? `tabular-nums ${className}` : "tabular-nums"}>{format(displayValue)}</span>;
});
