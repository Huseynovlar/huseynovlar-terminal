import * as React from "react";

import { ChevronDown, ChevronRight, Layers } from "lucide-react";

import { SplitViewInspector, TerminalSkeleton } from "@/components/core";
import {
  getPortfolioExposureMap,
  type PortfolioExposureIssuer,
  type PortfolioExposureMapResponse,
} from "@/lib/research-api";

interface PortfolioExposureMapPanelProps {
  envMode?: "live" | "demo";
}

export function PortfolioExposureMapPanel({ envMode = "live" }: PortfolioExposureMapPanelProps) {
  const [data, setData] = React.useState<PortfolioExposureMapResponse | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState<string | null>(null);
  const [expanded, setExpanded] = React.useState<Record<string, boolean>>({});
  const [selectedIssuer, setSelectedIssuer] = React.useState<PortfolioExposureIssuer | null>(null);

  React.useEffect(() => {
    let alive = true;
    setLoading(true);
    setError(null);
    getPortfolioExposureMap(envMode)
      .then((res) => {
        if (alive) setData(res);
      })
      .catch((err: unknown) => {
        if (alive) setError(err instanceof Error ? err.message : "Ошибка расчёта карты экспозиций");
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [envMode]);

  if (loading && !data) {
    return (
      <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
        <TerminalSkeleton className="h-[220px] w-full" />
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

  const toggleExpand = (issuer: string) => {
    setExpanded((prev) => ({ ...prev, [issuer]: !prev[issuer] }));
  };

  return (
    <div className="flex min-h-0 gap-1">
      <div className="flex min-w-0 flex-1 flex-col gap-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
        {/* Header & Formula */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] pb-2">
          <div className="flex items-center gap-2">
            <Layers className="size-4 text-[var(--color-primary)]" />
            <h3 className="text-[12px] font-semibold tracking-wide text-[var(--text-primary)]">
              Карта конечных экспозиций через ETF (SEC N-PORT Look-Through)
            </h3>
            <span className="rounded-[2px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-secondary)]">
              {data.formula}
            </span>
          </div>
          <div className="flex items-center gap-2 font-mono text-[11px] tabular-nums">
            <span className="rounded-[2px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2 py-0.5">
              Раскрыто: <strong className="text-[var(--color-profit)]">{data.disclosed_weight_pct.toFixed(2)}%</strong>
            </span>
            <span className="rounded-[2px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2 py-0.5">
              Нераскрытая доля ETF:{" "}
              <strong
                className={data.undisclosed_weight_pct > 5 ? "text-[var(--color-warning)]" : "text-[var(--text-primary)]"}
              >
                {data.undisclosed_weight_pct.toFixed(2)}%
              </strong>
            </span>
          </div>
        </div>

        {/* Undisclosed ETF share explicit breakdown */}
        {data.undisclosed_funds.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2.5 py-1.5 text-[11px]">
            <span className="font-medium text-[var(--color-warning)]">Нераскрытый остаток по фондам:</span>
            {data.undisclosed_funds.map((uf) => (
              <span
                key={uf.fund_ticker}
                className="rounded-[2px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-0.5 font-mono text-[10.5px] tabular-nums text-[var(--text-secondary)]"
              >
                {uf.fund_ticker}: {uf.undisclosed_portfolio_pct.toFixed(2)}% портфеля (раскрыто{" "}
                {uf.disclosed_in_fund_pct.toFixed(1)}% фонда)
              </span>
            ))}
          </div>
        )}

        {/* Issuers Table with Expandable Branches */}
        <div className="overflow-x-auto rounded-[4px] border border-[var(--border-subtle)]">
          <table className="w-full border-collapse text-left text-[11.5px]">
            <thead className="sticky top-0 bg-[var(--bg-toolbar)] text-[10.5px] uppercase tracking-wider text-[var(--text-secondary)]">
              <tr className="border-b border-[var(--border-subtle)]">
                <th className="w-7 px-2 py-1.5" />
                <th className="px-2 py-1.5 font-medium">Конечный эмитент</th>
                <th className="px-2 py-1.5 font-medium">Сектор</th>
                <th className="px-2 py-1.5 text-right font-medium">Прямой вес</th>
                <th className="px-2 py-1.5 text-right font-medium">Через ETF</th>
                <th className="px-2 py-1.5 text-right font-medium">Итоговый вес (w_eff)</th>
                <th className="px-2 py-1.5 text-right font-medium">Оценка (USD)</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--border-subtle)]">
              {data.issuers.length === 0 ? (
                <tr>
                  <td colSpan={7} className="px-3 py-4 text-center text-[var(--text-secondary)]">
                    Нет позиций для расчёта конечных экспозиций. Добавьте акции, ETF или позиции MT5.
                  </td>
                </tr>
              ) : (
                data.issuers.map((row) => {
                  const isOpen = Boolean(expanded[row.issuer]);
                  return (
                    <React.Fragment key={row.issuer}>
                      <tr
                        onClick={() => setSelectedIssuer(row)}
                        className={`cursor-pointer transition-colors hover:bg-[var(--bg-toolbar)] ${
                          selectedIssuer?.issuer === row.issuer ? "bg-[var(--bg-toolbar)]" : ""
                        }`}
                      >
                        <td className="px-2 py-1.5">
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              toggleExpand(row.issuer);
                            }}
                            aria-label="Раскрыть ветвь"
                            className="inline-flex size-5 items-center justify-center rounded-[2px] text-[var(--text-secondary)] hover:bg-[var(--bg-surface)] hover:text-[var(--text-primary)]"
                          >
                            {isOpen ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
                          </button>
                        </td>
                        <td className="px-2 py-1.5">
                          <span className="font-mono font-semibold text-[var(--text-primary)]">{row.issuer}</span>
                          {row.name !== row.issuer && (
                            <span className="ml-1.5 text-[11px] text-[var(--text-secondary)]">{row.name}</span>
                          )}
                          <span className="ml-1.5 rounded-[2px] border border-[var(--border-subtle)] px-1 py-0.5 font-mono text-[9.5px] text-[var(--text-secondary)]">
                            {row.branches.length} ветв.
                          </span>
                        </td>
                        <td className="px-2 py-1.5 text-[var(--text-secondary)]">{row.sector}</td>
                        <td className="px-2 py-1.5 text-right font-mono tabular-nums text-[var(--text-secondary)]">
                          {row.direct_weight_pct.toFixed(2)}%
                        </td>
                        <td className="px-2 py-1.5 text-right font-mono tabular-nums text-[var(--color-primary)]">
                          {row.indirect_weight_pct.toFixed(2)}%
                        </td>
                        <td className="px-2 py-1.5 text-right font-mono font-semibold tabular-nums text-[var(--text-primary)]">
                          {row.effective_weight_pct.toFixed(2)}%
                        </td>
                        <td className="px-2 py-1.5 text-right font-mono tabular-nums text-[var(--text-primary)]">
                          ${row.effective_value_usd.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                        </td>
                      </tr>
                      {isOpen &&
                        row.branches.map((br, bIdx) => (
                          <tr key={`${row.issuer}-${bIdx}`} className="bg-[var(--bg-toolbar)]/60 text-[11px]">
                            <td />
                            <td colSpan={2} className="px-2 py-1 pl-6 text-[var(--text-secondary)]">
                              <span className="mr-1.5 rounded-[2px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1 py-0.5 font-mono text-[9.5px]">
                                {br.channel === "DIRECT" ? "ПРЯМАЯ" : `ETF ${br.fund_ticker}`}
                              </span>
                              <span>{br.fund_name}</span>
                              {br.as_of && <span className="ml-1.5 text-[10px] text-[var(--text-secondary)]">({br.as_of})</span>}
                            </td>
                            <td className="px-2 py-1 text-right font-mono tabular-nums text-[var(--text-secondary)]">
                              w_fund: {br.fund_weight_in_portfolio_pct.toFixed(2)}%
                            </td>
                            <td className="px-2 py-1 text-right font-mono tabular-nums text-[var(--text-secondary)]">
                              w_i|fund: {br.issuer_weight_in_fund_pct.toFixed(2)}%
                            </td>
                            <td className="px-2 py-1 text-right font-mono font-semibold tabular-nums text-[var(--text-primary)]">
                              +{br.contribution_pct.toFixed(3)}%
                            </td>
                            <td />
                          </tr>
                        ))}
                    </React.Fragment>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Unified Right SplitViewInspector */}
      <SplitViewInspector
        open={Boolean(selectedIssuer)}
        onClose={() => setSelectedIssuer(null)}
        title={selectedIssuer ? `${selectedIssuer.issuer} — ${selectedIssuer.name}` : ""}
        subtitle={selectedIssuer ? `${selectedIssuer.sector} · ${selectedIssuer.country}` : undefined}
        badge={selectedIssuer ? `${selectedIssuer.effective_weight_pct.toFixed(2)}%` : undefined}
        assetSymbol={selectedIssuer?.issuer}
      >
        {selectedIssuer && (
          <div className="flex flex-col gap-3 text-[12px]">
            <div className="grid grid-cols-3 gap-1">
              <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] p-2">
                <div className="text-[10px] text-[var(--text-secondary)]">Прямой вес</div>
                <div className="font-mono text-[13px] font-semibold tabular-nums">
                  {selectedIssuer.direct_weight_pct.toFixed(2)}%
                </div>
              </div>
              <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] p-2">
                <div className="text-[10px] text-[var(--text-secondary)]">Через ETF</div>
                <div className="font-mono text-[13px] font-semibold tabular-nums text-[var(--color-primary)]">
                  {selectedIssuer.indirect_weight_pct.toFixed(2)}%
                </div>
              </div>
              <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] p-2">
                <div className="text-[10px] text-[var(--text-secondary)]">Итого (w_eff)</div>
                <div className="font-mono text-[13px] font-semibold tabular-nums">
                  {selectedIssuer.effective_weight_pct.toFixed(2)}%
                </div>
              </div>
            </div>

            <div>
              <div className="mb-1.5 text-[11px] font-semibold uppercase tracking-wider text-[var(--text-secondary)]">
                Декомпозиция ветвей ({selectedIssuer.branches.length})
              </div>
              <div className="flex flex-col gap-1">
                {selectedIssuer.branches.map((br, idx) => (
                  <div
                    key={idx}
                    className="flex items-center justify-between rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2.5 py-1.5"
                  >
                    <div className="min-w-0">
                      <div className="font-medium text-[var(--text-primary)]">
                        {br.channel === "DIRECT" ? "Прямое владение" : `${br.fund_ticker} · ${br.fund_name}`}
                      </div>
                      <div className="font-mono text-[10.5px] text-[var(--text-secondary)] tabular-nums">
                        {br.fund_weight_in_portfolio_pct.toFixed(2)}% × {br.issuer_weight_in_fund_pct.toFixed(2)}%
                      </div>
                    </div>
                    <div className="font-mono text-[12px] font-semibold tabular-nums text-[var(--text-primary)]">
                      +{br.contribution_pct.toFixed(3)}%
                    </div>
                  </div>
                ))}
              </div>
            </div>
          </div>
        )}
      </SplitViewInspector>
    </div>
  );
}
