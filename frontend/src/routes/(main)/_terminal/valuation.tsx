import { useCallback, useEffect, useMemo, useState } from "react";

import { createFileRoute, useNavigate } from "@tanstack/react-router";
import {
  AlertTriangle,
  Bot,
  Download,
  FileSearch,
  Flame,
  Scale,
  Search,
  Sliders,
} from "lucide-react";

import {
  DataTable,
  type DataTableColumn,
  PageHeader,
  TerminalSkeleton,
  useContextMenu,
} from "@/components/core";
import { buildValuationContextMenu } from "@/components/core/context-menu-builders";
import { EChartBox } from "@/components/pro/EChartBox";
import { notify } from "@/components/ui/toast";
import { apiRequest } from "@/framework/api-client";
import { useQuantStream } from "@/framework/use-quant-stream";
import { useTerminalStore } from "@/framework/terminal-store";
import { useAiPageContext } from "@/framework/use-ai-page-context";
import { exportFile } from "@/lib/export-file";
import { formatUsd } from "@/lib/format-currency";

export const Route = createFileRoute("/(main)/_terminal/valuation")({
  validateSearch: (search: Record<string, unknown>) => ({
    tab: (typeof search.tab === "string" ? search.tab : "dcf") as "dcf" | "rv" | "efts" | "ftd",
    symbol: typeof search.symbol === "string" ? search.symbol.toUpperCase() : "AAPL",
    q: typeof search.q === "string" ? search.q : "",
    preset: typeof search.preset === "string" ? search.preset : "buyback",
  }),
  component: ValuationPage,
});

interface ValuationDcfDto {
  ticker: string;
  cik: string;
  entity_name: string;
  price_usd: number;
  fundamentals: {
    revenue_b: number;
    ebitda_b: number;
    fcf_b: number;
    cash_b: number;
    debt_b: number;
    shares_b: number;
  };
  dcf: {
    wacc_pct: number;
    revenue_growth_pct: number;
    fcf_margin_pct: number;
    terminal_multiple: number;
    fair_value_usd: number;
    upside_pct: number;
    margin_of_safety_pct: number;
    enterprise_value_b: number;
    reverse_dcf_implied_cagr_pct: number;
    projections: Array<{ year: string; revenue_b: number; fcf_b: number; pv_b: number }>;
  };
  sensitivity: {
    terminal_multiples: number[];
    rows: Array<{ wacc_pct: number; values: number[] }>;
  };
  financials_5y: Array<{
    year: number;
    revenue_b: number;
    ebitda_b: number;
    net_income_b: number;
    operating_cf_b: number;
    capex_b: number;
    fcf_b: number;
    cash_b: number;
    debt_b: number;
  }>;
  risk_diff_10k: {
    previous_quarter_summary: string;
    new_risks_added: string[];
    risk_delta_score: string;
  };
  relative_valuation: {
    sector_median?: { pe?: number; ev_ebitda?: number; p_fcf?: number; roe_pct?: number };
    peers?: Array<{
      symbol: string;
      name?: string;
      pe: number;
      forward_pe?: number;
      ev_ebitda: number;
      p_fcf?: number;
      peg?: number;
      roe_pct: number;
      gross_margin_pct?: number;
      net_margin_pct: number;
      debt_equity?: number;
      div_yield_pct?: number;
    }>;
  };
}

interface EftsHit {
  id: string;
  filed_at: string;
  form: string;
  entity: string;
  ticker?: string;
  snippet: string;
  url?: string;
}

interface FtdRow {
  symbol: string;
  name: string;
  short_volume_pct: number;
  ftd_shares: number;
  ftd_value_m: number;
  days_to_cover: number;
  squeeze_score: number;
  signal: string;
}

const QUICK_TICKERS = ["AAPL", "MSFT", "NVDA", "GOOGL", "AMZN", "META", "TSLA", "JPM", "KO", "XOM"];

const EFTS_PRESETS = [
  { id: "buyback", label: "Buyback / Share Repurchase" },
  { id: "going_concern", label: "Going Concern" },
  { id: "sec_investigation", label: "SEC Investigation" },
  { id: "atm_dilution", label: "ATM Offering / Dilution" },
];

