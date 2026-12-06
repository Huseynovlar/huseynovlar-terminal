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

// ---------------------------------------------------------------------------
// Global Stateful In-App Navigation Stack (Bug-4 §5)
// ---------------------------------------------------------------------------

const NAV_STACK_KEY = "ht:inapp-nav-stack:v1";
const NAV_STACK_EVENT = "ht:nav-stack-changed";

let _topLevelFlag = false;
let _backNavFlag = false;

function readNavStack(): string[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.sessionStorage.getItem(NAV_STACK_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string" && x.length > 0) : [];
  } catch {
    return [];
  }
}

function writeNavStack(stack: string[]): void {
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage.setItem(NAV_STACK_KEY, JSON.stringify(stack.slice(-25)));
    window.dispatchEvent(new CustomEvent(NAV_STACK_EVENT));
  } catch {
    // ignore storage quota errors
  }
}

/** Call on top-level sidebar clicks so the destination page has NO `← Назад` origin. */
export function markTopLevelNavigation(): void {
  _topLevelFlag = true;
  _backNavFlag = false;
  writeNavStack([]);
}

/** Call on route transitions (pathname + search) from the root layout shell. */
export function trackRouteTransition(pathname: string, searchStr = ""): void {
  if (typeof window === "undefined" || !pathname) return;
  const fullUrl = `${pathname}${searchStr || ""}`;
  const stack = readNavStack();

  if (_topLevelFlag) {
    _topLevelFlag = false;
    writeNavStack([fullUrl]);
    return;
  }

  if (_backNavFlag) {
    _backNavFlag = false;
    if (stack.length > 1) {
      stack.pop();
      stack[stack.length - 1] = fullUrl;
      writeNavStack(stack);
    } else {
      writeNavStack([fullUrl]);
    }
    return;
  }

  if (stack.length === 0) {
    writeNavStack([fullUrl]);
    return;
  }

  const lastUrl = stack[stack.length - 1]!;
  const lastPath = lastUrl.split("?")[0];
  if (lastPath === pathname) {
    // Same page filter/query update: keep origin intact and update current entry's query string
    stack[stack.length - 1] = fullUrl;
    writeNavStack(stack);
    return;
  }

  // If transitioning directly to the previous entry in stack (e.g., via Back or parent link),
  // unwind instead of pushing a cycle that causes Back -> Back loops.
  if (stack.length >= 2) {
    const prevPath = stack[stack.length - 2]!.split("?")[0];
    if (prevPath === pathname) {
      stack.pop();
      stack[stack.length - 1] = fullUrl;
      writeNavStack(stack);
      return;
    }
  }

  stack.push(fullUrl);
  writeNavStack(stack);
}

export function getInAppOriginUrl(): string | null {
  if (typeof window === "undefined") return null;
  const st = window.history.state as { from?: unknown } | null;
  if (st && typeof st.from === "string" && st.from.startsWith("/")) {
    return st.from;
  }
  const stack = readNavStack();
  if (stack.length > 1) {
    return stack[stack.length - 2] ?? null;
  }
  return null;
}

export function useHasInAppOrigin(): boolean {
  const [hasOrigin, setHasOrigin] = useState<boolean>(() => Boolean(getInAppOriginUrl()));

  useEffect(() => {
    const sync = () => setHasOrigin(Boolean(getInAppOriginUrl()));
    sync();
    window.addEventListener(NAV_STACK_EVENT, sync);
    window.addEventListener("popstate", sync);
    return () => {
      window.removeEventListener(NAV_STACK_EVENT, sync);
      window.removeEventListener("popstate", sync);
    };
  }, []);

  return hasOrigin;
}

export function navigateBackWithState(
  router: {
    history: { back: () => void };
    navigate: (opts: { to: never; search?: never; replace?: boolean }) => Promise<void> | void;
  },
  fallbackPath = "/dashboard",
): void {
  const origin = getInAppOriginUrl();
  if (origin) {
    _backNavFlag = true;
    const [originPath, originQs] = origin.split("?");
    const mergedParams: Record<string, string> = {
      ...readSavedRouteFilters(originPath || fallbackPath),
    };
    if (originQs) {
      const sp = new URLSearchParams(originQs);
      sp.forEach((v, k) => {
        mergedParams[k] = v;
      });
    }
    void router.navigate({
      to: (originPath || fallbackPath) as never,
      search: (Object.keys(mergedParams).length > 0 ? mergedParams : undefined) as never,
      replace: true,
    });
    return;
  }
  const saved = readSavedRouteFilters(fallbackPath);
  void router.navigate({
    to: fallbackPath as never,
    search: (Object.keys(saved).length > 0 ? saved : undefined) as never,
    replace: true,
  });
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
