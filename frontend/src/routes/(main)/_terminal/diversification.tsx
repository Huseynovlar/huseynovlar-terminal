import { useCallback, useEffect, useMemo, useState } from "react";

import { createFileRoute, useNavigate } from "@tanstack/react-router";
import {
  AlertTriangle,
  ArrowRight,
  BarChart3,
  Download,
  FileSpreadsheet,
  Layers,
  PieChart,
  Scale,
  ShieldAlert,
  Sliders,
  Sparkles,
  Upload,
} from "lucide-react";

import {
  AssetIcon,
  DataTable,
  type DataTableColumn,
  PageHeader,
  SegmentedTabs,
  SplitViewInspector,
  TerminalModal,
  TerminalSkeleton,
  useContextMenu,
} from "@/components/core";
import { buildDiversificationContextMenu } from "@/components/core/context-menu-builders";
import { EChartBox } from "@/components/pro/EChartBox";
import { notify } from "@/components/ui/toast";
import { apiRequest } from "@/framework/api-client";
import { useQuantStream } from "@/framework/use-quant-stream";
import { exportFile } from "@/lib/export-file";
import { formatUsd } from "@/lib/format-currency";

import { EtfDeepComparePanel } from "@/components/pro/EtfDeepComparePanel";

type DivTab = "overlap" | "compare" | "lookthrough" | "scorecard" | "whatif" | "stress" | "backtest" | "rebalance";

export const Route = createFileRoute("/(main)/_terminal/diversification")({
  validateSearch: (search: Record<string, unknown>) => ({
    tab: (typeof search.tab === "string" ? search.tab : "overlap") as DivTab,
    funds: typeof search.funds === "string" ? search.funds : "SPY,QQQ,TLT,GLD",
    period: typeof search.period === "string" ? search.period : "5Y",
  }),
  component: DiversificationPage,
});

const AVAILABLE_FUNDS = ["SPY", "VOO", "QQQ", "VTI", "SCHD", "XLK", "GLD", "TLT", "BND", "VXUS", "BTC", "SGOV"];

interface OverlapResponse {
  funds: string[];
  average_overlap_pct: number;
  redundancy_band: string;
  redundancy_label: string;
  shared_holdings_count: number;
  unique_holdings_count: number;
  matrix: number[][];
  fund_cards: Array<{
    symbol: string;
    fund_name: string;
    source: string;
    as_of_date: string;
    aum_usd: number;
    expense_ratio_pct: number;
    dividend_yield_pct: number;
    top10_pct: number;
    holdings_count: number;
    region: string;
    ann_return_pct: number;
    ann_vol_pct: number;
    max_dd_pct: number;
    sharpe: number;
    corr_spy_1y: number;
  }>;
  holdings: Array<{
    ticker: string;
    name: string;
    sector: string;
    country: string;
    asset_class: string;
    present_in: number;
    is_shared: boolean;
    overlap_weight: number;
    max_weight: number;
    weights: Record<string, number>;
  }>;
}

interface LookthroughResponse {
  total_capital_usd: number;
  allocations: Array<{ symbol: string; weight_pct: number; source: string; value_usd: number }>;
  lookthrough: {
    companies: Array<{ ticker: string; name: string; sector: string; country: string; weight_pct: number; value_usd: number; sources: string[] }>;
    sectors: Array<{ name: string; weight_pct: number; value_usd: number }>;
    asset_classes: Array<{ name: string; weight_pct: number; value_usd: number }>;
    countries: Array<{ name: string; weight_pct: number; value_usd: number }>;
    currencies: Array<{ name: string; weight_pct: number; value_usd: number }>;
    styles: Array<{ name: string; weight_pct: number; value_usd: number }>;
    beta_spy: number;
    bond_duration_years: number;
    estimated_annual_dividend_usd: number;
    portfolio_dividend_yield_pct: number;
  };
  scorecard: {
    score: number;
    hhi: number;
    effective_n: number;
    diversification_ratio: number;
    expected_return_pct: number;
    annual_volatility_pct: number;
    sharpe: number;
    cvar_95_pct: number;
    warnings: Array<{ severity: string; title: string; detail: string }>;
    risk_contribution: Array<{ symbol: string; weight_pct: number; risk_contrib_pct: number; cvar_contrib_usd: number }>;
    symbols: string[];
    normal_correlation: number[][];
    downside_correlation: number[][];
  };
  stress_tests: Array<{
    id: string;
    scenario: string;
    drawdown_pct: number;
    drawdown_usd: number;
    recovery_months: number;
    most_vulnerable_asset: string;
    most_vulnerable_impact_pct: number;
  }>;
  hedging_finder: Array<{
    symbol: string;
    name: string;
    asset_class: string;
    downside_corr: number;
    normal_corr: number;
    ann_return_pct: number;
    ann_vol_pct: number;
    dividend_yield_pct: number;
  }>;
  optimizer: {
    equal_weight: Record<string, number>;
    risk_parity: Record<string, number>;
    min_variance: Record<string, number>;
    max_sharpe: Record<string, number>;
    efficient_frontier: Array<{ vol_pct: number; return_pct: number; sharpe: number }>;
    current_point: { vol_pct: number; return_pct: number; sharpe: number };
  };
}

interface BacktestResponse {
  years: number;
  rebalance: string;
  inflation_adjusted: boolean;
  benchmark_label: string;
  portfolio: {
    final_value_usd: number;
    total_contributed_usd: number;
    cagr_pct: number;
    real_return_pct: number;
    max_dd_pct: number;
    worst_year_pct: number;
    sharpe: number;
    sortino: number;
    curve: Array<{ date: string; value_usd: number; drawdown_pct: number }>;
  };
  benchmark: {
    final_value_usd: number;
    cagr_pct: number;
    max_dd_pct: number;
    sharpe: number;
    curve: Array<{ date: string; value_usd: number }>;
  };
}

interface RebalanceResponse {
  buy_only: boolean;
  current_total_usd: number;
  new_cash_usd: number;
  future_total_usd: number;
  trades: Array<{
    symbol: string;
    action: "BUY" | "SELL" | "HOLD";
    current_usd: number;
    target_pct: number;
    post_trade_pct: number;
    trade_usd: number;
    shares: number;
    price_usd: number;
  }>;
}

