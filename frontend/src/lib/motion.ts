import { useEffect, useState } from "react";

import { MOTION_DURATION_MS, MOTION_EASING, MOTION_GEOMETRY, type MotionMode } from "../design-system/tokens/index.ts";

export { MOTION_DURATION_MS, MOTION_EASING, MOTION_GEOMETRY, type MotionMode };

export type MotionDurationToken = keyof typeof MOTION_DURATION_MS;

const VALID_MOTION_MODES: readonly MotionMode[] = ["standard", "fast", "reduced", "off"];

export function isMotionMode(value: unknown): value is MotionMode {
  return typeof value === "string" && (VALID_MOTION_MODES as readonly string[]).includes(value);
}

export function prefersSystemReducedMotion(): boolean {
  if (typeof window === "undefined") return false;
  try {
    return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  } catch {
    return false;
  }
}

/**
 * Central effective motion mode policy (MD §31.3):
 * - System `prefers-reduced-motion: reduce` takes precedence over `standard` and `fast` -> `reduced`.
 * - Explicit `off` remains `off`.
 */
export function resolveEffectiveMotionMode(
  preference: MotionMode = "standard",
  systemReduced: boolean = prefersSystemReducedMotion(),
): MotionMode {
  if (preference === "off") return "off";
  if (systemReduced) return "reduced";
  return preference;
}

/**
 * Computes effective duration in milliseconds for JS/WAAPI/Canvas consumers from the same
 * normative token source as CSS (`--motion-*`).
 */
export function getMotionDurationMs(
  token: MotionDurationToken,
  mode: MotionMode = getCurrentEffectiveMotionMode(),
): number {
  const base = MOTION_DURATION_MS[token];
  if (base === 0 || mode === "off") return 0;
  if (mode === "fast") return Math.round(base * 0.5);
  if (mode === "reduced") {
    if (token === "workspace" || token === "priceFlash") return 0;
    return Math.min(base, MOTION_DURATION_MS.micro);
  }
  return base;
}

export function getCurrentEffectiveMotionMode(): MotionMode {
  if (typeof document === "undefined") return "standard";
  const root = document.documentElement;
  const attr = root.getAttribute("data-motion-mode");
  if (isMotionMode(attr)) {
    return resolveEffectiveMotionMode(attr);
  }
  if (root.classList.contains("reduced-motion") || root.getAttribute("data-reduced-motion") === "true") {
    return "off";
  }
  return resolveEffectiveMotionMode("standard");
}

export function isReducedMotionEnabled(): boolean {
  const mode = getCurrentEffectiveMotionMode();
  return mode === "reduced" || mode === "off";
}

export function applyMotionModeToDom(
  preference: MotionMode,
  systemReduced: boolean = prefersSystemReducedMotion(),
): MotionMode {
  const effective = resolveEffectiveMotionMode(preference, systemReduced);
  if (typeof document === "undefined") return effective;
  const root = document.documentElement;
  root.setAttribute("data-motion-pref", preference);
  root.setAttribute("data-motion-mode", effective);
  if (effective === "off") {
    root.setAttribute("data-reduced-motion", "true");
    root.classList.add("reduced-motion");
  } else {
    root.removeAttribute("data-reduced-motion");
    root.classList.remove("reduced-motion");
  }
  return effective;
}

/**
 * Backward-compatible legacy helper (`applyReducedMotionToDom`).
 */
export function applyReducedMotionToDom(enabled: boolean): void {
  applyMotionModeToDom(enabled ? "off" : "standard");
}

/**
 * React hook subscribing to effective motion mode (DOM attribute + OS prefers-reduced-motion).
 */
export function useEffectiveMotionMode(): MotionMode {
  const [mode, setMode] = useState<MotionMode>(() => getCurrentEffectiveMotionMode());

  useEffect(() => {
    if (typeof window === "undefined" || typeof document === "undefined") return;
    const sync = () => setMode(getCurrentEffectiveMotionMode());
    sync();

    const mql = window.matchMedia?.("(prefers-reduced-motion: reduce)");
    const onMediaChange = () => {
      const prefAttr = document.documentElement.getAttribute("data-motion-pref");
      const pref: MotionMode = isMotionMode(prefAttr) ? prefAttr : "standard";
      applyMotionModeToDom(pref, mql?.matches ?? false);
      sync();
    };
    mql?.addEventListener?.("change", onMediaChange);

    const observer = new MutationObserver(sync);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-motion-mode", "data-reduced-motion", "class"],
    });

    return () => {
      mql?.removeEventListener?.("change", onMediaChange);
      observer.disconnect();
    };
  }, []);

  return mode;
}

