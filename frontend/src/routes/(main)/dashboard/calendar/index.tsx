import { Fragment, memo, useCallback, useEffect, useMemo, useRef, useState } from "react";

import { createFileRoute, Link } from "@tanstack/react-router";
import { ArrowDown, ArrowUp, Clock, ExternalLink } from "lucide-react";

import { LastUpdatedMeta, SplitViewInspector, TableSkeleton } from "@/components/core";
import { CalendarFdaNowcastStrip } from "@/components/institutional/CalendarFdaNowcastStrip";
import { notify } from "@/components/ui/toast";
import { PageTabs, ScrollArea } from "@/design-system";
import { apiRequest } from "@/framework/api-client";
import { AssetLogo } from "@/framework/components/AssetLogo";
import { TerminalPageShell } from "@/framework/templates/TerminalPageShell";
import { useLiveEvents } from "@/framework/use-live-socket";
import { useAiPageContext } from "@/framework/use-ai-page-context";
import { useUrlTableState } from "@/framework/use-url-table-state";
import { formatTerminalDateTime } from "@/framework/use-utc-clock";

export const Route = createFileRoute("/(main)/dashboard/calendar/")({
  component: CalendarsHubPage,
});

export interface MacroCalendarEvent {
  id: string;
  title: string;
  currency: string;
  impact: string;
  actual?: string;
  forecast: string;
  previous: string;
  surprise?: string;
  surprise_dir?: "better" | "worse" | "neutral";
  event_time: string;
  affected_assets?: string[];
}

interface TokenUnlockItem {
  id: string;
  date: string;
  token: string;
  symbol: string;
  ticker: string;
  event_type: string;
  unlock_tokens: number;
  unlock_usd: number;
  pct_circulating: number;
  source: string;
  source_url: string;
}

interface EarningsItem {
  id: string;
  date: string;
  session: "BMO" | "AMC" | string;
  symbol: string;
  company_name: string;
  eps_estimate: number | null;
  eps_actual: number | null;
  revenue_estimate_b: number | null;
  revenue_actual_b: number | null;
  sec_url: string;
}

interface ExchangeHolidayItem {
  id: string;
  date: string;
  exchange: string;
  country?: string;
  kind?: "holiday" | "expiration" | string;
  name: string;
  status: string;
  impact: string;
}

interface CorporateEventItem {
  id: string;
  kind: "ipo" | "fda" | string;
  date: string;
  symbol: string;
  company: string;
  exchange: string;
  details: string;
  url: string;
}

type CalTab = "macro" | "earnings" | "unlocks" | "holidays" | "cleveland" | "fda";
type PeriodPreset = "today" | "tomorrow" | "this_week" | "next_week" | "month" | "year";
type EarningsSubFilter = "earnings" | "ipo" | "fda";
type HolidaySubFilter = "all" | "holiday" | "expiration";

const PERIOD_PRESETS: Array<{ id: PeriodPreset; label: string }> = [
  { id: "today", label: "Сегодня" },
  { id: "tomorrow", label: "Завтра" },
  { id: "this_week", label: "Эта неделя" },
  { id: "next_week", label: "След. неделя" },
  { id: "month", label: "Месяц" },
  { id: "year", label: "Весь год" },
];

const CURRENCY_FILTERS = ["ALL", "USD", "EUR", "GBP", "JPY", "CNY"] as const;

function getPresetRange(preset: PeriodPreset): { from: string; to: string } {
  const now = new Date();
  const utcDayStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const fmt = (d: Date) => d.toISOString().slice(0, 10);
  const addDays = (d: Date, n: number) => new Date(d.getTime() + n * 86_400_000);

  if (preset === "today") return { from: fmt(utcDayStart), to: fmt(utcDayStart) };
  if (preset === "tomorrow") {
    const t = addDays(utcDayStart, 1);
    return { from: fmt(t), to: fmt(t) };
  }
  if (preset === "this_week") {
    const dow = (utcDayStart.getUTCDay() + 6) % 7;
    const mon = addDays(utcDayStart, -dow);
    return { from: fmt(mon), to: fmt(addDays(mon, 6)) };
  }
  if (preset === "next_week") {
    const dow = (utcDayStart.getUTCDay() + 6) % 7;
    const nextMon = addDays(utcDayStart, 7 - dow);
    return { from: fmt(nextMon), to: fmt(addDays(nextMon, 6)) };
  }
  if (preset === "year") {
    const y = now.getUTCFullYear();
    return { from: `${y}-01-01`, to: `${y}-12-31` };
  }
  return { from: fmt(utcDayStart), to: fmt(addDays(utcDayStart, 30)) };
}

function ImpactBars({ impact }: { impact: string }) {
  const lvl = impact.toLowerCase() === "high" ? 3 : impact.toLowerCase() === "medium" ? 2 : 1;
  const activeColor = lvl === 3 ? "var(--color-loss)" : lvl === 2 ? "var(--color-warning)" : "var(--text-secondary)";
  return (
    <div className="inline-flex items-end gap-[2px]" title={impact}>
      {[1, 2, 3].map((bar) => (
        <span
          key={bar}
          className="w-[3px] rounded-[1px]"
          style={{
            height: `${bar * 4 + 2}px`,
            backgroundColor: bar <= lvl ? activeColor : "var(--border-subtle)",
          }}
        />
      ))}
    </div>
  );
}

function fmtUsdCompact(usd: number): string {
  if (!Number.isFinite(usd) || usd <= 0) return "—";
  if (usd >= 1e9) return `$${(usd / 1e9).toFixed(2)}B`;
  if (usd >= 1e6) return `$${(usd / 1e6).toFixed(1)}M`;
  return `$${usd.toLocaleString("en-US")}`;
}

