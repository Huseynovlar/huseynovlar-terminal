import { getMotionDurationMs, isReducedMotionEnabled } from "@/lib/motion";

import type { ResolvedThemeMode, ThemeMode } from "./theme";

let themeTransitionTimer: number | null = null;

function resolveThemeMode(mode: ThemeMode): ResolvedThemeMode {
  if (mode === "system") {
    const prefersDark = typeof window !== "undefined" && window.matchMedia?.("(prefers-color-scheme: dark)")?.matches;
    return prefersDark ? "dark" : "light";
  }
  return mode === "dark" ? "dark" : "light";
}

export function applyThemeMode(mode: ThemeMode): ResolvedThemeMode {
  const resolved = resolveThemeMode(mode);
  const doc = document.documentElement;
  const prevResolved = doc.getAttribute("data-theme");
  const themeChanged = Boolean(prevResolved && prevResolved !== resolved);
  const durMs = getMotionDurationMs("standard");

  if (themeChanged && !isReducedMotionEnabled() && durMs > 0) {
    if (themeTransitionTimer !== null) {
      window.clearTimeout(themeTransitionTimer);
    }
    doc.classList.add("ht-theme-transition");
    themeTransitionTimer = window.setTimeout(() => {
      doc.classList.remove("ht-theme-transition");
      themeTransitionTimer = null;
    }, durMs);
  }

  doc.setAttribute("data-theme-mode", mode);
  doc.setAttribute("data-theme", resolved);
  doc.classList.toggle("dark", resolved === "dark");
  doc.style.colorScheme = resolved;
  return resolved;
}

export function subscribeToSystemTheme(onChange: (mode: ResolvedThemeMode) => void): () => void {
  if (typeof window === "undefined") return () => undefined;
  const media = window.matchMedia?.("(prefers-color-scheme: dark)");
  if (!media) return () => undefined;

  const listener = (event: MediaQueryListEvent) => {
    onChange(event.matches ? "dark" : "light");
  };

  media.addEventListener("change", listener);

  return () => {
    media.removeEventListener("change", listener);
  };
}