/**
 * Keeps an element mounted during its CSS exit transition so closing animations
 * (menus, modals, drawers, inspectors) play cleanly, support rapid re-open/cancel,
 * and unmount immediately when effective duration is 0ms (MD §31.3).
 */
export function useAnimatedPresence(
  open: boolean,
  exitTokenOrMs: MotionDurationToken | number = "standard",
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
    const effectiveMs =
      typeof exitTokenOrMs === "number"
        ? getCurrentEffectiveMotionMode() === "off"
          ? 0
          : getCurrentEffectiveMotionMode() === "fast"
            ? Math.round(exitTokenOrMs * 0.5)
            : getCurrentEffectiveMotionMode() === "reduced"
              ? Math.min(exitTokenOrMs, MOTION_DURATION_MS.micro)
              : exitTokenOrMs
        : getMotionDurationMs(exitTokenOrMs);

    if (effectiveMs <= 0) {
      setMounted(false);
      setExiting(false);
      return;
    }
    setExiting(true);
    const timer = window.setTimeout(() => {
      setMounted(false);
      setExiting(false);
    }, effectiveMs);
    return () => window.clearTimeout(timer);
  }, [open, mounted, exitTokenOrMs]);

  return { mounted, exiting };
}

/**
 * Returns true when optional quote flash visual feedback is enabled by both
 * the user `quote_flash` preference (`data-quote-flash !== "off"`) and the
 * effective motion mode (`priceFlash > 0ms`).
 */
export function isQuoteFlashEnabled(): boolean {
  if (typeof document !== "undefined" && document.documentElement.getAttribute("data-quote-flash") === "off") {
    return false;
  }
  return getMotionDurationMs("priceFlash") > 0;
}

/**
 * Coalesces ResizeObserver notifications to at most one `requestAnimationFrame`
 * per display refresh (native 60/120/144+ Hz, zero artificial cap), skips work
 * while `document.hidden`, and cancels pending frames on cleanup (MD §31.4).
 */
export function observeResizeRaf(
  element: Element,
  onResize: (entry?: ResizeObserverEntry) => void,
): () => void {
  if (typeof ResizeObserver === "undefined") return () => undefined;
  let rafId: number | null = null;
  let lastEntry: ResizeObserverEntry | undefined;

  const ro = new ResizeObserver((entries) => {
    lastEntry = entries[0];
    if (typeof document !== "undefined" && document.hidden) return;
    if (rafId !== null) return;
    if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
      rafId = window.requestAnimationFrame(() => {
        rafId = null;
        if (typeof document !== "undefined" && document.hidden) return;
        onResize(lastEntry);
      });
    } else {
      onResize(lastEntry);
    }
  });
  ro.observe(element);

  return () => {
    if (rafId !== null && typeof window !== "undefined" && typeof window.cancelAnimationFrame === "function") {
      window.cancelAnimationFrame(rafId);
      rafId = null;
    }
    ro.disconnect();
  };
}

/**
 * Unified Apache ECharts animation option obeying effective motion mode (`0ms` in reduced/off).
 */
export function getEChartsAnimationOption(opts?: { initialMs?: number; updateMs?: number }) {
  const mode = getCurrentEffectiveMotionMode();
  const disabled = mode === "reduced" || mode === "off";
  const factor = mode === "fast" ? 0.5 : 1;
  const initialMs = Math.round((opts?.initialMs ?? MOTION_DURATION_MS.workspace) * factor);
  const updateMs = Math.round((opts?.updateMs ?? MOTION_DURATION_MS.standard) * factor);
  return {
    animation: !disabled,
    animationDuration: disabled ? 0 : initialMs,
    animationEasing: "cubicOut" as const,
    animationDurationUpdate: disabled ? 0 : updateMs,
    animationEasingUpdate: "cubicOut" as const,
  };
}
