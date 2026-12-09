import { observeResizeRaf } from "@/lib/motion";
import { useEffect, useRef } from "react";

import { Link } from "@tanstack/react-router";
import * as echarts from "@/lib/echarts";
import { Plus } from "lucide-react";

import { formatSignedUsd, formatUsd } from "@/components/m5/chart-indicators";
import { usePreferencesStore } from "@/stores/preferences/preferences-provider";

export interface CashflowPoint {
  month: string;
  deposits_usd: number;
  withdrawals_usd: number;
  net_flow_usd?: number;
  net_invested_cum_usd: number;
}

interface TreasuryCashflowChartProps {
  series: CashflowPoint[];
  addOperationTo?: string;
}

export function TreasuryCashflowChart({ series, addOperationTo = "/dashboard/treasury/new" }: TreasuryCashflowChartProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const chartRef = useRef<echarts.ECharts | null>(null);
  const themeMode = usePreferencesStore((s) => s.resolvedThemeMode);
  const isDark = themeMode !== "light";

  useEffect(() => {
    if (series.length === 0) return;
    const el = containerRef.current;
    if (!el) return;
    const instance = echarts.init(el, undefined, { renderer: "canvas" });
    chartRef.current = instance;
    const stopResize = observeResizeRaf(el, () => instance.resize());
    return () => {
      stopResize();
      instance.dispose();
      chartRef.current = null;
    };
  }, [series.length]);

  useEffect(() => {
    const chart = chartRef.current;
    if (!chart || series.length === 0) return;

    const rootFont =
      typeof window !== "undefined"
        ? getComputedStyle(document.documentElement).getPropertyValue("--app-font-sans").trim() ||
          "Inter, sans-serif"
        : "Inter, sans-serif";

    const bull = isDark ? "#00D488" : "#00A86B";
    const bear = isDark ? "#FF4757" : "#DC2626";
    const blue = isDark ? "#2962FF" : "#2563EB";
    const gridColor = isDark ? "#1E2634" : "#E2E8F0";
    const textMuted = isDark ? "#8B949E" : "#475569";
    const tooltipBg = isDark ? "#161C26" : "#FFFFFF";
    const tooltipBorder = isDark ? "#2A3446" : "#CBD5E1";
    const tooltipText = isDark ? "#E8EDF5" : "#0F172A";

    const option: echarts.EChartsOption = {
      animation: false,
      backgroundColor: "transparent",
      textStyle: { fontFamily: rootFont, color: textMuted },
      legend: {
        top: 2,
        right: 10,
        itemWidth: 10,
        itemHeight: 8,
        textStyle: { color: textMuted, fontSize: 10, fontFamily: rootFont },
      },
      grid: { left: 56, right: 16, top: 28, bottom: 24 },
      tooltip: {
        trigger: "axis",
        backgroundColor: tooltipBg,
        borderColor: tooltipBorder,
        borderWidth: 1,
        textStyle: { color: tooltipText, fontSize: 11, fontFamily: rootFont },
        formatter: (params: unknown) => {
          const list = Array.isArray(params) ? params : [params];
          const first = list[0] as { dataIndex?: number } | undefined;
          const pt = series[first?.dataIndex ?? -1];
          if (!pt) return "";
          const netFlow = pt.net_flow_usd ?? pt.deposits_usd - pt.withdrawals_usd;
          return [
            `<div style="font-weight:600;margin-bottom:4px;">${pt.month}</div>`,
            `<div style="font-variant-numeric:tabular-nums;color:${bull}">Пополнения: +${formatUsd(pt.deposits_usd)}</div>`,
            `<div style="font-variant-numeric:tabular-nums;color:${bear}">Выводы: -${formatUsd(pt.withdrawals_usd)}</div>`,
            `<div style="font-variant-numeric:tabular-nums;color:${netFlow >= 0 ? bull : bear}">Чистый поток за мес.: ${formatSignedUsd(netFlow)}</div>`,
            `<div style="font-variant-numeric:tabular-nums;color:${blue};font-weight:600">Накопл. Net Invested: ${formatSignedUsd(pt.net_invested_cum_usd)}</div>`,
          ].join("");
        },
      },
      xAxis: {
        type: "category",
        data: series.map((s) => s.month),
        axisLine: { lineStyle: { color: gridColor } },
        axisTick: { show: false },
        axisLabel: { color: textMuted, fontSize: 10 },
      },
      yAxis: {
        type: "value",
        scale: true,
        splitLine: { lineStyle: { color: gridColor, type: "dashed" } },
        axisLabel: {
          color: textMuted,
          fontSize: 10,
          formatter: (v: number) => `${v < 0 ? "-" : ""}$${Math.abs(v)}`,
        },
      },
      series: [
        {
          name: "Пополнения",
          type: "bar",
          barMaxWidth: 20,
          itemStyle: { color: bull, borderRadius: [2, 2, 0, 0] },
          data: series.map((s) => s.deposits_usd),
        },
        {
          name: "Выводы",
          type: "bar",
          barMaxWidth: 20,
          itemStyle: { color: bear, borderRadius: [2, 2, 0, 0] },
          data: series.map((s) => -s.withdrawals_usd),
        },
        {
          name: "Накопл. Net Invested",
          type: "line",
          smooth: 0.2,
          symbolSize: 5,
          lineStyle: { color: blue, width: 2 },
          itemStyle: { color: blue },
          data: series.map((s) => s.net_invested_cum_usd),
        },
      ],
    };

    chart.setOption(option, true);
  }, [series, isDark]);

  return (
    <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
      <div className="mb-1.5 flex items-center justify-between gap-2">
        <span className="text-[11px] font-semibold uppercase tracking-[0.06em] text-[var(--text-primary)]">
          Движение капитала по месяцам (USD · Внутренние переводы исключены)
        </span>
        <span className="font-mono text-[10px] text-[var(--text-secondary)]">
          DEAL_TYPE_BALANCE · &gt;0 Пополнение · &lt;0 Вывод
        </span>
      </div>
      {series.length > 0 ? (
        <div ref={containerRef} className="h-[220px] w-full" />
      ) : (
        <div className="flex h-[180px] flex-col items-center justify-center gap-2 rounded-[4px] border border-dashed border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-4 text-center">
          <div className="text-[12px] font-medium text-[var(--text-primary)]">
            Нет внешних пополнений или выводов за выбранный период
          </div>
          <p className="max-w-lg text-[11px] text-[var(--text-secondary)]">
            Агрегируются балансовые операции MT5 (<code className="font-mono">DEAL_TYPE_BALANCE</code>,{" "}
            <span className="text-[var(--color-profit)]">&gt;0</span> пополнение,{" "}
            <span className="text-[var(--color-loss)]">&lt;0</span> вывод) с конвертацией USC → USD. Внутренние переводы
            исключаются автоматически.
          </p>
          {addOperationTo ? (
            <Link
              to={addOperationTo as never}
              className="mt-1 inline-flex h-[var(--control-sm)] items-center gap-1 rounded-[4px] border border-[var(--color-primary)] bg-[var(--color-primary)]/12 px-2.5 text-[11px] font-medium text-[var(--color-primary)] hover:bg-[var(--color-primary)]/20"
            >
              <Plus className="size-3.5" />
              Добавить операцию ввода / вывода
            </Link>
          ) : null}
        </div>
      )}
    </div>
  );
}
