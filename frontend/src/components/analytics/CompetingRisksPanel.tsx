import { useCallback, useEffect, useRef, useState } from "react";

import { Clock } from "lucide-react";

import * as echarts from "@/lib/echarts";
import { SegmentedTabs, TerminalSkeleton } from "@/components/core";
import { apiRequest } from "@/framework/api-client";
import { usePreferencesStore } from "@/stores/preferences/preferences-provider";

interface CompetingCurvePt {
  bar_k: number;
  n_at_risk: number;
  p_tp_first_pct: number | null;
  p_sl_first_pct: number | null;
  p_other_pct: number | null;
  expectancy_with_timestop_r: number;
}

interface CompetingRisksResponse {
  excluded_missing_fx?: number;
  bar_minutes: number;
  max_bars: number;
  summary: {
    total_trades_evaluated: number;
    tick_verified_trades: number;
    execution_verified_trades: number;
    ambiguous_no_ticks_count: number;
    baseline_expectancy_r: number;
    recommended_time_stop_bars: number | null;
    expectancy_with_recommended_timestop_r: number;
    timestop_delta_r: number;
    no_ohlc_guessing_enforced: boolean;
  };
  curves: CompetingCurvePt[];
  by_side: Array<{
    side: string;
    trades: number;
    tp_first_pct: number;
    sl_first_pct: number;
    avg_age_bars: number;
    expectancy_r: number;
  }>;
}

function fmtR(val: number): string {
  const normalized = Math.abs(val) < 0.0005 ? 0 : val;
  return `${normalized > 0 ? "+" : ""}${normalized.toFixed(3)}R`;
}

