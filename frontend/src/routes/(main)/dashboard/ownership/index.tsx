import { useCallback, useEffect, useRef, useState } from "react";

import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { ExternalLink, Search, X } from "lucide-react";

import { ChartSkeleton, KpiGridSkeleton, TableSkeleton } from "@/components/core";
import { CotNetPositionChart, type CotPoint } from "@/components/institutional/InstitutionalCharts";
import { Ownership13FGraph } from "@/components/institutional/Ownership13FGraph";
import { OwnershipChunk8Panels } from "@/components/institutional/OwnershipChunk8Panels";
import { notify } from "@/components/ui/toast";
import { apiRequest } from "@/framework/api-client";
import { TerminalPageShell } from "@/framework/templates/TerminalPageShell";
import { useQuantStream } from "@/framework/use-quant-stream";
import { useUrlTableState } from "@/framework/use-url-table-state";

export const Route = createFileRoute("/(main)/dashboard/ownership/")({
  component: OwnershipInstitutionalPage,
});

interface CotCategoryRow {
  name: string;
  long: number;
  short: number;
  spreading: number;
  net: number;
  pct_oi: number;
  delta_1w: number;
  cot_index_52w: number | null;
}

interface CotResponse {
  contract: string;
  cftc_code: string;
  cftc_name: string;
  linked_symbol: string;
  report_type: string;
  period: string;
  source: string;
  cot_index_52w: number;
  latest: {
    date: string;
    mm_long: number;
    mm_short: number;
    mm_net: number;
    mm_net_delta_1w: number;
    comm_long: number;
    comm_short: number;
    comm_net: number;
    comm_net_delta_1w: number;
    open_interest: number;
    oi_delta_1w: number;
  };
  categories: CotCategoryRow[];
  series: CotPoint[];
}

interface CotPulseItem {
  contract: string;
  cftc_code: string;
  linked_symbol: string;
  mm_net: number;
  mm_net_delta_1w: number;
  open_interest: number;
  cot_index_52w: number;
  bias: string;
  date: string;
}

interface SecResponse {
  query: string;
  cik: string;
  entity_name: string;
  source: string;
  form4: Array<{
    date: string;
    ticker: string;
    insider: string;
    role: string;
    tx_type: string;
    value_usd: number | null;
    price: number | null;
    accession: string;
    description: string;
    sec_url: string;
  }>;
  holders_13f: Array<{
    holder: string;
    form: string;
    date: string;
    weight_pct: number | null;
    qoq_change_pct: number | null;
    sec_url: string;
  }>;
}

interface OwnershipSummaryResponse {
  insider_buy_sell_ratio: {
    ratio: number;
    buys_30d_usd: number;
    sells_30d_usd: number;
    signal: string;
  };
  top_qoq_buys: Array<{ fund: string; ticker: string; qoq_pct: number; value_usd: number; sector: string }>;
  top_qoq_sells: Array<{ fund: string; ticker: string; qoq_pct: number; value_usd: number; sector: string }>;
  sector_breakdown: Array<{ sector: string; weight_pct: number; qoq_delta_pct: number }>;
  crypto_treasuries: Array<{
    entity: string;
    ticker: string;
    holder_kind: string;
    asset: string;
    holdings: number;
    value_usd: number;
    pct_supply: number;
  }>;
}

const COT_CONTRACTS = [
  { id: "GOLD", label: "Gold (XAUUSD)" },
  { id: "USTEC", label: "Nasdaq 100" },
  { id: "SP500", label: "S&P 500" },
  { id: "WTI", label: "WTI Oil" },
  { id: "EUR", label: "Euro FX" },
  { id: "JPY", label: "Japanese Yen" },
] as const;

const PERIOD_OPTIONS = ["6M", "1Y", "3Y", "5Y"] as const;

function fmtUsdCompact(v: number | null | undefined): string {
  if (!v || !Number.isFinite(v)) return "—";
  if (v >= 1e9) return `$${(v / 1e9).toFixed(2)}B`;
  if (v >= 1e6) return `$${(v / 1e6).toFixed(1)}M`;
  if (v >= 1e3) return `$${(v / 1e3).toFixed(0)}K`;
  return `$${v.toFixed(0)}`;
}

