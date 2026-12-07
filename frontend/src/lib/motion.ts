/**
 * Runtime helpers for the Huseynovlar Institutional Motion System.
 * Used by JS-driven animation engines (Apache ECharts, MapLibre flyTo, exit timers)
 * so they immediately respect "Минимум анимаций" (.reduced-motion / data-reduced-motion)
 * and system prefers-reduced-motion.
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
