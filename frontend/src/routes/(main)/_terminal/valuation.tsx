import { useCallback, useEffect, useMemo, useState } from "react";

import { createFileRoute, useNavigate } from "@tanstack/react-router";
import {
  AlertTriangle,
  Bot,
  Download,
  ExternalLink,
  FileSearch,
  Flame,
  Scale,
  Search,
  Sliders,
  X,
} from "lucide-react";

import {
  AssetIcon,
  DataTable,
  type DataTableColumn,
  PageHeader,
  TerminalSkeleton,
  useContextMenu,
} from "@/components/core";
import { buildValuationContextMenu } from "@/components/core/context-menu-builders";
import { EChartBox } from "@/components/pro/EChartBox";
import { SecIssuerEventsPanel } from "@/components/research/SecIssuerEventsPanel";
import { notify } from "@/components/ui/toast";
import { apiRequest } from "@/framework/api-client";
import { useQuantStream } from "@/framework/use-quant-stream";
import { useTerminalStore } from "@/framework/terminal-store";
import { useAiPageContext } from "@/framework/use-ai-page-context";
import { exportFile } from "@/lib/export-file";
import { formatUsd } from "@/lib/format-currency";

export const Route = createFileRoute("/(main)/_terminal/valuation")({
  validateSearch: (search: Record<string, unknown>) => ({
    tab: (typeof search.tab === "string" ? search.tab : "dcf") as "dcf" | "rv" | "efts" | "ftd" | "sec_events",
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
  short_volume_pct?: number;
  short_vol_pct?: number;
  ftd_shares: number;
  ftd_value_m?: number;
  ftd_usd?: number;
  days_to_cover: number;
  squeeze_score: number;
  signal?: string;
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
  const [selectedEftsHit, setSelectedEftsHit] = useState<EftsHit | null>(null);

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
        if (!active) return;
        const normalized = (res.items ?? []).map((r) => {
          const ftdValueM =
            r.ftd_value_m != null && Number.isFinite(Number(r.ftd_value_m))
              ? Number(r.ftd_value_m)
              : r.ftd_usd != null && Number.isFinite(Number(r.ftd_usd))
                ? Number((Number(r.ftd_usd) / 1_000_000).toFixed(2))
                : 0;
          const shortVolPct =
            r.short_volume_pct != null && Number.isFinite(Number(r.short_volume_pct))
              ? Number(r.short_volume_pct)
              : r.short_vol_pct != null && Number.isFinite(Number(r.short_vol_pct))
                ? Number(r.short_vol_pct)
                : 0;
          const squeezeScore = Number(r.squeeze_score ?? 0);
          const signal =
            r.signal ??
            (squeezeScore >= 80
              ? "Высокий риск Short Squeeze"
              : squeezeScore >= 65
                ? "Повышенное давление шортов"
                : "Умеренный FTD / Мониторинг");
          return {
            ...r,
            ftd_value_m: ftdValueM,
            short_volume_pct: shortVolPct,
            squeeze_score: squeezeScore,
            signal,
          };
        });
        setFtdItems(normalized);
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

  type SensitivityRow = { wacc_pct: number; values: number[] };
  const sensitivityColumns: DataTableColumn<SensitivityRow>[] = useMemo(() => {
    const multiples = dcfData?.sensitivity.terminal_multiples ?? [];
    const price = dcfData?.price_usd ?? 0;
    return [
      {
        id: "wacc_pct",
        header: "WACC \\ Mult",
        sortable: true,
        accessor: (r) => r.wacc_pct,
        render: (r) => <span className="font-mono font-semibold text-[var(--text-secondary)]">{r.wacc_pct.toFixed(1)}%</span>,
      },
      ...multiples.map((m, idx): DataTableColumn<SensitivityRow> => ({
        id: `m_${idx}`,
        header: `${m.toFixed(1)}x`,
        numeric: true,
        align: "right",
        sortable: true,
        accessor: (r) => r.values[idx] ?? 0,
        render: (r) => {
          const val = r.values[idx] ?? 0;
          const under = val > price;
          return (
            <span
              className={`inline-block rounded-[2px] px-1.5 py-0.5 font-mono tabular-nums ${
                under ? "bg-[var(--bg-flash-up)] font-semibold text-[var(--color-profit)]" : "bg-[var(--bg-flash-down)] text-[var(--color-loss)]"
              }`}
            >
              {formatUsd(val)}
            </span>
          );
        },
      })),
    ];
  }, [dcfData?.sensitivity.terminal_multiples, dcfData?.price_usd]);

  type XbrlRow = ValuationDcfDto["financials_5y"][number];
  const xbrlColumns: DataTableColumn<XbrlRow>[] = useMemo(
    () => [
      {
        id: "year",
        header: "Год",
        sortable: true,
        accessor: (r) => r.year,
        render: (r) => (
          <div className="flex items-center gap-1.5">
            <AssetIcon symbol={dcfData?.ticker ?? search.symbol} size="xs" />
            <span className="font-mono font-semibold text-[var(--text-primary)]">{r.year}</span>
          </div>
        ),
      },
      { id: "revenue_b", header: "Revenue", numeric: true, align: "right", sortable: true, accessor: (r) => r.revenue_b, render: (r) => <span className="font-mono tabular-nums">${r.revenue_b.toFixed(1)}B</span> },
      { id: "ebitda_b", header: "EBITDA", numeric: true, align: "right", sortable: true, accessor: (r) => r.ebitda_b, render: (r) => <span className="font-mono tabular-nums">${r.ebitda_b.toFixed(1)}B</span> },
      { id: "net_income_b", header: "Net Inc.", numeric: true, align: "right", sortable: true, accessor: (r) => r.net_income_b, render: (r) => <span className="font-mono tabular-nums">${r.net_income_b.toFixed(1)}B</span> },
      { id: "operating_cf_b", header: "Oper. CF", numeric: true, align: "right", sortable: true, accessor: (r) => r.operating_cf_b, render: (r) => <span className="font-mono tabular-nums">${r.operating_cf_b.toFixed(1)}B</span> },
      { id: "capex_b", header: "CapEx", numeric: true, align: "right", sortable: true, accessor: (r) => r.capex_b, render: (r) => <span className="font-mono text-[var(--text-secondary)] tabular-nums">-${r.capex_b.toFixed(1)}B</span> },
      { id: "fcf_b", header: "FCF", numeric: true, align: "right", sortable: true, accessor: (r) => r.fcf_b, render: (r) => <span className="font-mono font-semibold text-[var(--color-profit)] tabular-nums">${r.fcf_b.toFixed(1)}B</span> },
      { id: "cash_b", header: "Cash", numeric: true, align: "right", sortable: true, accessor: (r) => r.cash_b, render: (r) => <span className="font-mono tabular-nums">${r.cash_b.toFixed(1)}B</span> },
      { id: "debt_b", header: "Debt", numeric: true, align: "right", sortable: true, accessor: (r) => r.debt_b, render: (r) => <span className="font-mono tabular-nums">${r.debt_b.toFixed(1)}B</span> },
    ],
    [dcfData?.ticker, search.symbol],
  );

  type RvPeerRow = NonNullable<ValuationDcfDto["relative_valuation"]["peers"]>[number];
  const rvColumns: DataTableColumn<RvPeerRow>[] = useMemo(
    () => [
      {
        id: "symbol",
        header: "Компания",
        sortable: true,
        accessor: (p) => `${p.symbol} ${p.name ?? ""}`,
        render: (p) => (
          <div className="flex items-center gap-2">
            <AssetIcon symbol={p.symbol} size="xs" />
            <span className="font-mono font-bold text-[var(--text-primary)]">{p.symbol}</span>
            {p.name ? <span className="truncate text-[11px] text-[var(--text-secondary)]">{p.name}</span> : null}
          </div>
        ),
      },
      { id: "pe", header: "P/E", numeric: true, align: "right", sortable: true, accessor: (p) => Number(p.pe ?? 0), render: (p) => <span className="font-mono tabular-nums">{Number(p.pe ?? 0).toFixed(1)}x</span> },
      { id: "forward_pe", header: "Fwd P/E", numeric: true, align: "right", sortable: true, accessor: (p) => Number(p.forward_pe ?? p.pe * 0.9), render: (p) => <span className="font-mono tabular-nums">{Number(p.forward_pe ?? p.pe * 0.9).toFixed(1)}x</span> },
      { id: "ev_ebitda", header: "EV/EBITDA", numeric: true, align: "right", sortable: true, accessor: (p) => Number(p.ev_ebitda ?? 0), render: (p) => <span className="font-mono tabular-nums">{Number(p.ev_ebitda ?? 0).toFixed(1)}x</span> },
      { id: "p_fcf", header: "P/FCF", numeric: true, align: "right", sortable: true, accessor: (p) => Number(p.p_fcf ?? p.pe * 0.95), render: (p) => <span className="font-mono tabular-nums">{Number(p.p_fcf ?? p.pe * 0.95).toFixed(1)}x</span> },
      { id: "peg", header: "PEG", numeric: true, align: "right", sortable: true, accessor: (p) => Number(p.peg ?? 1.8), render: (p) => <span className="font-mono tabular-nums">{Number(p.peg ?? 1.8).toFixed(2)}</span> },
      { id: "roe_pct", header: "ROE %", numeric: true, align: "right", sortable: true, accessor: (p) => Number(p.roe_pct ?? 0), render: (p) => <span className="font-mono text-[var(--color-profit)] tabular-nums">{Number(p.roe_pct ?? 0).toFixed(1)}%</span> },
      { id: "net_margin_pct", header: "Net Margin", numeric: true, align: "right", sortable: true, accessor: (p) => Number(p.net_margin_pct ?? 0), render: (p) => <span className="font-mono tabular-nums">{Number(p.net_margin_pct ?? 0).toFixed(1)}%</span> },
      { id: "debt_equity", header: "Debt/Eq", numeric: true, align: "right", sortable: true, accessor: (p) => Number(p.debt_equity ?? 0.65), render: (p) => <span className="font-mono tabular-nums">{Number(p.debt_equity ?? 0.65).toFixed(2)}</span> },
      { id: "div_yield_pct", header: "Div Yield", numeric: true, align: "right", sortable: true, accessor: (p) => Number(p.div_yield_pct ?? 0.8), render: (p) => <span className="font-mono tabular-nums">{Number(p.div_yield_pct ?? 0.8).toFixed(2)}%</span> },
    ],
    [],
  );

  const eftsColumns: DataTableColumn<EftsHit>[] = useMemo(
    () => [
      {
        id: "form",
        header: "Форма",
        sortable: true,
        accessor: (h) => h.form,
        render: (h) => (
          <span className="rounded-[2px] border border-[var(--color-primary)]/40 bg-[var(--bg-toolbar)] px-1.5 py-0.5 font-mono text-[10px] font-semibold text-[var(--color-primary)]">
            {h.form}
          </span>
        ),
      },
      {
        id: "entity",
        header: "Эмитент / Тикер",
        sortable: true,
        accessor: (h) => `${h.ticker ?? ""} ${h.entity}`,
        render: (h) => (
          <div className="flex items-center gap-2">
            <AssetIcon symbol={h.ticker || h.entity.slice(0, 4)} size="xs" />
            {h.ticker ? <span className="font-mono font-bold text-[var(--text-primary)]">{h.ticker}</span> : null}
            <span className="truncate text-[11.5px] font-medium text-[var(--text-primary)]">{h.entity}</span>
          </div>
        ),
      },
      {
        id: "filed_at",
        header: "Дата подачи",
        sortable: true,
        align: "right",
        numeric: true,
        accessor: (h) => h.filed_at,
        render: (h) => <span className="font-mono text-[11px] text-[var(--text-secondary)] tabular-nums">{h.filed_at}</span>,
      },
      {
        id: "snippet",
        header: "Фрагмент отчёта SEC",
        sortable: false,
        accessor: (h) => h.snippet,
        render: (h) => <span className="line-clamp-1 text-[11px] text-[var(--text-secondary)]">{h.snippet}</span>,
      },
    ],
    [],
  );

  const ftdColumns: DataTableColumn<FtdRow>[] = useMemo(
    () => [
      {
        id: "symbol",
        header: "Тикер",
        sortable: true,
        accessor: (r) => `${r.symbol} ${r.name}`,
        render: (r) => (
          <div className="flex items-center gap-2">
            <AssetIcon symbol={r.symbol} size="xs" />
            <span className="font-mono font-bold text-[var(--text-primary)]">{r.symbol}</span>
            <span className="truncate text-[11px] text-[var(--text-secondary)]">{r.name}</span>
          </div>
        ),
      },
      {
        id: "short_volume_pct",
        header: "FINRA Short Vol %",
        numeric: true,
        align: "right",
        sortable: true,
        accessor: (r) => Number(r.short_volume_pct ?? r.short_vol_pct ?? 0),
        render: (r) => {
          const val = r?.short_volume_pct ?? r?.short_vol_pct;
          const num = val != null && Number.isFinite(Number(val)) ? Number(val) : null;
          return (
            <span className={`font-mono tabular-nums ${num != null && num >= 55 ? "font-semibold text-[var(--color-loss)]" : ""}`}>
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
        accessor: (r) => Number(r.ftd_value_m ?? (r.ftd_usd ? r.ftd_usd / 1_000_000 : 0)),
        render: (r) => {
          const val = r?.ftd_value_m ?? (r?.ftd_usd != null ? r.ftd_usd / 1_000_000 : null);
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
        accessor: (r) => Number(r.days_to_cover ?? 0),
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
        accessor: (r) => Number(r.squeeze_score ?? 0),
        render: (r) => {
          const score = Number(r?.squeeze_score ?? 0);
          return (
            <span
              className={`rounded-[2px] border px-1.5 py-0.5 font-mono text-[10.5px] font-semibold tabular-nums ${
                score >= 75
                  ? "border-[var(--color-loss)]/40 bg-[var(--bg-flash-down)] text-[var(--color-loss)]"
                  : score >= 55
                    ? "border-[var(--color-warning)]/40 bg-[var(--bg-toolbar)] text-[var(--color-warning)]"
                    : "border-[var(--border-subtle)] bg-[var(--bg-toolbar)] text-[var(--text-secondary)]"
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
        sortable: true,
        accessor: (r) => r.signal ?? "",
        render: (r) => <span className="text-[11px] text-[var(--text-secondary)]">{r.signal || "—"}</span>,
      },
    ],
    [],
  );

  const ftdChartOption = useMemo(() => {
    const top = ftdItems.slice(0, 12);
    return {
      tooltip: { trigger: "axis" as const },
      legend: {
        top: 0,
        right: 8,
        textStyle: { fontSize: 10.5 },
        data: ["FTD ($M)", "Short Squeeze Score"],
      },
      grid: { left: 52, right: 44, top: 32, bottom: 26, containLabel: true },
      xAxis: { type: "category" as const, data: top.map((r) => r.symbol) },
      yAxis: [
        {
          type: "value" as const,
          name: "FTD ($M)",
          axisLabel: { formatter: (v: number) => `$${v}M` },
        },
        {
          type: "value" as const,
          name: "Score",
          min: 0,
          max: 100,
          splitLine: { show: false },
          axisLabel: { formatter: (v: number) => `${v}` },
        },
      ],
      series: [
        {
          name: "FTD ($M)",
          type: "bar" as const,
          yAxisIndex: 0,
          barMaxWidth: 28,
          data: top.map((r) => Number(r.ftd_value_m ?? (r.ftd_usd ? r.ftd_usd / 1_000_000 : 0))),
          itemStyle: { color: "#E11D48", borderRadius: [2, 2, 0, 0] },
        },
        {
          name: "Short Squeeze Score",
          type: "line" as const,
          yAxisIndex: 1,
          smooth: false,
          symbol: "circle",
          symbolSize: 6,
          data: top.map((r) => Number(r.squeeze_score ?? 0)),
          lineStyle: { color: "#2563EB", width: 2 },
          itemStyle: { color: "#2563EB" },
        },
      ],
    };
  }, [ftdItems]);

  return (
    <div
      className="space-y-2"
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
                className="h-[var(--control-sm)] w-24 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 font-mono text-[11.5px] uppercase text-[var(--text-primary)] outline-none focus:border-[var(--color-primary)]"
              />
              <button
                type="submit"
                className="ht-pressable h-[var(--control-sm)] rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2 text-[11px] font-medium text-[var(--text-primary)] hover:border-[var(--color-primary)]"
              >
                Открыть
              </button>
            </form>
            <button
              type="button"
              disabled={pdfBusy}
              onClick={() => void handleDownloadPdf()}
              className="ht-pressable inline-flex h-[var(--control-sm)] items-center gap-1 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2.5 text-[11px] font-medium text-[var(--text-primary)] hover:border-[var(--color-primary)] disabled:opacity-55"
              title="Скачать Equity Research One-Pager / Tear Sheet PDF (⌘P)"
            >
              <Download className="size-3.5 text-[var(--color-primary)]" />
              <span>Tear Sheet PDF (⌘P)</span>
            </button>
          </div>
        }
      />

      {/* Tabs + Quick Ticker Bar */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1.5">
        <div className="flex flex-wrap items-center gap-1">
          {[
            { id: "dcf" as const, label: "Авто-DCF / Reverse-DCF и XBRL", icon: Sliders },
            { id: "rv" as const, label: "Конкуренты (Relative Valuation)", icon: Scale },
            { id: "efts" as const, label: "SEC EFTS Радар и 10-K Risk Diff", icon: FileSearch },
            { id: "ftd" as const, label: "Short Squeeze и SEC FTD", icon: Flame },
            { id: "sec_events" as const, label: "SEC События (Form 4 / Долг / 703 / 8-K)", icon: AlertTriangle },
          ].map((t) => {
            const Icon = t.icon;
            const active = search.tab === t.id;
            return (
              <button
                key={t.id}
                type="button"
                onClick={() => updateSearch({ tab: t.id })}
                className={`ht-pressable inline-flex h-[var(--control-sm)] items-center gap-1.5 rounded-[4px] border px-2.5 text-[11.5px] font-medium ${
                  active
                    ? "border-[var(--color-primary)] bg-[var(--color-primary)] text-white"
                    : "border-transparent text-[var(--text-secondary)] hover:bg-[var(--bg-toolbar)] hover:text-[var(--text-primary)]"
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
                  ? "border-[var(--color-primary)] bg-[var(--color-primary)] text-white"
                  : "border-[var(--border-subtle)] bg-[var(--bg-toolbar)] text-[var(--text-secondary)]"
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
                  cls: dcfData.dcf.upside_pct >= 0 ? "text-[var(--color-profit)]" : "text-[var(--color-loss)]",
                },
                {
                  label: "Потенциал (Upside)",
                  val: `${dcfData.dcf.upside_pct >= 0 ? "+" : ""}${dcfData.dcf.upside_pct.toFixed(1)}%`,
                  cls: dcfData.dcf.upside_pct >= 0 ? "text-[var(--color-profit)]" : "text-[var(--color-loss)]",
                },
                {
                  label: "Запас прочности (MoS)",
                  val: `${dcfData.dcf.margin_of_safety_pct >= 0 ? "+" : ""}${dcfData.dcf.margin_of_safety_pct.toFixed(1)}%`,
                  cls: dcfData.dcf.margin_of_safety_pct >= 15 ? "text-[var(--color-profit)]" : "text-[var(--color-warning)]",
                },
                {
                  label: "Reverse-DCF CAGR",
                  val: `${dcfData.dcf.reverse_dcf_implied_cagr_pct.toFixed(1)}%`,
                  cls: "text-[var(--color-primary)]",
                },
                {
                  label: "Enterprise Value",
                  val: `$${dcfData.dcf.enterprise_value_b.toFixed(1)}B`,
                  cls: "text-[var(--text-primary)]",
                },
              ].map((k) => (
                <div key={k.label} className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5">
                  <div className="text-[10px] text-[var(--text-secondary)]">{k.label}</div>
                  <div className={`font-mono text-[15px] font-bold tabular-nums ${k.cls}`}>{k.val}</div>
                </div>
              ))}
            </div>

            <div className="grid grid-cols-1 gap-2 lg:grid-cols-12">
              {/* Sliders */}
              <div className="space-y-3 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 lg:col-span-4">
                <div className="border-b border-[var(--border-subtle)] pb-1.5 text-[12px] font-semibold text-[var(--text-primary)]">
                  Параметры DCF ({dcfData.entity_name})
                </div>
                <label className="block space-y-0.5">
                  <div className="flex justify-between text-[11px] text-[var(--text-secondary)]">
                    <span>WACC (ставка дисконтирования)</span>
                    <span className="font-mono font-semibold text-[var(--text-primary)]">{waccPct.toFixed(1)}%</span>
                  </div>
                  <input type="range" min={5} max={18} step={0.5} value={waccPct} onChange={(e) => setWaccPct(Number(e.target.value))} className="w-full accent-[var(--color-primary)]" />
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
                    className="w-full accent-[var(--color-primary)]"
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
                    className="w-full accent-[var(--color-primary)]"
                  />
                </label>
                <label className="block space-y-0.5">
                  <div className="flex justify-between text-[11px] text-[var(--text-secondary)]">
                    <span>Terminal Multiple (EV/FCF)</span>
                    <span className="font-mono font-semibold text-[var(--text-primary)]">{termMult.toFixed(1)}x</span>
                  </div>
                  <input type="range" min={8} max={35} step={1} value={termMult} onChange={(e) => setTermMult(Number(e.target.value))} className="w-full accent-[var(--color-primary)]" />
                </label>

                <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2 text-[11px] text-[var(--text-secondary)]">
                  <span className="font-semibold text-[var(--text-primary)]">Reverse-DCF: </span>
                  рынок сейчас закладывает в цену темп роста FCF{" "}
                  <b className="font-mono text-[var(--color-primary)]">{dcfData.dcf.reverse_dcf_implied_cagr_pct.toFixed(1)}%/год</b> на 5 лет.
                </div>
              </div>

              {/* Sensitivity Table + 5Y SEC XBRL */}
              <div className="space-y-2 lg:col-span-8">
                <DataTable
                  tableId="valuation-sensitivity-v1"
                  data={dcfData.sensitivity.rows}
                  columns={sensitivityColumns}
                  getRowId={(row) => String(row.wacc_pct)}
                  searchable
                  searchPlaceholder="Фильтр по WACC…"
                  toolbarLeft={
                    <span className="text-[12px] font-semibold text-[var(--text-primary)]">
                      Матрица чувствительности Fair Value ($): WACC × Terminal Multiple
                    </span>
                  }
                  onRowClick={(row) => setWaccPct(row.wacc_pct)}
                />

                {/* 5Y SEC XBRL Financial Statements */}
                <DataTable
                  tableId="valuation-xbrl-5y-v1"
                  data={dcfData.financials_5y}
                  columns={xbrlColumns}
                  getRowId={(st) => String(st.year)}
                  searchable
                  searchPlaceholder="Поиск по годам XBRL…"
                  enableExport
                  exportFilename={`huseynovlar-xbrl-${dcfData.ticker}.csv`}
                  toolbarLeft={
                    <span className="text-[12px] font-semibold text-[var(--text-primary)]">
                      Отчётность SEC EDGAR XBRL (5 лет, $B): Income / Cash Flow / Balance
                    </span>
                  }
                  onRowClick={() => void navigate({ to: "/markets/$symbol", params: { symbol: dcfData.ticker } })}
                />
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
          <DataTable
            tableId="valuation-rv-peers-v1"
            data={dcfData.relative_valuation.peers ?? []}
            columns={rvColumns}
            getRowId={(p) => p.symbol}
            searchable
            searchPlaceholder="Поиск конкурента по тикеру или названию…"
            enableExport
            exportFilename={`huseynovlar-rv-${dcfData.ticker}.csv`}
            enableColumnManager
            rowClassName={(p) =>
              p.symbol.toUpperCase() === dcfData.ticker.toUpperCase()
                ? "bg-[var(--bg-toolbar)] font-semibold"
                : undefined
            }
            toolbarLeft={
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-[12px] font-semibold text-[var(--text-primary)]">
                  Сравнение конкурентов (Relative Valuation / RV) — {dcfData.ticker} vs Сектор
                </span>
                <span className="font-mono text-[10.5px] text-[var(--text-secondary)]">
                  Медиана сектора: P/E {dcfData.relative_valuation.sector_median?.pe?.toFixed(1) ?? "22.4"}x · EV/EBITDA{" "}
                  {dcfData.relative_valuation.sector_median?.ev_ebitda?.toFixed(1) ?? "14.8"}x
                </span>
              </div>
            }
            onRowClick={(p) => void navigate({ to: "/markets/$symbol", params: { symbol: p.symbol } })}
          />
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
              <div className="space-y-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] pb-2">
                  <div className="flex items-center gap-2">
                    <AlertTriangle className="size-4 text-[var(--color-warning)]" />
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
                    className="ht-pressable inline-flex h-[var(--control-sm)] items-center gap-1 rounded-[4px] border border-[var(--color-primary)] bg-[var(--color-primary)] px-2.5 text-[11px] font-medium text-white"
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
                      className="rounded-[4px] border border-[var(--color-loss)]/30 bg-[var(--bg-flash-down)] px-2.5 py-1.5 text-[11.5px] text-[var(--text-primary)]"
                    >
                      <span className="mr-1.5 font-mono font-bold text-[var(--color-loss)]">+ NEW:</span>
                      {risk}
                    </div>
                  ))}
                </div>
              </div>
            );
          })() : null}

          <div className="grid grid-cols-1 gap-2 lg:grid-cols-12">
            <div className={selectedEftsHit ? "lg:col-span-8" : "lg:col-span-12"}>
              <div className="mb-2 flex flex-wrap items-center justify-between gap-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2">
                <div className="flex flex-wrap items-center gap-1">
                  {EFTS_PRESETS.map((p) => (
                    <button
                      key={p.id}
                      type="button"
                      onClick={() => updateSearch({ preset: p.id })}
                      className={`ht-pressable h-6 rounded-[4px] border px-2 text-[11px] font-medium ${
                        search.preset === p.id
                          ? "border-[var(--color-primary)] bg-[var(--color-primary)] text-white"
                          : "border-[var(--border-subtle)] bg-[var(--bg-toolbar)] text-[var(--text-secondary)]"
                      }`}
                    >
                      {p.label}
                    </button>
                  ))}
                </div>
                <div className="relative w-64">
                  <Search className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-[var(--text-secondary)]" />
                  <input
                    value={search.q}
                    onChange={(e) => updateSearch({ q: e.target.value })}
                    placeholder="Полнотекстовый поиск SEC EFTS…"
                    className="h-[var(--control-sm)] w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] pr-2 pl-7 text-[11.5px] text-[var(--text-primary)] outline-none focus:border-[var(--color-primary)]"
                  />
                </div>
              </div>

              <DataTable
                tableId="valuation-sec-efts-v1"
                data={eftsHits}
                columns={eftsColumns}
                getRowId={(h) => h.id}
                loading={loadingEfts}
                searchable
                searchPlaceholder="Фильтр по форме, эмитенту или тексту…"
                enableExport
                exportFilename="huseynovlar-sec-efts.csv"
                enableColumnManager
                maxHeight={420}
                emptyText="По запросу SEC EFTS отчёты не найдены"
                rowClassName={(h) =>
                  selectedEftsHit?.id === h.id ? "bg-[var(--bg-toolbar)]" : undefined
                }
                onRowClick={(h) => setSelectedEftsHit(h)}
              />
            </div>

            {selectedEftsHit ? (
              <div className="flex flex-col gap-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 lg:col-span-4">
                <div className="flex items-start justify-between gap-2 border-b border-[var(--border-subtle)] pb-2">
                  <div className="flex min-w-0 items-center gap-2">
                    <AssetIcon symbol={selectedEftsHit.ticker || selectedEftsHit.entity.slice(0, 4)} size="md" />
                    <div className="min-w-0">
                      <div className="truncate text-[12.5px] font-semibold text-[var(--text-primary)]">
                        {selectedEftsHit.entity}
                      </div>
                      <div className="flex items-center gap-1.5 font-mono text-[10.5px] text-[var(--text-secondary)]">
                        <span className="rounded-[2px] border border-[var(--color-primary)]/40 bg-[var(--bg-toolbar)] px-1 text-[var(--color-primary)]">
                          {selectedEftsHit.form}
                        </span>
                        <span>{selectedEftsHit.filed_at}</span>
                      </div>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => setSelectedEftsHit(null)}
                    aria-label="Закрыть инспектор"
                    className="ht-pressable inline-flex size-6 shrink-0 items-center justify-center rounded-[4px] border border-transparent text-[var(--text-secondary)] hover:border-[var(--border-subtle)] hover:bg-[var(--bg-surface)] hover:text-[var(--text-primary)]"
                    title="Закрыть (Esc)"
                  >
                    <X className="size-3.5" />
                  </button>
                </div>

                <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2.5 text-[11.5px] leading-relaxed text-[var(--text-secondary)]">
                  {selectedEftsHit.snippet}
                </div>

                <div className="mt-auto flex flex-wrap items-center gap-1.5 pt-2">
                  {selectedEftsHit.ticker ? (
                    <button
                      type="button"
                      onClick={() => void navigate({ to: "/markets/$symbol", params: { symbol: selectedEftsHit.ticker! } })}
                      className="ht-pressable inline-flex h-[var(--control-sm)] items-center gap-1 rounded-[4px] border border-[var(--color-primary)] bg-[var(--color-primary)] px-2.5 text-[11px] font-medium text-white"
                    >
                      <span>Открыть график {selectedEftsHit.ticker}</span>
                    </button>
                  ) : null}
                  <button
                    type="button"
                    onClick={() =>
                      openAiDrawer({
                        pageRoute: "/valuation",
                        entityLabel: `SEC ${selectedEftsHit.form} — ${selectedEftsHit.entity}`,
                        symbol: selectedEftsHit.ticker,
                        initialQuestion: `Разбери отчёт SEC ${selectedEftsHit.form} (${selectedEftsHit.entity}, ${selectedEftsHit.filed_at}): ${selectedEftsHit.snippet}`,
                        autoRun: true,
                      })
                    }
                    className="ht-pressable inline-flex h-[var(--control-sm)] items-center gap-1 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2.5 text-[11px] font-medium text-[var(--text-primary)] hover:border-[var(--color-primary)]"
                  >
                    <Bot className="size-3.5 text-[var(--color-primary)]" />
                    <span>AI-разбор</span>
                  </button>
                  {selectedEftsHit.url ? (
                    <a
                      href={selectedEftsHit.url}
                      target="_blank"
                      rel="noreferrer"
                      className="ht-pressable inline-flex h-[var(--control-sm)] items-center gap-1 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2.5 text-[11px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                    >
                      <ExternalLink className="size-3.5" />
                      <span>SEC EDGAR</span>
                    </a>
                  ) : null}
                </div>
              </div>
            ) : null}
          </div>
        </div>
      ) : null}

      {/* TAB 4: SHORT SQUEEZE / FTD */}
      {search.tab === "ftd" ? (
        <div className="space-y-2">
          {ftdItems.length > 0 ? (
            <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
              <div className="mb-1 text-[12px] font-semibold text-[var(--text-primary)]">
                Всплески SEC Fails-to-Deliver ($M) и Short Squeeze Score
              </div>
              <EChartBox height={240} option={ftdChartOption} />
            </div>
          ) : null}
          <DataTable
            tableId="valuation-ftd-v1"
            data={ftdItems}
            columns={ftdColumns}
            getRowId={(r) => r.symbol}
            loading={loadingFtd}
            searchable
            searchPlaceholder="Поиск тикера или сигнала…"
            enableExport
            exportFilename="huseynovlar-sec-ftd-short-squeeze.csv"
            enableColumnManager
            maxHeight={380}
            onRowClick={(r) => void navigate({ to: "/markets/$symbol", params: { symbol: r.symbol } })}
          />
        </div>
      ) : null}

      {/* TAB 5: SEC EDGAR EVENTS (Form 4 Cluster / Debt Wall / Buybacks 703 / Material 8-K) */}
      {search.tab === "sec_events" ? (
        <SecIssuerEventsPanel symbol={search.symbol || "AAPL"} />
      ) : null}

      {contextMenuNode}
    </div>
  );
}
