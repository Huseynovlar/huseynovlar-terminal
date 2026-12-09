import { type CSSProperties, useEffect, useRef, useState } from "react";

import * as echarts from "@/lib/echarts";

import { formatSignedUsd } from "@/components/m5/chart-indicators";
import { usePreferencesStore } from "@/stores/preferences/preferences-provider";

export interface AnalyticsEquityPt {
  date: string;
  cum_pnl_usd: number;
  twr_pct?: number;
  drawdown_usd?: number;
}

export interface AnalyticsDrawdownPt {
  date: string;
  drawdown_pct: number;
  drawdown_usd?: number;
}

export interface DailyPnlPt {
  date: string;
  net_pnl_usd: number;
  trades: number;
}

export interface HourlyPnlPt {
  hour: number;
  net_pnl_usd: number;
  trades: number;
  win_rate_pct: number;
}

export interface WeekdayPnlPt {
  day: string;
  net_pnl_usd: number;
  trades: number;
  wins: number;
}

function getRootFont(): string {
  if (typeof window === "undefined") return "Inter, sans-serif";
  return (
    getComputedStyle(document.documentElement).getPropertyValue("--app-font-sans").trim() ||
    "Inter, sans-serif"
  );
}

/**
 * Synchronized Equity / TWR (%) + Underwater Drawdown (%) via `echarts.connect`.
 */
