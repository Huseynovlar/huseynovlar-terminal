import * as React from "react";

import { AlertTriangle, ExternalLink, FileWarning, Landmark, ShieldAlert, Users } from "lucide-react";

import { SplitViewInspector, TerminalSkeleton } from "@/components/core";
import { getChartPalette, getResolvedThemeMode } from "@/lib/chart-theme";
import * as echarts from "@/lib/echarts";
import { getSecIssuerEvents, type SecIssuerEventsResponse } from "@/lib/research-api";

interface SecIssuerEventsPanelProps {
  symbol: string;
  envMode?: "live" | "demo";
}

function fmtCompactUsd(val: number | null | undefined): string {
  if (val === null || val === undefined) return "—";
  const abs = Math.abs(val);
  const sign = val < 0 ? "-" : "";
  if (abs >= 1e9) return `${sign}$${(abs / 1e9).toFixed(2)}B`;
  if (abs >= 1e6) return `${sign}$${(abs / 1e6).toFixed(2)}M`;
  if (abs >= 1e3) return `${sign}$${(abs / 1e3).toFixed(1)}K`;
  return `${sign}$${abs.toFixed(0)}`;
}

function fmtShares(val: number | null | undefined): string {
  if (val === null || val === undefined) return "—";
  if (val >= 1e9) return `${(val / 1e9).toFixed(2)}B`;
  if (val >= 1e6) return `${(val / 1e6).toFixed(2)}M`;
  if (val >= 1e3) return `${(val / 1e3).toFixed(1)}K`;
  return val.toLocaleString("en-US");
}

