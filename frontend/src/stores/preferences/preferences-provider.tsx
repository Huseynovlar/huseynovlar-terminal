import { createContext, use, useEffect, useState } from "react";

import { type StoreApi, useStore } from "zustand";

import { applyMotionModeToDom } from "@/lib/motion";
import {
  PREFERENCE_DEFAULTS,
  PREFERENCE_KEYS,
  PREFERENCE_REGISTRY,
  type PreferenceKey,
  type PreferenceValueMap,
  parsePreference,
} from "@/lib/preferences/preferences-config";
import { applyThemeMode, subscribeToSystemTheme } from "@/lib/preferences/theme-utils";

import { createPreferencesStore, type PreferencesState } from "./preferences-store";

const PreferencesStoreContext = createContext<StoreApi<PreferencesState> | null>(null);

function readDomPreference<K extends PreferenceKey>(key: K): PreferenceValueMap[K] {
  const definition = PREFERENCE_REGISTRY[key];
  const rawValue = document.documentElement.getAttribute(definition.attribute);

  return parsePreference(key, rawValue);
}

function readDomPreferences(): PreferenceValueMap {
  const values = { ...PREFERENCE_DEFAULTS };

  function assignPreference<K extends PreferenceKey>(key: K) {
    values[key] = readDomPreference(key);
  }

  for (const key of PREFERENCE_KEYS) assignPreference(key);
  return values;
}

export function PreferencesStoreProvider({
  children,
  initialValues,
}: {
  children: React.ReactNode;
  initialValues: PreferenceValueMap;
}) {
  const [store] = useState<StoreApi<PreferencesState>>(() => createPreferencesStore(initialValues));

  useEffect(() => {
    const domPrefs = readDomPreferences();
    store.setState({
      values: domPrefs,
      resolvedThemeMode: document.documentElement.classList.contains("dark") ? "dark" : "light",
      isSynced: true,
    });
    // Ensure motion_mode and ui_scale runtime side-effects are applied on mount
    store.getState().setPreference("motion_mode", domPrefs.motion_mode, { skipServerSync: true });
    store.getState().setPreference("ui_scale", domPrefs.ui_scale, { skipServerSync: true });

    const reducedMotionMql = window.matchMedia?.("(prefers-reduced-motion: reduce)");
    const onReducedMotionChange = () => {
      applyMotionModeToDom(store.getState().values.motion_mode, reducedMotionMql?.matches ?? false);
    };
    reducedMotionMql?.addEventListener?.("change", onReducedMotionChange);

    const onStorage = (event: StorageEvent) => {
      if (event.key !== "ht_appearance_sync_v1" || !event.newValue) return;
      try {
        const parsed = JSON.parse(event.newValue) as { patch?: Partial<PreferenceValueMap> };
        if (!parsed?.patch) return;
        for (const key of PREFERENCE_KEYS) {
          const val = parsed.patch[key];
          if (val !== undefined && val !== store.getState().values[key]) {
            store.getState().setPreference(key, val as never, { skipServerSync: true });
          }
        }
      } catch {
        // ignore malformed cross-window payloads
      }
    };
    window.addEventListener("storage", onStorage);
    return () => {
      reducedMotionMql?.removeEventListener?.("change", onReducedMotionChange);
      window.removeEventListener("storage", onStorage);
    };
  }, [store]);

  useEffect(() => {
    let unsubscribeMedia: (() => void) | undefined;
    let unlistenTauri: (() => void) | undefined;

    const applyAndNotify = () => {
      const resolved = applyThemeMode("system");
      store.setState({ resolvedThemeMode: resolved });
      window.dispatchEvent(new CustomEvent("ht:theme-changed", { detail: { theme: resolved } }));
    };

    const subscribeForMode = (mode: PreferenceValueMap["theme_mode"]) => {
      unsubscribeMedia?.();
      unsubscribeMedia = undefined;
      unlistenTauri?.();
      unlistenTauri = undefined;

      if (mode === "system") {
        unsubscribeMedia = subscribeToSystemTheme(applyAndNotify);
        // Optional Tauri native window theme change listener (macOS / Windows live OS toggle)
        const tauri = (window as unknown as { __TAURI__?: { window?: { getCurrentWindow?: () => { onThemeChanged?: (cb: () => void) => Promise<() => void> } } } }).__TAURI__;
        const curWin = tauri?.window?.getCurrentWindow?.();
        if (curWin?.onThemeChanged) {
          void curWin.onThemeChanged(() => applyAndNotify()).then((un) => {
            unlistenTauri = un;
          }).catch(() => {});
        }
      }
    };

    subscribeForMode(store.getState().values.theme_mode);

    const unsubscribeStore = store.subscribe((state, previousState) => {
      if (state.values.theme_mode !== previousState.values.theme_mode) {
        subscribeForMode(state.values.theme_mode);
      }
      if (state.resolvedThemeMode !== previousState.resolvedThemeMode) {
        window.dispatchEvent(new CustomEvent("ht:theme-changed", { detail: { theme: state.resolvedThemeMode } }));
      }
    });

    return () => {
      unsubscribeMedia?.();
      unlistenTauri?.();
      unsubscribeStore();
    };
  }, [store]);

  return <PreferencesStoreContext.Provider value={store}>{children}</PreferencesStoreContext.Provider>;
}

export function usePreferencesStore<T>(selector: (state: PreferencesState) => T): T {
  const store = use(PreferencesStoreContext) as StoreApi<PreferencesState> | null;
  if (!store) throw new Error("Missing PreferencesStoreProvider");
  return useStore(store, selector);
}