export function SyncedEquityDrawdownCharts({
  equityCurve,
  drawdownCurve,
}: {
  equityCurve: AnalyticsEquityPt[];
  drawdownCurve: AnalyticsDrawdownPt[];
}) {
  const [mode, setMode] = useState<"pnl" | "twr">("pnl");
  const eqElRef = useRef<HTMLDivElement | null>(null);
  const ddElRef = useRef<HTMLDivElement | null>(null);
  const eqChartRef = useRef<echarts.ECharts | null>(null);
  const ddChartRef = useRef<echarts.ECharts | null>(null);
  const isDark = usePreferencesStore((s) => s.resolvedThemeMode) !== "light";

  useEffect(() => {
    if (!eqElRef.current || !ddElRef.current) return;
    const eq = echarts.init(eqElRef.current, undefined, { renderer: "canvas" });
    const dd = echarts.init(ddElRef.current, undefined, { renderer: "canvas" });
    eq.group = "analytics-eq-dd";
    dd.group = "analytics-eq-dd";
    echarts.connect("analytics-eq-dd");
    eqChartRef.current = eq;
    ddChartRef.current = dd;

    const ro = new ResizeObserver(() => {
      eq.resize();
      dd.resize();
    });
    ro.observe(eqElRef.current);
    ro.observe(ddElRef.current);

    return () => {
      ro.disconnect();
      echarts.disconnect("analytics-eq-dd");
      eq.dispose();
      dd.dispose();
      eqChartRef.current = null;
      ddChartRef.current = null;
    };
  }, []);

  useEffect(() => {
    const eq = eqChartRef.current;
    const dd = ddChartRef.current;
    if (!eq || !dd) return;

    const font = getRootFont();
    const bull = isDark ? "#00D488" : "#00A86B";
    const bear = isDark ? "#FF4757" : "#DC2626";
    const gridColor = isDark ? "#1E2634" : "#E2E8F0";
    const textMuted = isDark ? "#8B949E" : "#475569";
    const tooltipBg = isDark ? "#161C26" : "#FFFFFF";
    const tooltipBorder = isDark ? "#2A3446" : "#CBD5E1";
    const tooltipText = isDark ? "#E8EDF5" : "#0F172A";

    const eqVals = equityCurve.map((p) => (mode === "pnl" ? p.cum_pnl_usd : (p.twr_pct ?? 0)));
    const lastVal = eqVals[eqVals.length - 1] ?? 0;
    const eqColor = lastVal >= 0 ? bull : bear;

    eq.setOption(
      {
        animation: false,
        backgroundColor: "transparent",
        textStyle: { fontFamily: font, color: textMuted },
        grid: { left: 56, right: 14, top: 14, bottom: 22 },
        tooltip: {
          trigger: "axis",
          backgroundColor: tooltipBg,
          borderColor: tooltipBorder,
          borderWidth: 1,
          textStyle: { color: tooltipText, fontSize: 11, fontFamily: '"IBM Plex Mono", monospace' },
          extraCssText: "border-radius: 4px; box-shadow: none;",
          axisPointer: { type: "cross" },
          valueFormatter: (v: unknown) => {
            const num = Number(v ?? 0);
            return mode === "twr" ? `${num >= 0 ? "+" : ""}${num.toFixed(2)}%` : formatSignedUsd(num);
          },
        },
        xAxis: {
          type: "category",
          data: equityCurve.map((p) => p.date),
          boundaryGap: false,
          axisLine: { lineStyle: { color: gridColor } },
          axisTick: { show: false },
          axisLabel: { color: textMuted, fontSize: 10, fontFamily: '"IBM Plex Mono", monospace', hideOverlap: true },
        },
        yAxis: {
          type: "value",
          scale: true,
          splitLine: { lineStyle: { color: gridColor, type: "dashed" } },
          axisLabel: {
            color: textMuted,
            fontSize: 10,
            fontFamily: '"IBM Plex Mono", monospace',
            formatter: (v: number) =>
              mode === "twr" ? `${v.toFixed(1)}%` : `${v < 0 ? "-" : ""}$${Math.abs(v).toLocaleString("en-US", { maximumFractionDigits: 1 })}`,
          },
        },
        series: [
          {
            name: mode === "pnl" ? "Net PnL ($)" : "TWR (%)",
            type: "line",
            data: eqVals,
            smooth: 0.15,
            showSymbol: false,
            lineStyle: { color: eqColor, width: 1.8 },
            areaStyle: {
              color: lastVal >= 0 ? (isDark ? "rgba(16,185,129,0.16)" : "rgba(5,150,105,0.12)") : (isDark ? "rgba(244,63,94,0.16)" : "rgba(225,29,72,0.12)"),
            },
          },
        ],
      },
      true,
    );

    dd.setOption(
      {
        animation: false,
        backgroundColor: "transparent",
        textStyle: { fontFamily: font, color: textMuted },
        grid: { left: 56, right: 14, top: 10, bottom: 22 },
        tooltip: {
          trigger: "axis",
          backgroundColor: tooltipBg,
          borderColor: tooltipBorder,
          borderWidth: 1,
          textStyle: { color: tooltipText, fontSize: 11, fontFamily: '"IBM Plex Mono", monospace' },
          extraCssText: "border-radius: 4px; box-shadow: none;",
          axisPointer: { type: "cross" },
          valueFormatter: (v: unknown) => `${Number(v ?? 0).toFixed(2)}%`,
        },
        xAxis: {
          type: "category",
          data: drawdownCurve.map((p) => p.date),
          boundaryGap: false,
          axisLine: { lineStyle: { color: gridColor } },
          axisTick: { show: false },
          axisLabel: { color: textMuted, fontSize: 10, hideOverlap: true },
        },
        yAxis: {
          type: "value",
          max: 0,
          splitNumber: 3,
          splitLine: { lineStyle: { color: gridColor, type: "dashed" } },
          axisLabel: { color: textMuted, fontSize: 10, formatter: (v: number) => `${v.toFixed(1)}%` },
        },
        series: [
          {
            name: "Drawdown (%)",
            type: "line",
            data: drawdownCurve.map((p) => p.drawdown_pct),
            showSymbol: false,
            lineStyle: { color: bear, width: 1.4 },
            areaStyle: { color: isDark ? "rgba(255,71,87,0.20)" : "rgba(220,38,38,0.16)" },
          },
        ],
      },
      true,
    );
  }, [equityCurve, drawdownCurve, mode, isDark]);

  return (
    <div className="space-y-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-[11px] font-semibold uppercase tracking-[0.06em] text-[var(--text-primary)]">
          Кривая доходности и просадка · Внутренние переводы исключены
        </span>
        <div className="flex items-center rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-0.5 text-[11px]">
          <button
            type="button"
            onClick={() => setMode("pnl")}
            className={`rounded-[3px] px-2 py-0.5 font-medium ${
              mode === "pnl"
                ? "bg-[var(--bg-toolbar)] text-[var(--text-primary)]"
                : "text-[var(--text-secondary)]"
            }`}
          >
            Net PnL ($)
          </button>
          <button
            type="button"
            onClick={() => setMode("twr")}
            className={`rounded-[3px] px-2 py-0.5 font-medium ${
              mode === "twr"
                ? "bg-[var(--bg-toolbar)] text-[var(--text-primary)]"
                : "text-[var(--text-secondary)]"
            }`}
          >
            ROI / TWR (%)
          </button>
        </div>
      </div>

      <div ref={eqElRef} className="h-[220px] w-full" />
      <div className="border-t border-[var(--border-subtle)] pt-1.5">
        <div className="mb-0.5 text-[10px] font-medium uppercase text-[var(--text-secondary)]">
          Underwater Drawdown (%)
        </div>
        <div ref={ddElRef} className="h-[115px] w-full" />
      </div>
    </div>
  );
}