function DiversificationPage() {
  const navigate = useNavigate();
  const search = Route.useSearch();
  const activeTab = search.tab;
  const selectedFunds = useMemo(
    () =>
      search.funds
        .split(",")
        .map((s) => s.trim().toUpperCase())
        .filter(Boolean)
        .slice(0, 12),
    [search.funds],
  );

  const [overlap, setOverlap] = useState<OverlapResponse | null>(null);
  const [lt, setLt] = useState<LookthroughResponse | null>(null);
  const [backtest, setBacktest] = useState<BacktestResponse | null>(null);
  const [rebalance, setRebalance] = useState<RebalanceResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [sortBy, setSortBy] = useState("overlap_weight");
  const [sortDir, setSortDir] = useState<"asc" | "desc">("desc");

  // What-If weights
  const [capitalUsd, setCapitalUsd] = useState(100_000);
  const [weights, setWeights] = useState<Record<string, number>>(() => {
    const eq = Math.round(100 / Math.max(1, selectedFunds.length));
    return Object.fromEntries(selectedFunds.map((s) => [s, eq]));
  });

  // Backtester controls
  const [btInitial, setBtInitial] = useState(10_000);
  const [btDca, setBtDca] = useState(500);
  const [btYears, setBtYears] = useState(5);
  const [btRebal, setBtRebal] = useState("quarterly");
  const [btCpi, setBtCpi] = useState(false);
  const [btBench, setBtBench] = useState("SPY");

  // Rebalance controls
  const [newCash, setNewCash] = useState(5000);
  const [buyOnly, setBuyOnly] = useState(true);

  // CSV Import Modal
  const [csvModalOpen, setCsvModalOpen] = useState(false);
  const [csvSym, setCsvSym] = useState("VWCE");
  const [csvName, setCsvName] = useState("Vanguard FTSE All-World UCITS");
  const [csvText, setCsvText] = useState("ticker,name,weight,sector,country\nAAPL,Apple Inc.,4.1,Technology,US\nMSFT,Microsoft Corp.,3.7,Technology,US\nNVDA,NVIDIA Corp.,3.4,Technology,US\n");

  const [inspectedItem, setInspectedItem] = useState<{
    title: string;
    subtitle?: string;
    symbol?: string;
    metrics: Array<{ label: string; value: string }>;
    description?: string;
  } | null>(null);

  const { openMenu, contextMenuNode } = useContextMenu();

  const setTab = (tab: DivTab) => {
    setInspectedItem(null);
    void navigate({ to: "/diversification", search: { ...search, tab }, replace: true });
  };

  const toggleFund = (sym: string) => {
    const exists = selectedFunds.includes(sym);
    let next = exists ? selectedFunds.filter((f) => f !== sym) : [...selectedFunds, sym];
    if (next.length < 2) {
      notify.info("Минимум 2 фонда", "Для расчёта Overlap выберите от 2 до 12 фондов");
      return;
    }
    if (next.length > 12) next = next.slice(0, 12);
    const eq = Math.round(100 / next.length);
    setWeights(Object.fromEntries(next.map((f) => [f, eq])));
    void navigate({ to: "/diversification", search: { ...search, funds: next.join(",") }, replace: true });
  };

  const downloadPdf = useCallback(async () => {
    try {
      const resp = await apiRequest<Blob>(
        `/pro-analytics/diversification/pdf?funds=${encodeURIComponent(selectedFunds.join(","))}&capital_usd=${capitalUsd}`,
        { responseType: "blob" } as never,
      );
      await exportFile(resp, `huseynovlar-diversification-${selectedFunds.join("-")}.pdf`, "application/pdf");
      notify.success("PDF-отчёт сохранён", "Многостраничный отчёт Huseynovlar Terminal готов");
    } catch {
      notify.error("Ошибка экспорта PDF");
    }
  }, [capitalUsd, selectedFunds]);

  useEffect(() => {
    const onPdf = () => void downloadPdf();
    window.addEventListener("ht:export-pdf", onPdf);
    return () => window.removeEventListener("ht:export-pdf", onPdf);
  }, [downloadPdf]);

  const [quantTick, setQuantTick] = useState(0);
  useQuantStream((evt) => {
    if (evt.type === "quant_signal" && (!evt.data?.domain || evt.data.domain === "diversification" || evt.data.domain === "portfolio")) {
      setQuantTick((n) => n + 1);
    }
  });

  // Load Overlap + Look-Through + Scorecard
  useEffect(() => {
    let cancelled = false;
    if (quantTick === 0) setLoading(true);
    const allocs = selectedFunds.map((sym) => ({
      symbol: sym,
      weight_pct: weights[sym] ?? Math.round(100 / selectedFunds.length),
      source: "ETF",
    }));

    void Promise.all([
      apiRequest<OverlapResponse>(
        `/pro-analytics/diversification/overlap?funds=${encodeURIComponent(selectedFunds.join(","))}&sort_by=${sortBy}&sort_dir=${sortDir}`,
      ),
      apiRequest<LookthroughResponse>("/pro-analytics/diversification/lookthrough", {
        method: "POST",
        body: JSON.stringify({ allocations: allocs, total_capital_usd: capitalUsd, include_mt5_and_manual: false }),
      }),
    ])
      .then(([ovRes, ltRes]) => {
        if (cancelled) return;
        setOverlap(ovRes);
        setLt(ltRes);
      })
      .catch(() => undefined)
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedFunds, sortBy, sortDir, capitalUsd, weights, quantTick]);

  // Load Backtest when on backtest tab
  useEffect(() => {
    if (activeTab !== "backtest") return;
    let cancelled = false;
    const allocs = selectedFunds.map((sym) => ({
      symbol: sym,
      weight_pct: weights[sym] ?? Math.round(100 / selectedFunds.length),
    }));
    void apiRequest<BacktestResponse>("/pro-analytics/diversification/backtest", {
      method: "POST",
      body: JSON.stringify({
        allocations: allocs,
        initial_capital: btInitial,
        monthly_dca: btDca,
        years: btYears,
        rebalance: btRebal,
        inflation_adjust: btCpi,
        benchmark: btBench,
      }),
    })
      .then((res) => {
        if (!cancelled) setBacktest(res);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [activeTab, selectedFunds, weights, btInitial, btDca, btYears, btRebal, btCpi, btBench]);

  // Load Rebalance when on rebalance tab
  useEffect(() => {
    if (activeTab !== "rebalance") return;
    let cancelled = false;
    const curPositions = selectedFunds.map((sym, idx) => ({
      symbol: sym,
      value_usd: Math.round((capitalUsd / selectedFunds.length) * (idx === 0 ? 1.25 : 0.92)),
      price_usd: sym === "SPY" ? 604 : sym === "QQQ" ? 518 : sym === "GLD" ? 252 : sym === "TLT" ? 94 : 110,
    }));
    void apiRequest<RebalanceResponse>("/pro-analytics/diversification/rebalance", {
      method: "POST",
      body: JSON.stringify({
        current_positions: curPositions,
        target_weights: weights,
        new_cash_usd: newCash,
        buy_only: buyOnly,
      }),
    })
      .then((res) => {
        if (!cancelled) setRebalance(res);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [activeTab, selectedFunds, weights, capitalUsd, newCash, buyOnly]);

  const handleCsvImport = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      const res = await apiRequest<{ symbol: string; holdings_count: number }>("/pro-analytics/diversification/import-csv", {
        method: "POST",
        body: JSON.stringify({ symbol: csvSym, fund_name: csvName, csv_text: csvText }),
      });
      notify.success("ETF импортирован", `${res.symbol}: ${res.holdings_count} бумаг добавлено в локальную базу`);
      setCsvModalOpen(false);
      if (!selectedFunds.includes(res.symbol)) toggleFund(res.symbol);
    } catch {
      notify.error("Ошибка импорта CSV", "Проверьте формат колонок ticker, name, weight");
    }
  };

  const overlapColumns: DataTableColumn<OverlapResponse["holdings"][number]>[] = useMemo(
    () => [
      {
        id: "ticker",
        header: "Тикер",
        sortable: true,
        accessor: (r) => r.ticker,
        render: (r) => (
          <div className="flex items-center gap-1.5">
            <AssetIcon symbol={r.ticker} size="xs" />
            <span className="font-mono font-semibold text-[var(--color-primary)]">{r.ticker}</span>
          </div>
        ),
      },
      { id: "name", header: "Компания / Актив", sortable: true, accessor: (r) => r.name },
      { id: "sector", header: "Сектор", sortable: true, accessor: (r) => r.sector },
      { id: "country", header: "Страна", sortable: true, accessor: (r) => r.country },
      {
        id: "overlap_weight",
        header: "Overlap %",
        numeric: true,
        align: "right",
        sortable: true,
        accessor: (r) => r.overlap_weight,
        render: (r) => (
          <span className={`font-mono tabular-nums ${r.is_shared ? "font-semibold text-[var(--color-warning)]" : "text-[var(--text-secondary)]"}`}>
            {r.overlap_weight.toFixed(2)}%
          </span>
        ),
      },
      ...selectedFunds.map(
        (sym): DataTableColumn<OverlapResponse["holdings"][number]> => ({
          id: sym,
          header: `${sym} %`,
          numeric: true,
          align: "right",
          sortable: true,
          accessor: (r) => r.weights[sym] ?? 0,
          render: (r) => <span className="font-mono tabular-nums">{(r.weights[sym] ?? 0).toFixed(2)}%</span>,
        }),
      ),
    ],
    [selectedFunds],
  );

  const fundCardsColumns: DataTableColumn<OverlapResponse["fund_cards"][number]>[] = useMemo(
    () => [
      {
        id: "symbol",
        header: "Фонд",
        sortable: true,
        accessor: (fc) => `${fc.symbol} ${fc.fund_name}`,
        render: (fc) => (
          <div className="flex items-center gap-2">
            <AssetIcon symbol={fc.symbol} size="xs" />
            <div className="min-w-0">
              <div className="font-mono font-semibold text-[var(--color-primary)]">{fc.symbol}</div>
              <div className="truncate font-sans text-[10px] font-normal text-[var(--text-secondary)]">{fc.fund_name}</div>
            </div>
          </div>
        ),
      },
      { id: "aum_usd", header: "AUM", numeric: true, align: "right", sortable: true, accessor: (fc) => fc.aum_usd, render: (fc) => <span className="font-mono tabular-nums">${(fc.aum_usd / 1e9).toFixed(1)}B</span> },
      { id: "expense_ratio_pct", header: "ER %", numeric: true, align: "right", sortable: true, accessor: (fc) => fc.expense_ratio_pct, render: (fc) => <span className="font-mono tabular-nums">{fc.expense_ratio_pct.toFixed(2)}%</span> },
      { id: "top10_pct", header: "Top-10 %", numeric: true, align: "right", sortable: true, accessor: (fc) => fc.top10_pct, render: (fc) => <span className="font-mono tabular-nums">{fc.top10_pct.toFixed(1)}%</span> },
      { id: "sharpe", header: "Sharpe", numeric: true, align: "right", sortable: true, accessor: (fc) => fc.sharpe, render: (fc) => <span className="font-mono text-[var(--color-profit)] tabular-nums">{fc.sharpe.toFixed(2)}</span> },
      { id: "max_dd_pct", header: "Max DD", numeric: true, align: "right", sortable: true, accessor: (fc) => fc.max_dd_pct, render: (fc) => <span className="font-mono text-[var(--color-loss)] tabular-nums">{fc.max_dd_pct.toFixed(1)}%</span> },
      { id: "as_of_date", header: "As of", align: "right", sortable: true, accessor: (fc) => fc.as_of_date, render: (fc) => <span className="font-mono text-[var(--text-secondary)] tabular-nums">{fc.as_of_date}</span> },
    ],
    [],
  );

  const lookthroughCompaniesColumns: DataTableColumn<LookthroughResponse["lookthrough"]["companies"][number]>[] = useMemo(
    () => [
      {
        id: "ticker",
        header: "Тикер",
        sortable: true,
        accessor: (c) => c.ticker,
        render: (c) => (
          <div className="flex items-center gap-1.5">
            <AssetIcon symbol={c.ticker} size="xs" />
            <span className="font-mono font-semibold text-[var(--color-primary)]">{c.ticker}</span>
          </div>
        ),
      },
      { id: "name", header: "Компания", sortable: true, accessor: (c) => c.name },
      { id: "sector", header: "Сектор", sortable: true, accessor: (c) => c.sector, render: (c) => <span className="text-[var(--text-secondary)]">{c.sector}</span> },
      { id: "weight_pct", header: "Вес %", numeric: true, align: "right", sortable: true, accessor: (c) => c.weight_pct, render: (c) => <span className="font-mono tabular-nums">{c.weight_pct.toFixed(2)}%</span> },
      { id: "value_usd", header: "Стоимость ($)", numeric: true, align: "right", sortable: true, accessor: (c) => c.value_usd, render: (c) => <span className="font-mono tabular-nums">{formatUsd(c.value_usd)}</span> },
      { id: "sources", header: "Источники", align: "right", sortable: true, accessor: (c) => c.sources.join(", "), render: (c) => <span className="font-mono text-[var(--text-secondary)]">{c.sources.join(", ")}</span> },
    ],
    [],
  );

  const riskContribColumns: DataTableColumn<LookthroughResponse["scorecard"]["risk_contribution"][number]>[] = useMemo(
    () => [
      {
        id: "symbol",
        header: "Актив",
        sortable: true,
        accessor: (rc) => rc.symbol,
        render: (rc) => (
          <div className="flex items-center gap-1.5">
            <AssetIcon symbol={rc.symbol} size="xs" />
            <span className="font-mono font-semibold text-[var(--color-primary)]">{rc.symbol}</span>
          </div>
        ),
      },
      { id: "weight_pct", header: "Вес капитала %", numeric: true, align: "right", sortable: true, accessor: (rc) => rc.weight_pct, render: (rc) => <span className="font-mono tabular-nums">{rc.weight_pct.toFixed(1)}%</span> },
      { id: "risk_contrib_pct", header: "Вклад в риск %", numeric: true, align: "right", sortable: true, accessor: (rc) => rc.risk_contrib_pct, render: (rc) => <span className="font-mono text-[var(--color-warning)] tabular-nums">{rc.risk_contrib_pct.toFixed(1)}%</span> },
      { id: "cvar_contrib_usd", header: "CVaR вклад ($)", numeric: true, align: "right", sortable: true, accessor: (rc) => rc.cvar_contrib_usd, render: (rc) => <span className="font-mono text-[var(--color-loss)] tabular-nums">{formatUsd(rc.cvar_contrib_usd)}</span> },
    ],
    [],
  );

  const stressTestColumns: DataTableColumn<LookthroughResponse["stress_tests"][number]>[] = useMemo(
    () => [
      { id: "scenario", header: "Сценарий шока", sortable: true, accessor: (st) => st.scenario, render: (st) => <span className="font-medium text-[var(--text-primary)]">{st.scenario}</span> },
      { id: "drawdown_pct", header: "Просадка %", numeric: true, align: "right", sortable: true, accessor: (st) => st.drawdown_pct, render: (st) => <span className="font-mono font-semibold text-[var(--color-loss)] tabular-nums">{st.drawdown_pct.toFixed(2)}%</span> },
      { id: "drawdown_usd", header: "Убыток ($)", numeric: true, align: "right", sortable: true, accessor: (st) => st.drawdown_usd, render: (st) => <span className="font-mono text-[var(--color-loss)] tabular-nums">{formatUsd(st.drawdown_usd)}</span> },
      { id: "recovery_months", header: "Восстановление", numeric: true, align: "right", sortable: true, accessor: (st) => st.recovery_months, render: (st) => <span className="font-mono text-[var(--text-secondary)] tabular-nums">{st.recovery_months} мес.</span> },
      {
        id: "most_vulnerable_asset",
        header: "Самый уязвимый актив",
        align: "right",
        sortable: true,
        accessor: (st) => st.most_vulnerable_asset,
        render: (st) => (
          <div className="inline-flex items-center justify-end gap-1.5">
            <AssetIcon symbol={st.most_vulnerable_asset} size="xs" />
            <span className="font-mono text-[var(--color-warning)] tabular-nums">
              {st.most_vulnerable_asset} ({st.most_vulnerable_impact_pct.toFixed(1)}%)
            </span>
          </div>
        ),
      },
    ],
    [],
  );

  const rebalanceColumns: DataTableColumn<RebalanceResponse["trades"][number]>[] = useMemo(
    () => [
      {
        id: "symbol",
        header: "Тикер",
        sortable: true,
        accessor: (t) => t.symbol,
        render: (t) => (
          <div className="flex items-center gap-1.5">
            <AssetIcon symbol={t.symbol} size="xs" />
            <span className="font-mono font-semibold text-[var(--color-primary)]">{t.symbol}</span>
          </div>
        ),
      },
      {
        id: "action",
        header: "Действие",
        sortable: true,
        accessor: (t) => t.action,
        render: (t) => (
          <span
            className={`rounded-[2px] px-1.5 py-0.5 font-mono text-[10px] font-semibold ${
              t.action === "BUY"
                ? "bg-[var(--bg-flash-up)] text-[var(--color-profit)]"
                : t.action === "SELL"
                  ? "bg-[var(--bg-flash-down)] text-[var(--color-loss)]"
                  : "bg-[var(--bg-toolbar)] text-[var(--text-secondary)]"
            }`}
          >
            {t.action === "BUY" ? "КУПИТЬ" : t.action === "SELL" ? "ПРОДАТЬ" : "ДЕРЖАТЬ"}
          </span>
        ),
      },
      { id: "current_usd", header: "Текущая ($)", numeric: true, align: "right", sortable: true, accessor: (t) => t.current_usd, render: (t) => <span className="font-mono tabular-nums">{formatUsd(t.current_usd)}</span> },
      { id: "target_pct", header: "Цель %", numeric: true, align: "right", sortable: true, accessor: (t) => t.target_pct, render: (t) => <span className="font-mono tabular-nums">{t.target_pct.toFixed(1)}%</span> },
      { id: "post_trade_pct", header: "После %", numeric: true, align: "right", sortable: true, accessor: (t) => t.post_trade_pct, render: (t) => <span className="font-mono tabular-nums">{t.post_trade_pct.toFixed(1)}%</span> },
      { id: "trade_usd", header: "Сумма ордера ($)", numeric: true, align: "right", sortable: true, accessor: (t) => t.trade_usd, render: (t) => <span className="font-mono font-semibold tabular-nums">{formatUsd(t.trade_usd)}</span> },
      { id: "shares", header: "Кол-во (шт.)", numeric: true, align: "right", sortable: true, accessor: (t) => t.shares, render: (t) => <span className="font-mono tabular-nums">{t.shares.toFixed(3)}</span> },
    ],
    [],
  );

  const filteredHedgingCandidates = useMemo(() => {
    const selectedSet = new Set(selectedFunds.map((s) => s.toUpperCase()));
    return (lt?.hedging_finder ?? [])
      .filter((h) => !selectedSet.has(h.symbol.toUpperCase()))
      .slice(0, 5);
  }, [lt?.hedging_finder, selectedFunds]);

  const tabs: Array<{ id: DivTab; label: string; icon: typeof Layers }> = [
    { id: "overlap", label: "ETF Overlap (2–6)", icon: Layers },
    { id: "compare", label: "Сравнение ETF (2–3)", icon: Scale },
    { id: "lookthrough", label: "Рентген портфеля", icon: PieChart },
    { id: "scorecard", label: "Scorecard и Риски", icon: ShieldAlert },
    { id: "whatif", label: "What-If и Оптимизатор", icon: Sliders },
    { id: "stress", label: "Стресс-тесты", icon: AlertTriangle },
    { id: "backtest", label: "Бэктестер (DCA)", icon: BarChart3 },
    { id: "rebalance", label: "Ребалансировка (Buy-Only)", icon: Scale },
  ];

  return (
    <div
      className="space-y-3"
      onContextMenu={(e) =>
        openMenu(
          e,
          buildDiversificationContextMenu({
            symbol: selectedFunds[0] ?? "SPY",
            onCompareOverlap: () => setTab("overlap"),
            onAddWhatIf: () => setTab("whatif"),
            onOpenNport: () => setTab("lookthrough"),
            onCalcRebalance: () => setTab("rebalance"),
            onDownloadPdf: () => void downloadPdf(),
          }),
          `Диверсификация · ${selectedFunds.join(" / ")}`,
        )
      }
    >
      <PageHeader
        title="Диверсификация и ETF"
        meta="SEC EDGAR Form N-PORT · ETF Overlap · Portfolio Look-Through · Scorecard · Efficient Frontier · Stress-Test · Backtester"
        actions={
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={() => setCsvModalOpen(true)}
              className="ht-pressable inline-flex h-8 items-center gap-1.5 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2.5 text-[11px] font-medium text-[var(--text-primary)] hover:border-[var(--color-primary)]"
            >
              <Upload className="size-3.5" />
              Импорт CSV (UCITS)
            </button>
            <button
              type="button"
              onClick={() => void downloadPdf()}
              className="ht-pressable inline-flex h-8 items-center gap-1.5 rounded-[4px] bg-[var(--color-primary)] px-3 text-[11px] font-medium text-white"
            >
              <Download className="size-3.5" />
              Скачать PDF-отчёт
            </button>
          </div>
        }
        toolbar={
          <SegmentedTabs<DivTab>
            value={activeTab}
            onChange={setTab}
            items={tabs.map((t) => {
              const Icon = t.icon;
              return { id: t.id, label: t.label, icon: <Icon className="size-3.5" /> };
            })}
          />
        }
      />

      {/* Fund selector pills (2–6 funds) */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-[10px] font-semibold uppercase tracking-[0.06em] text-[var(--text-secondary)]">
            Фонды ({selectedFunds.length}/6):
          </span>
          {AVAILABLE_FUNDS.map((sym) => {
            const active = selectedFunds.includes(sym);
            return (
              <button
                key={sym}
                type="button"
                onClick={() => toggleFund(sym)}
                className={`h-6 rounded-[3px] border px-2 font-mono text-[11px] font-semibold transition-colors ${
                  active
                    ? "border-[var(--color-primary)] bg-[var(--color-primary)] text-white"
                    : "border-[var(--border-subtle)] bg-[var(--bg-workspace)] text-[var(--text-secondary)] hover:border-[var(--border-active)]"
                }`}
              >
                {sym}
              </button>
            );
          })}
        </div>
        <div className="flex items-center gap-2 text-[11px]">
          <span className="text-[var(--text-secondary)]">Капитал ($):</span>
          <input
            type="number"
            min={1000}
            step={5000}
            value={capitalUsd}
            onChange={(e) => setCapitalUsd(Math.max(1000, Number(e.target.value) || 100000))}
            className="h-[var(--control-sm)] w-28 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 font-mono text-[11px] text-[var(--text-primary)] tabular-nums outline-none"
          />
        </div>
      </div>

      {loading && !overlap ? (
        <div className="grid grid-cols-1 gap-3 md:grid-cols-4">
          {Array.from({ length: 4 }).map((_, i) => (
            <TerminalSkeleton key={i} className="h-24 w-full" />
          ))}
        </div>
      ) : null}

      <div className="flex flex-col gap-3 lg:flex-row lg:items-start">
        <div className="min-w-0 flex-1 space-y-3">
      {/* TAB: DEEP ETF COMPARISON (2-3) */}
      {activeTab === "compare" ? <EtfDeepComparePanel /> : null}

      {/* TAB 1: ETF OVERLAP */}
      {activeTab === "overlap" && overlap ? (
        <div className="space-y-3">
          <div className="grid grid-cols-2 gap-2 lg:grid-cols-4">
            <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
              <div className="text-[10px] font-semibold uppercase text-[var(--text-secondary)]">Среднее пересечение</div>
              <div className="mt-1 font-mono text-[20px] font-bold text-[var(--color-warning)] tabular-nums">
                {overlap.average_overlap_pct.toFixed(2)}%
              </div>
              <div className="text-[11px] text-[var(--text-secondary)]">{overlap.redundancy_label}</div>
            </div>
            <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
              <div className="text-[10px] font-semibold uppercase text-[var(--text-secondary)]">Общие бумаги</div>
              <div className="mt-1 font-mono text-[20px] font-bold text-[var(--text-primary)] tabular-nums">
                {overlap.shared_holdings_count}
              </div>
              <div className="text-[11px] text-[var(--text-secondary)]">Уникальных: {overlap.unique_holdings_count}</div>
            </div>
            <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
              <div className="text-[10px] font-semibold uppercase text-[var(--text-secondary)]">Diversification Score</div>
              <div className="mt-1 font-mono text-[20px] font-bold text-[var(--color-profit)] tabular-nums">
                {lt?.scorecard.score ?? "—"}/100
              </div>
              <div className="text-[11px] text-[var(--text-secondary)]">
                Effective N: {lt?.scorecard.effective_n ?? "—"} · HHI: {lt?.scorecard.hhi ?? "—"}
              </div>
            </div>
            <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
              <div className="text-[10px] font-semibold uppercase text-[var(--text-secondary)]">Дивиденды портфеля</div>
              <div className="mt-1 font-mono text-[20px] font-bold text-[var(--text-primary)] tabular-nums">
                {formatUsd(lt?.lookthrough.estimated_annual_dividend_usd ?? 0)}/год
              </div>
              <button
                type="button"
                onClick={() => void navigate({ to: "/dividends" as never })}
                className="mt-0.5 inline-flex items-center gap-1 text-[11px] text-[var(--color-primary)] hover:underline"
              >
                Открыть дивидендный терминал <ArrowRight className="size-3" />
              </button>
            </div>
          </div>

          {/* Heatmap + Side-by-Side Fund Cards */}
          <div className="grid grid-cols-1 gap-3 lg:grid-cols-12">
            <div className="min-w-0 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 lg:col-span-5">
              <div className="mb-2 text-[11px] font-semibold uppercase tracking-[0.06em] text-[var(--text-secondary)]">
                Матрица попарного пересечения N×N (Σ min(w_A, w_B))
              </div>
              <div className="w-full min-w-0 overflow-x-auto">
                <div style={{ minWidth: Math.max(320, overlap.funds.length * 44) }}>
                  <EChartBox
                    height={Math.max(240, overlap.funds.length * 32)}
                    option={{
                      grid: { left: 56, right: 14, top: 12, bottom: 32 },
                      xAxis: { type: "category", data: overlap.funds, axisLabel: { fontSize: 10, rotate: overlap.funds.length > 6 ? 30 : 0 } },
                      yAxis: { type: "category", data: overlap.funds, axisLabel: { fontSize: 10 } },
                      visualMap: {
                        min: 0,
                        max: 100,
                        show: false,
                        inRange: { color: ["#172033", "#1D4ED8", "#F59E0B", "#E11D48"] },
                      },
                      series: [
                        {
                          type: "heatmap",
                          label: { show: true, formatter: "{@[2]}%", color: "#FFFFFF", fontSize: 9.5, fontWeight: 600 },
                          data: overlap.matrix.flatMap((row, i) => row.map((v, j) => [j, i, v])),
                        },
                      ],
                    }}
                  />
                </div>
              </div>
            </div>

            <div className="lg:col-span-7">
              <DataTable
                tableId="etf-fund-cards-v1"
                columns={fundCardsColumns}
                data={overlap.fund_cards}
                getRowId={(fc) => fc.symbol}
                searchable
                searchPlaceholder="Поиск фонда…"
                toolbarLeft={
                  <span className="text-[11px] font-semibold uppercase tracking-[0.06em] text-[var(--text-secondary)]">
                    Сравнение фондов бок-о-бок (SEC N-PORT)
                  </span>
                }
                onRowClick={(fc) =>
                  setInspectedItem({
                    title: `${fc.symbol} · ${fc.fund_name}`,
                    subtitle: "Сравнение ETF (SEC N-PORT)",
                    symbol: fc.symbol,
                    metrics: [
                      { label: "TER (Расходы)", value: `${fc.expense_ratio_pct.toFixed(2)}%` },
                      { label: "Позиций", value: String(fc.holdings_count) },
                      { label: "Топ-10 концентрация", value: `${fc.top10_pct.toFixed(1)}%` },
                      { label: "Див. доходность", value: `${fc.dividend_yield_pct.toFixed(2)}%` },
                    ],
                    description: `Фонд ${fc.symbol} (${fc.fund_name}). Позиции загружены из отчётности SEC EDGAR N-PORT.`,
                  })
                }
              />
            </div>
          </div>

          <DataTable
            tableId="etf-overlap-holdings"
            columns={overlapColumns}
            data={overlap.holdings}
            getRowId={(r) => r.ticker}
            searchable
            searchPlaceholder="Поиск по тикеру, компании, сектору…"
            serverSort
            sort={{ field: sortBy, dir: sortDir }}
            onSortChange={(s) => {
              if (s) {
                setSortBy(s.field);
                setSortDir(s.dir);
              }
            }}
            exportFilename={`etf-overlap-${selectedFunds.join("-")}`}
            onRowClick={(r) =>
              setInspectedItem({
                title: `${r.ticker} · ${r.name}`,
                subtitle: `${r.sector} · ${r.country}`,
                symbol: r.ticker,
                metrics: [
                  { label: "Сектор", value: r.sector },
                  { label: "Страна", value: r.country },
                  { label: "Фондов с активом", value: String(r.present_in) },
                  { label: "Пересечение (Overlap)", value: `${r.overlap_weight.toFixed(2)}%` },
                ],
                description: `Бумага ${r.ticker} (${r.name}) встречается в ${r.present_in} выбранных фондах. Перекрывающийся вес: ${r.overlap_weight.toFixed(2)}%.`,
              })
            }
          />
        </div>
      ) : null}

      {/* TAB 2: PORTFOLIO LOOK-THROUGH */}
      {activeTab === "lookthrough" && lt ? (
        <div className="space-y-3">
          <div className="grid grid-cols-2 gap-2 lg:grid-cols-4">
            <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
              <div className="text-[10px] font-semibold uppercase text-[var(--text-secondary)]">Beta к S&P 500</div>
              <div className="mt-1 font-mono text-[18px] font-bold text-[var(--text-primary)] tabular-nums">
                {lt.lookthrough.beta_spy.toFixed(2)}
              </div>
            </div>
            <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
              <div className="text-[10px] font-semibold uppercase text-[var(--text-secondary)]">Дюрация облигаций</div>
              <div className="mt-1 font-mono text-[18px] font-bold text-[var(--text-primary)] tabular-nums">
                {lt.lookthrough.bond_duration_years.toFixed(1)} лет
              </div>
            </div>
            <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
              <div className="text-[10px] font-semibold uppercase text-[var(--text-secondary)]">Див. доходность</div>
              <div className="mt-1 font-mono text-[18px] font-bold text-[var(--color-profit)] tabular-nums">
                {lt.lookthrough.portfolio_dividend_yield_pct.toFixed(2)}%
              </div>
            </div>
            <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
              <div className="text-[10px] font-semibold uppercase text-[var(--text-secondary)]">Ожидаемый кэшфлоу</div>
              <div className="mt-1 font-mono text-[18px] font-bold text-[var(--text-primary)] tabular-nums">
                {formatUsd(lt.lookthrough.estimated_annual_dividend_usd)}/год
              </div>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3 lg:grid-cols-3">
            {[
              { title: "Сектора (GICS)", rows: lt.lookthrough.sectors },
              { title: "Классы активов", rows: lt.lookthrough.asset_classes },
              { title: "Страны и Валюты", rows: lt.lookthrough.countries },
            ].map((block) => (
              <div key={block.title} className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
                <div className="mb-2 text-[11px] font-semibold uppercase tracking-[0.06em] text-[var(--text-secondary)]">
                  {block.title}
                </div>
                <div className="space-y-1.5">
                  {block.rows.slice(0, 8).map((r) => (
                    <div key={r.name} className="space-y-0.5 text-[11px]">
                      <div className="flex items-center justify-between">
                        <span className="text-[var(--text-primary)]">{r.name}</span>
                        <span className="font-mono text-[var(--text-secondary)] tabular-nums">
                          {r.weight_pct.toFixed(1)}% · {formatUsd(r.value_usd)}
                        </span>
                      </div>
                      <div className="h-1.5 w-full rounded-[2px] bg-[var(--bg-workspace)]">
                        <div className="ht-bar-fill h-full rounded-[2px] bg-[var(--color-primary)]" style={{ width: `${Math.min(100, r.weight_pct)}%` }} />
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            ))}
          </div>

          <DataTable
            tableId="etf-lookthrough-companies-v1"
            columns={lookthroughCompaniesColumns}
            data={lt.lookthrough.companies}
            getRowId={(c) => c.ticker}
            searchable
            searchPlaceholder="Поиск компании, тикера или сектора…"
            enableExport
            exportFilename="huseynovlar-lookthrough-companies.csv"
            maxHeight={420}
            toolbarLeft={
              <span className="text-[11px] font-semibold uppercase tracking-[0.06em] text-[var(--text-secondary)]">
                Истинная суммарная экспозиция по компаниям (прямая + через ETF)
              </span>
            }
            onRowClick={(c) => void navigate({ to: "/markets/$symbol", params: { symbol: c.ticker } })}
          />
        </div>
      ) : null}

      {/* TAB 3: SCORECARD & CORRELATIONS */}
      {activeTab === "scorecard" && lt ? (
        <div className="space-y-3">
          <div className="grid grid-cols-2 gap-2 lg:grid-cols-5">
            {[
              { label: "Score (0–100)", val: `${lt.scorecard.score}/100` },
              { label: "Индекс HHI", val: lt.scorecard.hhi.toFixed(4) },
              { label: "Effective N", val: lt.scorecard.effective_n.toFixed(2) },
              { label: "Diversification Ratio", val: lt.scorecard.diversification_ratio.toFixed(2) },
              { label: "CVaR (95%)", val: `${lt.scorecard.cvar_95_pct.toFixed(2)}%` },
            ].map((k) => (
              <div key={k.label} className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
                <div className="text-[10px] font-semibold uppercase text-[var(--text-secondary)]">{k.label}</div>
                <div className="mt-1 font-mono text-[18px] font-bold text-[var(--text-primary)] tabular-nums">{k.val}</div>
              </div>
            ))}
          </div>

          {lt.scorecard.warnings.length > 0 ? (
            <div className="space-y-1.5">
              {lt.scorecard.warnings.map((w) => (
                <div
                  key={w.title}
                  className="flex items-start gap-2 rounded-[4px] border border-[var(--color-warning)] bg-[var(--bg-surface)] p-2.5 text-[11px]"
                >
                  <AlertTriangle className="mt-0.5 size-4 shrink-0 text-[var(--color-warning)]" />
                  <div>
                    <div className="font-semibold text-[var(--text-primary)]">{w.title}</div>
                    <div className="text-[var(--text-secondary)]">{w.detail}</div>
                  </div>
                </div>
              ))}
            </div>
          ) : null}

          <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
            {[
              { title: "Обычная корреляция (Normal)", mat: lt.scorecard.normal_correlation },
              { title: "Кризисная корреляция (Downside / S&P < -1.5%)", mat: lt.scorecard.downside_correlation },
            ].map((cm) => (
              <div key={cm.title} className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
                <div className="mb-2 text-[11px] font-semibold uppercase tracking-[0.06em] text-[var(--text-secondary)]">
                  {cm.title}
                </div>
                <EChartBox
                  height={230}
                  option={{
                    xAxis: { type: "category", data: lt.scorecard.symbols },
                    yAxis: { type: "category", data: lt.scorecard.symbols },
                    visualMap: { min: -1, max: 1, show: false, inRange: { color: ["#10B981", "#1E293B", "#F43F5E"] } },
                    series: [
                      {
                        type: "heatmap",
                        label: { show: true, fontSize: 10, color: "#FFF" },
                        data: cm.mat.flatMap((row, i) => row.map((v, j) => [j, i, v])),
                      },
                    ],
                  }}
                />
              </div>
            ))}
          </div>

          <DataTable
            tableId="etf-risk-contribution-v1"
            columns={riskContribColumns}
            data={lt.scorecard.risk_contribution}
            getRowId={(rc) => rc.symbol}
            searchable
            searchPlaceholder="Поиск актива…"
            toolbarLeft={
              <span className="text-[11px] font-semibold uppercase tracking-[0.06em] text-[var(--text-secondary)]">
                Risk Contribution (вклад актива в волатильность и CVaR)
              </span>
            }
            onRowClick={(rc) => void navigate({ to: "/markets/$symbol", params: { symbol: rc.symbol } })}
          />
        </div>
      ) : null}

      {/* TAB 4: WHAT-IF, HEDGING FINDER & EFFICIENT FRONTIER */}
      {activeTab === "whatif" && lt ? (
        <div className="grid grid-cols-1 gap-3 lg:grid-cols-12">
          <div className="space-y-3 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 lg:col-span-5">
            <div className="flex items-center justify-between">
              <span className="text-[11px] font-semibold uppercase tracking-[0.06em] text-[var(--text-secondary)]">
                Симулятор весов What-If
              </span>
              <span className="font-mono text-[11px] text-[var(--color-profit)] tabular-nums">
                Sharpe {lt.scorecard.sharpe.toFixed(2)} · Vol {lt.scorecard.annual_volatility_pct.toFixed(1)}%
              </span>
            </div>

            <div className="flex flex-wrap gap-1">
              {(
                [
                  ["equal_weight", "Equal Weight"],
                  ["risk_parity", "Risk Parity (ERC)"],
                  ["min_variance", "Min Variance"],
                  ["max_sharpe", "Max Sharpe"],
                ] as const
              ).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  onClick={() => setWeights(lt.optimizer[key])}
                  className="h-[var(--control-sm)] rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-2 text-[10px] font-medium text-[var(--text-primary)] hover:border-[var(--color-primary)]"
                >
                  {label}
                </button>
              ))}
            </div>

            <div className="space-y-2">
              {selectedFunds.map((sym) => {
                const w = weights[sym] ?? 25;
                return (
                  <div key={sym} className="space-y-0.5">
                    <div className="flex items-center justify-between font-mono text-[11px] tabular-nums">
                      <span className="inline-flex items-center gap-1.5 font-semibold text-[var(--color-primary)]">
                        <AssetIcon symbol={sym} size="xs" />
                        {sym}
                      </span>
                      <span>{w.toFixed(1)}%</span>
                    </div>
                    <input
                      type="range"
                      min={0}
                      max={100}
                      step={1}
                      value={w}
                      onChange={(e) => setWeights((prev) => ({ ...prev, [sym]: Number(e.target.value) }))}
                      className="w-full accent-[var(--color-primary)]"
                    />
                  </div>
                );
              })}
            </div>

            <div className="border-t border-[var(--border-subtle)] pt-3">
              <div className="mb-2 flex items-center gap-1.5 text-[11px] font-semibold uppercase text-[var(--color-primary)]">
                <Sparkles className="size-3.5" />
                Hedging Finder (Топ-5 анти-коррелируемых активов)
              </div>
              <div className="space-y-1.5">
                {filteredHedgingCandidates.length === 0 ? (
                  <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-2.5 py-2 text-[11px] text-[var(--text-secondary)]">
                    Все доступные анти-коррелируемые кандидаты уже добавлены в портфель.
                  </div>
                ) : (
                  filteredHedgingCandidates.map((h) => (
                    <div
                      key={h.symbol}
                      className="flex items-center justify-between rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-2.5 py-1.5 text-[11px]"
                    >
                      <div className="flex items-center gap-2">
                        <AssetIcon symbol={h.symbol} size="xs" />
                        <div>
                          <span className="font-mono font-semibold text-[var(--text-primary)]">{h.symbol}</span>{" "}
                          <span className="text-[var(--text-secondary)]">({h.asset_class})</span>
                          <div className="font-mono text-[10px] text-[var(--color-profit)] tabular-nums">
                            Downside Corr: {h.downside_corr.toFixed(2)} · Yield {h.dividend_yield_pct.toFixed(2)}%
                          </div>
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => toggleFund(h.symbol)}
                        className="h-6 rounded-[3px] border border-[var(--color-primary)] px-2 text-[10px] text-[var(--color-primary)] hover:bg-[var(--color-primary)] hover:text-white"
                      >
                        + Добавить
                      </button>
                    </div>
                  ))
                )}
              </div>
            </div>
          </div>

          <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 lg:col-span-7">
            <div className="mb-2 text-[11px] font-semibold uppercase tracking-[0.06em] text-[var(--text-secondary)]">
              Граница эффективности (Efficient Frontier — Return % vs Volatility %)
            </div>
            <EChartBox
              height={360}
              option={{
                xAxis: { type: "value", name: "Vol %", scale: true },
                yAxis: { type: "value", name: "Return %", scale: true },
                series: [
                  {
                    name: "Efficient Frontier",
                    type: "line",
                    smooth: true,
                    symbolSize: 5,
                    itemStyle: { color: "#3B82F6" },
                    data: lt.optimizer.efficient_frontier.map((p) => [p.vol_pct, p.return_pct]),
                  },
                  {
                    name: "Текущий портфель",
                    type: "scatter",
                    symbolSize: 14,
                    itemStyle: { color: "#10B981" },
                    data: [[lt.optimizer.current_point.vol_pct, lt.optimizer.current_point.return_pct]],
                  },
                ],
              }}
            />
          </div>
        </div>
      ) : null}

      {/* TAB 5: CRISIS STRESS-TESTING */}
      {activeTab === "stress" && lt ? (
        <DataTable
          tableId="etf-stress-tests-v1"
          columns={stressTestColumns}
          data={lt.stress_tests}
          getRowId={(st) => st.id}
          searchable
          searchPlaceholder="Поиск сценария или актива…"
          enableExport
          exportFilename="huseynovlar-stress-tests.csv"
          toolbarLeft={
            <span className="text-[11px] font-semibold uppercase tracking-[0.06em] text-[var(--text-secondary)]">
              Исторические стресс-тесты портфеля (Капитал {formatUsd(capitalUsd)})
            </span>
          }
          onRowClick={(st) => {
            setInspectedItem({
              title: st.scenario,
              subtitle: `Исторический стресс-тест · Восстановление ~${st.recovery_months} мес.`,
              symbol:
                st.most_vulnerable_asset && st.most_vulnerable_asset !== "N/A"
                  ? st.most_vulnerable_asset
                  : undefined,
              metrics: [
                {
                  label: "Просадка портфеля (%)",
                  value: `${st.drawdown_pct >= 0 ? "+" : ""}${st.drawdown_pct.toFixed(1)}%`,
                },
                {
                  label: "Потеря капитала ($)",
                  value: `-${formatUsd(Math.abs(st.drawdown_usd))}`,
                },
                {
                  label: "Срок восстановления",
                  value: `${st.recovery_months} мес.`,
                },
                {
                  label: "Уязвимый актив",
                  value: st.most_vulnerable_asset || "—",
                },
                {
                  label: "Удар по уязвимому активу",
                  value: `${st.most_vulnerable_impact_pct >= 0 ? "+" : ""}${st.most_vulnerable_impact_pct.toFixed(1)}%`,
                },
                {
                  label: "База расчёта",
                  value: formatUsd(capitalUsd),
                },
              ],
              description: `В историческом сценарии «${st.scenario}» расчётная просадка портфеля составляет ${st.drawdown_pct.toFixed(1)}% (-${formatUsd(Math.abs(st.drawdown_usd))}) с ориентировочным сроком восстановления ${st.recovery_months} мес. Наибольший риск сосредоточен в активе ${st.most_vulnerable_asset || "—"} (${st.most_vulnerable_impact_pct.toFixed(1)}%).`,
            });
          }}
        />
      ) : null}

      {/* TAB 6: PORTFOLIO BACKTESTER */}
      {activeTab === "backtest" ? (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center gap-3 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 text-[11px]">
            <label className="flex items-center gap-1.5">
              <span className="text-[var(--text-secondary)]">Старт ($):</span>
              <input
                type="number"
                value={btInitial}
                onChange={(e) => setBtInitial(Math.max(100, Number(e.target.value) || 10000))}
                className="h-[var(--control-sm)] w-24 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 font-mono tabular-nums"
              />
            </label>
            <label className="flex items-center gap-1.5">
              <span className="text-[var(--text-secondary)]">DCA/мес ($):</span>
              <input
                type="number"
                value={btDca}
                onChange={(e) => setBtDca(Math.max(0, Number(e.target.value) || 0))}
                className="h-[var(--control-sm)] w-20 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 font-mono tabular-nums"
              />
            </label>
            <label className="flex items-center gap-1.5">
              <span className="text-[var(--text-secondary)]">Горизонт (лет):</span>
              <input
                type="number"
                min={1}
                max={15}
                value={btYears}
                onChange={(e) => setBtYears(Math.max(1, Math.min(15, Number(e.target.value) || 5)))}
                className="h-[var(--control-sm)] w-16 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 font-mono tabular-nums"
              />
            </label>
            <select
              value={btRebal}
              onChange={(e) => setBtRebal(e.target.value)}
              className="h-[var(--control-sm)] rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 text-[11px]"
            >
              <option value="monthly">Ребаланс: Ежемесячно</option>
              <option value="quarterly">Ребаланс: Квартально</option>
              <option value="annual">Ребаланс: Раз в год</option>
              <option value="none">Без ребалансировки</option>
            </select>
            <select
              value={btBench}
              onChange={(e) => setBtBench(e.target.value)}
              className="h-[var(--control-sm)] rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 text-[11px]"
            >
              <option value="SPY">Бенчмарк: SPY</option>
              <option value="60/40">Бенчмарк: 60/40</option>
            </select>
            <label className="inline-flex items-center gap-1.5">
              <input type="checkbox" checked={btCpi} onChange={(e) => setBtCpi(e.target.checked)} />
              <span>Поправка на инфляцию (FRED CPI)</span>
            </label>
          </div>

          {backtest ? (
            <>
              <div className="grid grid-cols-2 gap-2 lg:grid-cols-6">
                {[
                  { label: "Итоговый капитал", val: formatUsd(backtest.portfolio.final_value_usd) },
                  { label: "CAGR", val: `${backtest.portfolio.cagr_pct.toFixed(2)}%` },
                  { label: "Max DD", val: `${backtest.portfolio.max_dd_pct.toFixed(2)}%` },
                  { label: "Худший год", val: `${backtest.portfolio.worst_year_pct.toFixed(2)}%` },
                  { label: "Sharpe", val: backtest.portfolio.sharpe.toFixed(2) },
                  { label: "Sortino", val: backtest.portfolio.sortino.toFixed(2) },
                ].map((k) => (
                  <div key={k.label} className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5">
                    <div className="text-[10px] uppercase text-[var(--text-secondary)]">{k.label}</div>
                    <div className="mt-1 font-mono text-[15px] font-bold text-[var(--text-primary)] tabular-nums">{k.val}</div>
                  </div>
                ))}
              </div>

              <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
                <EChartBox
                  height={320}
                  option={{
                    legend: { top: 0, textStyle: { color: "#94A3B8" } },
                    xAxis: { type: "category", data: backtest.portfolio.curve.map((c) => c.date) },
                    yAxis: { type: "value", scale: true },
                    series: [
                      {
                        name: "Портфель",
                        type: "line",
                        showSymbol: false,
                        lineStyle: { width: 2, color: "#3B82F6" },
                        data: backtest.portfolio.curve.map((c) => c.value_usd),
                      },
                      {
                        name: `Бенчмарк (${backtest.benchmark_label})`,
                        type: "line",
                        showSymbol: false,
                        lineStyle: { width: 1.5, type: "dashed", color: "#94A3B8" },
                        data: backtest.benchmark.curve.map((c) => c.value_usd),
                      },
                    ],
                  }}
                />
              </div>
            </>
          ) : null}
        </div>
      ) : null}

      {/* TAB 7: REBALANCE TRADE LIST (BUY-ONLY) */}
      {activeTab === "rebalance" ? (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 text-[11px]">
            <div className="flex flex-wrap items-center gap-3">
              <label className="flex items-center gap-1.5">
                <span className="text-[var(--text-secondary)]">Новое пополнение ($):</span>
                <input
                  type="number"
                  step={500}
                  value={newCash}
                  onChange={(e) => setNewCash(Math.max(0, Number(e.target.value) || 0))}
                  className="h-[var(--control-sm)] w-28 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 font-mono tabular-nums"
                />
              </label>
              <label className="inline-flex items-center gap-1.5 font-medium text-[var(--color-profit)]">
                <input type="checkbox" checked={buyOnly} onChange={(e) => setBuyOnly(e.target.checked)} />
                <span>Только покупками (Buy-Only — без продаж и налогов)</span>
              </label>
            </div>
            <button
              type="button"
              onClick={() => {
                if (!rebalance) return;
                const csv = [
                  "symbol,action,current_usd,target_pct,post_trade_pct,trade_usd,shares",
                  ...rebalance.trades.map(
                    (t) => `${t.symbol},${t.action},${t.current_usd},${t.target_pct},${t.post_trade_pct},${t.trade_usd},${t.shares}`,
                  ),
                ].join("\n");
                void exportFile(csv, "rebalance-orders.csv", "text/csv");
                notify.success("CSV ордеров сохранён");
              }}
              className="inline-flex h-[var(--control-sm)] items-center gap-1 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2.5 text-[11px] hover:border-[var(--color-primary)]"
            >
              <FileSpreadsheet className="size-3.5" />
              Экспорт CSV
            </button>
          </div>

          {rebalance ? (
            <DataTable
              tableId="etf-rebalance-trades-v1"
              columns={rebalanceColumns}
              data={rebalance.trades}
              getRowId={(t) => t.symbol}
              searchable
              searchPlaceholder="Поиск ордера по тикеру…"
              enableExport
              exportFilename="huseynovlar-rebalance-orders.csv"
              onRowClick={(t) => void navigate({ to: "/markets/$symbol", params: { symbol: t.symbol } })}
            />
          ) : null}
        </div>
      ) : null}
        </div>

        <SplitViewInspector
          open={Boolean(inspectedItem)}
          onClose={() => setInspectedItem(null)}
          title={inspectedItem?.title ?? ""}
          subtitle={inspectedItem?.subtitle}
          assetSymbol={inspectedItem?.symbol}
          className="sticky top-0 max-h-[calc(100vh-120px)]"
        >
          {inspectedItem ? (
            <div className="space-y-3 text-[12px]">
              <div className="grid grid-cols-2 gap-1.5 font-mono tabular-nums">
                {inspectedItem.metrics.map((m) => (
                  <div
                    key={m.label}
                    className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2"
                  >
                    <div className="font-sans text-[10px] text-[var(--text-secondary)]">{m.label}</div>
                    <div className="text-[12.5px] font-semibold text-[var(--text-primary)]">{m.value}</div>
                  </div>
                ))}
              </div>
              {inspectedItem.description ? (
                <p className="leading-relaxed text-[var(--text-secondary)]">{inspectedItem.description}</p>
              ) : null}
            </div>
          ) : null}
        </SplitViewInspector>
      </div>

      {/* CSV Import Modal */}
      <TerminalModal
        open={csvModalOpen}
        onClose={() => setCsvModalOpen(false)}
        size="md"
        title="Импорт состава ETF (CSV / UCITS)"
        icon={<Upload className="size-4" />}
      >
        <form onSubmit={(e) => void handleCsvImport(e)} className="space-y-3">
          <div className="grid grid-cols-2 gap-2">
            <div>
              <label className="mb-1 block text-[10px] uppercase text-[var(--text-secondary)]">Тикер фонда</label>
              <input
                type="text"
                value={csvSym}
                onChange={(e) => setCsvSym(e.target.value.toUpperCase())}
                className="h-8 w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 font-mono text-[12px]"
              />
            </div>
            <div>
              <label className="mb-1 block text-[10px] uppercase text-[var(--text-secondary)]">Название</label>
              <input
                type="text"
                value={csvName}
                onChange={(e) => setCsvName(e.target.value)}
                className="h-8 w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 text-[12px]"
              />
            </div>
          </div>
          <div>
            <label className="mb-1 block text-[10px] uppercase text-[var(--text-secondary)]">
              CSV (колонки: ticker, name, weight, sector, country)
            </label>
            <textarea
              rows={6}
              value={csvText}
              onChange={(e) => setCsvText(e.target.value)}
              className="w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2 font-mono text-[11px]"
            />
          </div>
          <button
            type="submit"
            className="h-8 w-full rounded-[4px] bg-[var(--color-primary)] text-[12px] font-medium text-white"
          >
            Сохранить состав ETF в базу (⌘↵)
          </button>
        </form>
      </TerminalModal>

      {contextMenuNode}
    </div>
  );
}
