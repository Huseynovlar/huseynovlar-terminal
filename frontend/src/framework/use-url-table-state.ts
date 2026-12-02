import { useCallback, useMemo } from "react";

import { useLocation, useNavigate } from "@tanstack/react-router";

import type { DataTableSortState, SortDirection } from "@/components/core";

export interface TerminalUrlParams {
  sort?: string;
  dir?: SortDirection;
  q?: string;
  period?: string;
  broker?: string;
  account?: string;
  robot?: string;
  tab?: string;
  page?: string;
}

/**
 * Unified URL state hook (fix-chunk-1 §5.2):
 * Synchronizes `?sort=&dir=&q=&period=&broker=&account=&robot=&tab=&page=` directly with browser URL
 * so server sorting/filtering and browser Back button restore the exact screen state.
 */
export function useUrlTableState(defaults: Partial<TerminalUrlParams> = {}) {
  const location = useLocation();
  const navigate = useNavigate();

  const params = useMemo<TerminalUrlParams>(() => {
    const sp = new URLSearchParams(location.searchStr ?? "");
    let saved: Record<string, string> = {};
    if (typeof window !== "undefined" && Array.from(sp.keys()).length === 0) {
      try {
        const raw = window.sessionStorage.getItem(`route_filters:${location.pathname}`);
        if (raw) saved = JSON.parse(raw) as Record<string, string>;
      } catch {
        // ignore
      }
    }
    const pick = (k: string, def?: string) => sp.get(k) ?? saved[k] ?? def;
    const rawDir = pick("dir");
    return {
      sort: pick("sort", defaults.sort),
      dir: rawDir === "asc" || rawDir === "desc" ? rawDir : defaults.dir,
      q: pick("q", defaults.q),
      period: pick("period", defaults.period),
      broker: pick("broker", defaults.broker),
      account: pick("account", defaults.account),
      robot: pick("robot", defaults.robot),
      tab: pick("tab", defaults.tab),
      page: pick("page", defaults.page),
    };
  }, [
    location.pathname,
    location.searchStr,
    defaults.sort,
    defaults.dir,
    defaults.q,
    defaults.period,
    defaults.broker,
    defaults.account,
    defaults.robot,
    defaults.tab,
    defaults.page,
  ]);

  const setParams = useCallback(
    (patch: Partial<TerminalUrlParams>) => {
      const sp = new URLSearchParams(location.searchStr ?? "");
      for (const [k, v] of Object.entries(patch)) {
        if (v === undefined || v === null || v === "") {
          sp.delete(k);
        } else {
          sp.set(k, String(v));
        }
      }
      const nextSearch: Record<string, string> = {};
      sp.forEach((value, key) => {
        nextSearch[key] = value;
      });
      if (typeof window !== "undefined") {
        try {
          if (Object.keys(nextSearch).length > 0) {
            window.sessionStorage.setItem(`route_filters:${location.pathname}`, JSON.stringify(nextSearch));
          } else {
            window.sessionStorage.removeItem(`route_filters:${location.pathname}`);
          }
        } catch {
          // ignore
        }
      }
      void navigate({
        to: location.pathname as never,
        search: nextSearch as never,
        replace: true,
      });
    },
    [location.pathname, location.searchStr, navigate],
  );

  const sortState: DataTableSortState | null = params.sort
    ? { field: params.sort, dir: params.dir ?? "desc" }
    : null;

  const setSort = useCallback(
    (next: DataTableSortState) => {
      setParams({ sort: next.field, dir: next.dir });
    },
    [setParams],
  );

  return { params, setParams, sortState, setSort };
}