const MONTH_NAMES_RU = [
  "Январь",
  "Февраль",
  "Март",
  "Апрель",
  "Май",
  "Июнь",
  "Июль",
  "Август",
  "Сентябрь",
  "Октябрь",
  "Ноябрь",
  "Декабрь",
];
const WEEKDAYS_RU = ["Пн", "Вт", "Ср", "Чт", "Пт", "Сб", "Вс"];

/**
 * Interactive Monthly Calendar Heatmap of daily PnL.
 * Color scale: bull (profit), bear (loss), neutral (no trades). Click opens Journal filtered by selected date.
 */
export function PnlCalendarHeatmap({
  daily,
  onSelectDate,
}: {
  daily: DailyPnlPt[];
  onSelectDate?: (date: string) => void;
}) {
  const isDark = usePreferencesStore((s) => s.resolvedThemeMode) !== "light";

  // Default to the month of the most recent trading day, or current UTC month
  const defaultMonth = (() => {
    const last = daily.length > 0 ? daily[daily.length - 1]?.date : "";
    if (last && /^\d{4}-\d{2}/.test(last)) {
      const [y, m] = last.split("-").map(Number);
      if (y && m) return { year: y, month: m - 1 };
    }
    const now = new Date();
    return { year: now.getUTCFullYear(), month: now.getUTCMonth() };
  })();

  const [cursor, setCursor] = useState<{ year: number; month: number }>(defaultMonth);

  // When data reloads and the currently viewed month has no trades while data has trades, jump to latest trade month
  const latestKey = daily.length > 0 ? (daily[daily.length - 1]?.date ?? "").slice(0, 7) : "";
  useEffect(() => {
    if (!latestKey || !/^\d{4}-\d{2}$/.test(latestKey)) return;
    const [y, m] = latestKey.split("-").map(Number);
    if (y && m) setCursor({ year: y, month: m - 1 });
  }, [latestKey]);

  const byDate = new Map<string, DailyPnlPt>();
  let maxAbs = 1;
  for (const pt of daily) {
    const key = String(pt.date || "").slice(0, 10);
    if (!key) continue;
    byDate.set(key, pt);
    maxAbs = Math.max(maxAbs, Math.abs(pt.net_pnl_usd || 0));
  }

  const { year, month } = cursor;
  const firstDow = (new Date(Date.UTC(year, month, 1)).getUTCDay() + 6) % 7; // Monday = 0
  const daysInMonth = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();

  const cells: Array<{ day: number | null; dateStr: string; pt?: DailyPnlPt }> = [];
  for (let i = 0; i < firstDow; i++) {
    cells.push({ day: null, dateStr: "" });
  }
  let monthNetPnl = 0;
  let monthTrades = 0;
  for (let d = 1; d <= daysInMonth; d++) {
    const mm = String(month + 1).padStart(2, "0");
    const dd = String(d).padStart(2, "0");
    const dateStr = `${year}-${mm}-${dd}`;
    const pt = byDate.get(dateStr);
    if (pt) {
      monthNetPnl += pt.net_pnl_usd || 0;
      monthTrades += pt.trades || 0;
    }
    cells.push({ day: d, dateStr, pt });
  }

  const shiftMonth = (delta: number) => {
    setCursor((prev) => {
      const dt = new Date(Date.UTC(prev.year, prev.month + delta, 1));
      return { year: dt.getUTCFullYear(), month: dt.getUTCMonth() };
    });
  };

  const getCellStyle = (pt?: DailyPnlPt): CSSProperties => {
    if (!pt || (pt.trades === 0 && pt.net_pnl_usd === 0)) {
      return {
        backgroundColor: isDark ? "rgba(148, 163, 184, 0.04)" : "#F8FAFC",
        borderColor: "var(--border-subtle)",
      };
    }
    const ratio = Math.min(1, Math.max(0.18, Math.abs(pt.net_pnl_usd) / maxAbs));
    if (pt.net_pnl_usd > 0) {
      const alpha = isDark ? 0.14 + ratio * 0.34 : 0.12 + ratio * 0.28;
      return {
        backgroundColor: `rgba(16, 185, 129, ${alpha.toFixed(2)})`,
        borderColor: isDark ? "rgba(16, 185, 129, 0.45)" : "rgba(5, 150, 105, 0.45)",
      };
    }
    if (pt.net_pnl_usd < 0) {
      const alpha = isDark ? 0.14 + ratio * 0.34 : 0.12 + ratio * 0.28;
      return {
        backgroundColor: `rgba(239, 68, 68, ${alpha.toFixed(2)})`,
        borderColor: isDark ? "rgba(239, 68, 68, 0.45)" : "rgba(225, 29, 72, 0.45)",
      };
    }
    return {
      backgroundColor: isDark ? "rgba(148, 163, 184, 0.10)" : "#E2E8F0",
      borderColor: "var(--border-subtle)",
    };
  };

  return (
    <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
      <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className="text-[11px] font-semibold uppercase tracking-[0.06em] text-[var(--text-primary)]">
            Календарная тепловая карта PnL (клик → Журнал)
          </span>
          <span
            className="rounded-[2px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-1.5 py-0.5 font-mono text-[10.5px] font-semibold tabular-nums"
            style={{ color: monthNetPnl > 0 ? "var(--color-profit)" : monthNetPnl < 0 ? "var(--color-loss)" : "var(--text-secondary)" }}
          >
            {formatSignedUsd(monthNetPnl)} · {monthTrades} сд.
          </span>
        </div>

        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => shiftMonth(-1)}
            aria-label="Предыдущий месяц"
            className="ht-pressable inline-flex h-6 w-6 items-center justify-center rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] font-mono text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
          >
            ‹
          </button>
          <span className="min-w-[116px] text-center font-sans text-[11.5px] font-semibold text-[var(--text-primary)]">
            {MONTH_NAMES_RU[month]} {year}
          </span>
          <button
            type="button"
            onClick={() => shiftMonth(1)}
            aria-label="Следующий месяц"
            className="ht-pressable inline-flex h-6 w-6 items-center justify-center rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] font-mono text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
          >
            ›
          </button>
        </div>
      </div>

      {/* Weekday Header */}
      <div className="mb-1 grid grid-cols-7 gap-1">
        {WEEKDAYS_RU.map((wd) => (
          <div
            key={wd}
            className="text-center font-sans text-[10px] font-medium uppercase tracking-wider text-[var(--text-secondary)]"
          >
            {wd}
          </div>
        ))}
      </div>

      {/* Calendar Grid */}
      <div className="grid grid-cols-7 gap-1">
        {cells.map((cell, idx) => {
          if (cell.day === null) {
            return <div key={`empty-${idx}`} className="h-[52px] rounded-[4px]" />;
          }
          const pt = cell.pt;
          const hasActivity = Boolean(pt && (pt.trades > 0 || pt.net_pnl_usd !== 0));
          const tooltip = pt
            ? `${cell.dateStr} · PnL: ${formatSignedUsd(pt.net_pnl_usd)} · Сделок: ${pt.trades}`
            : `${cell.dateStr} · Без сделок`;
          return (
            <button
              key={cell.dateStr}
              type="button"
              title={tooltip}
              onClick={() => onSelectDate?.(cell.dateStr)}
              style={getCellStyle(pt)}
              className="group flex h-[52px] flex-col justify-between rounded-[4px] border p-1.5 text-left transition-colors hover:border-[var(--color-primary)] focus:outline-none focus:ring-1 focus:ring-[var(--color-primary)]"
            >
              <div className="flex w-full items-center justify-between">
                <span className="font-mono text-[10px] font-medium text-[var(--text-secondary)] tabular-nums">
                  {cell.day}
                </span>
                {hasActivity ? (
                  <span className="font-mono text-[9px] text-[var(--text-secondary)] tabular-nums">
                    {pt!.trades} сд.
                  </span>
                ) : null}
              </div>
              {hasActivity ? (
                <div
                  className="truncate font-mono text-[11px] font-semibold tabular-nums"
                  style={{ color: pt!.net_pnl_usd >= 0 ? "var(--color-profit)" : "var(--color-loss)" }}
                >
                  {formatSignedUsd(pt!.net_pnl_usd)}
                </div>
              ) : (
                <div className="font-mono text-[10px] text-[var(--text-secondary)]/40">—</div>
              )}
            </button>
          );
        })}
      </div>
    </div>
  );
}