function fmtCountdown(ms: number): string {
  if (ms <= 0) return "00:00:00";
  const totalSec = Math.floor(ms / 1000);
  const days = Math.floor(totalSec / 86400);
  const hrs = Math.floor((totalSec % 86400) / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  const hms = `${String(hrs).padStart(2, "0")}:${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
  return days > 0 ? `${days}д ${hms}` : hms;
}

function CalendarsHubPage() {
  const { params, setParams } = useUrlTableState({
    tab: "macro",
    period: "this_week",
    sort: "date",
    dir: "desc",
  });

  const tab = (["macro", "earnings", "unlocks", "holidays", "cleveland", "fda"].includes(params.tab ?? "macro")
    ? params.tab
    : "macro") as CalTab;
  const [selectedEvent, setSelectedEvent] = useState<{
    id?: string;
    title: string;
    date: string;
    currency?: string;
    impact?: string;
    actual?: string;
    forecast?: string;
    previous?: string;
    source?: string;
    sourceUrl?: string;
    symbol?: string;
    description?: string;
  } | null>(null);
  const urlSelectedId =
    typeof window !== "undefined" ? new URLSearchParams(window.location.search).get("selected") : null;
  const preset = (PERIOD_PRESETS.some((p) => p.id === params.period) ? params.period : "this_week") as PeriodPreset;
  const sortField = params.sort ?? (tab === "macro" ? "event_time" : "date");
  const sortDir = params.dir === "asc" ? "asc" : "desc";

  const [currency, setCurrency] = useState<string>("ALL");
  const [highOnly, setHighOnly] = useState(false);
  const [portfolioOnly, setPortfolioOnly] = useState(false);

  const [macroEvents, setMacroEvents] = useState<MacroCalendarEvent[]>([]);
  const [unlocks, setUnlocks] = useState<TokenUnlockItem[]>([]);
  const [earnings, setEarnings] = useState<EarningsItem[]>([]);
  const [earningsSub, setEarningsSub] = useState<EarningsSubFilter>("earnings");
  const [corporateEvents, setCorporateEvents] = useState<CorporateEventItem[]>([]);
  const [holidays, setHolidays] = useState<ExchangeHolidayItem[]>([]);
  const [holidaySub, setHolidaySub] = useState<HolidaySubFilter>("all");
  const [thinMarketToday, setThinMarketToday] = useState(false);
  const [holidayWarning, setHolidayWarning] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [lastUpdatedAt, setLastUpdatedAt] = useState<Date | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState<25 | 50 | 100>(50);

  useEffect(() => {
    setPage(1);
  }, [tab, preset, currency, highOnly, portfolioOnly, earningsSub, holidaySub, pageSize]);

  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 30_000);
    return () => window.clearInterval(id);
  }, []);

  const loadHolidays = useCallback(
    async (silent = false) => {
      if (!silent) setLoading(true);
      try {
        const year = new Date().getUTCFullYear();
        const validSort = ["date", "exchange", "name", "status"].includes(sortField) ? sortField : "date";
        const res = await apiRequest<{
          thin_market_today?: boolean;
          upcoming_48h_alert?: { warning_text?: string } | null;
          items: ExchangeHolidayItem[];
        }>(`/pro/calendar/holidays?year=${year}&kind=${holidaySub}&sort=${validSort}&dir=${sortDir}`);
        setHolidays(Array.isArray(res?.items) ? res.items : []);
        setThinMarketToday(Boolean(res?.thin_market_today));
        setHolidayWarning(res?.upcoming_48h_alert?.warning_text || null);
        setLastUpdatedAt(new Date());
      } catch (err) {
        if (!silent) notify.error("Ошибка загрузки праздников", err instanceof Error ? err.message : String(err));
      } finally {
        if (!silent) setLoading(false);
      }
    },
    [holidaySub, sortField, sortDir],
  );

  const loadMacro = useCallback(
    async (silent = false) => {
      if (!silent) setLoading(true);
      try {
        const range = getPresetRange(preset);
        const validSort = ["event_time", "currency", "impact", "title"].includes(sortField) ? sortField : "event_time";
        const qs = new URLSearchParams();
        qs.set("from", range.from);
        qs.set("to", range.to);
        qs.set("sort", validSort);
        qs.set("dir", sortDir);
        if (currency !== "ALL") qs.set("currency", currency);
        if (highOnly) qs.set("impact", "High");
        if (portfolioOnly) qs.set("portfolio_only", "true");
        const urlSelectionId =
          typeof window !== "undefined" ? new URLSearchParams(window.location.search).get("selection_id") : null;
        if (urlSelectionId && urlSelectionId.trim()) qs.set("selection_id", urlSelectionId.trim());
        const rows = await apiRequest<MacroCalendarEvent[]>(`/intelligence/calendar?${qs.toString()}`);
        const list = Array.isArray(rows) ? rows : [];
        setMacroEvents(list);
        setLastUpdatedAt(new Date());
        if (urlSelectedId) {
          const found = list.find((ev) => ev.id === urlSelectedId);
          if (found) {
            setSelectedEvent({
              id: found.id,
              title: found.title,
              date: formatTerminalDateTime(found.event_time),
              currency: found.currency,
              impact: found.impact,
              actual: found.actual,
              forecast: found.forecast,
              previous: found.previous,
              source: "Экономический календарь",
            });
          }
        }
      } catch (err) {
        if (!silent) notify.error("Ошибка загрузки календаря", err instanceof Error ? err.message : String(err));
      } finally {
        if (!silent) setLoading(false);
      }
    },
    [currency, highOnly, portfolioOnly, preset, sortField, sortDir],
  );

  const loadUnlocks = useCallback(
    async (silent = false) => {
      if (!silent) setLoading(true);
      try {
        const validSort = ["date", "unlock_usd", "pct_circulating", "token"].includes(sortField) ? sortField : "date";
        const res = await apiRequest<{ items: TokenUnlockItem[] }>(
          `/intelligence/calendar/unlocks?sort=${validSort}&dir=${sortDir}`,
        );
        setUnlocks(Array.isArray(res?.items) ? res.items : []);
        setLastUpdatedAt(new Date());
      } catch (err) {
        if (!silent) notify.error("Ошибка загрузки анлоков", err instanceof Error ? err.message : String(err));
      } finally {
        if (!silent) setLoading(false);
      }
    },
    [sortField, sortDir],
  );

  const loadEarnings = useCallback(
    async (silent = false) => {
      if (!silent) setLoading(true);
      try {
        const validEarnSort = ["date", "symbol", "eps_estimate", "revenue_estimate_b"].includes(sortField)
          ? sortField
          : "date";
        const validCorpSort = ["date", "symbol", "company", "exchange"].includes(sortField) ? sortField : "date";
        const [eRes, cRes] = await Promise.all([
          apiRequest<{ items: EarningsItem[] }>(
            `/intelligence/calendar/earnings?sort=${validEarnSort}&dir=${sortDir}`,
          ),
          apiRequest<{ items: CorporateEventItem[] }>(
            `/pro/calendar/corporate?kind=all&sort=${validCorpSort}&dir=${sortDir}`,
          ),
        ]);
        setEarnings(Array.isArray(eRes?.items) ? eRes.items : []);
        setCorporateEvents(Array.isArray(cRes?.items) ? cRes.items : []);
        setLastUpdatedAt(new Date());
      } catch (err) {
        if (!silent) notify.error("Ошибка загрузки отчётности", err instanceof Error ? err.message : String(err));
      } finally {
        if (!silent) setLoading(false);
      }
    },
    [sortField, sortDir],
  );

  // Always load thin market warning once
  useEffect(() => {
    void loadHolidays(true);
  }, []);

  useEffect(() => {
    if (tab === "macro") void loadMacro(false);
    else if (tab === "unlocks") void loadUnlocks(false);
    else if (tab === "earnings") void loadEarnings(false);
    else void loadHolidays(false);
  }, [tab, loadMacro, loadUnlocks, loadEarnings, loadHolidays]);

  // Live /ws/news calendar_alert updates (zero manual refresh button)
  useLiveEvents("calendar_alert", () => {
    if (tab === "macro") void loadMacro(true);
  });

  const toggleSort = (field: string) => {
    if (sortField === field) {
      setParams({ sort: field, dir: sortDir === "desc" ? "asc" : "desc" });
    } else {
      setParams({ sort: field, dir: "desc" });
    }
  };

  const SortIcon = ({ col }: { col: string }) =>
    sortField === col ? (
      sortDir === "desc" ? (
        <ArrowDown className="ml-0.5 inline size-3 text-[var(--color-primary)]" />
      ) : (
        <ArrowUp className="ml-0.5 inline size-3 text-[var(--color-primary)]" />
      )
    ) : null;

  const nextHighEvent = useMemo(() => {
    const upcoming = macroEvents
      .filter((e) => e.impact.toLowerCase() === "high" && new Date(e.event_time).getTime() > nowMs)
      .sort((a, b) => new Date(a.event_time).getTime() - new Date(b.event_time).getTime());
    return upcoming[0] ?? null;
  }, [macroEvents, nowMs]);

  const filteredCorp = useMemo(
    () => corporateEvents.filter((c) => c.kind === earningsSub),
    [corporateEvents, earningsSub],
  );

  const activeTotalCount = useMemo(() => {
    if (tab === "macro") return macroEvents.length;
    if (tab === "earnings") return earningsSub === "earnings" ? earnings.length : filteredCorp.length;
    if (tab === "unlocks") return unlocks.length;
    if (tab === "holidays") return holidays.length;
    return 0;
  }, [tab, macroEvents.length, earningsSub, earnings.length, filteredCorp.length, unlocks.length, holidays.length]);

  const totalPages = Math.max(1, Math.ceil(activeTotalCount / pageSize));
  const safePage = Math.min(page, totalPages);
  const pageStart = (safePage - 1) * pageSize;
  const pageEnd = pageStart + pageSize;

  const pagedMacroEvents = useMemo(() => macroEvents.slice(pageStart, pageEnd), [macroEvents, pageStart, pageEnd]);
  const pagedEarnings = useMemo(() => earnings.slice(pageStart, pageEnd), [earnings, pageStart, pageEnd]);
  const pagedCorp = useMemo(() => filteredCorp.slice(pageStart, pageEnd), [filteredCorp, pageStart, pageEnd]);
  const pagedUnlocks = useMemo(() => unlocks.slice(pageStart, pageEnd), [unlocks, pageStart, pageEnd]);
  const pagedHolidays = useMemo(() => holidays.slice(pageStart, pageEnd), [holidays, pageStart, pageEnd]);

  useAiPageContext(
    "/calendars",
    {
      active_tab: tab,
      period_preset: preset,
      macro_events_count: macroEvents.length,
      next_high_impact: nextHighEvent
        ? { title: nextHighEvent.title, currency: nextHighEvent.currency, time: nextHighEvent.event_time }
        : null,
      earnings_count: earnings.length,
      holidays_count: holidays.length,
      thin_market_today: thinMarketToday,
    },
    { entityLabel: `Календарь (${tab} · ${preset})` },
  );

  const isTableTab = tab !== "cleveland" && tab !== "fda";

  return (
    <TerminalPageShell
      layout={isTableTab ? "fixed" : "analytics"}
      title="Календари"
      badge={thinMarketToday ? "ТОНКИЙ РЫНОК (ВЫХОДНОЙ)" : "UTC"}
      meta={<LastUpdatedMeta updatedAt={lastUpdatedAt} />}
      actions={
        nextHighEvent ? (
          <div className="inline-flex items-center gap-1.5 rounded-[4px] border border-[var(--color-warning)]/40 bg-[var(--color-warning)]/10 px-2.5 py-1 font-mono text-[11px] font-semibold tabular-nums text-[var(--color-warning)]">
            <Clock className="size-3.5" />
            <span>
              До {nextHighEvent.currency} {nextHighEvent.title.slice(0, 22)}:{" "}
              <LiveEventCountdown targetMs={new Date(nextHighEvent.event_time).getTime()} />
            </span>
          </div>
        ) : null
      }
      toolbar={
        <div className="flex w-full flex-wrap items-center justify-between gap-2">
          <PageTabs<CalTab>
            value={tab}
            onChange={(nextTab) => {
              setSelectedEvent(null);
              setParams({
                tab: nextTab,
                sort: nextTab === "macro" ? "event_time" : "date",
                dir: "desc",
              });
            }}
            items={[
              { id: "macro", label: "Макро" },
              { id: "earnings", label: "Отчётность / IPO" },
              { id: "unlocks", label: "Крипто-разлоки" },
              { id: "holidays", label: "Праздники и Экспирации" },
              { id: "cleveland", label: "Cleveland Fed Nowcast" },
              { id: "fda", label: "openFDA" },
            ]}
          />
        </div>
      }
    >
      <div className={isTableTab ? "flex min-h-0 flex-1 flex-col gap-2.5" : "space-y-3"}>
        {holidayWarning ? (
          <div className="flex shrink-0 items-center justify-between gap-2 rounded-[4px] border border-[var(--color-warning)]/50 bg-[var(--color-warning)]/10 px-3 py-2 text-[11.5px] font-medium text-[var(--color-warning)]">
            <span>{holidayWarning}</span>
            <button
              type="button"
              onClick={() => setParams({ tab: "holidays", sort: "date", dir: "desc" })}
              className="shrink-0 rounded-[3px] border border-[var(--color-warning)]/40 px-2 py-0.5 text-[10.5px] font-semibold hover:bg-[var(--color-warning)]/15"
            >
              Праздники и Экспирации →
            </button>
          </div>
        ) : null}

        {/* Filters */}
        {tab === "macro" || tab === "earnings" || tab === "holidays" ? (
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5">

          {tab === "macro" ? (
            <div className="flex flex-wrap items-center gap-2">
              <div className="inline-flex rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-0.5">
                {PERIOD_PRESETS.map((p) => (
                  <button
                    key={p.id}
                    type="button"
                    onClick={() => setParams({ period: p.id })}
                    className={`h-6 rounded-[3px] px-2 text-[10px] font-medium ${
                      preset === p.id
                        ? "bg-[var(--bg-toolbar)] text-[var(--text-primary)]"
                        : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                    }`}
                  >
                    {p.label}
                  </button>
                ))}
              </div>

              <div className="inline-flex rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-0.5">
                {CURRENCY_FILTERS.map((c) => (
                  <button
                    key={c}
                    type="button"
                    onClick={() => setCurrency(c)}
                    className={`h-6 rounded-[3px] px-2 font-mono text-[10px] font-semibold ${
                      currency === c
                        ? "bg-[var(--color-primary)] text-white"
                        : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                    }`}
                  >
                    {c}
                  </button>
                ))}
              </div>

              <label className="flex h-[var(--control-sm)] cursor-pointer items-center gap-1.5 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-2 text-[10.5px] text-[var(--text-secondary)]">
                <input type="checkbox" checked={highOnly} onChange={(e) => setHighOnly(e.target.checked)} />
                <span>High Impact</span>
              </label>

              <label className="flex h-[var(--control-sm)] cursor-pointer items-center gap-1.5 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-2 text-[10.5px] text-[var(--text-secondary)]">
                <input type="checkbox" checked={portfolioOnly} onChange={(e) => setPortfolioOnly(e.target.checked)} />
                <span>Только мои активы</span>
              </label>
            </div>
          ) : tab === "earnings" ? (
            <div className="inline-flex rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-0.5 text-[11px]">
              {[
                { id: "earnings", label: "Отчётность (Earnings)" },
                { id: "ipo", label: "IPO" },
                { id: "fda", label: "FDA / Биотех" },
              ].map((s) => (
                <button
                  key={s.id}
                  type="button"
                  onClick={() => setEarningsSub(s.id as EarningsSubFilter)}
                  className={`h-6 rounded-[3px] px-2.5 font-semibold ${
                    earningsSub === s.id
                      ? "bg-[var(--bg-toolbar)] text-[var(--text-primary)]"
                      : "text-[var(--text-secondary)]"
                  }`}
                >
                  {s.label}
                </button>
              ))}
            </div>
          ) : tab === "holidays" ? (
            <div className="inline-flex rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-0.5 text-[11px]">
              {[
                { id: "all", label: "Все" },
                { id: "holiday", label: "Банковские выходные (Nager.Date)" },
                { id: "expiration", label: "Экспирации (OPEX / CME / Deribit)" },
              ].map((s) => (
                <button
                  key={s.id}
                  type="button"
                  onClick={() => setHolidaySub(s.id as HolidaySubFilter)}
                  className={`h-6 rounded-[3px] px-2.5 font-semibold ${
                    holidaySub === s.id
                      ? "bg-[var(--bg-toolbar)] text-[var(--text-primary)]"
                      : "text-[var(--text-secondary)]"
                  }`}
                >
                  {s.label}
                </button>
              ))}
            </div>
          ) : null}
        </div>
        ) : null}

        {/* Table Content + Right Split-View */}
        {tab === "cleveland" || tab === "fda" ? (
          <CalendarFdaNowcastStrip mode={tab} />
        ) : (
        <div className="flex min-h-0 flex-1 flex-col gap-3 lg:flex-row">
        <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
          <ScrollArea className="min-h-0 flex-1">
          {loading ? (
            <TableSkeleton rows={10} columns={6} borderless showFilterBar={false} />
          ) : tab === "macro" ? (
            <table className="w-full border-collapse text-left text-[11px]">
              <thead className="sticky top-0 z-10 bg-[var(--bg-workspace)]">
                <tr className="h-[var(--active-table-header-height,30px)] border-b border-[var(--border-subtle)] bg-[var(--bg-workspace)] text-[10px] font-semibold uppercase text-[var(--text-secondary)]">
                  <th className="cursor-pointer px-3 hover:text-[var(--text-primary)]" onClick={() => toggleSort("event_time")}>
                    Дата / Время UTC <SortIcon col="event_time" />
                  </th>
                  <th className="cursor-pointer px-2 hover:text-[var(--text-primary)]" onClick={() => toggleSort("currency")}>
                    Валюта <SortIcon col="currency" />
                  </th>
                  <th className="cursor-pointer px-2 hover:text-[var(--text-primary)]" onClick={() => toggleSort("impact")}>
                    Важн. <SortIcon col="impact" />
                  </th>
                  <th className="cursor-pointer px-2 hover:text-[var(--text-primary)]" onClick={() => toggleSort("title")}>
                    Событие <SortIcon col="title" />
                  </th>
                  <th className="px-2 text-right">Факт</th>
                  <th className="px-2 text-right">Прогноз</th>
                  <th className="px-3 text-right">Пред.</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border-subtle)]">
                {pagedMacroEvents.length === 0 ? (
                  <tr>
                    <td colSpan={7} className="px-3 py-8 text-center text-[var(--text-secondary)]">
                      Нет макроэкономических событий за выбранный период
                    </td>
                  </tr>
                ) : (() => {
                  const nowTimeLabel = new Date(nowMs).toLocaleTimeString("ru-RU", {
                    hour: "2-digit",
                    minute: "2-digit",
                    timeZone: "UTC",
                  });
                  let nowDividerShown = false;
                  const nearestUpcoming = macroEvents
                    .filter((e) => Date.parse(e.event_time) >= nowMs)
                    .sort((a, b) => Date.parse(a.event_time) - Date.parse(b.event_time))[0];

                  return pagedMacroEvents.map((ev, idx) => {
                    const isSelectedRow = selectedEvent?.id === ev.id;
                    const evMs = Date.parse(ev.event_time);
                    const prevMs = idx > 0 ? Date.parse(pagedMacroEvents[idx - 1].event_time) : null;
                    const crossesNow =
                      !nowDividerShown &&
                      !Number.isNaN(evMs) &&
                      prevMs !== null &&
                      !Number.isNaN(prevMs) &&
                      ((prevMs >= nowMs && evMs < nowMs) || (prevMs < nowMs && evMs >= nowMs));
                    if (crossesNow) nowDividerShown = true;
                    const isNearest = nearestUpcoming?.id === ev.id;

                    return (
                      <Fragment key={ev.id}>
                        {crossesNow ? (
                          <tr className="bg-[var(--color-primary)]/10">
                            <td colSpan={7} className="px-3 py-1">
                              <div className="flex items-center gap-2 font-mono text-[10px] font-semibold uppercase tracking-wider text-[var(--color-primary)]">
                                <span className="inline-block size-1.5 rounded-full bg-[var(--color-primary)]" />
                                <span>Сейчас · {nowTimeLabel} UTC</span>
                                <span className="h-px flex-1 bg-[var(--color-primary)]/35" />
                                {nearestUpcoming ? (
                                  <span className="font-sans text-[10px] normal-case text-[var(--text-primary)]">
                                    Ближайшее: {nearestUpcoming.currency} {nearestUpcoming.title}
                                  </span>
                                ) : null}
                              </div>
                            </td>
                          </tr>
                        ) : null}
                        <tr
                          onClick={() =>
                            setSelectedEvent({
                              id: ev.id,
                              title: ev.title,
                              date: formatTerminalDateTime(ev.event_time),
                              currency: ev.currency,
                              impact: ev.impact,
                              actual: ev.actual,
                              forecast: ev.forecast,
                              previous: ev.previous,
                              source: "Экономический календарь",
                            })
                          }
                          className={`h-9 cursor-pointer hover:bg-[var(--bg-toolbar)]/40 ${
                            isSelectedRow
                              ? "bg-[var(--color-primary)]/12"
                              : isNearest
                                ? "bg-[var(--color-warning)]/8"
                                : ""
                          }`}
                        >
                          <td className="px-3 font-mono tabular-nums text-[var(--text-secondary)]">
                            {formatTerminalDateTime(ev.event_time)}
                          </td>
                          <td className="px-2 font-mono font-semibold text-[var(--text-primary)]">{ev.currency}</td>
                          <td className="px-2">
                            <ImpactBars impact={ev.impact} />
                          </td>
                          <td className="px-2 font-medium text-[var(--text-primary)]">
                            <span>{ev.title}</span>
                            {isNearest ? (
                              <span className="ml-1.5 rounded-[2px] border border-[var(--color-warning)]/40 bg-[var(--bg-toolbar)] px-1 py-0.5 font-mono text-[9px] font-semibold text-[var(--color-warning)]">
                                БЛИЖАЙШЕЕ
                              </span>
                            ) : null}
                          </td>
                          <td
                            className="px-2 text-right font-mono font-semibold tabular-nums"
                            style={{
                              color:
                                ev.surprise_dir === "better"
                                  ? "var(--color-profit)"
                                  : ev.surprise_dir === "worse"
                                    ? "var(--color-loss)"
                                    : "var(--text-primary)",
                            }}
                          >
                            {ev.actual || "—"}
                          </td>
                          <td className="px-2 text-right font-mono tabular-nums text-[var(--text-secondary)]">
                            {ev.forecast || "—"}
                          </td>
                          <td className="px-3 text-right font-mono tabular-nums text-[var(--text-secondary)]">
                            {ev.previous || "—"}
                          </td>
                        </tr>
                      </Fragment>
                    );
                  });
                })()}
              </tbody>
            </table>
          ) : tab === "earnings" && earningsSub === "earnings" ? (
            <table className="w-full border-collapse text-left text-[11px]">
              <thead className="sticky top-0 z-10 bg-[var(--bg-workspace)]">
                <tr className="h-[var(--active-table-header-height,30px)] border-b border-[var(--border-subtle)] bg-[var(--bg-workspace)] text-[10px] font-semibold uppercase text-[var(--text-secondary)]">
                  <th className="cursor-pointer px-3 hover:text-[var(--text-primary)]" onClick={() => toggleSort("date")}>
                    Дата <SortIcon col="date" />
                  </th>
                  <th className="cursor-pointer px-2 hover:text-[var(--text-primary)]" onClick={() => toggleSort("symbol")}>
                    Тикер / Компания <SortIcon col="symbol" />
                  </th>
                  <th className="px-2">Сессия</th>
                  <th className="cursor-pointer px-2 text-right hover:text-[var(--text-primary)]" onClick={() => toggleSort("eps_estimate")}>
                    EPS Прогноз / Факт <SortIcon col="eps_estimate" />
                  </th>
                  <th className="cursor-pointer px-2 text-right hover:text-[var(--text-primary)]" onClick={() => toggleSort("revenue_estimate_b")}>
                    Выручка ($B) <SortIcon col="revenue_estimate_b" />
                  </th>
                  <th className="px-3 text-right">SEC 10-Q</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border-subtle)]">
                {pagedEarnings.map((e) => (
                  <tr
                    key={e.id}
                    onClick={() =>
                      setSelectedEvent({
                        title: `${e.symbol} · ${e.company_name}`,
                        date: `${e.date} (${e.session})`,
                        symbol: e.symbol,
                        actual: e.eps_actual !== null ? `EPS $${e.eps_actual.toFixed(2)}` : "Ожидается",
                        forecast: e.eps_estimate !== null ? `EPS $${e.eps_estimate.toFixed(2)}` : "—",
                        previous: e.revenue_estimate_b !== null ? `Rev $${e.revenue_estimate_b.toFixed(2)}B` : "—",
                        source: "Отчётность (Earnings)",
                        sourceUrl: e.sec_url,
                        description: `Квартальная отчётность ${e.company_name} (${e.symbol}). Сессия публикации: ${e.session}.`,
                      })
                    }
                    className="h-9 cursor-pointer hover:bg-[var(--bg-toolbar)]/40"
                  >
                    <td className="px-3 font-mono tabular-nums text-[var(--text-secondary)]">{e.date}</td>
                    <td className="px-2">
                      <span className="inline-flex items-center gap-1.5 font-semibold text-[var(--color-primary)]">
                        <AssetLogo symbol={e.symbol} size={18} />
                        <span className="font-mono">{e.symbol}</span>
                        <span className="font-sans font-normal text-[var(--text-secondary)]">{e.company_name}</span>
                      </span>
                    </td>
                    <td className="px-2">
                      <span className="rounded-[2px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-1.5 py-0.5 font-mono text-[10px] font-semibold text-[var(--text-secondary)]">
                        {e.session}
                      </span>
                    </td>
                    <td className="px-2 text-right font-mono tabular-nums text-[var(--text-primary)]">
                      {e.eps_estimate !== null ? `$${e.eps_estimate.toFixed(2)}` : "—"}
                      {e.eps_actual !== null ? (
                        <span className="ml-1 font-semibold text-[var(--color-profit)]">(${e.eps_actual.toFixed(2)})</span>
                      ) : null}
                    </td>
                    <td className="px-2 text-right font-mono tabular-nums text-[var(--text-primary)]">
                      {e.revenue_estimate_b !== null ? `$${e.revenue_estimate_b.toFixed(2)}B` : "—"}
                    </td>
                    <td className="px-3 text-right" onClick={(ev) => ev.stopPropagation()}>
                      <a
                        href={e.sec_url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-1 font-semibold text-[var(--color-primary)] hover:underline"
                      >
                        SEC
                        <ExternalLink className="size-3" />
                      </a>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : tab === "earnings" ? (
            <table className="w-full border-collapse text-left text-[11px]">
              <thead className="sticky top-0 z-10 bg-[var(--bg-workspace)]">
                <tr className="h-[var(--active-table-header-height,30px)] border-b border-[var(--border-subtle)] bg-[var(--bg-workspace)] text-[10px] font-semibold uppercase text-[var(--text-secondary)]">
                  <th className="cursor-pointer px-3 hover:text-[var(--text-primary)]" onClick={() => toggleSort("date")}>
                    Дата <SortIcon col="date" />
                  </th>
                  <th className="cursor-pointer px-2 hover:text-[var(--text-primary)]" onClick={() => toggleSort("symbol")}>
                    Тикер <SortIcon col="symbol" />
                  </th>
                  <th className="cursor-pointer px-2 hover:text-[var(--text-primary)]" onClick={() => toggleSort("company")}>
                    Компания <SortIcon col="company" />
                  </th>
                  <th className="px-2">Биржа</th>
                  <th className="px-2">Детали</th>
                  <th className="px-3 text-right">Источник</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border-subtle)]">
                {pagedCorp.map((c) => (
                  <tr
                    key={c.id}
                    onClick={() =>
                      setSelectedEvent({
                        title: `${c.symbol} · ${c.company}`,
                        date: `${c.date} · ${c.exchange}`,
                        symbol: c.symbol || undefined,
                        source: c.kind.toUpperCase(),
                        sourceUrl: c.url,
                        description: c.details,
                      })
                    }
                    className="h-9 cursor-pointer hover:bg-[var(--bg-toolbar)]/40"
                  >
                    <td className="px-3 font-mono tabular-nums text-[var(--text-secondary)]">{c.date}</td>
                    <td className="px-2 font-mono font-semibold text-[var(--color-primary)]">{c.symbol}</td>
                    <td className="px-2 font-medium text-[var(--text-primary)]">{c.company}</td>
                    <td className="px-2 font-mono text-[var(--text-secondary)]">{c.exchange}</td>
                    <td className="px-2 text-[var(--text-secondary)]">{c.details}</td>
                    <td className="px-3 text-right" onClick={(ev) => ev.stopPropagation()}>
                      <a
                        href={c.url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-1 font-semibold text-[var(--color-primary)] hover:underline"
                      >
                        Открыть
                        <ExternalLink className="size-3" />
                      </a>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : tab === "unlocks" ? (
            <table className="w-full border-collapse text-left text-[11px]">
              <thead className="sticky top-0 z-10 bg-[var(--bg-workspace)]">
                <tr className="h-[var(--active-table-header-height,30px)] border-b border-[var(--border-subtle)] bg-[var(--bg-workspace)] text-[10px] font-semibold uppercase text-[var(--text-secondary)]">
                  <th className="cursor-pointer px-3 hover:text-[var(--text-primary)]" onClick={() => toggleSort("date")}>
                    Дата <SortIcon col="date" />
                  </th>
                  <th className="cursor-pointer px-2 hover:text-[var(--text-primary)]" onClick={() => toggleSort("token")}>
                    Токен <SortIcon col="token" />
                  </th>
                  <th className="px-2">Тип события</th>
                  <th className="cursor-pointer px-2 text-right hover:text-[var(--text-primary)]" onClick={() => toggleSort("unlock_usd")}>
                    Объём ($) <SortIcon col="unlock_usd" />
                  </th>
                  <th className="cursor-pointer px-2 text-right hover:text-[var(--text-primary)]" onClick={() => toggleSort("pct_circulating")}>
                    % Circ. Supply <SortIcon col="pct_circulating" />
                  </th>
                  <th className="px-3 text-right">Источник</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border-subtle)]">
                {pagedUnlocks.map((u) => (
                  <tr
                    key={u.id}
                    onClick={() =>
                      setSelectedEvent({
                        title: `${u.token} (${u.symbol}) — ${u.event_type}`,
                        date: u.date,
                        symbol: u.ticker || `${u.symbol}USD`,
                        actual: fmtUsdCompact(u.unlock_usd),
                        forecast: `${u.pct_circulating.toFixed(2)}% Supply`,
                        previous: `${u.unlock_tokens.toLocaleString("en-US")} ${u.symbol}`,
                        source: u.source,
                        sourceUrl: u.source_url,
                        description: `Разблокировка токенов ${u.token} (${u.symbol}): ${u.event_type}. Объём: ${fmtUsdCompact(u.unlock_usd)} (${u.pct_circulating.toFixed(2)}% от циркулирующего предложения).`,
                      })
                    }
                    className="h-9 cursor-pointer hover:bg-[var(--bg-toolbar)]/40"
                  >
                    <td className="px-3 font-mono tabular-nums text-[var(--text-secondary)]">{u.date}</td>
                    <td className="px-2 font-semibold text-[var(--text-primary)]">
                      <span className="inline-flex items-center gap-1.5">
                        <AssetLogo symbol={u.symbol} size={18} />
                        <span>{u.token}</span>
                        <span className="font-mono text-[10px] text-[var(--color-primary)]">({u.symbol})</span>
                      </span>
                    </td>
                    <td className="px-2 text-[var(--text-secondary)]">{u.event_type}</td>
                    <td className="px-2 text-right font-mono font-semibold tabular-nums text-[var(--color-warning)]">
                      {fmtUsdCompact(u.unlock_usd)}
                    </td>
                    <td className="px-2 text-right font-mono tabular-nums text-[var(--color-loss)]">
                      {u.pct_circulating.toFixed(2)}%
                    </td>
                    <td className="px-3 text-right" onClick={(ev) => ev.stopPropagation()}>
                      <a
                        href={u.source_url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-1 font-semibold text-[var(--color-primary)] hover:underline"
                      >
                        {u.source}
                        <ExternalLink className="size-3" />
                      </a>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            /* TAB 4: Праздники и Экспирации (Nager.Date + OPEX / Quadruple Witching / CME / Deribit) */
            <table className="w-full border-collapse text-left text-[11px]">
              <thead className="sticky top-0 z-10 bg-[var(--bg-workspace)]">
                <tr className="h-[var(--active-table-header-height,30px)] border-b border-[var(--border-subtle)] bg-[var(--bg-workspace)] text-[10px] font-semibold uppercase text-[var(--text-secondary)]">
                  <th className="cursor-pointer px-3 hover:text-[var(--text-primary)]" onClick={() => toggleSort("date")}>
                    Дата <SortIcon col="date" />
                  </th>
                  <th className="cursor-pointer px-2 hover:text-[var(--text-primary)]" onClick={() => toggleSort("exchange")}>
                    Биржа / Площадка <SortIcon col="exchange" />
                  </th>
                  <th className="cursor-pointer px-2 hover:text-[var(--text-primary)]" onClick={() => toggleSort("name")}>
                    Праздник / Экспирация <SortIcon col="name" />
                  </th>
                  <th className="cursor-pointer px-2 hover:text-[var(--text-primary)]" onClick={() => toggleSort("status")}>
                    Статус <SortIcon col="status" />
                  </th>
                  <th className="px-3 text-right">Влияние на рынки</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border-subtle)]">
                {pagedHolidays.map((h) => {
                  const isExp = h.kind === "expiration" || h.status === "EXPIRY" || h.status === "ROLLOVER";
                  return (
                    <tr
                      key={h.id}
                      onClick={() =>
                        setSelectedEvent({
                          title: `${h.exchange} · ${h.name}`,
                          date: h.date,
                          impact: isExp ? "high" : "medium",
                          source: isExp ? "Экспирация / Ролловер" : "Биржевой выходной",
                          description: h.impact,
                        })
                      }
                      className="h-9 cursor-pointer hover:bg-[var(--bg-toolbar)]/40"
                    >
                      <td className="px-3 font-mono tabular-nums text-[var(--text-secondary)]">{h.date}</td>
                      <td className="px-2 font-semibold text-[var(--text-primary)]">{h.exchange}</td>
                      <td className="px-2 font-medium text-[var(--text-primary)]">{h.name}</td>
                      <td className="px-2">
                        <span
                          className="rounded-[2px] px-1.5 py-0.5 font-mono text-[9.5px] font-bold uppercase"
                          style={{
                            backgroundColor: isExp
                              ? "color-mix(in srgb, var(--color-primary) 16%, transparent)"
                              : "color-mix(in srgb, var(--color-loss) 14%, transparent)",
                            color: isExp ? "var(--color-primary)" : "var(--color-loss)",
                          }}
                        >
                          {h.status === "CLOSED"
                            ? "ЗАКРЫТ"
                            : h.status === "EXPIRY"
                              ? "ЭКСПИРАЦИЯ"
                              : h.status === "ROLLOVER"
                                ? "РОЛЛОВЕР"
                                : h.status}
                        </span>
                      </td>
                      <td className="px-3 text-right text-[var(--text-secondary)]">{h.impact}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
          </ScrollArea>
          {!loading && activeTotalCount > 0 ? (
            <div
              data-ds-pagination="true"
              className="flex min-h-[var(--table-footer-height)] shrink-0 flex-wrap items-center justify-between gap-2 border-t border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1 text-[11px] text-[var(--text-secondary)]"
            >
              <div className="flex items-center gap-2 font-mono tabular-nums">
                <span>
                  {pageStart + 1}–{Math.min(pageEnd, activeTotalCount)} из {activeTotalCount}
                </span>
                <div className="inline-flex items-center rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-0.5">
                  {([25, 50, 100] as const).map((size) => (
                    <button
                      key={size}
                      type="button"
                      onClick={() => setPageSize(size)}
                      className={`h-[var(--control-xs)] rounded-[3px] px-2 font-mono text-[10px] font-semibold ${
                        pageSize === size
                          ? "bg-[var(--color-primary)] text-white"
                          : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                      }`}
                    >
                      {size}
                    </button>
                  ))}
                </div>
              </div>
              <div className="flex items-center gap-1.5 font-mono tabular-nums">
                <button
                  type="button"
                  disabled={safePage <= 1}
                  onClick={() => setPage((p) => Math.max(1, p - 1))}
                  className="h-[var(--control-xs)] rounded-[3px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 text-[10.5px] font-medium text-[var(--text-primary)] disabled:opacity-40"
                >
                  Назад
                </button>
                <span className="px-1">
                  {safePage} / {totalPages}
                </span>
                <button
                  type="button"
                  disabled={safePage >= totalPages}
                  onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                  className="h-[var(--control-xs)] rounded-[3px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 text-[10.5px] font-medium text-[var(--text-primary)] disabled:opacity-40"
                >
                  Вперёд
                </button>
              </div>
            </div>
          ) : null}
        </div>

        <SplitViewInspector
          open={Boolean(selectedEvent)}
          onClose={() => setSelectedEvent(null)}
          title={selectedEvent?.title ?? ""}
          subtitle={
            selectedEvent
              ? `${selectedEvent.date}${selectedEvent.currency ? ` · ${selectedEvent.currency}` : ""}${selectedEvent.source ? ` · ${selectedEvent.source}` : ""}`
              : undefined
          }
          assetSymbol={selectedEvent?.symbol}
          footer={
            selectedEvent?.sourceUrl ? (
              <a
                href={selectedEvent.sourceUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-primary)] hover:border-[var(--color-primary)]"
              >
                <span>Источник</span>
                <ExternalLink className="size-3" />
              </a>
            ) : undefined
          }
        >
          {selectedEvent ? (
            <div className="space-y-3 text-[12px]">
              {selectedEvent.impact ? (
                <div className="flex items-center justify-between text-[11px]">
                  <span className="text-[var(--text-secondary)]">Важность</span>
                  <ImpactBars impact={selectedEvent.impact} />
                </div>
              ) : null}

              {(selectedEvent.actual || selectedEvent.forecast || selectedEvent.previous) ? (
                <div className="grid grid-cols-3 gap-1.5 font-mono tabular-nums">
                  <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2">
                    <div className="font-sans text-[10px] text-[var(--text-secondary)]">Факт</div>
                    <div className="text-[12px] font-semibold text-[var(--text-primary)]">{selectedEvent.actual || "—"}</div>
                  </div>
                  <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2">
                    <div className="font-sans text-[10px] text-[var(--text-secondary)]">Прогноз</div>
                    <div className="text-[12px] font-semibold text-[var(--text-secondary)]">{selectedEvent.forecast || "—"}</div>
                  </div>
                  <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2">
                    <div className="font-sans text-[10px] text-[var(--text-secondary)]">Пред.</div>
                    <div className="text-[12px] font-semibold text-[var(--text-secondary)]">{selectedEvent.previous || "—"}</div>
                  </div>
                </div>
              ) : null}

              {selectedEvent.description ? (
                <p className="leading-relaxed text-[var(--text-secondary)]">{selectedEvent.description}</p>
              ) : null}

              <div className="space-y-1.5 border-t border-[var(--border-subtle)] pt-2">
                <div className="text-[10.5px] font-semibold uppercase tracking-wider text-[var(--text-secondary)]">
                  Связанные активы
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {(selectedEvent.symbol
                    ? [selectedEvent.symbol]
                    : selectedEvent.currency === "EUR"
                      ? ["EURUSD", "DXY", "XAUUSD"]
                      : selectedEvent.currency === "GBP"
                        ? ["GBPUSD", "EURGBP", "DXY"]
                        : selectedEvent.currency === "JPY"
                          ? ["USDJPY", "XAUUSD", "DXY"]
                          : ["DXY", "XAUUSD", "USTEC", "EURUSD"]
                  ).map((sym) => (
                    <Link
                      key={sym}
                      to="/markets/$symbol"
                      params={{ symbol: sym }}
                      className="inline-flex items-center gap-1.5 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2 py-1 font-mono text-[11px] font-semibold text-[var(--color-primary)] hover:border-[var(--color-primary)]"
                    >
                      <AssetLogo symbol={sym} size={15} />
                      <span>{sym} →</span>
                    </Link>
                  ))}
                </div>
              </div>
            </div>
          ) : null}
        </SplitViewInspector>
        </div>
        )}
      </div>
    </TerminalPageShell>
  );
}

const LiveEventCountdown = memo(function LiveEventCountdown({ targetMs }: { targetMs: number }) {
  const spanRef = useRef<HTMLSpanElement | null>(null);
  useEffect(() => {
    const update = () => {
      if (spanRef.current) {
        spanRef.current.textContent = fmtCountdown(targetMs - Date.now());
      }
    };
    update();
    const id = window.setInterval(update, 1000);
    return () => window.clearInterval(id);
  }, [targetMs]);
  return <span ref={spanRef}>{fmtCountdown(targetMs - Date.now())}</span>;
});