function ValuationPage() {
  const navigate = useNavigate();
  const search = Route.useSearch();
  const openAiDrawer = useTerminalStore((s) => s.openAiDrawer);
  const { openMenu, contextMenuNode } = useContextMenu();

  const [tickerInput, setTickerInput] = useState(search.symbol);
  const [waccPct, setWaccPct] = useState(9.0);
  const [revGrowthPct, setRevGrowthPct] = useState<number | null>(null);
  const [fcfMarginPct, setFcfMarginPct] = useState<number | null>(null);
  const [termMult, setTermMult] = useState(16.0);

  const [dcfData, setDcfData] = useState<ValuationDcfDto | null>(null);
  const [loadingDcf, setLoadingDcf] = useState(true);

  const [eftsHits, setEftsHits] = useState<EftsHit[]>([]);
  const [loadingEfts, setLoadingEfts] = useState(false);

  const [ftdItems, setFtdItems] = useState<FtdRow[]>([]);
  const [loadingFtd, setLoadingFtd] = useState(false);
  const [pdfBusy, setPdfBusy] = useState(false);

  useAiPageContext(
    "/valuation",
    {
      active_tab: search.tab,
      symbol: dcfData?.ticker ?? search.symbol,
      fair_value_usd: dcfData?.dcf?.fair_value_usd,
      upside_pct: dcfData?.dcf?.upside_pct,
      wacc_pct: waccPct,
      efts_hits_count: eftsHits.length,
      ftd_items_count: ftdItems.length,
    },
    { symbol: dcfData?.ticker ?? search.symbol, entityLabel: `Оценка SEC (${dcfData?.ticker ?? search.symbol})` },
  );

  const updateSearch = useCallback(
    (patch: Partial<typeof search>) => {
      void navigate({ to: "/valuation", search: { ...search, ...patch }, replace: true });
    },
    [navigate, search],
  );

  // Sync ticker input on route change
  useEffect(() => {
    setTickerInput(search.symbol);
    setRevGrowthPct(null);
    setFcfMarginPct(null);
  }, [search.symbol]);

  const [quantTick, setQuantTick] = useState(0);
  useQuantStream((evt) => {
    if (evt.type === "quant_signal" && (!evt.data?.domain || evt.data.domain === "valuation" || evt.data.domain === "ownership")) {
      setQuantTick((n) => n + 1);
    }
  });

  // Live DCF / Reverse-DCF fetch (debounced 100ms for smooth sliders)
  useEffect(() => {
    let active = true;
    const timer = window.setTimeout(() => {
      const qs = new URLSearchParams({
        wacc_pct: String(waccPct),
        terminal_multiple: String(termMult),
      });
      if (revGrowthPct !== null) qs.set("revenue_growth_pct", String(revGrowthPct));
      if (fcfMarginPct !== null) qs.set("fcf_margin_pct", String(fcfMarginPct));

      apiRequest<ValuationDcfDto>(`/pro-analytics/valuation/dcf/${encodeURIComponent(search.symbol)}?${qs.toString()}`)
        .then((res) => {
          if (active) {
            setDcfData(res);
            setLoadingDcf(false);
          }
        })
        .catch(() => {
          if (active) setLoadingDcf(false);
        });
    }, 100);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [search.symbol, waccPct, revGrowthPct, fcfMarginPct, termMult, quantTick]);

  // Fetch SEC EFTS radar
  useEffect(() => {
    if (search.tab !== "efts") return;
    let active = true;
    setLoadingEfts(true);
    const qs = new URLSearchParams();
    if (search.q) qs.set("q", search.q);
    if (search.preset) qs.set("preset", search.preset);
    apiRequest<{ hits?: EftsHit[] }>(`/institutional/efts?${qs.toString()}`)
      .then((res) => {
        if (active) setEftsHits(res.hits ?? []);
      })
      .catch(() => {
        if (active) setEftsHits([]);
      })
      .finally(() => {
        if (active) setLoadingEfts(false);
      });
    return () => {
      active = false;
    };
  }, [search.tab, search.q, search.preset]);

  // Fetch FTD / Short Squeeze radar
  useEffect(() => {
    if (search.tab !== "ftd") return;
    let active = true;
    setLoadingFtd(true);
    const qs = new URLSearchParams();
    if (search.q) qs.set("q", search.q);
    apiRequest<{ items?: FtdRow[] }>(`/institutional/ftd?${qs.toString()}`)
      .then((res) => {
        if (active) setFtdItems(res.items ?? []);
      })
      .catch(() => {
        if (active) setFtdItems([]);
      })
      .finally(() => {
        if (active) setLoadingFtd(false);
      });
    return () => {
      active = false;
    };
  }, [search.tab, search.q]);

  // Tear Sheet PDF (⌘P)
  const handleDownloadPdf = useCallback(async () => {
    setPdfBusy(true);
    try {
      const url = `/api/v1/pro-analytics/valuation/pdf/${encodeURIComponent(search.symbol)}?wacc_pct=${waccPct}&terminal_multiple=${termMult}`;
      const resp = await fetch(url, { credentials: "include" });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const blob = await resp.blob();
      await exportFile(blob, `huseynovlar-tearsheet-${search.symbol}.pdf`, "application/pdf");
      notify.success("Tear Sheet PDF сохранён", `Equity Research One-Pager для ${search.symbol}`);
    } catch (err) {
      notify.error("Ошибка PDF", err instanceof Error ? err.message : String(err));
    } finally {
      setPdfBusy(false);
    }
  }, [search.symbol, waccPct, termMult]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "p") {
        e.preventDefault();
        void handleDownloadPdf();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [handleDownloadPdf]);

  const ftdColumns: DataTableColumn<FtdRow>[] = useMemo(
    () => [
      {
        id: "symbol",
        header: "Тикер",
        sortable: true,
        render: (r) => (
          <div>
            <span className="font-mono font-bold text-[var(--text-primary)]">{r.symbol}</span>
            <span className="ml-2 text-[11px] text-[var(--text-muted)]">{r.name}</span>
          </div>
        ),
      },
      {
        id: "short_volume_pct",
        header: "FINRA Short Vol %",
        numeric: true,
        align: "right",
        sortable: true,
        render: (r) => {
          const val = r?.short_volume_pct;
          const num = val != null && Number.isFinite(Number(val)) ? Number(val) : null;
          return (
            <span className={`font-mono tabular-nums ${num != null && num >= 55 ? "font-semibold text-[var(--bear)]" : ""}`}>
              {num != null ? `${num.toFixed(1)}%` : "—"}
            </span>
          );
        },
      },
      {
        id: "ftd_value_m",
        header: "SEC FTD ($M)",
        numeric: true,
        align: "right",
        sortable: true,
        render: (r) => {
          const val = r?.ftd_value_m;
          const num = val != null && Number.isFinite(Number(val)) ? Number(val) : null;
          return <span className="font-mono font-semibold tabular-nums">{num != null ? `$${num.toFixed(2)}M` : "—"}</span>;
        },
      },
      {
        id: "days_to_cover",
        header: "Days to Cover",
        numeric: true,
        align: "right",
        sortable: true,
        render: (r) => {
          const val = r?.days_to_cover;
          const num = val != null && Number.isFinite(Number(val)) ? Number(val) : null;
          return <span className="font-mono tabular-nums">{num != null ? `${num.toFixed(1)} дн.` : "—"}</span>;
        },
      },
      {
        id: "squeeze_score",
        header: "Squeeze Risk",
        numeric: true,
        align: "right",
        sortable: true,
        render: (r) => {
          const score = Number(r?.squeeze_score ?? 0);
          return (
            <span
              className={`rounded-[2px] border px-1.5 py-0.5 font-mono text-[10.5px] font-semibold tabular-nums ${
                score >= 75
                  ? "border-[var(--bear)]/40 bg-[var(--bear-bg)] text-[var(--bear)]"
                  : score >= 55
                    ? "border-[var(--accent-amber)]/40 bg-[var(--bg-elevated)] text-[var(--accent-amber)]"
                    : "border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-secondary)]"
              }`}
            >
              {r?.squeeze_score != null ? `${score}/100` : "—"}
            </span>
          );
        },
      },
      {
        id: "signal",
        header: "Сигнал",
        render: (r) => <span className="text-[11px] text-[var(--text-secondary)]">{r.signal}</span>,
      },
    ],
    [],
  );

  return (
    <div
      className="space-y-2 p-2"
      onContextMenu={(e) =>
        openMenu(
          e,
          buildValuationContextMenu({
            symbol: search.symbol,
            navigate: (to, s) => void navigate({ to, search: s as never }),
            onDownloadPdf: () => void handleDownloadPdf(),
          }),
        )
      }
    >
      <PageHeader
        title="Оценка акций и Отчёты SEC"
        badge={dcfData ? `${dcfData.ticker} · CIK ${dcfData.cik}` : search.symbol}
        aiEntityLabel={`Оценка DCF и SEC 10-K (${search.symbol})`}
        aiSymbol={search.symbol}
        actions={
          <div className="flex items-center gap-1.5">
            <form
              onSubmit={(e) => {
                e.preventDefault();
                if (tickerInput.trim()) updateSearch({ symbol: tickerInput.trim().toUpperCase() });
              }}
              className="flex items-center gap-1"
            >
              <input
                value={tickerInput}
                onChange={(e) => setTickerInput(e.target.value.toUpperCase())}
                placeholder="Тикер (AAPL)…"
                className="h-7 w-24 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2 font-mono text-[11.5px] uppercase text-[var(--text-primary)] outline-none focus:border-[var(--accent-blue)]"
              />
              <button
                type="submit"
                className="ht-pressable h-7 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2 text-[11px] font-medium text-[var(--text-primary)] hover:border-[var(--accent-blue)]"
              >
                Открыть
              </button>
            </form>
            <button
              type="button"
              disabled={pdfBusy}
              onClick={() => void handleDownloadPdf()}
              className="ht-pressable inline-flex h-7 items-center gap-1 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 text-[11px] font-medium text-[var(--text-primary)] hover:border-[var(--accent-blue)] disabled:opacity-55"
              title="Скачать Equity Research One-Pager / Tear Sheet PDF (⌘P)"
            >
              <Download className="size-3.5 text-[var(--accent-blue)]" />
              <span>Tear Sheet PDF (⌘P)</span>
            </button>
          </div>
        }
      />

      {/* Tabs + Quick Ticker Bar */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-2 py-1.5">
        <div className="flex flex-wrap items-center gap-1">
          {[
            { id: "dcf" as const, label: "Авто-DCF / Reverse-DCF и XBRL", icon: Sliders },
            { id: "rv" as const, label: "Конкуренты (Relative Valuation)", icon: Scale },
            { id: "efts" as const, label: "SEC EFTS Радар и 10-K Risk Diff", icon: FileSearch },
            { id: "ftd" as const, label: "Short Squeeze и SEC FTD", icon: Flame },
          ].map((t) => {
            const Icon = t.icon;
            const active = search.tab === t.id;
            return (
              <button
                key={t.id}
                type="button"
                onClick={() => updateSearch({ tab: t.id })}
                className={`ht-pressable inline-flex h-7 items-center gap-1.5 rounded-[4px] border px-2.5 text-[11.5px] font-medium ${
                  active
                    ? "border-[var(--accent-blue)] bg-[var(--accent-blue)] text-white"
                    : "border-transparent text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
                }`}
              >
                <Icon className="size-3.5" />
                <span>{t.label}</span>
              </button>
            );
          })}
        </div>
        <div className="flex flex-wrap items-center gap-1">
          {QUICK_TICKERS.map((sym) => (
            <button
              key={sym}
              type="button"
              onClick={() => updateSearch({ symbol: sym })}
              className={`ht-pressable rounded-[2px] border px-1.5 py-0.5 font-mono text-[10px] ${
                search.symbol === sym
                  ? "border-[var(--accent-blue)] bg-[var(--accent-blue)] text-white"
                  : "border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-secondary)]"
              }`}
            >
              {sym}
            </button>
          ))}
        </div>
      </div>

      {/* TAB 1: AUTO-DCF & REVERSE-DCF */}
      {search.tab === "dcf" ? (
        loadingDcf || !dcfData ? (
          <TerminalSkeleton className="h-96 w-full" />
        ) : (
          <div className="space-y-2">
            {/* Top Valuation KPIs */}
            <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-3 lg:grid-cols-6">
              {[
                { label: "Рыночная цена", val: formatUsd(dcfData.price_usd), cls: "text-[var(--text-primary)]" },
                {
                  label: "Fair Value (DCF)",
                  val: formatUsd(dcfData.dcf.fair_value_usd),
                  cls: dcfData.dcf.upside_pct >= 0 ? "text-[var(--bull)]" : "text-[var(--bear)]",
                },
                {
                  label: "Потенциал (Upside)",
                  val: `${dcfData.dcf.upside_pct >= 0 ? "+" : ""}${dcfData.dcf.upside_pct.toFixed(1)}%`,
                  cls: dcfData.dcf.upside_pct >= 0 ? "text-[var(--bull)]" : "text-[var(--bear)]",
                },
                {
                  label: "Запас прочности (MoS)",
                  val: `${dcfData.dcf.margin_of_safety_pct >= 0 ? "+" : ""}${dcfData.dcf.margin_of_safety_pct.toFixed(1)}%`,
                  cls: dcfData.dcf.margin_of_safety_pct >= 15 ? "text-[var(--bull)]" : "text-[var(--accent-amber)]",
                },
                {
                  label: "Reverse-DCF CAGR",
                  val: `${dcfData.dcf.reverse_dcf_implied_cagr_pct.toFixed(1)}%`,
                  cls: "text-[var(--accent-blue)]",
                },
                {
                  label: "Enterprise Value",
                  val: `$${dcfData.dcf.enterprise_value_b.toFixed(1)}B`,
                  cls: "text-[var(--text-primary)]",
                },
              ].map((k) => (
                <div key={k.label} className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-2.5">
                  <div className="text-[10px] text-[var(--text-muted)]">{k.label}</div>
                  <div className={`font-mono text-[15px] font-bold tabular-nums ${k.cls}`}>{k.val}</div>
                </div>
              ))}
            </div>

            <div className="grid grid-cols-1 gap-2 lg:grid-cols-12">
              {/* Sliders */}
              <div className="space-y-3 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-3 lg:col-span-4">
                <div className="border-b border-[var(--border-subtle)] pb-1.5 text-[12px] font-semibold text-[var(--text-primary)]">
                  Параметры DCF ({dcfData.entity_name})
                </div>
                <label className="block space-y-0.5">
                  <div className="flex justify-between text-[11px] text-[var(--text-secondary)]">
                    <span>WACC (ставка дисконтирования)</span>
                    <span className="font-mono font-semibold text-[var(--text-primary)]">{waccPct.toFixed(1)}%</span>
                  </div>
                  <input type="range" min={5} max={18} step={0.5} value={waccPct} onChange={(e) => setWaccPct(Number(e.target.value))} className="w-full accent-[var(--accent-blue)]" />
                </label>
                <label className="block space-y-0.5">
                  <div className="flex justify-between text-[11px] text-[var(--text-secondary)]">
                    <span>Revenue Growth (5Y CAGR)</span>
                    <span className="font-mono font-semibold text-[var(--text-primary)]">{(revGrowthPct ?? dcfData.dcf.revenue_growth_pct).toFixed(1)}%</span>
                  </div>
                  <input
                    type="range"
                    min={-5}
                    max={35}
                    step={0.5}
                    value={revGrowthPct ?? dcfData.dcf.revenue_growth_pct}
                    onChange={(e) => setRevGrowthPct(Number(e.target.value))}
                    className="w-full accent-[var(--accent-blue)]"
                  />
                </label>
                <label className="block space-y-0.5">
                  <div className="flex justify-between text-[11px] text-[var(--text-secondary)]">
                    <span>FCF Margin (%)</span>
                    <span className="font-mono font-semibold text-[var(--text-primary)]">{(fcfMarginPct ?? dcfData.dcf.fcf_margin_pct).toFixed(1)}%</span>
                  </div>
                  <input
                    type="range"
                    min={5}
                    max={55}
                    step={0.5}
                    value={fcfMarginPct ?? dcfData.dcf.fcf_margin_pct}
                    onChange={(e) => setFcfMarginPct(Number(e.target.value))}
                    className="w-full accent-[var(--accent-blue)]"
                  />
                </label>
                <label className="block space-y-0.5">
                  <div className="flex justify-between text-[11px] text-[var(--text-secondary)]">
                    <span>Terminal Multiple (EV/FCF)</span>
                    <span className="font-mono font-semibold text-[var(--text-primary)]">{termMult.toFixed(1)}x</span>
                  </div>
                  <input type="range" min={8} max={35} step={1} value={termMult} onChange={(e) => setTermMult(Number(e.target.value))} className="w-full accent-[var(--accent-blue)]" />
                </label>

                <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-2 text-[11px] text-[var(--text-secondary)]">
                  <span className="font-semibold text-[var(--text-primary)]">Reverse-DCF: </span>
                  рынок сейчас закладывает в цену темп роста FCF{" "}
                  <b className="font-mono text-[var(--accent-blue)]">{dcfData.dcf.reverse_dcf_implied_cagr_pct.toFixed(1)}%/год</b> на 5 лет.
                </div>
              </div>

              {/* Sensitivity Table + FCF Chart */}
              <div className="space-y-2 lg:col-span-8">
                <div className="overflow-x-auto rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-3">
                  <div className="mb-2 text-[12px] font-semibold text-[var(--text-primary)]">
                    Матрица чувствительности Fair Value ($): WACC × Terminal Multiple
                  </div>
                  <table className="w-full text-right font-mono text-[11.5px] tabular-nums">
                    <thead className="border-b border-[var(--border-subtle)] text-[10.5px] text-[var(--text-muted)]">
                      <tr>
                        <th className="py-1 text-left">WACC \ Mult</th>
                        {dcfData.sensitivity.terminal_multiples.map((m) => (
                          <th key={m} className="py-1">{m.toFixed(1)}x</th>
                        ))}
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[var(--border-subtle)]">
                      {dcfData.sensitivity.rows.map((row) => (
                        <tr key={row.wacc_pct}>
                          <td className="py-1.5 text-left font-semibold text-[var(--text-secondary)]">{row.wacc_pct.toFixed(1)}%</td>
                          {row.values.map((val, idx) => {
                            const under = val > dcfData.price_usd;
                            return (
                              <td
                                key={idx}
                                className={`py-1.5 ${
                                  under ? "bg-[var(--bull-bg)] font-semibold text-[var(--bull)]" : "bg-[var(--bear-bg)] text-[var(--bear)]"
                                }`}
                              >
                                {formatUsd(val)}
                              </td>
                            );
                          })}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>

                {/* 5Y SEC XBRL Financial Statements */}
                <div className="overflow-x-auto rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-3">
                  <div className="mb-2 text-[12px] font-semibold text-[var(--text-primary)]">
                    Отчётность SEC EDGAR XBRL (5 лет, $B): Income / Cash Flow / Balance
                  </div>
                  <table className="w-full text-right font-mono text-[11px] tabular-nums">
                    <thead className="border-b border-[var(--border-subtle)] text-[10px] text-[var(--text-muted)]">
                      <tr>
                        <th className="py-1 text-left">Год</th>
                        <th className="py-1">Revenue</th>
                        <th className="py-1">EBITDA</th>
                        <th className="py-1">Net Inc.</th>
                        <th className="py-1">Oper. CF</th>
                        <th className="py-1">CapEx</th>
                        <th className="py-1">FCF</th>
                        <th className="py-1">Cash</th>
                        <th className="py-1">Debt</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[var(--border-subtle)]">
                      {dcfData.financials_5y.map((st) => (
                        <tr key={st.year} className="hover:bg-[var(--bg-elevated)]">
                          <td className="py-1 text-left font-semibold text-[var(--text-primary)]">{st.year}</td>
                          <td className="py-1">${st.revenue_b.toFixed(1)}B</td>
                          <td className="py-1">${st.ebitda_b.toFixed(1)}B</td>
                          <td className="py-1">${st.net_income_b.toFixed(1)}B</td>
                          <td className="py-1">${st.operating_cf_b.toFixed(1)}B</td>
                          <td className="py-1 text-[var(--text-muted)]">-${st.capex_b.toFixed(1)}B</td>
                          <td className="py-1 font-semibold text-[var(--bull)]">${st.fcf_b.toFixed(1)}B</td>
                          <td className="py-1">${st.cash_b.toFixed(1)}B</td>
                          <td className="py-1">${st.debt_b.toFixed(1)}B</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          </div>
        )
      ) : null}

      {/* TAB 2: RELATIVE VALUATION (RV) */}
      {search.tab === "rv" ? (
        loadingDcf || !dcfData ? (
          <TerminalSkeleton className="h-72 w-full" />
        ) : (
          <div className="overflow-x-auto rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-3">
            <div className="mb-2 flex items-center justify-between">
              <span className="text-[12px] font-semibold text-[var(--text-primary)]">
                Сравнение конкурентов (Relative Valuation / RV) — {dcfData.ticker} vs Сектор
              </span>
              <span className="font-mono text-[10.5px] text-[var(--text-muted)]">
                Медиана сектора: P/E {dcfData.relative_valuation.sector_median?.pe?.toFixed(1) ?? "22.4"}x · EV/EBITDA{" "}
                {dcfData.relative_valuation.sector_median?.ev_ebitda?.toFixed(1) ?? "14.8"}x
              </span>
            </div>
            <table className="w-full text-right font-mono text-[11.5px] tabular-nums">
              <thead className="border-b border-[var(--border-subtle)] text-[10.5px] text-[var(--text-muted)]">
                <tr>
                  <th className="py-1.5 text-left">Компания</th>
                  <th className="py-1.5">P/E</th>
                  <th className="py-1.5">Fwd P/E</th>
                  <th className="py-1.5">EV/EBITDA</th>
                  <th className="py-1.5">P/FCF</th>
                  <th className="py-1.5">PEG</th>
                  <th className="py-1.5">ROE %</th>
                  <th className="py-1.5">Net Margin</th>
                  <th className="py-1.5">Debt/Eq</th>
                  <th className="py-1.5">Div Yield</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border-subtle)]">
                {(dcfData.relative_valuation.peers ?? []).map((p) => {
                  const isTarget = p.symbol.toUpperCase() === dcfData.ticker.toUpperCase();
                  return (
                    <tr
                      key={p.symbol}
                      onClick={() => updateSearch({ symbol: p.symbol })}
                      className={`cursor-pointer hover:bg-[var(--bg-elevated)] ${isTarget ? "bg-[var(--bg-elevated)] font-semibold" : ""}`}
                    >
                      <td className="py-1.5 text-left font-sans">
                        <span className="font-mono font-bold text-[var(--text-primary)]">{p.symbol}</span>
                        {p.name ? <span className="ml-2 text-[11px] text-[var(--text-muted)]">{p.name}</span> : null}
                      </td>
                      <td className="py-1.5">{Number(p.pe ?? 0).toFixed(1)}x</td>
                      <td className="py-1.5">{Number(p.forward_pe ?? (p.pe * 0.9)).toFixed(1)}x</td>
                      <td className="py-1.5">{Number(p.ev_ebitda ?? 0).toFixed(1)}x</td>
                      <td className="py-1.5">{Number(p.p_fcf ?? (p.pe * 0.95)).toFixed(1)}x</td>
                      <td className="py-1.5">{Number(p.peg ?? 1.8).toFixed(2)}</td>
                      <td className="py-1.5 text-[var(--bull)]">{Number(p.roe_pct ?? 0).toFixed(1)}%</td>
                      <td className="py-1.5">{Number(p.net_margin_pct ?? 0).toFixed(1)}%</td>
                      <td className="py-1.5">{Number(p.debt_equity ?? 0.65).toFixed(2)}</td>
                      <td className="py-1.5">{Number(p.div_yield_pct ?? 0.8).toFixed(2)}%</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )
      ) : null}

      {/* TAB 3: 10-K RISK DIFF + SEC EFTS FULL-TEXT RADAR */}
      {search.tab === "efts" ? (
        <div className="space-y-2">
          {dcfData ? (() => {
            const rawRisks = dcfData.risk_diff_10k?.new_risks_added as unknown;
            const newRisksList: string[] = Array.isArray(rawRisks)
              ? rawRisks.map((x) => String(x)).filter(Boolean)
              : typeof rawRisks === "string" && rawRisks.trim()
                ? [rawRisks.trim()]
                : [];
            return (
              <div className="space-y-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-3">
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] pb-2">
                  <div className="flex items-center gap-2">
                    <AlertTriangle className="size-4 text-[var(--accent-amber)]" />
                    <span className="text-[12px] font-semibold text-[var(--text-primary)]">
                      10-K / 10-Q Risk Factor Diff — {dcfData.ticker} ({dcfData.risk_diff_10k?.risk_delta_score ?? "—"})
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={() =>
                      openAiDrawer({
                        pageRoute: "/valuation",
                        entityLabel: `10-K Risk Diff (${dcfData.ticker})`,
                        symbol: dcfData.ticker,
                        initialQuestion: `Проанализируй изменения в Item 1A Risk Factors 10-K/10-Q для ${dcfData.ticker}: ${newRisksList.join("; ")}`,
                        autoRun: true,
                      })
                    }
                    className="ht-pressable inline-flex h-7 items-center gap-1 rounded-[4px] border border-[var(--accent-blue)] bg-[var(--accent-blue)] px-2.5 text-[11px] font-medium text-white"
                  >
                    <Bot className="size-3.5" />
                    <span>Запустить AI-анализ рисков (/ws/ai)</span>
                  </button>
                </div>
                <p className="text-[11.5px] text-[var(--text-secondary)]">
                  <b>Предыдущий квартал:</b> {dcfData.risk_diff_10k?.previous_quarter_summary ?? "—"}
                </p>
                <div className="space-y-1">
                  {newRisksList.map((risk, idx) => (
                    <div
                      key={idx}
                      className="rounded-[4px] border border-[var(--bear)]/30 bg-[var(--bear-bg)] px-2.5 py-1.5 text-[11.5px] text-[var(--text-primary)]"
                    >
                      <span className="mr-1.5 font-mono font-bold text-[var(--bear)]">+ NEW:</span>
                      {risk}
                    </div>
                  ))}
                </div>
              </div>
            );
          })() : null}

          <div className="space-y-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-1">
                {EFTS_PRESETS.map((p) => (
                  <button
                    key={p.id}
                    type="button"
                    onClick={() => updateSearch({ preset: p.id })}
                    className={`ht-pressable h-6 rounded-[4px] border px-2 text-[11px] font-medium ${
                      search.preset === p.id
                        ? "border-[var(--accent-blue)] bg-[var(--accent-blue)] text-white"
                        : "border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-secondary)]"
                    }`}
                  >
                    {p.label}
                  </button>
                ))}
              </div>
              <div className="relative w-64">
                <Search className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
                <input
                  value={search.q}
                  onChange={(e) => updateSearch({ q: e.target.value })}
                  placeholder="Полнотекстовый поиск SEC EFTS…"
                  className="h-7 w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-input)] pr-2 pl-7 text-[11.5px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-blue)]"
                />
              </div>
            </div>

            {loadingEfts ? (
              <TerminalSkeleton className="h-48 w-full" />
            ) : (
              <div className="divide-y divide-[var(--border-subtle)]">
                {eftsHits.map((hit) => (
                  <div key={hit.id} className="flex flex-col gap-1 py-2 sm:flex-row sm:items-center sm:justify-between">
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <span className="rounded-[2px] border border-[var(--accent-blue)]/40 bg-[var(--bg-elevated)] px-1.5 py-0.5 font-mono text-[10px] font-semibold text-[var(--accent-blue)]">
                          {hit.form}
                        </span>
                        <span className="font-semibold text-[12px] text-[var(--text-primary)]">{hit.entity}</span>
                        <span className="font-mono text-[10.5px] text-[var(--text-muted)]">{hit.filed_at}</span>
                      </div>
                      <p className="mt-0.5 text-[11.5px] text-[var(--text-secondary)]">{hit.snippet}</p>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      ) : null}

      {/* TAB 4: SHORT SQUEEZE / FTD */}
      {search.tab === "ftd" ? (
        <div className="space-y-2">
          {ftdItems.length > 0 ? (
            <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-3">
              <div className="mb-1 text-[12px] font-semibold text-[var(--text-primary)]">
                Всплески SEC Fails-to-Deliver ($M) и Short Squeeze Score
              </div>
              <EChartBox
                height={220}
                option={{
                  tooltip: { trigger: "axis" as const },
                  xAxis: { type: "category" as const, data: ftdItems.slice(0, 12).map((r) => r.symbol) },
                  yAxis: { type: "value" as const, axisLabel: { formatter: (v: number) => `$${v}M` } },
                  series: [
                    {
                      name: "FTD ($M)",
                      type: "bar" as const,
                      data: ftdItems.slice(0, 12).map((r) => r.ftd_value_m),
                      itemStyle: { color: "#E11D48", borderRadius: [2, 2, 0, 0] },
                    },
                  ],
                }}
              />
            </div>
          ) : null}
          <DataTable
            tableId="valuation-ftd-v1"
            data={ftdItems}
            columns={ftdColumns}
            getRowId={(r) => r.symbol}
            loading={loadingFtd}
            enableExport
            exportFilename="huseynovlar-sec-ftd-short-squeeze.csv"
            enableColumnManager
            maxHeight={380}
            onRowClick={(r) => updateSearch({ symbol: r.symbol, tab: "dcf" })}
          />
        </div>
      ) : null}

      {contextMenuNode}
    </div>
  );
}
