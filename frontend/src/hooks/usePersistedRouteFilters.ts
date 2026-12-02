import { useCallback, useEffect, useState } from "react";

export type RouteFilterValues = Record<string, string>;

const STORAGE_PREFIX = "route_filters:";

function storageKeyForPath(pathname: string): string {
  return `${STORAGE_PREFIX}${pathname}`;
}

export function readSavedRouteFilters(pathname: string): RouteFilterValues {
  if (typeof window === "undefined") return {};
  try {
    const raw = window.sessionStorage.getItem(storageKeyForPath(pathname));
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const out: RouteFilterValues = {};
      for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof v === "string" && v !== "") out[k] = v;
      }
      return out;
    }
  } catch {
    // ignore
  }
  return {};
}

export function buildPathWithSavedFilters(fallbackPath: string): string {
  const saved = readSavedRouteFilters(fallbackPath);
  const qs = new URLSearchParams(saved).toString();
  return qs ? `${fallbackPath}?${qs}` : fallbackPath;
}

/**
 * Global DRY hook (Post-Fix 3 §8.4):
 * Synchronizes all page filters (category, tab, q, env, period, sort, dir, page, etc.)
 * with URL Query Params (`history.replaceState`) AND `sessionStorage` (`route_filters:<pathname>`),
 * so returning via `← Назад` or reopening the route always restores exact filter state.
 */
export function usePersistedRouteFilters<T extends RouteFilterValues>(defaults: T) {
  const pathname = typeof window !== "undefined" ? window.location.pathname : "";

  const [filters, setFiltersState] = useState<T>(() => {
    if (typeof window === "undefined") return { ...defaults };
    const sp = new URLSearchParams(window.location.search);
    const hasUrlParams = Array.from(sp.keys()).length > 0;
    const saved = hasUrlParams ? {} : readSavedRouteFilters(window.location.pathname);

    const next: RouteFilterValues = { ...defaults };
    for (const key of Object.keys(defaults)) {
      const urlVal = sp.get(key);
      if (urlVal !== null) {
        next[key] = urlVal;
      } else if (saved[key] !== undefined) {
        next[key] = saved[key];
      }
    }
    return next as T;
  });

  // Sync filters to URL (replaceState, never pollutes history stack) and sessionStorage
  useEffect(() => {
    if (typeof window === "undefined") return;
    const sp = new URLSearchParams(window.location.search);
    const toStore: RouteFilterValues = {};

    for (const [key, val] of Object.entries(filters)) {
      const defVal = defaults[key];
      if (!val || val === defVal) {
        sp.delete(key);
      } else {
        sp.set(key, val);
        toStore[key] = val;
      }
    }

    try {
      if (Object.keys(toStore).length > 0) {
        window.sessionStorage.setItem(storageKeyForPath(pathname), JSON.stringify(toStore));
      } else {
        window.sessionStorage.removeItem(storageKeyForPath(pathname));
      }
    } catch {
      // ignore storage quota errors
    }

    const nextQs = sp.toString();
    const targetUrl = `${window.location.pathname}${nextQs ? `?${nextQs}` : ""}${window.location.hash}`;
    const currentUrl = `${window.location.pathname}${window.location.search}${window.location.hash}`;
    if (targetUrl !== currentUrl) {
      window.history.replaceState(window.history.state, "", targetUrl);
    }
  }, [filters, pathname]); // eslint-disable-line react-hooks/exhaustive-deps

  const setFilter = useCallback(<K extends keyof T>(key: K, value: T[K]) => {
    setFiltersState((prev) => (prev[key] === value ? prev : { ...prev, [key]: value }));
  }, []);

  const patchFilters = useCallback((patch: Partial<T>) => {
    setFiltersState((prev) => ({ ...prev, ...patch }));
  }, []);

  const resetFilters = useCallback(() => {
    setFiltersState({ ...defaults });
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  return { filters, setFilter, patchFilters, resetFilters };
}
