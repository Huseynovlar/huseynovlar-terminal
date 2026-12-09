import { useEffect, useMemo, useState } from "react";

import { useNavigate } from "@tanstack/react-router";
import { AlertTriangle, ExternalLink, ShieldCheck, X } from "lucide-react";

import { TerminalSkeleton } from "@/components/core";
import { EChartBox } from "@/components/pro/EChartBox";
import { apiRequest } from "@/framework/api-client";
import { formatUsd } from "@/lib/format-currency";

export interface DividendDetailDto {
  symbol: string;
  name: string;
  asset_type: string;
  sector: string;
  price: number;
  yield_pct: number;
  annual_div_usd: number;
  period_div_usd: number;
  frequency: string;
  frequency_label: string;
  eps_payout_pct: number;
  fcf_payout_pct: number;
  cagr_5y_pct: number;
  streak_years: number;
  net_debt_ebitda: number;
  safety_score: number;
  safety_label: string;
  cut_risk: boolean;
  ex_date: string;
  pay_date: string;
  sec_xbrl_live: boolean;
  avg_historical_yield_pct: number;
  yield_valuation_signal: string;
  history_15y: Array<{ year: number; dps_usd: number; yoy_growth_pct: number }>;
  yield_vs_price: Array<{ year: string; price_usd: number; yield_pct: number }>;
  applicable?: boolean;
  message?: string;
  safety_breakdown: {
    eps_payout_pct: number;
    fcf_payout_pct: number;
    net_debt_ebitda: number;
    streak_years: number;
    cut_risk: boolean;
    cut_risk_reason: string;
  };
}

interface DividendDetailCardProps {
  symbol: string;
  compact?: boolean;
  env?: string;
  onClose?: () => void;
}

/**
 * Reusable Institutional Dividend Detail Card (Chunk 9 §1.4).
 * Embedded on both `/dividends` and `AssetTerminalView`.
 */
