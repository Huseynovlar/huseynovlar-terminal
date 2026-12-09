import * as React from "react";

import { cn } from "cn";

export interface SplitterProps {
  /** 'vertical' splits left/right panes; 'horizontal' splits top/bottom panes */
  orientation: "vertical" | "horizontal";
  /** Current controlled size in CSS px of the resized pane */
  value: number;
  min: number;
  max: number;
  defaultSize: number;
  /** Invert delta when resizing a right-docked or bottom-docked pane */
  reverse?: boolean;
  /** Called during drag for immediate 0ms visual feedback (MD §31.2) */
  onResize: (nextSize: number) => void;
  /** Called once on pointerup / keyboard change to persist size (MD §12) */
  onCommit?: (finalSize: number) => void;
  /** Double-click resets to defaultSize */
  onReset?: () => void;
  label?: string;
  className?: string;
}

/**
 * Institutional Splitter (MD §12, §31.2):
 * - Visible line 1px, interactive hit area 6px, hover primary `#2563EB`.
 * - 0ms artificial lag during pointer drag; commits persistence on drag end.
 * - Double-click resets to defaultSize.
 * - Full keyboard resizing (Arrow keys ±12px, Shift+Arrow ±36px, Home=min, End=max, Enter=reset).
 */
export function Splitter({
  orientation,
  value,
  min,
  max,
  defaultSize,
  reverse = false,
  onResize,
  onCommit,
  onReset,
  label = "Изменить размер панели",
  className,
}: SplitterProps) {
  const [dragging, setDragging] = React.useState(false);
  const latestSizeRef = React.useRef(value);
  latestSizeRef.current = value;
  const dragCleanupRef = React.useRef<(() => void) | null>(null);

  React.useEffect(() => {
    return () => {
      dragCleanupRef.current?.();
      dragCleanupRef.current = null;
    };
  }, []);

  const clamp = React.useCallback((n: number) => Math.max(min, Math.min(max, Math.round(n))), [min, max]);

  const handlePointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    dragCleanupRef.current?.();
    const startCoord = orientation === "vertical" ? event.clientX : event.clientY;
    const startSize = latestSizeRef.current;
    setDragging(true);
    let rafId: number | null = null;

    const flushResize = () => {
      rafId = null;
      onResize(latestSizeRef.current);
    };

    const onMove = (moveEvent: PointerEvent) => {
      const currentCoord = orientation === "vertical" ? moveEvent.clientX : moveEvent.clientY;
      const rawDelta = currentCoord - startCoord;
      const next = clamp(startSize + (reverse ? -rawDelta : rawDelta));
      if (next === latestSizeRef.current) return;
      latestSizeRef.current = next;
      if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
        if (rafId === null) {
          rafId = window.requestAnimationFrame(flushResize);
        }
      } else {
        onResize(next);
      }
    };

    const cleanup = (commit: boolean) => {
      if (rafId !== null && typeof window !== "undefined" && typeof window.cancelAnimationFrame === "function") {
        window.cancelAnimationFrame(rafId);
        rafId = null;
      }
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      if (dragCleanupRef.current === unmountCleanup) {
        dragCleanupRef.current = null;
      }
      if (commit) {
        setDragging(false);
        onResize(latestSizeRef.current);
        onCommit?.(latestSizeRef.current);
      }
    };

    const onUp = () => cleanup(true);
    const unmountCleanup = () => cleanup(false);

    dragCleanupRef.current = unmountCleanup;
    window.addEventListener("pointermove", onMove, { passive: true });
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const step = event.shiftKey ? 36 : 12;
    let next: number | null = null;

    if (orientation === "vertical") {
      if (event.key === "ArrowLeft") next = clamp(value + (reverse ? step : -step));
      else if (event.key === "ArrowRight") next = clamp(value + (reverse ? -step : step));
    } else {
      if (event.key === "ArrowUp") next = clamp(value + (reverse ? step : -step));
      else if (event.key === "ArrowDown") next = clamp(value + (reverse ? -step : step));
    }

    if (event.key === "Home") next = min;
    else if (event.key === "End") next = max;
    else if (event.key === "Enter") next = defaultSize;

    if (next !== null) {
      event.preventDefault();
      onResize(next);
      onCommit?.(next);
    }
  };

  const handleDoubleClick = () => {
    if (onReset) {
      onReset();
    } else {
      onResize(defaultSize);
      onCommit?.(defaultSize);
    }
  };

  const isVertical = orientation === "vertical";

  return (
    <div
      role="separator"
      tabIndex={0}
      aria-label={label}
      aria-orientation={orientation}
      aria-valuenow={Math.round(value)}
      aria-valuemin={min}
      aria-valuemax={max}
      onPointerDown={handlePointerDown}
      onKeyDown={handleKeyDown}
      onDoubleClick={handleDoubleClick}
      className={cn(
        "group relative z-10 shrink-0 select-none outline-none focus-visible:ring-1 focus-visible:ring-[var(--focus-ring)]",
        isVertical
          ? "w-[var(--splitter-hit-area)] -mx-[2.5px] cursor-col-resize"
          : "h-[var(--splitter-hit-area)] -my-[2.5px] cursor-row-resize",
        className,
      )}
    >
      <span
        aria-hidden="true"
        className={cn(
          "pointer-events-none absolute transition-colors duration-[var(--motion-micro)]",
          isVertical
            ? "inset-y-0 left-1/2 w-[var(--splitter-line)] -translate-x-1/2"
            : "inset-x-0 top-1/2 h-[var(--splitter-line)] -translate-y-1/2",
          dragging
            ? "bg-[var(--color-primary)]"
            : "bg-[var(--border-default)] group-hover:bg-[var(--color-primary)] group-focus-visible:bg-[var(--color-primary)]",
        )}
      />
    </div>
  );
}
