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
    const rawDir = sp.get("dir");
    return {
      sort: sp.get("sort") ?? defaults.sort,
      dir: rawDir === "asc" || rawDir === "desc" ? rawDir : defaults.dir,
      q: sp.get("q") ?? defaults.q,
      period: sp.get("period") ?? defaults.period,
      broker: sp.get("broker") ?? defaults.broker,
      account: sp.get("account") ?? defaults.account,
      robot: sp.get("robot") ?? defaults.robot,
      tab: sp.get("tab") ?? defaults.tab,
      page: sp.get("page") ?? defaults.page,
    };
  }, [
    location.searchStr,
    defaults.sort,
    defaults.dir,
    defaults.q,
    defaults.period,
    defaults.broker,
    defaults.account,
    defaults.robot,
    defaults.tab,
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
      void navigate({
        to: location.pathname as never,
        search: nextSearch as never,
        replace: false,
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
