import * as React from "react";

import { AlertTriangle, CheckCircle2, Droplets } from "lucide-react";

import { TerminalSkeleton } from "@/components/core";
import { getChartPalette, getResolvedThemeMode } from "@/lib/chart-theme";
import * as echarts from "@/lib/echarts";
import { getStablecoinLiquidity, type StablecoinLiquidityResponse } from "@/lib/research-api";

const SIZE_PRESETS = [
  { label: "$100K", value: 100_000 },
  { label: "$500K", value: 500_000 },
  { label: "$1M", value: 1_000_000 },
  { label: "$5M", value: 5_000_000 },
  { label: "$10M", value: 10_000_000 },
];

function fmtUsd(v: number): string {
  if (v >= 1_000_000) return `$${(v / 1_000_000).toFixed(2)}M`;
  if (v >= 1_000) return `$${(v / 1_000).toFixed(1)}K`;
  return `$${v.toFixed(2)}`;
}

function statusBadge(status: "full" | "partial" | "unavailable") {
  if (status === "full") {
    return (
      <span className="inline-flex items-center gap-1 rounded-[2px] bg-[var(--bg-flash-up)] px-1.5 py-0.5 font-mono text-[10px] font-semibold text-[var(--color-profit)]">
        <CheckCircle2 className="size-3" />
        ПОЛНАЯ ГЛУБИНА
      </span>
    );
  }
  if (status === "partial") {
    return (
      <span className="inline-flex items-center gap-1 rounded-[2px] border border-[var(--color-warning)] bg-[var(--bg-toolbar)] px-1.5 py-0.5 font-mono text-[10px] font-semibold text-[var(--color-warning)]">
        <AlertTriangle className="size-3" />
        PARTIAL (НЕ ХВАТАЕТ ГЛУБИНЫ)
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1 rounded-[2px] bg-[var(--bg-flash-down)] px-1.5 py-0.5 font-mono text-[10px] font-semibold text-[var(--color-loss)]">
      НЕДОСТУПНО
    </span>
  );
}

export function StablecoinLiquidityPanel() {
  const [coin, setCoin] = React.useState<"USDT" | "USDC">("USDT");
  const [side, setSide] = React.useState<"sell" | "buy">("sell");
  const [amountUsd, setAmountUsd] = React.useState<number>(1_000_000);
  const [customInput, setCustomInput] = React.useState<string>("1000000");
  const [data, setData] = React.useState<StablecoinLiquidityResponse | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState<string | null>(null);
  const chartRef = React.useRef<HTMLDivElement | null>(null);
  const [themeTick, setThemeTick] = React.useState(0);

  React.useEffect(() => {
    const obs = new MutationObserver(() => setThemeTick((t) => t + 1));
    obs.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "class"] });
    return () => obs.disconnect();
  }, []);

  React.useEffect(() => {
    let alive = true;
    setLoading(true);
    setError(null);
    getStablecoinLiquidity(coin, side, amountUsd)
      .then((res) => {
        if (alive) setData(res);
      })
      .catch((err: unknown) => {
        if (alive) setError(err instanceof Error ? err.message : "Ошибка загрузки стаканов");
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [coin, side, amountUsd]);

  React.useEffect(() => {
    const el = chartRef.current;
    if (!el || !data || data.size_curve.length === 0) return;

    const palette = getChartPalette(getResolvedThemeMode());
    const chart = echarts.getInstanceByDom(el) ?? echarts.init(el);

    chart.setOption({
      backgroundColor: "transparent",
      tooltip: {
        trigger: "axis",
        backgroundColor: palette.bgPanel,
        borderColor: palette.borderSubtle,
        borderWidth: 1,
        textStyle: { color: palette.textPrimary, fontFamily: palette.fontMono, fontSize: 11 },
      },
      grid: { top: 24, right: 20, bottom: 26, left: 56 },
      xAxis: {
        type: "category",
        data: data.size_curve.map((b) => fmtUsd(b.amount_usd)),
        axisLine: { lineStyle: { color: palette.axisLine } },
        axisLabel: { color: palette.axisText, fontFamily: palette.fontMono, fontSize: 10 },
      },
      yAxis: {
        type: "value",
        name: "б.п. от $1.00",
        nameTextStyle: { color: palette.axisText, fontFamily: palette.fontMono, fontSize: 10 },
        axisLine: { show: true, lineStyle: { color: palette.axisLine } },
        axisLabel: { color: palette.axisText, fontFamily: palette.fontMono, fontSize: 10, formatter: "{value} б.п." },
        splitLine: { lineStyle: { color: palette.gridLine } },
      },
      series: [
        {
          name: "Отклонение от $1.00 (б.п.)",
          type: "bar",
          data: data.size_curve.map((b) => ({
            value: b.peg_dev_bps ?? 0,
            itemStyle: {
              color:
                b.status === "partial"
                  ? palette.amber
                  : (b.peg_dev_bps ?? 0) >= 0
                    ? palette.bull
                    : palette.bear,
            },
          })),
          barMaxWidth: 36,
        },
      ],
    });

    const onResize = () => chart.resize();
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [data, themeTick]);

  const applyCustom = (e: React.FormEvent) => {
    e.preventDefault();
    const num = Number(customInput.replace(/[^0-9.]/g, ""));
    if (Number.isFinite(num) && num >= 100) {
      setAmountUsd(num);
    }
  };

  return (
    <section className="flex flex-col gap-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 text-[var(--text-primary)]">
      {/* Controls bar */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] pb-2">
        <div className="flex items-center gap-2">
          <Droplets className="size-4 text-[var(--color-primary)]" />
          <h3 className="text-[12.5px] font-semibold tracking-wide">
            Ликвидность стейблкоинов в реальный USD (Coinbase L2 + Kraken Depth)
          </h3>
          <span className="rounded-[2px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-secondary)]">
            10000 × (VWAP − 1.00)
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {/* Coin switcher */}
          <div className="inline-flex h-8 items-center rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] p-0.5">
            {(["USDT", "USDC"] as const).map((c) => (
              <button
                key={c}
                type="button"
                onClick={() => setCoin(c)}
                className={`h-[var(--control-sm)] rounded-[3px] px-2.5 font-mono text-[11px] font-semibold ${
                  coin === c ? "bg-[var(--color-primary)] text-white" : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                }`}
              >
                {c}
              </button>
            ))}
          </div>

          {/* Side switcher */}
          <div className="inline-flex h-8 items-center rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] p-0.5">
            <button
              type="button"
              onClick={() => setSide("sell")}
              className={`h-[var(--control-sm)] rounded-[3px] px-2 text-[11px] font-medium ${
                side === "sell" ? "bg-[var(--bg-surface)] text-[var(--color-loss)]" : "text-[var(--text-secondary)]"
              }`}
            >
              Продажа → USD
            </button>
            <button
              type="button"
              onClick={() => setSide("buy")}
              className={`h-[var(--control-sm)] rounded-[3px] px-2 text-[11px] font-medium ${
                side === "buy" ? "bg-[var(--bg-surface)] text-[var(--color-profit)]" : "text-[var(--text-secondary)]"
              }`}
            >
              Покупка ← USD
            </button>
          </div>

          {/* Ticket size presets */}
          <div className="inline-flex h-8 items-center rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] p-0.5">
            {SIZE_PRESETS.map((p) => (
              <button
                key={p.value}
                type="button"
                onClick={() => {
                  setAmountUsd(p.value);
                  setCustomInput(String(p.value));
                }}
                className={`h-[var(--control-sm)] rounded-[3px] px-2 font-mono text-[10.5px] ${
                  amountUsd === p.value
                    ? "bg-[var(--bg-surface)] font-semibold text-[var(--text-primary)]"
                    : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                }`}
              >
                {p.label}
              </button>
            ))}
          </div>

          <form onSubmit={applyCustom} className="inline-flex items-center gap-1">
            <input
              value={customInput}
              onChange={(e) => setCustomInput(e.target.value)}
              aria-label="Сумма Q в USD"
              className="h-8 w-24 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 text-right font-mono text-[11px] tabular-nums"
            />
            <button
              type="submit"
              className="h-8 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2 text-[11px] font-medium hover:border-[var(--border-active)]"
            >
              Q ($)
            </button>
          </form>
        </div>
      </div>

      {loading && !data ? (
        <TerminalSkeleton className="h-[260px] w-full" />
      ) : error && !data ? (
        <div className="text-[12px] text-[var(--color-loss)]">{error}</div>
      ) : data ? (
        <>
          {/* Combined Execution KPI Strip */}
          <div className="grid grid-cols-2 gap-1 sm:grid-cols-5">
            <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2.5 py-2">
              <div className="text-[10px] uppercase tracking-wider text-[var(--text-secondary)]">Сводный VWAP</div>
              <div className="mt-0.5 font-mono text-[15px] font-semibold tabular-nums">
                {data.combined.vwap !== null ? `$${data.combined.vwap.toFixed(6)}` : "—"}
              </div>
              <div className="mt-0.5">{statusBadge(data.combined.status)}</div>
            </div>

            <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2.5 py-2">
              <div className="text-[10px] uppercase tracking-wider text-[var(--text-secondary)]">Отклонение от $1.00</div>
              <div
                className={`mt-0.5 font-mono text-[15px] font-semibold tabular-nums ${
                  (data.combined.peg_dev_bps ?? 0) >= 0 ? "text-[var(--color-profit)]" : "text-[var(--color-loss)]"
                }`}
              >
                {data.combined.peg_dev_bps !== null
                  ? `${data.combined.peg_dev_bps >= 0 ? "+" : ""}${data.combined.peg_dev_bps.toFixed(2)} б.п.`
                  : "—"}
              </div>
              <div className="font-mono text-[10px] text-[var(--text-secondary)]">
                Исполнено {data.combined.fill_ratio_pct.toFixed(1)}% от {fmtUsd(data.amount_usd)}
              </div>
            </div>

            <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2.5 py-2">
              <div className="text-[10px] uppercase tracking-wider text-[var(--text-secondary)]">Доступная глубина</div>
              <div className="mt-0.5 font-mono text-[15px] font-semibold tabular-nums">
                {fmtUsd(data.combined.available_depth_usd)}
              </div>
              <div className="font-mono text-[10px] text-[var(--text-secondary)]">
                Уровней пройдено: {data.combined.levels_consumed}
              </div>
            </div>

            <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2.5 py-2">
              <div className="text-[10px] uppercase tracking-wider text-[var(--text-secondary)]">Лучшая / Худшая цена</div>
              <div className="mt-0.5 font-mono text-[12px] font-semibold tabular-nums">
                {data.combined.best_price !== null ? `$${data.combined.best_price.toFixed(5)}` : "—"}
              </div>
              <div className="font-mono text-[11px] tabular-nums text-[var(--text-secondary)]">
                худш.: {data.combined.worst_price !== null ? `$${data.combined.worst_price.toFixed(5)}` : "—"}
              </div>
            </div>

            <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2.5 py-2">
              <div className="text-[10px] uppercase tracking-wider text-[var(--text-secondary)]">Политика лимитов</div>
              <div className="mt-0.5 font-mono text-[11px] text-[var(--text-primary)]">Kraken ≤ 1 req/s</div>
              <div className="font-mono text-[10px] text-[var(--text-secondary)]">Coinbase L2 public</div>
            </div>
          </div>

          {/* Per-Venue Table */}
          <div className="overflow-x-auto rounded-[4px] border border-[var(--border-subtle)]">
            <table className="w-full border-collapse text-left text-[11.5px]">
              <thead className="bg-[var(--bg-toolbar)] text-[10.5px] uppercase tracking-wider text-[var(--text-secondary)]">
                <tr className="border-b border-[var(--border-subtle)]">
                  <th className="px-2.5 py-1.5 font-medium">Площадка</th>
                  <th className="px-2.5 py-1.5 font-medium">Пара</th>
                  <th className="px-2.5 py-1.5 font-medium">Статус</th>
                  <th className="px-2.5 py-1.5 text-right font-medium">Исполн. VWAP</th>
                  <th className="px-2.5 py-1.5 text-right font-medium">Откл. (б.п.)</th>
                  <th className="px-2.5 py-1.5 text-right font-medium">Глубина (USD)</th>
                  <th className="px-2.5 py-1.5 text-right font-medium">Покрытие Q</th>
                  <th className="px-2.5 py-1.5 text-right font-medium">Возраст снимка</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border-subtle)]">
                {data.venues.map((v) => (
                  <tr key={v.venue} className="hover:bg-[var(--bg-toolbar)]">
                    <td className="px-2.5 py-1.5 font-semibold text-[var(--text-primary)]">{v.venue}</td>
                    <td className="px-2.5 py-1.5 font-mono text-[var(--text-secondary)]">{v.pair}</td>
                    <td className="px-2.5 py-1.5">
                      {statusBadge(v.status)}
                      {v.error && <span className="ml-1.5 text-[10.5px] text-[var(--text-secondary)]">{v.error}</span>}
                    </td>
                    <td className="px-2.5 py-1.5 text-right font-mono tabular-nums">
                      {v.vwap !== null ? `$${v.vwap.toFixed(6)}` : "—"}
                    </td>
                    <td
                      className={`px-2.5 py-1.5 text-right font-mono tabular-nums ${
                        (v.peg_dev_bps ?? 0) >= 0 ? "text-[var(--color-profit)]" : "text-[var(--color-loss)]"
                      }`}
                    >
                      {v.peg_dev_bps !== null ? `${v.peg_dev_bps >= 0 ? "+" : ""}${v.peg_dev_bps.toFixed(2)}` : "—"}
                    </td>
                    <td className="px-2.5 py-1.5 text-right font-mono tabular-nums">{fmtUsd(v.available_depth_usd)}</td>
                    <td className="px-2.5 py-1.5 text-right font-mono tabular-nums">{v.fill_ratio_pct.toFixed(1)}%</td>
                    <td className="px-2.5 py-1.5 text-right font-mono tabular-nums text-[var(--text-secondary)]">
                      {v.snapshot_age_ms < 1000 ? `${v.snapshot_age_ms} мс` : `${(v.snapshot_age_ms / 1000).toFixed(1)} с`}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {/* Peg Deviation Curve Chart */}
          <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)]/40 p-2">
            <div className="mb-1 text-[10.5px] font-semibold uppercase tracking-wider text-[var(--text-secondary)]">
              Кривая проскальзывания от $1.00 по объёму заявки ({coin} / USD, {side === "sell" ? "Продажа" : "Покупка"})
            </div>
            <div ref={chartRef} className="h-[175px] w-full" />
          </div>
        </>
      ) : null}
    </section>
  );
}