export function SecIssuerEventsPanel({ symbol, envMode = "live" }: SecIssuerEventsPanelProps) {
  const [data, setData] = React.useState<SecIssuerEventsResponse | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState<string | null>(null);
  const [selectedFiling, setSelectedFiling] = React.useState<{
    title: string;
    subtitle: string;
    url: string;
    details: Array<{ label: string; value: string }>;
  } | null>(null);

  const debtChartRef = React.useRef<HTMLDivElement | null>(null);
  const [themeTick, setThemeTick] = React.useState(0);

  React.useEffect(() => {
    const obs = new MutationObserver(() => setThemeTick((t) => t + 1));
    obs.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "class"] });
    return () => obs.disconnect();
  }, []);

  React.useEffect(() => {
    const sym = symbol.trim().toUpperCase();
    if (!sym) return;
    let alive = true;
    setLoading(true);
    setError(null);
    getSecIssuerEvents(sym, envMode)
      .then((res) => {
        if (alive) setData(res);
      })
      .catch((err: unknown) => {
        if (alive) setError(err instanceof Error ? err.message : "Ошибка загрузки событий SEC EDGAR");
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [symbol, envMode]);

  // Debt Maturity Wall ECharts bar chart vs Available Cash markLine
  React.useEffect(() => {
    const el = debtChartRef.current;
    if (!el || !data || data.debt_wall.ladder.length === 0) return;

    const palette = getChartPalette(getResolvedThemeMode());
    const chart = echarts.getInstanceByDom(el) ?? echarts.init(el);
    const cashVal = data.debt_wall.cash_and_st_investments_usd;

    chart.setOption({
      backgroundColor: "transparent",
      tooltip: {
        trigger: "axis",
        backgroundColor: palette.bgPanel,
        borderColor: palette.borderSubtle,
        borderWidth: 1,
        textStyle: { color: palette.textPrimary, fontFamily: palette.fontMono, fontSize: 11 },
        formatter: (params: unknown) => {
          const arr = Array.isArray(params) ? params : [params];
          const first = arr[0] as { name?: string; value?: number } | undefined;
          if (!first) return "";
          return `${first.name}: <b>${fmtCompactUsd(Number(first.value || 0))}</b>`;
        },
      },
      grid: { top: 26, right: 16, bottom: 24, left: 56 },
      xAxis: {
        type: "category",
        data: data.debt_wall.ladder.map((r) => r.bucket),
        axisLine: { lineStyle: { color: palette.axisLine } },
        axisLabel: { color: palette.axisText, fontFamily: palette.fontMono, fontSize: 10 },
      },
      yAxis: {
        type: "value",
        axisLine: { show: true, lineStyle: { color: palette.axisLine } },
        axisLabel: {
          color: palette.axisText,
          fontFamily: palette.fontMono,
          fontSize: 10,
          formatter: (v: number) => fmtCompactUsd(v),
        },
        splitLine: { lineStyle: { color: palette.gridLine } },
      },
      series: [
        {
          name: "Погашение долга",
          type: "bar",
          data: data.debt_wall.ladder.map((r) => r.amount_usd),
          barMaxWidth: 34,
          itemStyle: { color: palette.amber },
          markLine:
            cashVal !== null
              ? {
                  symbol: "none",
                  lineStyle: { color: palette.bull, type: "dashed", width: 1.5 },
                  label: {
                    color: palette.bull,
                    fontFamily: palette.fontMono,
                    fontSize: 10,
                    formatter: `Cash: ${fmtCompactUsd(cashVal)}`,
                  },
                  data: [{ yAxis: cashVal }],
                }
              : undefined,
        },
      ],
    });

    const onResize = () => chart.resize();
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [data, themeTick]);

  if (loading && !data) {
    return (
      <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
        <TerminalSkeleton className="h-[320px] w-full" />
      </div>
    );
  }

  if (error && !data) {
    return (
      <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 text-[12px] text-[var(--color-loss)]">
        {error}
      </div>
    );
  }

  if (!data) return null;

  return (
    <div className="flex min-h-0 gap-1">
      <div className="flex min-w-0 flex-1 flex-col gap-2">
        {/* Top Metadata Strip */}
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-mono text-[13px] font-bold text-[var(--text-primary)]">{data.symbol}</span>
            <span className="text-[12px] text-[var(--text-secondary)]">{data.company_name}</span>
            {data.cik && (
              <span className="rounded-[2px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-secondary)]">
                CIK {data.cik}
              </span>
            )}
            <span className="rounded-[2px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-secondary)] tabular-nums">
              Вес в портфеле: <strong>{data.portfolio_weight_pct.toFixed(2)}%</strong> (прям.{" "}
              {data.direct_weight_pct.toFixed(2)}% + ETF {data.indirect_weight_pct.toFixed(2)}%)
            </span>
          </div>
          <div className="font-mono text-[10px] text-[var(--text-secondary)]">
            SEC EDGAR ≤ {data.sec_rate_budget.limit_req_per_sec} req/s
          </div>
        </div>

        {data.error && (
          <div className="rounded-[4px] border border-[var(--color-warning)] bg-[var(--bg-surface)] px-3 py-2 text-[12px] text-[var(--color-warning)]">
            {data.error}
          </div>
        )}

        {/* 2x2 Dense Institutional Grid */}
        <div className="grid grid-cols-1 gap-1 lg:grid-cols-2">
          {/* 1. Form 4 Insider Cluster Buys (Code P) */}
          <div className="flex flex-col gap-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
            <div className="flex items-center justify-between border-b border-[var(--border-subtle)] pb-1.5">
              <div className="flex items-center gap-1.5">
                <Users className="size-3.5 text-[var(--color-profit)]" />
                <h4 className="text-[12px] font-semibold">Кластерные покупки Form 4 (код P, 20 торг. дней)</h4>
              </div>
              <span
                className={`rounded-[2px] px-1.5 py-0.5 font-mono text-[10px] font-semibold ${
                  data.form4_cluster.is_cluster
                    ? "bg-[var(--bg-flash-up)] text-[var(--color-profit)]"
                    : "border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] text-[var(--text-secondary)]"
                }`}
              >
                {data.form4_cluster.is_cluster
                  ? `КЛАСТЕР: ${data.form4_cluster.unique_buyers} инсайд.`
                  : `${data.form4_cluster.unique_buyers} покупат.`}
              </span>
            </div>

            <div className="grid grid-cols-3 gap-1 font-mono text-[11px] tabular-nums">
              <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] p-1.5">
                <div className="text-[9.5px] text-[var(--text-secondary)]">Покупателей</div>
                <div className="font-semibold text-[var(--text-primary)]">{data.form4_cluster.unique_buyers}</div>
              </div>
              <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] p-1.5">
                <div className="text-[9.5px] text-[var(--text-secondary)]">Сумма покупок</div>
                <div className="font-semibold text-[var(--color-profit)]">
                  {fmtCompactUsd(data.form4_cluster.total_amount_usd)}
                </div>
              </div>
              <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] p-1.5">
                <div className="text-[9.5px] text-[var(--text-secondary)]">Вне 10b5-1</div>
                <div className="font-semibold text-[var(--text-primary)]">
                  {data.form4_cluster.discretionary_buyers ?? 0}
                </div>
              </div>
            </div>

            <div className="max-h-[190px] overflow-y-auto rounded-[4px] border border-[var(--border-subtle)]">
              <table className="w-full border-collapse text-left text-[11px]">
                <thead className="sticky top-0 bg-[var(--bg-toolbar)] text-[10px] text-[var(--text-secondary)]">
                  <tr className="border-b border-[var(--border-subtle)]">
                    <th className="px-2 py-1 font-medium">Инсайдер / Роль</th>
                    <th className="px-2 py-1 font-medium">Дата</th>
                    <th className="px-2 py-1 text-right font-medium">Сумма</th>
                    <th className="px-2 py-1 font-medium">10b5-1</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border-subtle)]">
                  {data.form4_cluster.transactions.length === 0 ? (
                    <tr>
                      <td colSpan={4} className="px-2 py-3 text-center text-[var(--text-secondary)]">
                        Открытых покупок инсайдеров (код P) за последние 20 торговых дней не обнаружено.
                      </td>
                    </tr>
                  ) : (
                    data.form4_cluster.transactions.map((tx, idx) => (
                      <tr
                        key={idx}
                        onClick={() =>
                          setSelectedFiling({
                            title: `Form 4 (P) — ${tx.owner_name}`,
                            subtitle: `${tx.role} · ${tx.transaction_date}`,
                            url: tx.filing_url,
                            details: [
                              { label: "Код сделки", value: "P (Open Market Purchase)" },
                              { label: "Количество акций", value: tx.shares.toLocaleString("en-US") },
                              { label: "Цена", value: `$${tx.price_usd.toFixed(2)}` },
                              { label: "Сумма", value: fmtCompactUsd(tx.amount_usd) },
                              { label: "План 10b5-1", value: tx.is_10b5_1 ? "Да (автоплан)" : "Нет (дискреционная)" },
                            ],
                          })
                        }
                        className="cursor-pointer hover:bg-[var(--bg-toolbar)]"
                      >
                        <td className="px-2 py-1">
                          <div className="truncate font-medium text-[var(--text-primary)]">{tx.owner_name}</div>
                          <div className="truncate text-[10px] text-[var(--text-secondary)]">{tx.role}</div>
                        </td>
                        <td className="px-2 py-1 font-mono tabular-nums text-[var(--text-secondary)]">
                          {tx.transaction_date}
                        </td>
                        <td className="px-2 py-1 text-right font-mono font-semibold tabular-nums text-[var(--color-profit)]">
                          {fmtCompactUsd(tx.amount_usd)}
                        </td>
                        <td className="px-2 py-1 font-mono text-[10px]">
                          {tx.is_10b5_1 ? (
                            <span className="text-[var(--text-secondary)]">10b5-1</span>
                          ) : (
                            <span className="text-[var(--color-profit)]">Дискр.</span>
                          )}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>

          {/* 2. Debt Maturity Wall (XBRL 10-K/10-Q) */}
          <div className="flex flex-col gap-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
            <div className="flex items-center justify-between border-b border-[var(--border-subtle)] pb-1.5">
              <div className="flex items-center gap-1.5">
                <Landmark className="size-3.5 text-[var(--color-warning)]" />
                <h4 className="text-[12px] font-semibold">Стена погашений долга (XBRL 10-K/10-Q)</h4>
              </div>
              <span className="font-mono text-[10px] text-[var(--text-secondary)]">
                Cash / 2Y Debt:{" "}
                <strong className="text-[var(--text-primary)]">
                  {data.debt_wall.cash_to_2y_debt_ratio !== null && data.debt_wall.cash_to_2y_debt_ratio !== undefined
                    ? `${data.debt_wall.cash_to_2y_debt_ratio.toFixed(2)}×`
                    : "—"}
                </strong>
              </span>
            </div>

            <div className="grid grid-cols-3 gap-1 font-mono text-[11px] tabular-nums">
              <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] p-1.5">
                <div className="text-[9.5px] text-[var(--text-secondary)]">Доступный Cash</div>
                <div className="font-semibold text-[var(--color-profit)]">
                  {fmtCompactUsd(data.debt_wall.cash_and_st_investments_usd)}
                </div>
              </div>
              <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] p-1.5">
                <div className="text-[9.5px] text-[var(--text-secondary)]">Погашения 1–2 г.</div>
                <div className="font-semibold text-[var(--color-warning)]">
                  {fmtCompactUsd(data.debt_wall.near_term_2y_debt_usd)}
                </div>
              </div>
              <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] p-1.5">
                <div className="text-[9.5px] text-[var(--text-secondary)]">Весь график долга</div>
                <div className="font-semibold text-[var(--text-primary)]">
                  {fmtCompactUsd(data.debt_wall.total_scheduled_debt_usd)}
                </div>
              </div>
            </div>

            {data.debt_wall.ladder.length > 0 ? (
              <div ref={debtChartRef} className="h-[190px] w-full" />
            ) : (
              <div className="flex h-[190px] items-center justify-center rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)]/40 text-[11.5px] text-[var(--text-secondary)]">
                XBRL-лестница погашений долга не раскрыта в последних 10-K/10-Q.
              </div>
            )}
          </div>

          {/* 3. Buybacks & Dilution (Item 703) */}
          <div className="flex flex-col gap-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
            <div className="flex items-center justify-between border-b border-[var(--border-subtle)] pb-1.5">
              <div className="flex items-center gap-1.5">
                <ShieldAlert className="size-3.5 text-[var(--color-primary)]" />
                <h4 className="text-[12px] font-semibold">Байбэки и разводнение (Item 703 / XBRL)</h4>
              </div>
              <span className="font-mono text-[10px] text-[var(--text-secondary)]">
                на {data.buybacks_dilution.as_of || "—"}
              </span>
            </div>

            <div className="grid grid-cols-2 gap-1 sm:grid-cols-4 font-mono text-[11px] tabular-nums">
              <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] p-1.5">
                <div className="text-[9.5px] text-[var(--text-secondary)]">Выкуп ($)</div>
                <div className="font-semibold text-[var(--color-profit)]">
                  {fmtCompactUsd(data.buybacks_dilution.repurchased_usd)}
                </div>
              </div>
              <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] p-1.5">
                <div className="text-[9.5px] text-[var(--text-secondary)]">Выкуплено акций</div>
                <div className="font-semibold">{fmtShares(data.buybacks_dilution.repurchased_shares)}</div>
              </div>
              <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] p-1.5">
                <div className="text-[9.5px] text-[var(--text-secondary)]">Остаток программы</div>
                <div className="font-semibold text-[var(--color-primary)]">
                  {fmtCompactUsd(data.buybacks_dilution.remaining_auth_usd)}
                </div>
              </div>
              <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] p-1.5">
                <div className="text-[9.5px] text-[var(--text-secondary)]">Δ Разводн. акций YoY</div>
                <div
                  className={`font-semibold ${
                    (data.buybacks_dilution.diluted_shares_yoy_pct ?? 0) <= 0
                      ? "text-[var(--color-profit)]"
                      : "text-[var(--color-loss)]"
                  }`}
                >
                  {data.buybacks_dilution.diluted_shares_yoy_pct !== null
                    ? `${data.buybacks_dilution.diluted_shares_yoy_pct > 0 ? "+" : ""}${data.buybacks_dilution.diluted_shares_yoy_pct.toFixed(2)}%`
                    : "—"}
                </div>
              </div>
            </div>

            <div className="overflow-x-auto rounded-[4px] border border-[var(--border-subtle)]">
              <table className="w-full border-collapse text-left text-[11px]">
                <thead className="bg-[var(--bg-toolbar)] text-[10px] text-[var(--text-secondary)]">
                  <tr className="border-b border-[var(--border-subtle)]">
                    <th className="px-2 py-1 font-medium">Период</th>
                    <th className="px-2 py-1 font-medium">Форма</th>
                    <th className="px-2 py-1 text-right font-medium">Разводн. акций (Diluted)</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border-subtle)]">
                  {data.buybacks_dilution.history.length === 0 ? (
                    <tr>
                      <td colSpan={3} className="px-2 py-3 text-center text-[var(--text-secondary)]">
                        История разводнённых акций XBRL недоступна.
                      </td>
                    </tr>
                  ) : (
                    data.buybacks_dilution.history.map((h, i) => (
                      <tr key={i} className="hover:bg-[var(--bg-toolbar)]">
                        <td className="px-2 py-1 font-mono tabular-nums">{h.end}</td>
                        <td className="px-2 py-1 font-mono text-[var(--text-secondary)]">{h.form}</td>
                        <td className="px-2 py-1 text-right font-mono tabular-nums">{fmtShares(h.diluted_shares)}</td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>

          {/* 4. Material 8-K Events (Item 2.04, 4.02, 1.02) */}
          <div className="flex flex-col gap-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
            <div className="flex items-center justify-between border-b border-[var(--border-subtle)] pb-1.5">
              <div className="flex items-center gap-1.5">
                <FileWarning className="size-3.5 text-[var(--color-loss)]" />
                <h4 className="text-[12px] font-semibold">Приоритетные 8-K (Item 2.04 / 4.02 / 1.02)</h4>
              </div>
              <span className="font-mono text-[10px] text-[var(--text-secondary)]">
                Найдено: {data.material_8k.length}
              </span>
            </div>

            <div className="max-h-[210px] overflow-y-auto rounded-[4px] border border-[var(--border-subtle)]">
              <table className="w-full border-collapse text-left text-[11px]">
                <thead className="sticky top-0 bg-[var(--bg-toolbar)] text-[10px] text-[var(--text-secondary)]">
                  <tr className="border-b border-[var(--border-subtle)]">
                    <th className="px-2 py-1 font-medium">Дата</th>
                    <th className="px-2 py-1 font-medium">Пункты</th>
                    <th className="px-2 py-1 font-medium">Суть события</th>
                    <th className="px-2 py-1 text-right font-medium">Вес портф.</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border-subtle)]">
                  {data.material_8k.length === 0 ? (
                    <tr>
                      <td colSpan={4} className="px-2 py-4 text-center text-[var(--text-secondary)]">
                        Критических 8-K (2.04 дефолт / 4.02 пересмотр отчётности / 1.02 расторжение контракта) не найдено.
                      </td>
                    </tr>
                  ) : (
                    data.material_8k.map((ev, idx) => (
                      <tr
                        key={idx}
                        onClick={() =>
                          setSelectedFiling({
                            title: `${ev.form} · Item ${ev.items.join(", ")}`,
                            subtitle: `${data.symbol} · ${ev.filing_date}`,
                            url: ev.filing_url,
                            details: [
                              { label: "Уровень риска", value: ev.severity === "critical" ? "КРИТИЧЕСКИЙ" : "ВЫСОКИЙ" },
                              { label: "Пункты 8-K", value: ev.items.join(", ") },
                              { label: "Описание", value: ev.descriptions.join("; ") },
                              { label: "Вес в портфеле", value: `${ev.portfolio_weight_pct.toFixed(2)}%` },
                              { label: "Accession #", value: ev.accession_number },
                            ],
                          })
                        }
                        className="cursor-pointer hover:bg-[var(--bg-toolbar)]"
                      >
                        <td className="px-2 py-1 font-mono tabular-nums text-[var(--text-secondary)]">{ev.filing_date}</td>
                        <td className="px-2 py-1">
                          <span
                            className={`inline-flex items-center gap-1 rounded-[2px] px-1.5 py-0.5 font-mono text-[10px] font-semibold ${
                              ev.severity === "critical"
                                ? "bg-[var(--bg-flash-down)] text-[var(--color-loss)]"
                                : "border border-[var(--color-warning)] text-[var(--color-warning)]"
                            }`}
                          >
                            <AlertTriangle className="size-2.5" />
                            {ev.items.join(", ")}
                          </span>
                        </td>
                        <td className="px-2 py-1 text-[var(--text-primary)]">{ev.descriptions.join("; ")}</td>
                        <td className="px-2 py-1 text-right font-mono tabular-nums">
                          {ev.portfolio_weight_pct.toFixed(2)}%
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      </div>

      {/* Right SplitViewInspector for SEC Filing Inspection */}
      <SplitViewInspector
        open={Boolean(selectedFiling)}
        onClose={() => setSelectedFiling(null)}
        title={selectedFiling?.title ?? ""}
        subtitle={selectedFiling?.subtitle}
        assetSymbol={data.symbol}
      >
        {selectedFiling && (
          <div className="flex flex-col gap-3 text-[12px]">
            <div className="flex flex-col gap-1.5">
              {selectedFiling.details.map((d, i) => (
                <div
                  key={i}
                  className="flex items-start justify-between gap-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2.5 py-1.5"
                >
                  <span className="text-[11px] text-[var(--text-secondary)]">{d.label}</span>
                  <span className="text-right font-mono text-[11.5px] font-medium text-[var(--text-primary)]">
                    {d.value}
                  </span>
                </div>
              ))}
            </div>
            <a
              href={selectedFiling.url}
              target="_blank"
              rel="noreferrer"
              className="inline-flex h-8 items-center justify-center gap-1.5 rounded-[4px] border border-[var(--color-primary)] bg-[var(--color-primary)] px-3 text-[11.5px] font-semibold text-white hover:opacity-90"
            >
              Открыть первоисточник SEC EDGAR
              <ExternalLink className="size-3.5" />
            </a>
          </div>
        )}
      </SplitViewInspector>
    </div>
  );
}