export function DividendDetailCard({ symbol, compact = false, env = "all", onClose }: DividendDetailCardProps) {
  const navigate = useNavigate();
  const [data, setData] = useState<DividendDetailDto | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    setLoading(true);
    setData(null);
    apiRequest<DividendDetailDto>(
      `/pro-analytics/dividends/detail/${encodeURIComponent(symbol)}?env=${encodeURIComponent(env)}`,
      { signal: controller.signal },
    )
      .then((res) => {
        if (active) setData(res);
      })
      .catch(() => {
        if (active) setData(null);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [symbol, env]);

  const historyOption = useMemo(() => {
    if (!data || data.applicable === false) return {};
    return {
      tooltip: { trigger: "axis" as const },
      xAxis: { type: "category" as const, data: data.history_15y.map((h) => String(h.year)) },
      yAxis: {
        type: "value" as const,
        axisLabel: { formatter: (v: number) => `$${v.toFixed(2)}` },
      },
      series: [
        {
          name: "Дивиденд ($/акцию)",
          type: "bar" as const,
          data: data.history_15y.map((h) => h.dps_usd),
          itemStyle: { color: "#2563EB", borderRadius: [2, 2, 0, 0] },
          barMaxWidth: 18,
        },
      ],
    };
  }, [data]);

  const yieldVsPriceOption = useMemo(() => {
    if (!data || data.applicable === false) return {};
    return {
      tooltip: { trigger: "axis" as const },
      grid: { top: 52, left: 50, right: 50, bottom: 26 },
      legend: { top: 2, left: "center" as const, textStyle: { fontSize: 10 } },
      xAxis: { type: "category" as const, data: data.yield_vs_price.map((p) => p.year) },
      yAxis: [
        { type: "value" as const, name: "Цена ($)", nameGap: 12, axisLabel: { formatter: (v: number) => `$${v}` } },
        { type: "value" as const, name: "Yield %", nameGap: 12, axisLabel: { formatter: (v: number) => `${v}%` } },
      ],
      series: [
        {
          name: "Цена ($)",
          type: "line" as const,
          yAxisIndex: 0,
          data: data.yield_vs_price.map((p) => p.price_usd),
          smooth: false,
          symbol: "none",
          lineStyle: { color: "#2563EB", width: 2 },
        },
        {
          name: "Dividend Yield (%)",
          type: "line" as const,
          yAxisIndex: 1,
          data: data.yield_vs_price.map((p) => p.yield_pct),
          smooth: false,
          symbol: "none",
          lineStyle: { color: "#059669", width: 2, type: "dashed" as const },
        },
      ],
    };
  }, [data]);

  if (loading) {
    return (
      <div className="space-y-2 p-2">
        <TerminalSkeleton className="h-4 w-48" />
        <div className="grid grid-cols-2 gap-2 md:grid-cols-4">
          <TerminalSkeleton className="h-10 w-full" />
          <TerminalSkeleton className="h-10 w-full" />
          <TerminalSkeleton className="h-10 w-full" />
          <TerminalSkeleton className="h-10 w-full" />
        </div>
        <TerminalSkeleton className="h-32 w-full" />
      </div>
    );
  }

  if (!data || data.applicable === false) {
    return (
      <div className="flex items-center justify-between gap-2 rounded-[4px] bg-[var(--bg-surface)] px-3 py-4 text-[11.5px] text-[var(--text-secondary)]">
        <span>{data?.message || "Дивиденды применимы только к акциям и ETF"}</span>
        {onClose ? (
          <button
            type="button"
            onClick={onClose}
            aria-label="Закрыть карточку дивидендов"
            title="Закрыть (Esc)"
            className="ht-pressable inline-flex size-6 items-center justify-center rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] text-[var(--text-secondary)] hover:border-[var(--border-active)] hover:text-[var(--text-primary)]"
          >
            <X className="size-3.5" />
          </button>
        ) : null}
      </div>
    );
  }

  const scoreTone =
    data.safety_score >= 80
      ? "text-[var(--color-profit)] border-[var(--color-profit)]/40 bg-[var(--bg-flash-up)]"
      : data.safety_score >= 60
        ? "text-[var(--color-warning)] border-[var(--color-warning)]/40 bg-[var(--bg-toolbar)]"
        : "text-[var(--color-loss)] border-[var(--color-loss)]/40 bg-[var(--bg-flash-down)]";

  return (
    <div className="space-y-2.5 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] pb-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-mono text-[13px] font-bold text-[var(--text-primary)]">{data.symbol}</span>
          <span className="text-[12px] text-[var(--text-secondary)]">{data.name}</span>
          <span className="rounded-[2px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-secondary)]">
            {data.frequency_label}
          </span>
          <span className={`inline-flex items-center gap-1 rounded-[2px] border px-1.5 py-0.5 font-mono text-[10px] font-semibold tabular-nums ${scoreTone}`}>
            <ShieldCheck className="size-3" />
            Safety {data.safety_score}/100 ({data.safety_label})
          </span>
        </div>
        <div className="flex items-center gap-2">
          {compact ? (
            <button
              type="button"
              onClick={() =>
                void navigate({
                  to: "/dividends",
                  search: { symbol: data.symbol, tab: "calc", q: "", preset: "", sort: "yield_pct", dir: "desc", env: "all" },
                })
              }
              className="ht-pressable inline-flex h-6 items-center gap-1 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2 text-[10.5px] font-medium text-[var(--text-primary)] hover:border-[var(--color-primary)]"
            >
              <span>Дивидендный терминал</span>
              <ExternalLink className="size-3" />
            </button>
          ) : (
            <span className="font-mono text-[10.5px] text-[var(--text-secondary)]">{data.yield_valuation_signal}</span>
          )}
          {onClose ? (
            <button
              type="button"
              onClick={onClose}
              aria-label="Закрыть карточку дивидендов"
              title="Закрыть (Esc)"
              className="ht-pressable inline-flex size-6 items-center justify-center rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] text-[var(--text-secondary)] hover:border-[var(--border-active)] hover:text-[var(--text-primary)]"
            >
              <X className="size-3.5" />
            </button>
          ) : null}
        </div>
      </div>

      {data.cut_risk ? (
        <div className="flex items-center gap-2 rounded-[4px] border border-[var(--color-loss)]/40 bg-[var(--bg-flash-down)] px-2.5 py-1.5 text-[11px] font-medium text-[var(--color-loss)]">
          <AlertTriangle className="size-3.5 shrink-0" />
          <span>Dividend Cut Risk: {data.safety_breakdown.cut_risk_reason} (FCF Payout {data.fcf_payout_pct.toFixed(1)}%)</span>
        </div>
      ) : null}

      <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-4 lg:grid-cols-8">
        {[
          { label: "Yield %", val: `${data.yield_pct.toFixed(2)}%`, cls: "text-[var(--color-profit)]" },
          { label: "Годовая выплата", val: formatUsd(data.annual_div_usd), cls: "text-[var(--text-primary)]" },
          { label: "За период", val: formatUsd(data.period_div_usd), cls: "text-[var(--text-primary)]" },
          { label: "EPS Payout", val: `${data.eps_payout_pct.toFixed(1)}%`, cls: "text-[var(--text-primary)]" },
          {
            label: "FCF Payout",
            val: `${data.fcf_payout_pct.toFixed(1)}%`,
            cls: data.fcf_payout_pct > 90 ? "text-[var(--color-loss)]" : "text-[var(--text-primary)]",
          },
          { label: "Рост 5Y CAGR", val: `${data.cagr_5y_pct >= 0 ? "+" : ""}${data.cagr_5y_pct.toFixed(1)}%`, cls: data.cagr_5y_pct >= 0 ? "text-[var(--color-profit)]" : "text-[var(--color-loss)]" },
          { label: "Streak", val: `${data.streak_years} лет`, cls: "text-[var(--text-primary)]" },
          { label: "Net Debt/EBITDA", val: `${data.net_debt_ebitda.toFixed(2)}x`, cls: "text-[var(--text-primary)]" },
        ].map((kpi) => (
          <div key={kpi.label} className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)]/60 px-2 py-1.5">
            <div className="text-[10px] text-[var(--text-secondary)]">{kpi.label}</div>
            <div className={`font-mono text-[12px] font-semibold tabular-nums ${kpi.cls}`}>{kpi.val}</div>
          </div>
        ))}
      </div>

      <div className={`grid grid-cols-1 gap-2 ${compact ? "lg:grid-cols-1" : "lg:grid-cols-2"}`}>
        <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)]/40 p-2.5">
          <div className="mb-1 flex items-center justify-between text-[11px] font-semibold text-[var(--text-secondary)]">
            <span>История выплат (15 лет, $/акцию)</span>
            <span className="font-mono text-[10px] text-[var(--text-secondary)]">Ex-Date: {data.ex_date} · Pay: {data.pay_date}</span>
          </div>
          <EChartBox option={historyOption} height={compact ? 170 : 210} />
        </div>
        {!compact ? (
          <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)]/40 p-2.5">
            <div className="mb-1 flex items-center justify-between text-[11px] font-semibold text-[var(--text-secondary)]">
              <span>Dividend Yield vs Цена (историческая недооценка)</span>
              <span className="font-mono text-[10px] text-[var(--text-secondary)]">Средний Yield: {data.avg_historical_yield_pct.toFixed(2)}%</span>
            </div>
            <EChartBox option={yieldVsPriceOption} height={210} />
          </div>
        ) : null}
      </div>
    </div>
  );
}
