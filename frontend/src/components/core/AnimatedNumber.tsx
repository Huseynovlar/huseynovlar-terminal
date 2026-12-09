import * as React from "react";

export interface AnimatedNumberProps {
  value: number;
  format: (value: number) => string;
  /** Retained for backward compatibility; financial values render immediately without count-up (MD §31.4). */
  durationMs?: number;
  className?: string;
}

/**
 * Financial numeric display preserving existing `AnimatedNumber` import contract.
 * Per TERMINAL_DESIGN_SYSTEM.md §31.4, financial values (Balance, Equity, P&L, quotes)
 * MUST display the exact new value immediately without count-up interpolation or delay.
 */
export const AnimatedNumber = React.memo(function AnimatedNumber({
  value,
  format,
  className,
}: AnimatedNumberProps) {
  const safeValue = Number.isFinite(value) ? value : 0;
  return (
    <span className={className ? `financial-number tabular-nums ${className}` : "financial-number tabular-nums"}>
      {format(safeValue)}
    </span>
  );
});