/**
 * Hourly (UTC) & Weekday PnL Attribution Bar Charts (ECharts v6).
 */
export function HourlyWeekdayCharts({
  hourly,
  weekday,
}: {
  hourly: HourlyPnlPt[];
  weekday: WeekdayPnlPt[];
}) {
  const hElRef = useRef<HTMLDivElement | null>(null);
  const wElRef = useRef<HTMLDivElement | null>(null);
  const hChartRef = useRef<echarts.ECharts | null>(null);
  const wChartRef = useRef<echarts.ECharts | null>(null);
  const isDark = usePreferencesStore((s) => s.resolvedThemeMode) !== "light";

  useEffect(() => {
    if (!hElRef.current || !wElRef.current) return;
    const hc = echarts.init(hElRef.current, undefined, { renderer: "canvas" });
    const wc = echarts.init(wElRef.current, undefined, { renderer: "canvas" });
    hChartRef.current = hc;
    wChartRef.current = wc;
    const ro = new ResizeObserver(() => {
      hc.resize();
      wc.resize();
    });
    ro.observe(hElRef.current);
    ro.observe(wElRef.current);
    return () => {
      ro.disconnect();
      hc.dispose();
      wc.dispose();
    };
  }, []);

  useEffect(() => {
    const hc = hChartRef.current;
    const wc = wChartRef.current;
    if (!hc || !wc) return;
    const font = getRootFont();
    const bull = isDark ? "#00D488" : "#00A86B";
    const bear = isDark ? "#FF4757" : "#DC2626";
    const gridColor = isDark ? "#1E2634" : "#E2E8F0";
    const textMuted = isDark ? "#8B949E" : "#475569";

    const barOpts = (labels: string[], vals: number[]): echarts.EChartsOption => ({
      animation: false,
      backgroundColor: "transparent",
      textStyle: { fontFamily: font, color: textMuted },
      grid: { left: 46, right: 10, top: 12, bottom: 22 },
      tooltip: {
        trigger: "axis",
        backgroundColor: isDark ? "#161C26" : "#FFFFFF",
        borderColor: isDark ? "#2A3446" : "#CBD5E1",
        borderWidth: 1,
        textStyle: { color: isDark ? "#E8EDF5" : "#0F172A", fontSize: 11, fontFamily: '"IBM Plex Mono", monospace' },
        extraCssText: "border-radius: 4px; box-shadow: none;",
        valueFormatter: (v: unknown) => formatSignedUsd(Number(v ?? 0)),
      },
      xAxis: {
        type: "category",
        data: labels,
        axisLine: { lineStyle: { color: gridColor } },
        axisTick: { show: false },
        axisLabel: { color: textMuted, fontSize: 9, fontFamily: '"IBM Plex Mono", monospace' },
      },
      yAxis: {
        type: "value",
        scale: true,
        splitLine: { lineStyle: { color: gridColor, type: "dashed" } },
        axisLabel: { color: textMuted, fontSize: 9, fontFamily: '"IBM Plex Mono", monospace', formatter: (v: number) => `${v < 0 ? "-" : ""}$${Math.abs(v)}` },
      },
      series: [
        {
          type: "bar",
          data: vals.map((v) => ({
            value: v,
            itemStyle: { color: v >= 0 ? bull : bear, borderRadius: [2, 2, 0, 0] },
          })),
        },
      ],
    });

    hc.setOption(
      barOpts(
        hourly.map((h) => `${String(h.hour).padStart(2, "0")}h`),
        hourly.map((h) => h.net_pnl_usd),
      ),
      true,
    );
    wc.setOption(
      barOpts(
        weekday.map((w) => w.day),
        weekday.map((w) => w.net_pnl_usd),
      ),
      true,
    );
  }, [hourly, weekday, isDark]);

  return (
    <div className="grid grid-cols-1 gap-2 lg:grid-cols-2">
      <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
        <div className="mb-1 text-[11px] font-semibold uppercase tracking-[0.06em] text-[var(--text-primary)]">
          Атрибуция по часам дня (UTC · $)
        </div>
        <div ref={hElRef} className="h-[175px] w-full" />
      </div>
      <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
        <div className="mb-1 text-[11px] font-semibold uppercase tracking-[0.06em] text-[var(--text-primary)]">
          Атрибуция по дням недели (UTC · $)
        </div>
        <div ref={wElRef} className="h-[175px] w-full" />
      </div>
    </div>
  );
}