function OwnershipInstitutionalPage() {
  const navigate = useNavigate();
  const { params, setParams } = useUrlTableState({ tab: "sec", period: "1Y", q: "" });

  const tab = params.tab === "cot" ? "cot" : "sec";
  const period = PERIOD_OPTIONS.includes((params.period ?? "1Y") as (typeof PERIOD_OPTIONS)[number])
    ? (params.period as (typeof PERIOD_OPTIONS)[number])
    : "1Y";
  const activeQuery = (params.q ?? "").trim();

  const [contract, setContract] = useState("GOLD");
  const [reportType, setReportType] = useState<"disaggregated" | "tff">("disaggregated");
  const [cot, setCot] = useState<CotResponse | null>(null);
  const [cotPulse, setCotPulse] = useState<CotPulseItem[]>([]);
  const [cotLoading, setCotLoading] = useState(true);

  const [secInput, setSecInput] = useState(activeQuery);
  const [buyOnly, setBuyOnly] = useState(false);
  const [min100k, setMin100k] = useState(false);
  const [sec, setSec] = useState<SecResponse | null>(null);
  const [summary, setSummary] = useState<OwnershipSummaryResponse | null>(null);
  const [secLoading, setSecLoading] = useState(true);
  const debounceRef = useRef<number | null>(null);

  useEffect(() => {
    setSecInput(activeQuery);
  }, [activeQuery]);

  const loadCot = useCallback(
    async (silent = false) => {
      if (!silent) setCotLoading(true);
      try {
        const [res, pulse] = await Promise.all([
          apiRequest<CotResponse>(`/institutional/cot?contract=${contract}&report_type=${reportType}&period=${period}`),
          apiRequest<{ items: CotPulseItem[] }>("/institutional/cot/pulse"),
        ]);
        setCot(res);
        setCotPulse(pulse?.items ?? []);
      } catch (err) {
        if (!silent) notify.error("Ошибка загрузки CFTC COT", err instanceof Error ? err.message : String(err));
      } finally {
        if (!silent) setCotLoading(false);
      }
    },
    [contract, period, reportType],
  );

  const loadSec = useCallback(
    async (q: string, onlyBuy: boolean, over100k: boolean, silent = false) => {
      if (!silent) setSecLoading(true);
      try {
        const qs = new URLSearchParams({
          q,
          buy_only: String(onlyBuy),
          min_usd: over100k ? "100000" : "0",
        });
        const [secRes, sumRes, pulseRes] = await Promise.all([
          apiRequest<SecResponse>(`/institutional/sec?${qs.toString()}`),
          apiRequest<OwnershipSummaryResponse>("/institutional/ownership/summary"),
          apiRequest<{ items: CotPulseItem[] }>("/institutional/cot/pulse"),
        ]);
        setSec(secRes);
        setSummary(sumRes);
        setCotPulse(pulseRes?.items ?? []);
      } catch (err) {
        if (!silent) notify.error("Ошибка загрузки SEC EDGAR", err instanceof Error ? err.message : String(err));
      } finally {
        if (!silent) setSecLoading(false);
      }
    },
    [],
  );

  useEffect(() => {
    if (tab === "cot") void loadCot(false);
  }, [tab, loadCot]);

  useEffect(() => {
    if (tab === "sec") void loadSec(activeQuery, buyOnly, min100k, false);
  }, [tab, activeQuery, buyOnly, min100k, loadSec]);

  // Dedicated /ws/quant stream (auto-unsubscribes on unmount, zero manual refresh button)
  useQuantStream((evt) => {
    if (evt.type === "quant_signal" && evt.data?.domain === "ownership") {
      if (tab === "cot") void loadCot(true);
      else void loadSec(activeQuery, buyOnly, min100k, true);
    }
  });

  // 250ms debounce search -> URL `?q=`
  const handleSearchChange = (val: string) => {
    setSecInput(val);
    if (debounceRef.current !== null) window.clearTimeout(debounceRef.current);
    debounceRef.current = window.setTimeout(() => {
      setParams({ q: val.trim() ? val.trim().toUpperCase() : undefined });
    }, 250);
  };

  return (
    <TerminalPageShell
      title="Владение и фонды"
      badge={tab === "cot" && cot ? `CFTC #${cot.cftc_code} · ${reportType.toUpperCase()}` : "SEC 13F · 7-LAYER GRAPH"}
      actions={
        <div className="flex flex-wrap items-center gap-2">
          {/* Global Period Selector */}
          <div className="inline-flex rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-0.5 font-mono text-[10.5px] tabular-nums">
            {PERIOD_OPTIONS.map((p) => (
              <button
                key={p}
                type="button"
                onClick={() => setParams({ period: p })}
                className={`rounded-[3px] px-2 py-1 font-semibold transition-colors ${
                  period === p
                    ? "bg-[var(--accent-blue)] text-white"
                    : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                }`}
              >
                {p}
              </button>
            ))}
          </div>

          <div className="inline-flex rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-0.5 text-xs">
            <button
              type="button"
              onClick={() => setParams({ tab: "sec" })}
              className={`rounded-[3px] px-3 py-1 font-semibold transition-colors ${
                tab === "sec" ? "bg-[var(--accent-blue)] text-white" : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
              }`}
            >
              Граф капитала и SEC 13F
            </button>
            <button
              type="button"
              onClick={() => setParams({ tab: "cot" })}
              className={`rounded-[3px] px-3 py-1 font-semibold transition-colors ${
                tab === "cot" ? "bg-[var(--accent-blue)] text-white" : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
              }`}
            >
              CFTC COT / TFF
            </button>
          </div>
        </div>
      }
    >
      {tab === "cot" ? (
        <div className="space-y-3">
          {/* Controls Strip: Contracts + Disaggregated/TFF */}
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-2">
            <div className="flex flex-wrap items-center gap-1">
              {COT_CONTRACTS.map((c) => (
                <button
                  key={c.id}
                  type="button"
                  onClick={() => setContract(c.id)}
                  className={`h-7 rounded-[4px] px-2.5 text-[11px] font-semibold transition-colors ${
                    contract === c.id
                      ? "bg-[var(--accent-blue)] text-white"
                      : "text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)]"
                  }`}
                >
                  {c.label}
                </button>
              ))}
            </div>

            <div className="inline-flex rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-0.5 text-[10.5px]">
              {[
                { id: "disaggregated", label: "Disaggregated" },
                { id: "tff", label: "TFF" },
              ].map((rt) => (
                <button
                  key={rt.id}
                  type="button"
                  onClick={() => setReportType(rt.id as "disaggregated" | "tff")}
                  className={`rounded-[3px] px-2.5 py-0.5 font-semibold transition-colors ${
                    reportType === rt.id
                      ? "bg-[var(--accent-blue)] text-white"
                      : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  {rt.label}
                </button>
              ))}
            </div>
          </div>

          {cotLoading ? (
            <div className="space-y-3">
              <ChartSkeleton height={270} />
              <TableSkeleton rows={5} columns={6} />
            </div>
          ) : cot ? (
            <>
              <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-3">
                <div className="mb-2 flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] pb-1.5 text-[11px]">
                  <span className="font-semibold uppercase tracking-[0.06em] text-[var(--text-primary)]">
                    {cot.cftc_name} (#{cot.cftc_code} · {cot.report_type.toUpperCase()}) · Managed Money Net vs OI
                  </span>
                  <div className="flex items-center gap-3 font-mono tabular-nums">
                    <span className="text-[var(--text-muted)]">
                      52W COT Index:{" "}
                      <b
                        style={{
                          color:
                            cot.cot_index_52w >= 80
                              ? "var(--bull)"
                              : cot.cot_index_52w <= 20
                                ? "var(--bear)"
                                : "var(--accent-amber)",
                        }}
                      >
                        {cot.cot_index_52w.toFixed(1)}%
                      </b>
                    </span>
                    <span className="text-[var(--text-muted)]">Отчёт: {cot.latest.date}</span>
                  </div>
                </div>
                <CotNetPositionChart series={cot.series} />
              </div>

              <div className="overflow-x-auto rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)]">
                <div className="border-b border-[var(--border-subtle)] px-3 py-2 text-[11px] font-semibold uppercase tracking-[0.06em] text-[var(--text-primary)]">
                  Разбивка позиций CFTC ({cot.report_type.toUpperCase()} · 5 категорий · 52W Percentile)
                </div>
                <table className="w-full border-collapse text-left text-[11px]">
                  <thead>
                    <tr className="h-7 border-b border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[10px] uppercase text-[var(--text-muted)]">
                      <th className="px-3">Категория участников</th>
                      <th className="px-2 text-right">Long</th>
                      <th className="px-2 text-right">Short</th>
                      <th className="px-2 text-right">Spreading</th>
                      <th className="px-2 text-right">Net</th>
                      <th className="px-2 text-right">% of OI</th>
                      <th className="px-2 text-right">Δ за неделю</th>
                      <th className="px-3 text-right">52W COT Index</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--border-subtle)]">
                    {cot.categories.map((cat) => (
                      <tr key={cat.name} className="h-8 hover:bg-[var(--bg-elevated)]/40">
                        <td className="px-3 font-semibold text-[var(--text-primary)]">{cat.name}</td>
                        <td className="px-2 text-right font-mono tabular-nums text-[var(--bull)]">
                          {cat.long.toLocaleString("en-US")}
                        </td>
                        <td className="px-2 text-right font-mono tabular-nums text-[var(--bear)]">
                          {cat.short.toLocaleString("en-US")}
                        </td>
                        <td className="px-2 text-right font-mono tabular-nums text-[var(--text-muted)]">
                          {cat.spreading > 0 ? cat.spreading.toLocaleString("en-US") : "—"}
                        </td>
                        <td
                          className="px-2 text-right font-mono font-semibold tabular-nums"
                          style={{ color: cat.net >= 0 ? "var(--bull)" : "var(--bear)" }}
                        >
                          {cat.net >= 0 ? "+" : ""}
                          {cat.net.toLocaleString("en-US")}
                        </td>
                        <td className="px-2 text-right font-mono tabular-nums text-[var(--text-secondary)]">
                          {cat.pct_oi >= 0 ? "+" : ""}
                          {cat.pct_oi.toFixed(1)}%
                        </td>
                        <td
                          className="px-2 text-right font-mono font-semibold tabular-nums"
                          style={{ color: cat.delta_1w >= 0 ? "var(--bull)" : "var(--bear)" }}
                        >
                          {cat.delta_1w >= 0 ? "+" : ""}
                          {cat.delta_1w.toLocaleString("en-US")}
                        </td>
                        <td className="px-3 text-right font-mono font-semibold tabular-nums text-[var(--accent-amber)]">
                          {cat.cot_index_52w !== null ? `${cat.cot_index_52w.toFixed(1)}%` : "—"}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              {cotPulse.length > 0 ? (
                <div className="overflow-x-auto rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)]">
                  <div className="border-b border-[var(--border-subtle)] px-3 py-2 text-[11px] font-semibold uppercase tracking-[0.06em] text-[var(--text-primary)]">
                    52W COT Percentile Pulse по всем контрактам (клик → график)
                  </div>
                  <table className="w-full border-collapse text-left text-[11px]">
                    <thead>
                      <tr className="h-7 border-b border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[10px] uppercase text-[var(--text-muted)]">
                        <th className="px-3">Контракт / Тикер</th>
                        <th className="px-2 text-right">Managed Money Net</th>
                        <th className="px-2 text-right">Δ за неделю</th>
                        <th className="px-2 text-right">Open Interest</th>
                        <th className="px-2 text-right">52W COT Index</th>
                        <th className="px-3 text-right">Режим</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[var(--border-subtle)]">
                      {cotPulse.map((p) => (
                        <tr
                          key={p.contract}
                          onClick={() => setContract(p.contract)}
                          className={`h-8 cursor-pointer hover:bg-[var(--bg-elevated)]/50 ${
                            contract === p.contract ? "bg-[var(--bg-elevated)]/70" : ""
                          }`}
                        >
                          <td className="px-3 font-semibold text-[var(--text-primary)]">
                            {p.contract}{" "}
                            <span className="font-mono text-[10px] font-normal text-[var(--accent-blue)]">
                              ({p.linked_symbol})
                            </span>
                          </td>
                          <td
                            className="px-2 text-right font-mono font-semibold tabular-nums"
                            style={{ color: p.mm_net >= 0 ? "var(--bull)" : "var(--bear)" }}
                          >
                            {p.mm_net >= 0 ? "+" : ""}
                            {p.mm_net.toLocaleString("en-US")}
                          </td>
                          <td
                            className="px-2 text-right font-mono font-semibold tabular-nums"
                            style={{ color: p.mm_net_delta_1w >= 0 ? "var(--bull)" : "var(--bear)" }}
                          >
                            {p.mm_net_delta_1w >= 0 ? "+" : ""}
                            {p.mm_net_delta_1w.toLocaleString("en-US")}
                          </td>
                          <td className="px-2 text-right font-mono tabular-nums text-[var(--text-secondary)]">
                            {p.open_interest.toLocaleString("en-US")}
                          </td>
                          <td className="px-2 text-right font-mono font-semibold tabular-nums text-[var(--accent-amber)]">
                            {p.cot_index_52w.toFixed(1)}%
                          </td>
                          <td className="px-3 text-right">
                            <span
                              className="rounded-[2px] px-1.5 py-0.5 text-[9.5px] font-bold"
                              style={{
                                backgroundColor:
                                  p.bias.includes("LONG") || p.bias === "BULLISH"
                                    ? "color-mix(in srgb, var(--bull) 16%, transparent)"
                                    : "color-mix(in srgb, var(--bear) 16%, transparent)",
                                color: p.bias.includes("LONG") || p.bias === "BULLISH" ? "var(--bull)" : "var(--bear)",
                              }}
                            >
                              {p.bias}
                            </span>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : null}
            </>
          ) : null}
        </div>
      ) : (
        /* TAB: 7-Layer Capital Graph + Market Summary + SEC 13F & Form 4 */
        <div className="min-w-0 space-y-3">
          {/* Search Bar (Empty by default — zero forced NVDA, never overflows right edge) */}
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (debounceRef.current !== null) window.clearTimeout(debounceRef.current);
              setParams({ q: secInput.trim() ? secInput.trim().toUpperCase() : undefined });
            }}
            className="flex flex-wrap items-center gap-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-2.5 text-xs"
          >
            <div className="relative min-w-[200px] flex-1">
              <Search className="pointer-events-none absolute top-2 left-2.5 size-3.5 text-[var(--text-muted)]" />
              <input
                type="text"
                value={secInput}
                onChange={(e) => handleSearchChange(e.target.value)}
                placeholder="Поиск тикера, фонда, холдинга или крипто-казны (AAPL, MSFT, BlackRock, MSTR, LMT)..."
                className="h-8 w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] pr-7 pl-8 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--accent-blue)] focus:outline-none"
              />
              {secInput ? (
                <button
                  type="button"
                  onClick={() => {
                    setSecInput("");
                    setParams({ q: undefined });
                  }}
                  aria-label="Очистить поиск"
                  className="absolute top-2 right-2 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                >
                  <X className="size-3.5" />
                </button>
              ) : null}
            </div>

            <label className="flex h-8 shrink-0 cursor-pointer items-center gap-1.5 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 text-[11px] text-[var(--text-secondary)]">
              <input type="checkbox" checked={buyOnly} onChange={(e) => setBuyOnly(e.target.checked)} />
              <span>Только покупки</span>
            </label>
            <label className="flex h-8 shrink-0 cursor-pointer items-center gap-1.5 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 text-[11px] text-[var(--text-secondary)]">
              <input type="checkbox" checked={min100k} onChange={(e) => setMin100k(e.target.checked)} />
              <span>Сумма &gt; $100k</span>
            </label>
            <button
              type="submit"
              className="h-8 shrink-0 whitespace-nowrap rounded-[4px] bg-[var(--accent-blue)] px-3 text-xs font-semibold text-white hover:opacity-90"
            >
              Найти в SEC EDGAR
            </button>
          </form>

          {/* 7-Layer Interactive Capital Connections Graph */}
          <Ownership13FGraph
            activeQuery={activeQuery}
            onSelectEntity={(ent) => {
              setSecInput(ent);
              setParams({ q: ent });
            }}
            onClearQuery={() => {
              setSecInput("");
              setParams({ q: undefined });
            }}
          />

          {/* Market-Wide Institutional Summary Panel (KPIs + Top QoQ Buys/Sells + Sectors + Crypto Treasuries) */}
          {secLoading && !summary ? (
            <KpiGridSkeleton count={4} />
          ) : summary ? (
            <div className="grid grid-cols-1 gap-3 lg:grid-cols-12">
              {/* Insider Buy/Sell Ratio & Sector Breakdown */}
              <div className="space-y-3 lg:col-span-4">
                <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-3">
                  <div className="mb-1.5 text-[10px] font-semibold uppercase tracking-[0.06em] text-[var(--text-muted)]">
                    Инсайдерский индекс (Buy / Sell Ratio · 30д)
                  </div>
                  <div className="flex items-baseline justify-between font-mono tabular-nums">
                    <span className="text-xl font-bold text-[var(--accent-blue)]">
                      {summary.insider_buy_sell_ratio.ratio.toFixed(2)}×
                    </span>
                    <span className="font-sans text-[11px] font-medium text-[var(--text-secondary)]">
                      {summary.insider_buy_sell_ratio.signal}
                    </span>
                  </div>
                  <div className="mt-2 grid grid-cols-2 gap-2 border-t border-[var(--border-subtle)] pt-2 font-mono text-[11px] tabular-nums">
                    <div>
                      <span className="font-sans text-[10px] text-[var(--text-muted)]">Покупки: </span>
                      <span className="font-semibold text-[var(--bull)]">
                        {fmtUsdCompact(summary.insider_buy_sell_ratio.buys_30d_usd)}
                      </span>
                    </div>
                    <div className="text-right">
                      <span className="font-sans text-[10px] text-[var(--text-muted)]">Продажи: </span>
                      <span className="font-semibold text-[var(--bear)]">
                        {fmtUsdCompact(summary.insider_buy_sell_ratio.sells_30d_usd)}
                      </span>
                    </div>
                  </div>
                </div>

                <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-3">
                  <div className="mb-2 text-[10px] font-semibold uppercase tracking-[0.06em] text-[var(--text-muted)]">
                    Разбивка институционалов по секторам (13F)
                  </div>
                  <div className="space-y-1.5">
                    {summary.sector_breakdown.map((s) => (
                      <div key={s.sector} className="flex items-center justify-between text-[11px]">
                        <span className="text-[var(--text-primary)]">{s.sector}</span>
                        <div className="flex items-center gap-2 font-mono tabular-nums">
                          <span className="font-semibold text-[var(--text-primary)]">{s.weight_pct.toFixed(1)}%</span>
                          <span
                            className="w-12 text-right text-[10px]"
                            style={{ color: s.qoq_delta_pct >= 0 ? "var(--bull)" : "var(--bear)" }}
                          >
                            {s.qoq_delta_pct >= 0 ? "+" : ""}
                            {s.qoq_delta_pct.toFixed(1)}%
                          </span>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              </div>

              {/* Top QoQ Fund Buys & Sells */}
              <div className="overflow-x-auto rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] lg:col-span-4">
                <div className="border-b border-[var(--border-subtle)] px-3 py-2 text-[11px] font-semibold uppercase tracking-[0.06em] text-[var(--text-primary)]">
                  Топ покупок и продаж фондов за квартал (QoQ)
                </div>
                <table className="w-full border-collapse text-left text-[11px]">
                  <thead>
                    <tr className="h-7 border-b border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[10px] uppercase text-[var(--text-muted)]">
                      <th className="px-3">Фонд</th>
                      <th className="px-2">Тикер</th>
                      <th className="px-2 text-right">QoQ Δ</th>
                      <th className="px-3 text-right">Сумма ($)</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--border-subtle)]">
                    {[...summary.top_qoq_buys, ...summary.top_qoq_sells].map((row, idx) => (
                      <tr
                        key={`${row.fund}-${row.ticker}-${idx}`}
                        onClick={() => {
                          setSecInput(row.ticker);
                          setParams({ q: row.ticker });
                        }}
                        className="h-8 cursor-pointer hover:bg-[var(--bg-elevated)]/40"
                      >
                        <td className="max-w-[140px] truncate px-3 font-medium text-[var(--text-primary)]">
                          {row.fund}
                        </td>
                        <td className="px-2 font-mono font-semibold text-[var(--accent-blue)]">{row.ticker}</td>
                        <td
                          className="px-2 text-right font-mono font-semibold tabular-nums"
                          style={{ color: row.qoq_pct >= 0 ? "var(--bull)" : "var(--bear)" }}
                        >
                          {row.qoq_pct >= 0 ? "+" : ""}
                          {row.qoq_pct.toFixed(1)}%
                        </td>
                        <td className="px-3 text-right font-mono tabular-nums text-[var(--text-secondary)]">
                          {fmtUsdCompact(row.value_usd)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              {/* Crypto Treasuries (Public Co / ETFs / Sovereigns) */}
              <div className="overflow-x-auto rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] lg:col-span-4">
                <div className="flex items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-3 py-2">
                  <span className="text-[11px] font-semibold uppercase tracking-[0.06em] text-[var(--text-primary)]">
                    Крипто-казны компаний, ETF и государств
                  </span>
                  <button
                    type="button"
                    onClick={() =>
                      void navigate({
                        to: "/diversification" as never,
                        search: { tab: "overlap", funds: "SPY,QQQ,BTC" } as never,
                      })
                    }
                    className="shrink-0 rounded-[3px] border border-[var(--accent-blue)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--accent-blue)] hover:bg-[var(--accent-blue)] hover:text-white"
                  >
                    Открыть в ETF Overlap →
                  </button>
                </div>
                <table className="w-full border-collapse text-left text-[11px]">
                  <thead>
                    <tr className="h-7 border-b border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[10px] uppercase text-[var(--text-muted)]">
                      <th className="px-3">Держатель</th>
                      <th className="px-2">Актив</th>
                      <th className="px-2 text-right">Оценка ($)</th>
                      <th className="px-3 text-right">% эмиссии</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--border-subtle)]">
                    {summary.crypto_treasuries.map((t) => (
                      <tr key={`${t.entity}-${t.asset}`} className="h-8 hover:bg-[var(--bg-elevated)]/40">
                        <td className="max-w-[150px] truncate px-3 font-medium text-[var(--text-primary)]">
                          {t.entity}
                        </td>
                        <td className="px-2 font-mono font-semibold text-[var(--accent-amber)]">{t.asset}</td>
                        <td className="px-2 text-right font-mono tabular-nums text-[var(--text-primary)]">
                          {fmtUsdCompact(t.value_usd)}
                        </td>
                        <td className="px-3 text-right font-mono tabular-nums text-[var(--text-muted)]">
                          {t.pct_supply.toFixed(2)}%
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          ) : null}

          {/* SEC Form 4 & 13F-HR Tables */}
          {secLoading ? (
            <div className="grid grid-cols-1 gap-3 lg:grid-cols-12">
              <div className="lg:col-span-7">
                <TableSkeleton rows={6} columns={4} />
              </div>
              <div className="lg:col-span-5">
                <TableSkeleton rows={6} columns={4} />
              </div>
            </div>
          ) : sec ? (
            <div className="grid grid-cols-1 gap-3 lg:grid-cols-12">
              <div className="overflow-x-auto rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] lg:col-span-7">
                <div className="flex items-center justify-between border-b border-[var(--border-subtle)] px-3 py-2 text-[11px] font-semibold uppercase tracking-[0.06em] text-[var(--text-primary)]">
                  <span>SEC Form 4 — Инсайдерские сделки ({sec.entity_name})</span>
                  <span className="font-mono text-[10px] text-[var(--text-muted)]">CIK {sec.cik}</span>
                </div>
                <table className="w-full border-collapse text-left text-[11px]">
                  <thead>
                    <tr className="h-7 border-b border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[10px] uppercase text-[var(--text-muted)]">
                      <th className="px-3">Дата</th>
                      <th className="px-2">Тикер</th>
                      <th className="px-2">Инсайдер / Описание</th>
                      <th className="px-2 text-right">Сумма ($)</th>
                      <th className="px-3 text-right">SEC</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--border-subtle)]">
                    {sec.form4.map((f) => (
                      <tr key={f.accession + f.date + f.ticker} className="h-9 hover:bg-[var(--bg-elevated)]/40">
                        <td className="px-3 font-mono tabular-nums text-[var(--text-secondary)]">{f.date}</td>
                        <td className="px-2 font-mono font-semibold text-[var(--accent-blue)]">
                          <button
                            type="button"
                            onClick={() => void navigate({ to: "/markets/$symbol", params: { symbol: f.ticker } })}
                            className="hover:underline"
                          >
                            {f.ticker}
                          </button>
                        </td>
                        <td className="px-2 text-[var(--text-primary)]">
                          <div className="font-medium">{f.insider}</div>
                          <div className="text-[10px] text-[var(--text-muted)]">{f.description}</div>
                        </td>
                        <td
                          className="px-2 text-right font-mono font-semibold tabular-nums"
                          style={{
                            color:
                              f.tx_type === "BUY"
                                ? "var(--bull)"
                                : f.tx_type === "SELL"
                                  ? "var(--bear)"
                                  : "var(--text-secondary)",
                          }}
                        >
                          {fmtUsdCompact(f.value_usd)}
                        </td>
                        <td className="px-3 text-right">
                          <a
                            href={f.sec_url}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="inline-flex items-center gap-1 font-semibold text-[var(--accent-blue)] hover:underline"
                          >
                            SEC
                            <ExternalLink className="size-3" />
                          </a>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              <div className="overflow-x-auto rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] lg:col-span-5">
                <div className="border-b border-[var(--border-subtle)] px-3 py-2 text-[11px] font-semibold uppercase tracking-[0.06em] text-[var(--text-primary)]">
                  SEC 13F-HR — Крупнейшие фонды и держатели
                </div>
                <table className="w-full border-collapse text-left text-[11px]">
                  <thead>
                    <tr className="h-7 border-b border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[10px] uppercase text-[var(--text-muted)]">
                      <th className="px-3">Фонд</th>
                      <th className="px-2 text-right">Доля %</th>
                      <th className="px-2 text-right">QoQ Δ</th>
                      <th className="px-3 text-right">13F</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--border-subtle)]">
                    {sec.holders_13f.map((h) => (
                      <tr key={h.holder + h.date} className="h-9 hover:bg-[var(--bg-elevated)]/40">
                        <td className="px-3 font-medium text-[var(--text-primary)]">{h.holder}</td>
                        <td className="px-2 text-right font-mono tabular-nums text-[var(--text-secondary)]">
                          {h.weight_pct !== null ? `${h.weight_pct.toFixed(2)}%` : "—"}
                        </td>
                        <td
                          className="px-2 text-right font-mono font-semibold tabular-nums"
                          style={{
                            color:
                              h.qoq_change_pct === null
                                ? "var(--text-muted)"
                                : h.qoq_change_pct >= 0
                                  ? "var(--bull)"
                                  : "var(--bear)",
                          }}
                        >
                          {h.qoq_change_pct !== null
                            ? `${h.qoq_change_pct >= 0 ? "+" : ""}${h.qoq_change_pct.toFixed(1)}%`
                            : "—"}
                        </td>
                        <td className="px-3 text-right">
                          <a
                            href={h.sec_url}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="inline-flex items-center gap-1 font-semibold text-[var(--accent-blue)] hover:underline"
                          >
                            13F
                            <ExternalLink className="size-3" />
                          </a>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          ) : null}
        </div>
      )}
      <OwnershipChunk8Panels initialQuery={params.q ?? ""} />
    </TerminalPageShell>
  );
}