export function CompetingRisksPanel({
  accountId,
  magicNumber,
}: {
  accountId?: string;
  magicNumber?: number;
}) {
  const themeMode = usePreferencesStore((s) => s.resolvedThemeMode);
  const isLight = themeMode === "light";
  const [side, setSide] = useState<"ALL" | "BUY" | "SELL">("ALL");
  const [barMinutes, setBarMinutes] = useState<"1" | "5" | "15" | "60">("5");
  const [data, setData] = useState<CompetingRisksResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const chartRef = useRef<HTMLDivElement | null>(null);

  const loadData = useCallback(async () => {
    setLoading(true);
    try {
      const qs = new URLSearchParams({
        bar_minutes: barMinutes,
        max_bars: "20",
      });
      if (accountId) qs.set("account_id", accountId);
      if (magicNumber !== undefined) qs.set("magic_number", String(magicNumber));
      if (side !== "ALL") qs.set("side", side);
      const res = await apiRequest<CompetingRisksResponse>(`/quant-lab/competing-risks?${qs.toString()}`);
      setData(res);
    } catch {
      setData(null);
    } finally {
      setLoading(false);
    }
  }, [accountId, magicNumber, side, barMinutes]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  useEffect(() => {
    const el = chartRef.current;
    if (!el || !data || data.curves.length === 0) return;

    const chart = echarts.init(el);
    const axisColor = isLight ? "#475569" : "#8995A8";
    const gridColor = isLight ? "#E2E8F0" : "#1E2634";
    const tooltipBg = isLight ? "#FFFFFF" : "#11161F";
    const tooltipBorder = isLight ? "#CBD5E1" : "#2C3649";
    const tooltipText = isLight ? "#0F172A" : "#E5ECF6";
    const bullColor = isLight ? "#059669" : "#10B981";
    const bearColor = isLight ? "#E11D48" : "#F43F5E";

    chart.setOption({
      backgroundColor: "transparent",
      animation: false,
      tooltip: {
        trigger: "axis",
        backgroundColor: tooltipBg,
        borderColor: tooltipBorder,
        borderWidth: 1,
        textStyle: { color: tooltipText, fontSize: 11, fontFamily: "IBM Plex Mono, monospace" },
        formatter: (params: Array<{ dataIndex?: number }>) => {
          const idx = params[0]?.dataIndex ?? 0;
          const pt = data.curves[idx];
          if (!pt) return "";
          return [
            `<b>Возраст ≥ ${pt.bar_k} бар(ов)</b> (n = ${pt.n_at_risk})`,
            `P(TP first | age ≥ k): <b>${pt.p_tp_first_pct !== null ? `${pt.p_tp_first_pct}%` : "—"}</b>`,
            `P(SL first | age ≥ k): <b>${pt.p_sl_first_pct !== null ? `${pt.p_sl_first_pct}%` : "—"}</b>`,
            `Ожидание с time-stop=${pt.bar_k}: <b>${fmtR(pt.expectancy_with_timestop_r)}</b>`,
          ].join("<br/>");
        },
      },
      grid: { top: 44, right: 64, bottom: 40, left: 52 },
      legend: {
        top: 4,
        left: "center",
        itemGap: 14,
        textStyle: { color: axisColor, fontSize: 11 },
        data: ["P(TP first | age ≥ k)", "P(SL first | age ≥ k)", "E[R] с time-stop"],
      },
      xAxis: {
        type: "category",
        name: "k баров",
        nameLocation: "middle",
        nameGap: 24,
        nameTextStyle: { color: axisColor, fontSize: 10 },
        data: data.curves.map((c) => `${c.bar_k}`),
        axisLine: { lineStyle: { color: gridColor } },
        axisLabel: { color: axisColor, fontSize: 10.5, fontFamily: "IBM Plex Mono, monospace" },
      },
      yAxis: [
        {
          type: "value",
          min: 0,
          max: 100,
          name: "%",
          nameGap: 10,
          nameTextStyle: { color: axisColor, fontSize: 10 },
          splitLine: { lineStyle: { color: gridColor } },
          axisLabel: { color: axisColor, fontSize: 10.5, fontFamily: "IBM Plex Mono, monospace", formatter: "{value}%" },
        },
        {
          type: "value",
          name: "E[R]",
          nameGap: 10,
          nameTextStyle: { color: axisColor, fontSize: 10 },
          splitLine: { show: false },
          axisLabel: { color: axisColor, fontSize: 10.5, fontFamily: "IBM Plex Mono, monospace" },
        },
      ],
      series: [
        {
          name: "P(TP first | age ≥ k)",
          type: "line",
          yAxisIndex: 0,
          data: data.curves.map((c) => c.p_tp_first_pct),
          smooth: false,
          symbolSize: 5,
          lineStyle: { color: bullColor, width: 2 },
          itemStyle: { color: bullColor },
        },
        {
          name: "P(SL first | age ≥ k)",
          type: "line",
          yAxisIndex: 0,
          data: data.curves.map((c) => c.p_sl_first_pct),
          smooth: false,
          symbolSize: 5,
          lineStyle: { color: bearColor, width: 2 },
          itemStyle: { color: bearColor },
        },
        {
          name: "E[R] с time-stop",
          type: "line",
          yAxisIndex: 1,
          data: data.curves.map((c) => c.expectancy_with_timestop_r),
          smooth: false,
          showSymbol: false,
          lineStyle: { color: "#2563EB", width: 1.5, type: "dashed" },
          itemStyle: { color: "#2563EB" },
        },
      ],
    });

    const onResize = () => chart.resize();
    window.addEventListener("resize", onResize);
    return () => {
      window.removeEventListener("resize", onResize);
      chart.dispose();
    };
  }, [data, isLight]);

  if (loading && !data) {
    return (
      <div className="space-y-2">
        <TerminalSkeleton className="h-16 w-full" />
        <TerminalSkeleton className="h-72 w-full" />
      </div>
    );
  }

  const s = data?.summary;

  return (
    <div className="space-y-2">
      {Boolean(data?.excluded_missing_fx) && (
        <div className="text-[var(--text-secondary)]">Исключено из расчёта без исторического курса: {data?.excluded_missing_fx}</div>
      )}
      {/* Controls Bar */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className="inline-flex items-center gap-1.5 text-[12px] font-semibold text-[var(--text-primary)]">
            <Clock className="size-3.5 text-[var(--color-primary)]" />
            Вероятность первого достижения SL/TP и стоимость времени
          </span>
          <span className="rounded-[2px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-secondary)]">
            Без угадывания на OHLC
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <SegmentedTabs
            value={side}
            onChange={(v) => setSide(v)}
            items={[
              { id: "ALL", label: "Все" },
              { id: "BUY", label: "BUY" },
              { id: "SELL", label: "SELL" },
            ]}
            aria-label="Фильтр стороны"
          />
          <SegmentedTabs
            value={barMinutes}
            onChange={(v) => setBarMinutes(v)}
            items={[
              { id: "1", label: "M1" },
              { id: "5", label: "M5" },
              { id: "15", label: "M15" },
              { id: "60", label: "H1" },
            ]}
            aria-label="Длительность бара"
          />
        </div>
      </div>

      {/* KPI Summary Strip */}
      <div className="grid grid-cols-2 gap-px overflow-hidden rounded-[4px] border border-[var(--border-subtle)] bg-[var(--border-subtle)] sm:grid-cols-4">
        <div className="bg-[var(--bg-surface)] px-3 py-2">
          <div className="text-[10px] font-medium uppercase tracking-wider text-[var(--text-secondary)]">
            Оценено сделок
          </div>
          <div className="mt-0.5 font-mono text-[16px] font-semibold text-[var(--text-primary)] tabular-nums">
            {s?.total_trades_evaluated ?? 0}
          </div>
          <div className="font-mono text-[10.5px] text-[var(--text-secondary)] tabular-nums">
            По тикам: {s?.tick_verified_trades ?? 0} · Неоднозн. (без тиков): {s?.ambiguous_no_ticks_count ?? 0}
          </div>
        </div>
        <div className="bg-[var(--bg-surface)] px-3 py-2">
          <div className="text-[10px] font-medium uppercase tracking-wider text-[var(--text-secondary)]">
            Ожидание без Time-Stop
          </div>
          <div
            className="mt-0.5 font-mono text-[16px] font-semibold tabular-nums"
            style={{ color: (s?.baseline_expectancy_r ?? 0) >= 0 ? "var(--color-profit)" : "var(--color-loss)" }}
          >
            {fmtR(s?.baseline_expectancy_r ?? 0)}
          </div>
          <div className="text-[10.5px] text-[var(--text-secondary)]">Фактический средний R на сделку</div>
        </div>
        <div className="bg-[var(--bg-surface)] px-3 py-2">
          <div className="text-[10px] font-medium uppercase tracking-wider text-[var(--text-secondary)]">
            Оптимальный Time-Stop
          </div>
          <div className="mt-0.5 font-mono text-[16px] font-semibold text-[var(--color-primary)] tabular-nums">
            {s?.recommended_time_stop_bars !== null && s?.recommended_time_stop_bars !== undefined
              ? `${s.recommended_time_stop_bars} баров (${s.recommended_time_stop_bars * Number(barMinutes)}м)`
              : "Не требуется"}
          </div>
          <div className="text-[10.5px] text-[var(--text-secondary)]">Максимизирует E[R] по кривой возраста</div>
        </div>
        <div className="bg-[var(--bg-surface)] px-3 py-2">
          <div className="text-[10px] font-medium uppercase tracking-wider text-[var(--text-secondary)]">
            Эффект Time-Stop (Δ E[R])
          </div>
          <div
            className="mt-0.5 font-mono text-[16px] font-semibold tabular-nums"
            style={{ color: (s?.timestop_delta_r ?? 0) > 0 ? "var(--color-profit)" : "var(--text-secondary)" }}
          >
            {fmtR(s?.timestop_delta_r ?? 0)}
          </div>
          <div className="font-mono text-[10.5px] text-[var(--text-secondary)] tabular-nums">
            С time-stop: {fmtR(s?.expectancy_with_recommended_timestop_r ?? 0)}
          </div>
        </div>
      </div>

      {/* Main Chart + Side Breakdown */}
      <div className="grid grid-cols-1 gap-2 xl:grid-cols-12">
        <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 xl:col-span-8">
          <div className="mb-1 text-[11px] font-semibold uppercase tracking-wider text-[var(--text-secondary)]">
            Кривые Competing Risks: P(TP first | age ≥ k) vs P(SL first | age ≥ k)
          </div>
          {(s?.total_trades_evaluated ?? 0) === 0 ? (
            <div className="flex h-[260px] items-center justify-center text-[12px] text-[var(--text-secondary)]">
              Нет закрытых сделок для оценки competing risks по выбранным фильтрам.
            </div>
          ) : (
            <div ref={chartRef} className="h-[280px] w-full" />
          )}
        </div>

        <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 xl:col-span-4">
          <div className="mb-2 text-[11px] font-semibold uppercase tracking-wider text-[var(--text-secondary)]">
            Разбивка по сторонам (BUY / SELL)
          </div>
          <table className="w-full text-[12px]">
            <thead>
              <tr className="border-b border-[var(--border-subtle)] text-[10.5px] uppercase text-[var(--text-secondary)]">
                <th className="py-1.5 text-left">Сторона</th>
                <th className="py-1.5 text-right">Сделок</th>
                <th className="py-1.5 text-right">TP 1st</th>
                <th className="py-1.5 text-right">SL 1st</th>
                <th className="py-1.5 text-right">Ср. баров</th>
                <th className="py-1.5 text-right">E[R]</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--border-subtle)] font-mono tabular-nums">
              {(data?.by_side ?? []).map((row) => (
                <tr key={row.side}>
                  <td
                    className="py-2 font-semibold"
                    style={{ color: row.side === "BUY" ? "var(--color-profit)" : "var(--color-loss)" }}
                  >
                    {row.side}
                  </td>
                  <td className="py-2 text-right">{row.trades}</td>
                  <td className="py-2 text-right text-[var(--color-profit)]">{row.tp_first_pct.toFixed(1)}%</td>
                  <td className="py-2 text-right text-[var(--color-loss)]">{row.sl_first_pct.toFixed(1)}%</td>
                  <td className="py-2 text-right text-[var(--text-secondary)]">{row.avg_age_bars.toFixed(1)}</td>
                  <td
                    className="py-2 text-right font-semibold"
                    style={{ color: row.expectancy_r >= 0 ? "var(--color-profit)" : "var(--color-loss)" }}
                  >
                    {fmtR(row.expectancy_r)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="mt-3 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2.5 text-[11px] leading-relaxed text-[var(--text-secondary)]">
            Бары без тиковой истории помечаются как неоднозначные ({s?.ambiguous_no_ticks_count ?? 0}) и никогда не
            интерполируются по OHLC, чтобы не искажать оценку порядка касаний SL/TP.
          </div>
        </div>
      </div>
    </div>
  );
}
