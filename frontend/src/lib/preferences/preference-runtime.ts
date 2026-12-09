import { applyFont } from "@/lib/fonts/font-runtime";
import { applyMotionModeToDom, type MotionMode } from "@/lib/motion";

import { PREFERENCE_REGISTRY, type PreferenceKey, type PreferenceValueMap } from "./preferences-config";
import type { ResolvedThemeMode } from "./theme";
import { applyThemeMode } from "./theme-utils";

export function applyUiScaleToDom(scale: PreferenceValueMap["ui_scale"]): void {
  if (typeof document === "undefined") return;
  const pct = Number.parseInt(scale, 10);
  const safePct = Number.isFinite(pct) && pct >= 90 && pct <= 150 ? pct : 100;
  const root = document.documentElement;
  root.setAttribute("data-ui-scale", String(safePct));
  root.style.setProperty("--ui-scale", String(safePct / 100));
  root.style.fontSize = safePct === 100 ? "" : `${safePct}%`;
}

export function applyPreference<K extends PreferenceKey>(
  key: K,
  value: PreferenceValueMap[K],
): ResolvedThemeMode | undefined {
  if (key === "theme_mode") {
    return applyThemeMode(value as PreferenceValueMap["theme_mode"]);
  }

  if (key === "font") {
    applyFont(value as PreferenceValueMap["font"]);
    return undefined;
  }

  if (key === "motion_mode") {
    applyMotionModeToDom(value as MotionMode);
    return undefined;
  }

  if (key === "ui_scale") {
    applyUiScaleToDom(value as PreferenceValueMap["ui_scale"]);
    return undefined;
  }

  if (typeof document !== "undefined") {
    document.documentElement.setAttribute(PREFERENCE_REGISTRY[key].attribute, value);
  }
  return undefined;
}
