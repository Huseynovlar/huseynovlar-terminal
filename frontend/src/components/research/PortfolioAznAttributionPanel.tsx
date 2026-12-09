import * as React from "react";

import { ExternalLink } from "lucide-react";

import { TerminalSkeleton } from "@/components/core";
import { getPortfolioAznAttribution, type PortfolioAznAttributionResponse } from "@/lib/research-api";

interface PortfolioAznAttributionPanelProps {
  envMode?: "live" | "demo";
  period?: string;
  compact?: boolean;
}

function fmtMoney(val: number, ccy: "USD" | "AZN", showSign = false): string {
  const abs = Math.abs(val);
  const formatted = abs.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const sign = val < 0 ? "-" : showSign && val > 0 ? "+" : "";
  return ccy === "USD" ? `${sign}$${formatted}` : `${sign}₼${formatted}`;
}

function fmtPct(val: number): string {
  const sign = val > 0 ? "+" : "";
  return `${sign}${val.toFixed(2)}%`;
}

export function PortfolioAznAttributionPanel({
  envMode = "live",
  period = "30d",
  compact = false,
}: PortfolioAznAttributionPanelProps) {
  const [baseCcy, setBaseCcy] = React.useState<"USD" | "AZN">("AZN");
  const [selPeriod, setSelPeriod] = React.useState<string>(period);
  const [data, setData] = React.useState<PortfolioAznAttributionResponse | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState<string | null>(null);

  React.useEffect(() => {
    let alive = true;
    setLoading(true);
    setError(null);
    getPortfolioAznAttribution(selPeriod, envMode)
      .then((res) => {
        if (alive) setData(res);
      })
      .catch((err: unknown) => {
        if (alive) setError(err instanceof Error ? err.message : "Ошибка загрузки AZN-атрибуции");
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [selPeriod, envMode]);

  if (loading && !data) {
    return (
      <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
        <TerminalSkeleton className="h-[140px] w-full" />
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

  const totalEq = baseCcy === "USD" ? data.totals.equity_usd : data.totals.equity_azn;
  const totalPnl = baseCcy === "USD" ? data.totals.pnl_usd : data.totals.pnl_azn;
  const totalRetPct = baseCcy === "USD" ? data.attribution.r_local_pct : data.attribution.r_azn_pct;

  return (
    <section className="flex flex-col gap-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 text-[var(--text-primary)]">
      {/* Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] pb-2">
        <div className="flex items-center gap-2">
          <h3 className="text-[12px] font-semibold tracking-wide text-[var(--text-primary)]">
            Валютная атрибуция портфеля ({baseCcy})
          </h3>
          <span className="rounded-[2px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-secondary)] tabular-nums">
            ЦБ АР: 1 USD = {data.usd_azn_rate.toFixed(4)} AZN ({data.cbar_rate_date})
          </span>
          <a
            href={data.cbar_source_url || "https://www.cbar.az/currency/rates"}
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1 text-[10.5px] text-[var(--color-primary)] hover:underline"
          >
            cbar.az XML
            <ExternalLink className="size-3" />
          </a>
        </div>

        <div className="flex items-center gap-2">
          {/* Period selector */}
          <div className="inline-flex h-8 items-center rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] p-0.5">
            {(["7d", "30d", "90d", "1y"] as const).map((p) => (
              <button
                key={p}
                type="button"
                onClick={() => setSelPeriod(p)}
                className={`h-[var(--control-sm)] rounded-[3px] px-2 font-mono text-[11px] font-medium transition-colors ${
                  selPeriod === p
                    ? "bg-[var(--bg-surface)] text-[var(--text-primary)]"
                    : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                }`}
              >
                {p.toUpperCase()}
              </button>
            ))}
          </div>

          {/* USD | AZN switcher */}
          <div className="inline-flex h-8 items-center rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] p-0.5">
            {(["USD", "AZN"] as const).map((ccy) => (
              <button
                key={ccy}
                type="button"
                onClick={() => setBaseCcy(ccy)}
                className={`h-[var(--control-sm)] rounded-[3px] px-2.5 font-mono text-[11px] font-semibold transition-colors ${
                  baseCcy === ccy
                    ? "bg-[var(--color-primary)] text-white"
                    : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                }`}
              >
                {ccy}
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* KPI Strip: Exact Multiplicative Decomposition */}
      <div className="grid grid-cols-2 gap-1 sm:grid-cols-5">
        <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2.5 py-2">
          <div className="text-[10px] uppercase tracking-wider text-[var(--text-secondary)]">Эквити ({baseCcy})</div>
          <div className="mt-0.5 font-mono text-[14px] font-semibold tabular-nums text-[var(--text-primary)]">
            {fmtMoney(totalEq, baseCcy)}
          </div>
          <div
            className={`font-mono text-[11px] tabular-nums ${
              totalPnl >= 0 ? "text-[var(--color-profit)]" : "text-[var(--color-loss)]"
            }`}
          >
            {fmtMoney(totalPnl, baseCcy, true)} ({fmtPct(totalRetPct)})
          </div>
        </div>

        <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2.5 py-2">
          <div className="text-[10px] uppercase tracking-wider text-[var(--text-secondary)]">Вклад рынка (R_local)</div>
          <div
            className={`mt-0.5 font-mono text-[14px] font-semibold tabular-nums ${
              data.attribution.r_local_pct >= 0 ? "text-[var(--color-profit)]" : "text-[var(--color-loss)]"
            }`}
          >
            {fmtPct(data.attribution.r_local_pct)}
          </div>
          <div className="font-mono text-[10.5px] tabular-nums text-[var(--text-secondary)]">
            {fmtMoney(data.attribution.market_contribution_azn, "AZN", true)}
          </div>
        </div>

        <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2.5 py-2">
          <div className="text-[10px] uppercase tracking-wider text-[var(--text-secondary)]">Валютный вклад (R_FX)</div>
          <div
            className={`mt-0.5 font-mono text-[14px] font-semibold tabular-nums ${
              data.attribution.r_fx_pct >= 0 ? "text-[var(--color-profit)]" : "text-[var(--color-loss)]"
            }`}
          >
            {fmtPct(data.attribution.r_fx_pct)}
          </div>
          <div className="font-mono text-[10.5px] tabular-nums text-[var(--text-secondary)]">
            {fmtMoney(data.attribution.fx_contribution_azn, "AZN", true)}
          </div>
        </div>

        <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2.5 py-2">
          <div className="text-[10px] uppercase tracking-wider text-[var(--text-secondary)]">Кросс-эффект (R_l × R_FX)</div>
          <div className="mt-0.5 font-mono text-[14px] font-semibold tabular-nums text-[var(--text-secondary)]">
            {fmtPct(data.attribution.interaction_pct)}
          </div>
          <div className="font-mono text-[10.5px] tabular-nums text-[var(--text-secondary)]">
            {fmtMoney(data.attribution.interaction_contribution_azn, "AZN", true)}
          </div>
        </div>

        <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2.5 py-2">
          <div className="text-[10px] uppercase tracking-wider text-[var(--text-secondary)]">Итого в AZN (R_AZN)</div>
          <div
            className={`mt-0.5 font-mono text-[14px] font-semibold tabular-nums ${
              data.attribution.r_azn_pct >= 0 ? "text-[var(--color-profit)]" : "text-[var(--color-loss)]"
            }`}
          >
            {fmtPct(data.attribution.r_azn_pct)}
          </div>
          <div className="font-mono text-[10px] text-[var(--text-secondary)]">
            1+R_AZN = (1+R_l)(1+R_FX)
          </div>
        </div>
      </div>

      {/* Accounts conversion & attribution table */}
      {!compact && (
        <div className="overflow-x-auto rounded-[4px] border border-[var(--border-subtle)]">
          <table className="w-full border-collapse text-left text-[11.5px]">
            <thead className="bg-[var(--bg-toolbar)] text-[10.5px] uppercase tracking-wider text-[var(--text-secondary)]">
              <tr className="border-b border-[var(--border-subtle)]">
                <th className="px-2.5 py-1.5 font-medium">Счёт / Портфель</th>
                <th className="px-2.5 py-1.5 font-medium">Цепочка конвертации</th>
                <th className="px-2.5 py-1.5 text-right font-medium">Эквити (USD)</th>
                <th className="px-2.5 py-1.5 text-right font-medium">Эквити (AZN)</th>
                <th className="px-2.5 py-1.5 text-right font-medium">R_local</th>
                <th className="px-2.5 py-1.5 text-right font-medium">R_FX</th>
                <th className="px-2.5 py-1.5 text-right font-medium">R_AZN</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--border-subtle)]">
              {data.accounts.length === 0 ? (
                <tr>
                  <td colSpan={7} className="px-2.5 py-3 text-center text-[var(--text-secondary)]">
                    Нет активных счетов или портфелей в режиме «{envMode === "demo" ? "Демо" : "Реал"}».
                  </td>
                </tr>
              ) : (
                data.accounts.map((acc) => (
                  <tr key={acc.id} className="hover:bg-[var(--bg-toolbar)]">
                    <td className="px-2.5 py-1.5 font-medium text-[var(--text-primary)]">
                      <span>{acc.name}</span>
                      <span className="ml-1.5 rounded-[2px] border border-[var(--border-subtle)] px-1 py-0.5 font-mono text-[9.5px] text-[var(--text-secondary)]">
                        {acc.source_type}
                      </span>
                    </td>
                    <td className="px-2.5 py-1.5 font-mono text-[11px] text-[var(--text-secondary)]">
                      {acc.conversion_chain}
                      {acc.usc_converted && (
                        <span className="ml-1.5 rounded-[2px] bg-[var(--bg-toolbar)] px-1 py-0.5 text-[9.5px] text-[var(--color-warning)]">
                          100:1
                        </span>
                      )}
                    </td>
                    <td className="px-2.5 py-1.5 text-right font-mono tabular-nums">{fmtMoney(acc.equity_usd, "USD")}</td>
                    <td className="px-2.5 py-1.5 text-right font-mono tabular-nums">{fmtMoney(acc.equity_azn, "AZN")}</td>
                    <td
                      className={`px-2.5 py-1.5 text-right font-mono tabular-nums ${
                        acc.r_local_pct >= 0 ? "text-[var(--color-profit)]" : "text-[var(--color-loss)]"
                      }`}
                    >
                      {fmtPct(acc.r_local_pct)}
                    </td>
                    <td
                      className={`px-2.5 py-1.5 text-right font-mono tabular-nums ${
                        acc.r_fx_pct >= 0 ? "text-[var(--color-profit)]" : "text-[var(--color-loss)]"
                      }`}
                    >
                      {fmtPct(acc.r_fx_pct)}
                    </td>
                    <td
                      className={`px-2.5 py-1.5 text-right font-mono font-semibold tabular-nums ${
                        acc.r_azn_pct >= 0 ? "text-[var(--color-profit)]" : "text-[var(--color-loss)]"
                      }`}
                    >
                      {fmtPct(acc.r_azn_pct)}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
