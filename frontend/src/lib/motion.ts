import { useEffect, useState } from "react";

/**
 * Runtime helpers for the Huseynovlar Apple-Style Institutional Motion System.
 * Used by JS-driven animation engines (Apache ECharts, MapLibre flyTo) and
 * enter/exit presence hooks so everything immediately respects
 * "Минимум анимаций" (.reduced-motion / data-reduced-motion) and OS prefers-reduced-motion.
 */

export function isReducedMotionEnabled(): boolean {
  if (typeof window === "undefined" || typeof document === "undefined") return false;
  const root = document.documentElement;
  if (root.classList.contains("reduced-motion") || root.getAttribute("data-reduced-motion") === "true") {
    return true;
  }
  try {
    return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  } catch {
    return false;
  }
}

export function applyReducedMotionToDom(enabled: boolean): void {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  if (enabled) {
    root.setAttribute("data-reduced-motion", "true");
    root.classList.add("reduced-motion");
  } else {
    root.removeAttribute("data-reduced-motion");
    root.classList.remove("reduced-motion");
  }
}

/**
 * Keeps an element mounted during its CSS exit transition so closing animations
 * (menus, modals, drawers, inspectors, command bar) play smoothly instead of snapping out.
 * Instant unmount when reduced-motion is enabled.
 */
export function useAnimatedPresence(
  open: boolean,
  exitMs = 180,
): { mounted: boolean; exiting: boolean } {
  const [mounted, setMounted] = useState(open);
  const [exiting, setExiting] = useState(false);

  useEffect(() => {
    if (open) {
      setMounted(true);
      setExiting(false);
      return;
    }
    if (!mounted) return;
    if (isReducedMotionEnabled() || exitMs <= 0) {
      setMounted(false);
      setExiting(false);
      return;
    }
    setExiting(true);
    const timer = window.setTimeout(() => {
      setMounted(false);
      setExiting(false);
    }, exitMs);
    return () => window.clearTimeout(timer);
  }, [open, mounted, exitMs]);

  return { mounted, exiting };
}

/**
 * Unified Apple-style Apache ECharts animation option (`cubicOut`, 0ms in reduced-motion).
 * Spread into any direct `chart.setOption({ ...getEChartsAnimationOption(), ... })` call.
 */
export function getEChartsAnimationOption(opts?: { initialMs?: number; updateMs?: number }) {
  const reduced = isReducedMotionEnabled();
  const initialMs = opts?.initialMs ?? 480;
  const updateMs = opts?.updateMs ?? 300;
  return {
    animation: !reduced,
    animationDuration: reduced ? 0 : initialMs,
    animationEasing: "cubicOut" as const,
    animationDurationUpdate: reduced ? 0 : updateMs,
    animationEasingUpdate: "cubicOut" as const,
  };
}