export interface RMultipleDist {
  bins: string[];
  counts: number[];
  unit_r_usd: number;
  avg_r: number;
}

export interface RollingSharpeWinratePt {
  trade_index: number;
  date: string;
  rolling_sharpe: number;
  rolling_winrate_pct: number;
}

export interface AttributionRow {
  label: string;
  net_pnl_usd: number;
  profit_factor: number;
  total_trades: number;
}

/**
 * R-Multiple Distribution Histogram (-3R to +5R) + Rolling Sharpe & Winrate (30 trades).
 */
export function RMultipleAndRollingCharts({
  rDist,
  rolling,
  totalTrades = 0,
}: {
  rDist?: RMultipleDist;
  rolling: RollingSharpeWinratePt[];
  totalTrades?: number;
}) {
  const rElRef = useRef<HTMLDivElement | null>(null);
  const sElRef = useRef<HTMLDivElement | null>(null);
  const rChartRef = useRef<echarts.ECharts | null>(null);
  const sChartRef = useRef<echarts.ECharts | null>(null);
  const isDark = usePreferencesStore((s) => s.resolvedThemeMode) !== "light";

  useEffect(() => {
    if (!rElRef.current || !sElRef.current) return;
    const rc = echarts.init(rElRef.current, undefined, { renderer: "canvas" });
    const sc = echarts.init(sElRef.current, undefined, { renderer: "canvas" });
    rChartRef.current = rc;
    sChartRef.current = sc;
    const ro = new ResizeObserver(() => {
      rc.resize();
      sc.resize();
    });
    ro.observe(rElRef.current);
    ro.observe(sElRef.current);
    return () => {
      ro.disconnect();
      rc.dispose();
      sc.dispose();
    };
  }, []);

  useEffect(() => {
    const rc = rChartRef.current;
    const sc = sChartRef.current;
    if (!rc || !sc) return;

    const bull = isDark ? "#10B981" : "#059669";
    const bear = isDark ? "#F43F5E" : "#E11D48";
    const blue = isDark ? "#3B82F6" : "#2563EB";
    const amber = isDark ? "#F59E0B" : "#D97706";
    const gridColor = isDark ? "#1E2634" : "#E2E8F0";
    const textMuted = isDark ? "#94A3B8" : "#475569";
    const tooltipBg = isDark ? "#11161F" : "#FFFFFF";
    const tooltipBorder = isDark ? "#2C3649" : "#CBD5E1";
    const tooltipText = isDark ? "#F1F5F9" : "#0F172A";
    const mono = '"IBM Plex Mono", monospace';

    const bins = rDist?.bins ?? [];
    const counts = rDist?.counts ?? [];
    const unitR = rDist?.unit_r_usd ?? 0;

    rc.setOption(
      {
        animation: false,
        backgroundColor: "transparent",
        grid: { left: 38, right: 12, top: 14, bottom: 26 },
        tooltip: {
          trigger: "axis",
          backgroundColor: tooltipBg,
          borderColor: tooltipBorder,
          borderWidth: 1,
          textStyle: { color: tooltipText, fontSize: 11, fontFamily: mono },
          extraCssText: "border-radius: 4px; box-shadow: none;",
          formatter: (params: unknown) => {
            const p = (Array.isArray(params) ? params[0] : params) as { name?: string; value?: number };
            return `<div><strong>${p?.name ?? ""}</strong><br/>Сделок: ${p?.value ?? 0}<br/>1R = $${unitR.toFixed(2)}</div>`;
          },
        },
        xAxis: {
          type: "category",
          data: bins,
          axisLine: { lineStyle: { color: gridColor } },
          axisLabel: { color: textMuted, fontSize: 9, fontFamily: mono, rotate: 30 },
        },
        yAxis: {
          type: "value",
          splitLine: { lineStyle: { color: gridColor, type: "dashed" } },
          axisLabel: { color: textMuted, fontSize: 9, fontFamily: mono },
        },
        series: [
          {
            type: "bar",
            data: counts.map((v, idx) => ({
              value: v,
              itemStyle: {
                color: bins[idx]?.startsWith("-") || bins[idx]?.startsWith("≤") ? bear : bins[idx] === "0R" ? textMuted : bull,
                borderRadius: [2, 2, 0, 0],
              },
            })),
          },
        ],
      },
      true,
    );

    sc.setOption(
      {
        animation: false,
        backgroundColor: "transparent",
        legend: {
          top: 0,
          right: 8,
          textStyle: { color: textMuted, fontSize: 10 },
        },
        grid: { left: 42, right: 42, top: 24, bottom: 24 },
        tooltip: {
          trigger: "axis",
          backgroundColor: tooltipBg,
          borderColor: tooltipBorder,
          borderWidth: 1,
          textStyle: { color: tooltipText, fontSize: 11, fontFamily: mono },
          extraCssText: "border-radius: 4px; box-shadow: none;",
        },
        xAxis: {
          type: "category",
          data: rolling.map((r) => `#${r.trade_index}`),
          axisLine: { lineStyle: { color: gridColor } },
          axisLabel: { color: textMuted, fontSize: 9, fontFamily: mono },
        },
        yAxis: [
          {
            type: "value",
            name: "Sharpe",
            nameTextStyle: { color: blue, fontSize: 9, fontFamily: mono },
            splitLine: { lineStyle: { color: gridColor, type: "dashed" } },
            axisLabel: { color: textMuted, fontSize: 9, fontFamily: mono },
          },
          {
            type: "value",
            min: 0,
            max: 100,
            name: "WR %",
            nameTextStyle: { color: amber, fontSize: 9, fontFamily: mono },
            splitLine: { show: false },
            axisLabel: { color: amber, fontSize: 9, fontFamily: mono, formatter: "{value}%" },
          },
        ],
        series: [
          {
            name: "Rolling Sharpe (30)",
            type: "line",
            yAxisIndex: 0,
            data: rolling.map((r) => r.rolling_sharpe),
            showSymbol: false,
            lineStyle: { width: 1.8, color: blue },
          },
          {
            name: "Rolling Winrate (%)",
            type: "line",
            yAxisIndex: 1,
            data: rolling.map((r) => r.rolling_winrate_pct),
            showSymbol: false,
            lineStyle: { width: 1.6, color: amber },
          },
        ],
      },
      true,
    );
  }, [rDist, rolling, isDark]);

  const hasTrades = totalTrades > 0;
  const rollingNeeded = 30;
  const hasEnoughRolling = rolling.length > 0 && totalTrades >= rollingNeeded;

  return (
    <div className="grid grid-cols-1 gap-2 lg:grid-cols-2">
      <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
        <div className="mb-1 flex items-center justify-between gap-2">
          <span className="text-[11px] font-semibold uppercase tracking-[0.06em] text-[var(--text-primary)]">
            Распределение R-Multiple (-3R … +5R)
          </span>
          {rDist && (
            <span className="font-mono text-[10px] tabular-nums text-[var(--text-secondary)]">
              {hasTrades
                ? `1R = $${rDist.unit_r_usd.toFixed(2)} · Avg: ${rDist.avg_r > 0 ? "+" : ""}${rDist.avg_r.toFixed(2)}R`
                : "0 сделок · Avg: —"}
            </span>
          )}
        </div>
        <div ref={rElRef} className="h-[195px] w-full" />
      </div>

      <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
        <div className="mb-1 flex items-center justify-between gap-2">
          <span className="text-[11px] font-semibold uppercase tracking-[0.06em] text-[var(--text-primary)]">
            Rolling Sharpe &amp; Winrate (окно 30 сделок)
          </span>
          <span className="font-mono text-[10px] tabular-nums text-[var(--text-secondary)]">
            {hasEnoughRolling ? `${totalTrades} сделок` : `${totalTrades} / ${rollingNeeded} сделок`}
          </span>
        </div>
        <div className="relative h-[195px] w-full">
          <div ref={sElRef} className="h-full w-full" />
          {!hasEnoughRolling && rolling.length === 0 ? (
            <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-[var(--bg-surface)]/90 font-mono text-[11px] text-[var(--text-secondary)] tabular-nums">
              Недостаточно сделок для скользящего окна ({totalTrades} / {rollingNeeded} сделок)
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}

/**
 * Horizontal Bar Chart: Profit Attribution by Brokers and Robots ($ + PF).
 */
export function BrokerRobotAttributionChart({
  brokers,
  robots,
}: {
  brokers: AttributionRow[];
  robots: AttributionRow[];
}) {
  const [mode, setMode] = useState<"robots" | "brokers">("robots");
  const elRef = useRef<HTMLDivElement | null>(null);
  const chartRef = useRef<echarts.ECharts | null>(null);
  const isDark = usePreferencesStore((s) => s.resolvedThemeMode) !== "light";

  useEffect(() => {
    if (!elRef.current) return;
    const c = echarts.init(elRef.current, undefined, { renderer: "canvas" });
    chartRef.current = c;
    const ro = new ResizeObserver(() => c.resize());
    ro.observe(elRef.current);
    return () => {
      ro.disconnect();
      c.dispose();
    };
  }, []);

  useEffect(() => {
    const c = chartRef.current;
    if (!c) return;
    const rows = (mode === "robots" ? robots : brokers).slice(0, 10);
    const bull = isDark ? "#10B981" : "#059669";
    const bear = isDark ? "#F43F5E" : "#E11D48";
    const gridColor = isDark ? "#1E2634" : "#E2E8F0";
    const textMuted = isDark ? "#94A3B8" : "#475569";
    const tooltipBg = isDark ? "#11161F" : "#FFFFFF";
    const tooltipBorder = isDark ? "#2C3649" : "#CBD5E1";
    const tooltipText = isDark ? "#F1F5F9" : "#0F172A";
    const mono = '"IBM Plex Mono", monospace';

    c.setOption(
      {
        animation: false,
        backgroundColor: "transparent",
        grid: { left: 130, right: 64, top: 10, bottom: 22 },
        tooltip: {
          trigger: "axis",
          axisPointer: { type: "shadow" },
          backgroundColor: tooltipBg,
          borderColor: tooltipBorder,
          borderWidth: 1,
          textStyle: { color: tooltipText, fontSize: 11, fontFamily: mono },
          extraCssText: "border-radius: 4px; box-shadow: none;",
          formatter: (params: unknown) => {
            const p = (Array.isArray(params) ? params[0] : params) as { dataIndex?: number };
            const item = rows[p?.dataIndex ?? -1];
            if (!item) return "";
            return `<div><strong>${item.label}</strong><br/>Net PnL: ${formatSignedUsd(item.net_pnl_usd)}<br/>Profit Factor: ${item.profit_factor.toFixed(2)}<br/>Сделок: ${item.total_trades}</div>`;
          },
        },
        xAxis: {
          type: "value",
          splitLine: { lineStyle: { color: gridColor, type: "dashed" } },
          axisLabel: { color: textMuted, fontSize: 9, fontFamily: mono, formatter: (v: number) => `${v < 0 ? "-" : ""}$${Math.abs(v)}` },
        },
        yAxis: {
          type: "category",
          data: rows.map((r) => r.label),
          axisLine: { lineStyle: { color: gridColor } },
          axisLabel: { color: tooltipText, fontSize: 10, width: 120, overflow: "truncate" },
        },
        series: [
          {
            type: "bar",
            barMaxWidth: 18,
            label: {
              show: true,
              position: "right",
              fontSize: 9,
              fontFamily: mono,
              color: textMuted,
              formatter: (params: unknown) => {
                const idx = (params as { dataIndex?: number })?.dataIndex ?? -1;
                const item = rows[idx];
                if (!item) return "";
                return `${formatSignedUsd(item.net_pnl_usd)} · PF ${item.profit_factor.toFixed(2)}`;
              },
            },
            data: rows.map((r) => ({
              value: r.net_pnl_usd,
              itemStyle: { color: r.net_pnl_usd >= 0 ? bull : bear, borderRadius: [0, 2, 2, 0] },
            })),
          },
        ],
      },
      true,
    );
  }, [brokers, robots, mode, isDark]);

  return (
    <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
      <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2">
        <span className="text-[11px] font-semibold uppercase tracking-[0.06em] text-[var(--text-primary)]">
          Атрибуция прибыли по Брокерам и Роботам ($ · PF)
        </span>
        <div className="inline-flex rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-0.5 text-[10.5px]">
          <button
            type="button"
            onClick={() => setMode("robots")}
            className={`rounded-[2px] px-2 py-0.5 font-semibold ${
              mode === "robots" ? "bg-[var(--color-primary)] text-white" : "text-[var(--text-secondary)]"
            }`}
          >
            По роботам ({robots.length})
          </button>
          <button
            type="button"
            onClick={() => setMode("brokers")}
            className={`rounded-[2px] px-2 py-0.5 font-semibold ${
              mode === "brokers" ? "bg-[var(--color-primary)] text-white" : "text-[var(--text-secondary)]"
            }`}
          >
            По брокерам ({brokers.length})
          </button>
        </div>
      </div>
      <div ref={elRef} className="h-[220px] w-full" />
    </div>
  );
}
