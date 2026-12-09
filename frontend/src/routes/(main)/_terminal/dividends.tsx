import { useCallback, useEffect, useMemo, useState } from "react";

import { createFileRoute, useNavigate } from "@tanstack/react-router";
import {
  AlertTriangle,
  Calculator,
  Calendar,
  Download,
  Filter,
  Search,
  ShieldCheck,
  Target,
  TrendingUp,
} from "lucide-react";

import {
  AssetIcon,
  type BulkAction,
  DataTable,
  type DataTableColumn,
  type DataTableSortState,
  DropSelect,
  EnvModeSwitcher,
  PageHeader,
  TerminalSkeleton,
  useContextMenu,
} from "@/components/core";
import { buildDividendsContextMenu } from "@/components/core/context-menu-builders";
import { DividendDetailCard } from "@/components/pro/DividendDetailCard";
import { EChartBox } from "@/components/pro/EChartBox";
import { notify } from "@/components/ui/toast";
import { apiRequest } from "@/framework/api-client";
import { useQuantStream } from "@/framework/use-quant-stream";
import { exportFile } from "@/lib/export-file";
import { formatUsd } from "@/lib/format-currency";

export const Route = createFileRoute("/(main)/_terminal/dividends")({
  validateSearch: (search: Record<string, unknown>) => ({
    tab: (typeof search.tab === "string" ? search.tab : "screener") as "screener" | "calc" | "goal" | "calendar" | "drip",
    symbol: typeof search.symbol === "string" ? search.symbol.toUpperCase() : "SCHD",
    q: typeof search.q === "string" ? search.q : "",
    preset: typeof search.preset === "string" ? search.preset : "",
    sort: typeof search.sort === "string" ? search.sort : "yield_pct",
    dir: (search.dir === "asc" ? "asc" : "desc") as "asc" | "desc",
    env: (typeof search.env === "string" ? search.env : "all") as "live" | "demo" | "all",
  }),
  component: DividendsPage,
});

interface DividendRow {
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
  payout_months: number[];
  eps_payout_pct: number;
  fcf_payout_pct: number;
  cagr_5y_pct: number;
  streak_years: number;
  safety_score: number;
  safety_label: string;
  cut_risk: boolean;
  ex_date: string;
  pay_date: string;
  days_to_ex: number;
  in_portfolio: boolean;
}

interface ScreenerResponse {
  items: DividendRow[];
  total: number;
  sectors: string[];
  summary: {
    avg_yield_pct: number;
    avg_safety_score: number;
    cut_risk_count: number;
    monthly_count: number;
    upcoming_7d_count: number;
  };
}

interface GoalPlannerResponse {
  target_monthly_net_usd: number;
  target_annual_net_usd: number;
  target_annual_gross_usd: number;
  tax_rate_pct: number;
  risk_profile: string;
  profile_label: string;
  blended_yield_pct: number;
  required_capital_usd: number;
  covered_months: number;
  basket: Array<{
    symbol: string;
    name: string;
    asset_type: string;
    weight_pct: number;
    allocation_usd: number;
    shares: number;
    yield_pct: number;
    annual_gross_usd: number;
    annual_net_usd: number;
    frequency_label: string;
    safety_score: number;
  }>;
  monthly_schedule: Array<{ month: number; label: string; gross_usd: number; net_usd: number }>;
  single_ticker?: {
    symbol: string;
    name: string;
    yield_pct: number;
    required_capital_usd: number;
    required_shares: number;
  } | null;
}

interface CalendarResponse {
  months: Array<{ month: number; label: string; gross_usd: number; net_usd: number }>;
  upcoming: Array<{
    symbol: string;
    name: string;
    ex_date: string;
    pay_date: string;
    days_to_ex: number;
    period_div_usd: number;
    est_payout_gross_usd: number;
    est_payout_net_usd: number;
    yield_pct: number;
    safety_score: number;
    cut_risk: boolean;
  }>;
  total_annual_gross_usd: number;
  total_annual_net_usd: number;
  avg_monthly_net_usd: number;
  tax_rate_pct: number;
}

const PRESETS = [
  { id: "", label: "Все бумаги" },
  { id: "kings", label: "Dividend Kings (50+)" },
  { id: "aristocrats", label: "Aristocrats (25+)" },
  { id: "monthly", label: "Ежемесячные (Monthly)" },
  { id: "etf", label: "Топ ETF" },
  { id: "ex_date_7d", label: "Ex-Date (7 дней)" },
  { id: "growth_10", label: "Рост > 10%/год" },
  { id: "safe_80", label: "Безопасные (≥ 80)" },
];

function DividendsPage() {
  const navigate = useNavigate();
  const search = Route.useSearch();
  const activeTab = search.tab === "drip" ? "calc" : search.tab;
  const { contextMenuNode } = useContextMenu();

  // Screener state
  const [screener, setScreener] = useState<ScreenerResponse | null>(null);
  const [loadingScreener, setLoadingScreener] = useState(true);
  const [assetType, setAssetType] = useState("ALL");
  const [frequency, setFrequency] = useState("ALL");
  const [sector, setSector] = useState("ALL");
  const [minYield, setMinYield] = useState("");
  const [maxPayout, setMaxPayout] = useState("");
  const [minStreak, setMinStreak] = useState("");
  const [exDateWindow, setExDateWindow] = useState<"ALL" | "7" | "30" | "90">("ALL");
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [portfolioOnly, setPortfolioOnly] = useState(false);

  // Live Auto-Calc Mode A ("Сколько я получу?")
  const [calcSymbols, setCalcSymbols] = useState<string[]>([search.symbol || "SCHD"]);
  const [calcInvestment, setCalcInvestment] = useState(50_000);
  const [calcMonthlyAdd, setCalcMonthlyAdd] = useState(500);
  const [calcTaxPct, setCalcTaxPct] = useState(15);
  const [calcDivGrowthPct, setCalcDivGrowthPct] = useState(7.5);
  const [calcPriceGrowthPct, setCalcPriceGrowthPct] = useState(5.0);
  const [calcYears, setCalcYears] = useState(15);
  const [calcDrip, setCalcDrip] = useState(true);

  // Mode B (Reverse Goal Planner)
  const [goalMonthlyNet, setGoalMonthlyNet] = useState(1000);
  const [goalTaxPct, setGoalTaxPct] = useState(15);
  const [goalProfile, setGoalProfile] = useState<"conservative" | "balanced" | "high_yield">("balanced");
  const [goalData, setGoalData] = useState<GoalPlannerResponse | null>(null);
  const [loadingGoal, setLoadingGoal] = useState(false);

  // 12-Month Calendar
  const [calendarSource, setCalendarSource] = useState<"portfolio" | "screener" | "goal_planner" | "selected">("portfolio");
  const [calendarData, setCalendarData] = useState<CalendarResponse | null>(null);
  const [loadingCal, setLoadingCal] = useState(false);
  const [detailOpen, setDetailOpen] = useState(true);
  const [pdfBusy, setPdfBusy] = useState(false);

  const updateSearch = useCallback(
    (patch: Partial<typeof search>) => {
      void navigate({
        to: "/dividends",
        search: { ...search, ...patch },
        replace: true,
      });
    },
    [navigate, search],
  );

  const [quantTick, setQuantTick] = useState(0);
  useQuantStream((evt) => {
    if (evt.type === "quant_signal" && (!evt.data?.domain || evt.data.domain === "dividends" || evt.data.domain === "portfolio")) {
      setQuantTick((n) => n + 1);
    }
  });

  // Fetch screener with server-side filters & sort
  useEffect(() => {
    let active = true;
    if (quantTick === 0) setLoadingScreener(true);
    const qs = new URLSearchParams();
    if (search.q) qs.set("q", search.q);
    if (search.preset) qs.set("preset", search.preset);
    if (assetType !== "ALL") qs.set("asset_type", assetType);
    if (frequency !== "ALL") qs.set("frequency", frequency);
    if (sector !== "ALL") qs.set("sector", sector);
    if (minYield) qs.set("min_yield", minYield);
    if (maxPayout) qs.set("max_payout", maxPayout);
    if (minStreak) qs.set("min_streak", minStreak);
    if (portfolioOnly) qs.set("portfolio_only", "true");
    qs.set("env", search.env);
    qs.set("sort_by", search.sort);
    qs.set("sort_dir", search.dir);

    apiRequest<ScreenerResponse>(`/pro-analytics/dividends/screener?${qs.toString()}`)
      .then((res) => {
        if (active) setScreener(res);
      })
      .catch(() => {
        if (active && quantTick === 0) setScreener(null);
      })
      .finally(() => {
        if (active) setLoadingScreener(false);
      });
    return () => {
      active = false;
    };
  }, [search.q, search.preset, search.sort, search.dir, search.env, assetType, frequency, sector, minYield, maxPayout, minStreak, portfolioOnly, quantTick]);

  // Auto-update CAGR when symbol changes
  useEffect(() => {
    if (!screener?.items.length) return;
    const matched = screener.items.filter((i) => calcSymbols.includes(i.symbol));
    if (matched.length > 0) {
      const avgCagr = matched.reduce((a, b) => a + b.cagr_5y_pct, 0) / matched.length;
      setCalcDivGrowthPct(Number(Math.max(0, avgCagr).toFixed(1)));
    }
  }, [calcSymbols, screener]);

  // Fetch Reverse Goal Planner live
  useEffect(() => {
    if (activeTab !== "goal") return;
    let active = true;
    setLoadingGoal(true);
    const timer = window.setTimeout(() => {
      apiRequest<GoalPlannerResponse>("/pro-analytics/dividends/goal-planner", {
        method: "POST",
        body: JSON.stringify({
          target_monthly_net_usd: goalMonthlyNet,
          tax_rate_pct: goalTaxPct,
          risk_profile: goalProfile,
          single_symbol: search.symbol,
        }),
      })
        .then((res) => {
          if (active) setGoalData(res);
        })
        .catch(() => {
          if (active) setGoalData(null);
        })
        .finally(() => {
          if (active) setLoadingGoal(false);
        });
    }, 120);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [activeTab, goalMonthlyNet, goalTaxPct, goalProfile, search.symbol]);

  // Fetch 12-Month Calendar
  useEffect(() => {
    if (activeTab !== "calendar") return;
    let active = true;
    setLoadingCal(true);
    const qs = new URLSearchParams({
      tax_rate_pct: String(calcTaxPct),
      env: search.env,
      source: calendarSource === "goal_planner" ? "selected" : calendarSource,
    });
    if (calendarSource === "selected" && search.symbol) {
      qs.set("symbols", search.symbol);
    } else if (calendarSource === "goal_planner") {
      const basketSyms = (goalData?.basket ?? []).map((b) => b.symbol).filter(Boolean);
      if (basketSyms.length > 0) {
        qs.set("symbols", basketSyms.join(","));
      }
    }
    apiRequest<CalendarResponse>(`/pro-analytics/dividends/calendar?${qs.toString()}`)
      .then((res) => {
        if (active) setCalendarData(res);
      })
      .catch(() => {
        if (active) setCalendarData(null);
      })
      .finally(() => {
        if (active) setLoadingCal(false);
      });
    return () => {
      active = false;
    };
  }, [activeTab, calcTaxPct, search.env, search.symbol, calendarSource, goalData?.basket]);

  // PDF Export (⌘P)
  const handleDownloadPdf = useCallback(async () => {
    setPdfBusy(true);
    try {
      const syms = calcSymbols.length > 0 ? calcSymbols.join(",") : "SCHD,O,KO,JNJ,PG,JEPI";
      const url = `/api/v1/pro-analytics/dividends/pdf?symbols=${encodeURIComponent(syms)}&capital_usd=${calcInvestment}&tax_rate_pct=${calcTaxPct}&horizon_years=${calcYears}`;
      const resp = await fetch(url, { credentials: "include" });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const blob = await resp.blob();
      await exportFile(blob, `huseynovlar-dividend-plan-${new Date().toISOString().slice(0, 10)}.pdf`, "application/pdf");
      notify.success("PDF-отчёт сформирован", "Многостраничный дивидендный план сохранён");
    } catch (err) {
      notify.error("Ошибка PDF", err instanceof Error ? err.message : String(err));
    } finally {
      setPdfBusy(false);
    }
  }, [calcSymbols, calcInvestment, calcTaxPct, calcYears]);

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

  // Live Auto-Calc computation (instant on every keystroke/slider)
  const liveCalc = useMemo(() => {
    const items = screener?.items ?? [];
    const chosen = items.filter((i) => calcSymbols.includes(i.symbol));
    const blendedYieldPct =
      chosen.length > 0 ? chosen.reduce((a, b) => a + b.yield_pct, 0) / chosen.length : 3.8;
    const taxMult = Math.max(0.5, 1 - calcTaxPct / 100);
    const annualGrossNow = calcInvestment * (blendedYieldPct / 100);
    const annualNetNow = annualGrossNow * taxMult;

    const yearsArr: string[] = [];
    const dripCapitalSeries: number[] = [];
    const noDripCapitalSeries: number[] = [];
    const dripNetDivSeries: number[] = [];

    let capDrip = calcInvestment;
    let capNoDrip = calcInvestment;
    let totalContrib = calcInvestment;
    let curYield = blendedYieldPct / 100;
    const pGrowth = calcPriceGrowthPct / 100;
    const dGrowth = calcDivGrowthPct / 100;

    for (let yr = 1; yr <= calcYears; yr++) {
      yearsArr.push(`Год ${yr}`);
      totalContrib += calcMonthlyAdd * 12;
      const divDripNet = capDrip * curYield * taxMult;
      const divNoDripNet = capNoDrip * curYield * taxMult;
      capDrip = capDrip * (1 + pGrowth) + calcMonthlyAdd * 12 + (calcDrip ? divDripNet : 0);
      capNoDrip = capNoDrip * (1 + pGrowth) + calcMonthlyAdd * 12;
      curYield = curYield * ((1 + dGrowth) / Math.max(0.5, 1 + pGrowth));
      dripCapitalSeries.push(Math.round(capDrip));
      noDripCapitalSeries.push(Math.round(capNoDrip));
      dripNetDivSeries.push(Math.round(calcDrip ? divDripNet : divNoDripNet));
    }

    const finalCap = dripCapitalSeries[dripCapitalSeries.length - 1] ?? calcInvestment;
    const finalAnnualNet = dripNetDivSeries[dripNetDivSeries.length - 1] ?? annualNetNow;
    const yocPct = totalContrib > 0 ? (finalAnnualNet / totalContrib) * 100 : 0;

    return {
      blendedYieldPct,
      annualGrossNow,
      annualNetNow,
      quarterlyNetNow: annualNetNow / 4,
      monthlyNetNow: annualNetNow / 12,
      dailyNetNow: annualNetNow / 365,
      finalCap,
      finalNoDripCap: noDripCapitalSeries[noDripCapitalSeries.length - 1] ?? calcInvestment,
      finalAnnualNet,
      yocPct,
      chartOption: {
        tooltip: { trigger: "axis" as const },
        legend: { top: 0, right: 8, textStyle: { fontSize: 10 } },
        xAxis: { type: "category" as const, data: yearsArr },
        yAxis: {
          type: "value" as const,
          axisLabel: { formatter: (v: number) => `$${(v / 1000).toFixed(0)}k` },
        },
        series: [
          {
            name: "Капитал (DRIP Вкл)",
            type: "line" as const,
            data: dripCapitalSeries,
            lineStyle: { color: "#059669", width: 2 },
            areaStyle: { color: "rgba(5, 150, 105, 0.10)" },
            symbol: "none",
          },
          {
            name: "Капитал (DRIP Выкл)",
            type: "line" as const,
            data: noDripCapitalSeries,
            lineStyle: { color: "#64748B", width: 1.5, type: "dashed" as const },
            symbol: "none",
          },
        ],
      },
    };
  }, [screener, calcSymbols, calcInvestment, calcMonthlyAdd, calcTaxPct, calcDivGrowthPct, calcPriceGrowthPct, calcYears, calcDrip]);

  const columns: DataTableColumn<DividendRow>[] = useMemo(
    () => [
      {
        id: "symbol",
        header: "Тикер / Компания",
        label: "Тикер",
        sortable: true,
        sortField: "symbol",
        defaultPinned: true,
        minWidth: 190,
        render: (r) => (
          <div className="flex items-center gap-2">
            <AssetIcon symbol={r.symbol} size={16} />
            <span className="font-mono text-[12px] font-bold text-[var(--text-primary)]">{r.symbol}</span>
            <span className="truncate text-[11px] text-[var(--text-secondary)]">{r.name}</span>
            {r.in_portfolio ? (
              <span className="rounded-[2px] border border-[var(--color-primary)]/40 bg-[var(--bg-toolbar)] px-1 font-mono text-[9px] text-[var(--color-primary)]">
                Портфель
              </span>
            ) : null}
          </div>
        ),
      },
      {
        id: "price",
        header: "Цена ($)",
        numeric: true,
        align: "right",
        sortable: true,
        sortField: "price",
        render: (r) => <span className="font-mono tabular-nums">{formatUsd(r.price)}</span>,
      },
      {
        id: "yield_pct",
        header: "Yield %",
        numeric: true,
        align: "right",
        sortable: true,
        sortField: "yield_pct",
        render: (r) => (
          <span className="font-mono font-semibold text-[var(--color-profit)] tabular-nums">{r.yield_pct.toFixed(2)}%</span>
        ),
      },
      {
        id: "annual_div_usd",
        header: "Годовая ($)",
        numeric: true,
        align: "right",
        sortable: true,
        sortField: "annual_div_usd",
        render: (r) => <span className="font-mono tabular-nums">{formatUsd(r.annual_div_usd)}</span>,
      },
      {
        id: "period_div_usd",
        header: "За период ($)",
        numeric: true,
        align: "right",
        sortable: true,
        sortField: "period_div_usd",
        render: (r) => <span className="font-mono tabular-nums">{formatUsd(r.period_div_usd)}</span>,
      },
      {
        id: "frequency",
        header: "Частота",
        sortable: true,
        sortField: "frequency",
        render: (r) => (
          <span className="rounded-[2px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-1.5 py-0.5 text-[10.5px] text-[var(--text-secondary)]">
            {r.frequency_label}
          </span>
        ),
      },
      {
        id: "eps_payout_pct",
        header: "EPS Payout",
        numeric: true,
        align: "right",
        sortable: true,
        sortField: "eps_payout_pct",
        render: (r) => <span className="font-mono tabular-nums">{r.eps_payout_pct.toFixed(1)}%</span>,
      },
      {
        id: "fcf_payout_pct",
        header: "FCF Payout",
        numeric: true,
        align: "right",
        sortable: true,
        sortField: "fcf_payout_pct",
        render: (r) => (
          <span className={`font-mono tabular-nums ${r.fcf_payout_pct > 90 ? "font-semibold text-[var(--color-loss)]" : ""}`}>
            {r.fcf_payout_pct.toFixed(1)}%
          </span>
        ),
      },
      {
        id: "cagr_5y_pct",
        header: "5Y CAGR",
        numeric: true,
        align: "right",
        sortable: true,
        sortField: "cagr_5y_pct",
        render: (r) => (
          <span className={`font-mono tabular-nums ${r.cagr_5y_pct >= 0 ? "text-[var(--color-profit)]" : "text-[var(--color-loss)]"}`}>
            {r.cagr_5y_pct >= 0 ? "+" : ""}
            {r.cagr_5y_pct.toFixed(1)}%
          </span>
        ),
      },
      {
        id: "streak_years",
        header: "Streak (лет)",
        numeric: true,
        align: "right",
        sortable: true,
        sortField: "streak_years",
        render: (r) => <span className="font-mono tabular-nums">{r.streak_years}</span>,
      },
      {
        id: "safety_score",
        header: "Safety",
        numeric: true,
        align: "right",
        sortable: true,
        sortField: "safety_score",
        render: (r) => (
          <span
            className={`inline-flex items-center gap-1 rounded-[2px] border px-1.5 py-0.5 font-mono text-[10.5px] font-semibold tabular-nums ${
              r.safety_score >= 80
                ? "border-[var(--color-profit)]/40 bg-[var(--bg-flash-up)] text-[var(--color-profit)]"
                : r.safety_score >= 60
                  ? "border-[var(--color-warning)]/40 bg-[var(--bg-toolbar)] text-[var(--color-warning)]"
                  : "border-[var(--color-loss)]/40 bg-[var(--bg-flash-down)] text-[var(--color-loss)]"
            }`}
          >
            {r.cut_risk ? <AlertTriangle className="size-3" /> : <ShieldCheck className="size-3" />}
            {r.safety_score}
          </span>
        ),
      },
      {
        id: "ex_date",
        header: "Ex-Date",
        sortable: true,
        sortField: "ex_date",
        render: (r) => <span className="font-mono text-[11px] tabular-nums">{r.ex_date}</span>,
      },
      {
        id: "pay_date",
        header: "Pay Date",
        sortable: true,
        sortField: "pay_date",
        defaultVisible: false,
        render: (r) => <span className="font-mono text-[11px] tabular-nums">{r.pay_date}</span>,
      },
      {
        id: "sector",
        header: "Сектор",
        sortable: true,
        sortField: "sector",
        render: (r) => <span className="text-[11px] text-[var(--text-secondary)]">{r.sector}</span>,
      },
    ],
    [],
  );

  const bulkActions: BulkAction<DividendRow>[] = useMemo(
    () => [
      {
        id: "to-calc",
        label: "Открыть в калькуляторе DRIP",
        icon: <Calculator className="size-3.5" />,
        onAction: (rows) => {
          setCalcSymbols(rows.map((r) => r.symbol));
          updateSearch({ tab: "calc", symbol: rows[0]?.symbol ?? search.symbol });
          notify.success("Корзина обновлена", `Добавлено бумаг в калькулятор: ${rows.length}`);
        },
      },
      {
        id: "pdf-selected",
        label: "Экспорт PDF плана",
        icon: <Download className="size-3.5" />,
        onAction: (rows) => {
          setCalcSymbols(rows.map((r) => r.symbol));
          void handleDownloadPdf();
        },
      },
    ],
    [handleDownloadPdf, search.symbol, updateSearch],
  );

  const sortState: DataTableSortState = { field: search.sort, dir: search.dir };

  return (
    <div className="space-y-2">
      <PageHeader
        title="Дивиденды и Пассивный доход"
        badge={screener ? `${screener.total} бумаг · Ср. Yield ${screener.summary.avg_yield_pct.toFixed(2)}%` : undefined}
        aiEntityLabel={`Дивиденды (${search.symbol})`}
        aiSymbol={search.symbol}
        actions={
          <div className="flex items-center gap-1.5">
            <EnvModeSwitcher value={search.env} onChange={(env) => updateSearch({ env })} />
            <button
              type="button"
              disabled={pdfBusy}
              onClick={() => void handleDownloadPdf()}
              className="ht-pressable inline-flex h-[var(--control-sm)] items-center gap-1 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2.5 text-[11px] font-medium text-[var(--text-primary)] hover:border-[var(--color-primary)] disabled:opacity-55"
              title="Скачать многостраничный дивидендный план PDF (⌘P)"
            >
              <Download className="size-3.5 text-[var(--color-primary)]" />
              <span>PDF план (⌘P)</span>
            </button>
          </div>
        }
      />

      {/* Tabs */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1.5">
        <div className="flex flex-wrap items-center gap-1">
          {[
            { id: "screener" as const, label: "Скринер «Кто сколько платит»", icon: TrendingUp },
            { id: "calc" as const, label: "Авто-калькулятор и DRIP", icon: Calculator },
            { id: "goal" as const, label: "Обратный Goal Planner (12/12)", icon: Target },
            { id: "calendar" as const, label: "Календарь выплат (12 мес.)", icon: Calendar },
          ].map((t) => {
            const Icon = t.icon;
            const active = activeTab === t.id;
            return (
              <button
                key={t.id}
                type="button"
                onClick={() => updateSearch({ tab: t.id })}
                className={`ht-pressable inline-flex h-[var(--control-sm)] items-center gap-1.5 rounded-[4px] border px-2.5 text-[11.5px] font-medium ${
                  active
                    ? "border-[var(--color-primary)] bg-[var(--color-primary)] text-white"
                    : "border-transparent bg-transparent text-[var(--text-secondary)] hover:bg-[var(--bg-toolbar)] hover:text-[var(--text-primary)]"
                }`}
              >
                <Icon className="size-3.5" />
                <span>{t.label}</span>
              </button>
            );
          })}
        </div>
        {screener ? (
          <div className="flex items-center gap-3 font-mono text-[10.5px] text-[var(--text-secondary)] tabular-nums">
            <span>Monthly: <b className="text-[var(--text-primary)]">{screener.summary.monthly_count}</b></span>
            <span>Ex-Date ≤7д: <b className="text-[var(--color-warning)]">{screener.summary.upcoming_7d_count}</b></span>
            <span>Cut Risk: <b className="text-[var(--color-loss)]">{screener.summary.cut_risk_count}</b></span>
          </div>
        ) : null}
      </div>

      {/* TAB 1: SCREENER */}
      {activeTab === "screener" ? (
        <div className="space-y-2">
          {/* Presets & Filters */}
          <div className="space-y-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5">
            <div className="flex flex-wrap items-center gap-1">
              {PRESETS.map((p) => (
                <button
                  key={p.id || "all"}
                  type="button"
                  onClick={() => updateSearch({ preset: p.id })}
                  className={`ht-pressable h-6 rounded-[4px] border px-2 text-[11px] font-medium ${
                    search.preset === p.id
                      ? "border-[var(--color-primary)] bg-[var(--color-primary)] text-white"
                      : "border-[var(--border-subtle)] bg-[var(--bg-toolbar)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  {p.label}
                </button>
              ))}
            </div>

            {(() => {
              const rareFilterCount =
                (assetType !== "ALL" ? 1 : 0) +
                (frequency !== "ALL" ? 1 : 0) +
                (sector !== "ALL" ? 1 : 0) +
                (maxPayout.trim() ? 1 : 0) +
                (minStreak.trim() ? 1 : 0);
              return (
                <div className="space-y-1.5">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <div className="relative min-w-[200px] flex-1">
                      <Search className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-[var(--text-secondary)]" />
                      <input
                        value={search.q}
                        onChange={(e) => updateSearch({ q: e.target.value })}
                        placeholder="Поиск тикера, компании, сектора…"
                        className="h-[var(--control-sm)] w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] pr-2 pl-7 text-[11.5px] text-[var(--text-primary)] outline-none focus:border-[var(--color-primary)]"
                      />
                    </div>

                    <input
                      type="number"
                      step="0.5"
                      value={minYield}
                      onChange={(e) => setMinYield(e.target.value)}
                      placeholder="Доходность от %"
                      className="h-[var(--control-sm)] w-32 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 font-mono text-[11px] text-[var(--text-primary)] outline-none focus:border-[var(--color-primary)]"
                    />

                    <div className="w-40">
                      <DropSelect
                        value={exDateWindow}
                        onValueChange={(v) => setExDateWindow(v as "ALL" | "7" | "30" | "90")}
                        options={[
                          { value: "ALL", label: "Дата отсечки: Все" },
                          { value: "7", label: "Отсечка ≤ 7 дней" },
                          { value: "30", label: "Отсечка ≤ 30 дней" },
                          { value: "90", label: "Отсечка ≤ 90 дней" },
                        ]}
                      />
                    </div>

                    <label className="inline-flex h-[var(--control-sm)] cursor-pointer items-center gap-1.5 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2.5 text-[11px] text-[var(--text-secondary)]">
                      <input
                        type="checkbox"
                        checked={portfolioOnly}
                        onChange={(e) => setPortfolioOnly(e.target.checked)}
                        className="accent-[var(--color-primary)]"
                      />
                      <span className="truncate">Мой портфель</span>
                    </label>

                    <button
                      type="button"
                      onClick={() => setFiltersOpen((o) => !o)}
                      className={`ht-pressable inline-flex h-[var(--control-sm)] items-center gap-1.5 rounded-[4px] border px-2.5 text-[11px] font-medium transition-colors ${
                        filtersOpen || rareFilterCount > 0
                          ? "border-[var(--color-primary)] bg-[var(--color-primary)]/10 text-[var(--color-primary)]"
                          : "border-[var(--border-subtle)] bg-[var(--bg-toolbar)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                      }`}
                    >
                      <Filter className="size-3" />
                      <span>{rareFilterCount > 0 ? `Фильтры (${rareFilterCount})` : "Фильтры"}</span>
                    </button>
                  </div>

                  <div className="ht-accordion" data-open={filtersOpen ? "true" : "false"}>
                    <div className="ht-accordion-inner">
                      <div className="grid grid-cols-2 gap-1.5 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2 sm:grid-cols-3 lg:grid-cols-6">
                        <DropSelect
                          value={assetType}
                          onValueChange={setAssetType}
                          options={[
                            { value: "ALL", label: "Тип: Все" },
                            { value: "STOCK", label: "Акции" },
                            { value: "ETF", label: "ETF" },
                            { value: "REIT", label: "REIT / BDC" },
                          ]}
                        />

                        <DropSelect
                          value={frequency}
                          onValueChange={setFrequency}
                          options={[
                            { value: "ALL", label: "Частота: Все" },
                            { value: "monthly", label: "Ежемесячно" },
                            { value: "quarterly", label: "Квартально" },
                          ]}
                        />

                        <DropSelect
                          value={sector}
                          onValueChange={setSector}
                          options={[
                            { value: "ALL", label: "Сектор: Все" },
                            ...(screener?.sectors ?? []).map((s) => ({ value: s, label: s })),
                          ]}
                        />

                        <input
                          type="number"
                          step="5"
                          value={maxPayout}
                          onChange={(e) => setMaxPayout(e.target.value)}
                          placeholder="Макс. FCF Pay %"
                          className="h-[var(--control-sm)] rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 font-mono text-[11px] text-[var(--text-primary)] outline-none focus:border-[var(--color-primary)]"
                        />

                        <input
                          type="number"
                          step="1"
                          value={minStreak}
                          onChange={(e) => setMinStreak(e.target.value)}
                          placeholder="Мин. лет роста"
                          className="h-[var(--control-sm)] rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 font-mono text-[11px] text-[var(--text-primary)] outline-none focus:border-[var(--color-primary)]"
                        />

                        <button
                          type="button"
                          disabled={rareFilterCount === 0}
                          onClick={() => {
                            setAssetType("ALL");
                            setFrequency("ALL");
                            setSector("ALL");
                            setMaxPayout("");
                            setMinStreak("");
                          }}
                          className="ht-pressable h-[var(--control-sm)] rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] disabled:opacity-40"
                        >
                          Сбросить фильтры
                        </button>
                      </div>
                    </div>
                  </div>
                </div>
              );
            })()}
          </div>

          {portfolioOnly && !loadingScreener && (screener?.items ?? []).length === 0 ? (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2.5 text-[11.5px]">
              <span className="text-[var(--text-secondary)]">
                В вашем портфеле пока нет дивидендных акций или ETF. Подключите брокерский счёт или добавьте активы в портфель.
              </span>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => void navigate({ to: "/accounts" as never })}
                  className="ht-pressable h-[var(--control-sm)] rounded-[4px] border border-[var(--color-primary)] bg-[var(--color-primary)] px-2.5 text-[11px] font-medium text-white"
                >
                  + Подключить счёт
                </button>
                <button
                  type="button"
                  onClick={() => void navigate({ to: "/portfolio" as never })}
                  className="ht-pressable h-[var(--control-sm)] rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2.5 text-[11px] font-medium text-[var(--text-primary)] hover:border-[var(--color-primary)]"
                >
                  + Добавить акции
                </button>
              </div>
            </div>
          ) : null}

          <DataTable
            tableId="dividends-screener-v1"
            data={(screener?.items ?? []).filter((item) => {
              if (exDateWindow === "ALL") return true;
              const maxDays = Number(exDateWindow);
              if (typeof item.days_to_ex === "number" && Number.isFinite(item.days_to_ex)) {
                return item.days_to_ex >= 0 && item.days_to_ex <= maxDays;
              }
              const ts = Date.parse(item.ex_date || "");
              if (Number.isNaN(ts)) return false;
              const diffDays = (ts - Date.now()) / 86_400_000;
              return diffDays >= -1 && diffDays <= maxDays;
            })}
            columns={columns}
            getRowId={(r) => r.symbol}
            loading={loadingScreener}
            serverSort
            sort={sortState}
            onSortChange={(next) => updateSearch({ sort: next.field, dir: next.dir })}
            selectable
            bulkActions={bulkActions}
            enableExport
            exportFilename="huseynovlar-dividends-screener.csv"
            enableColumnManager
            enableSavedViews
            maxHeight={430}
            rowClassName={(row) =>
              row.symbol === search.symbol
                ? "group cursor-pointer bg-[var(--bg-toolbar)]/80 hover:bg-[var(--bg-toolbar)]"
                : "group cursor-pointer hover:bg-[var(--bg-toolbar)]"
            }
            onRowClick={(row) => {
              updateSearch({ symbol: row.symbol });
              setCalcSymbols([row.symbol]);
              setDetailOpen(true);
            }}
            getRowContextMenu={(row) =>
              buildDividendsContextMenu({
                symbol: row.symbol,
                navigate: (to, s) => void navigate({ to, search: s as never }),
                onDownloadPdf: () => void handleDownloadPdf(),
              })
            }
          />

          {/* Selected Stock/ETF Dividend Card (Screener tab ONLY) */}
          {detailOpen && search.symbol ? (
            <DividendDetailCard
              symbol={search.symbol}
              env={search.env}
              onClose={() => setDetailOpen(false)}
            />
          ) : null}
        </div>
      ) : null}

      {/* TAB 2: LIVE AUTO-CALC (MODE A) */}
      {activeTab === "calc" ? (
        <div className="grid grid-cols-1 gap-2 lg:grid-cols-12">
          <div className="space-y-2.5 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 lg:col-span-4">
            <div className="flex items-center justify-between border-b border-[var(--border-subtle)] pb-1.5">
              <span className="text-[12px] font-semibold text-[var(--text-primary)]">Режим А — «Сколько я получу?»</span>
              <button
                type="button"
                onClick={() => {
                  const pSyms = (screener?.items ?? []).filter((i) => i.in_portfolio).map((i) => i.symbol);
                  setCalcSymbols(pSyms.length > 0 ? pSyms : ["SCHD", "O", "KO", "JNJ", "JEPI"]);
                  notify.info("Портфель подставлен", "Расчёт обновлён мгновенно");
                }}
                className="ht-pressable rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2 py-0.5 text-[10.5px] font-medium text-[var(--color-primary)] hover:border-[var(--color-primary)]"
              >
                Мой портфель
              </button>
            </div>

            <div>
              <div className="mb-1 text-[10.5px] text-[var(--text-secondary)]">Выбранные тикеры (клик для переключения)</div>
              <div className="flex flex-wrap gap-1">
                {["SCHD", "O", "JEPI", "JEPQ", "KO", "JNJ", "PG", "MAIN", "VYM", "ABBV"].map((sym) => {
                  const on = calcSymbols.includes(sym);
                  return (
                    <button
                      key={sym}
                      type="button"
                      onClick={() =>
                        setCalcSymbols((prev) =>
                          prev.includes(sym) ? (prev.length > 1 ? prev.filter((x) => x !== sym) : prev) : [...prev, sym],
                        )
                      }
                      className={`ht-pressable rounded-[2px] border px-1.5 py-0.5 font-mono text-[10.5px] ${
                        on
                          ? "border-[var(--color-primary)] bg-[var(--color-primary)] text-white"
                          : "border-[var(--border-subtle)] bg-[var(--bg-toolbar)] text-[var(--text-secondary)]"
                      }`}
                    >
                      {sym}
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="grid grid-cols-2 gap-2">
              <label className="space-y-0.5">
                <span className="text-[10.5px] text-[var(--text-secondary)]">Сумма инвестиции ($)</span>
                <input
                  type="number"
                  value={calcInvestment}
                  onChange={(e) => setCalcInvestment(Math.max(100, Number(e.target.value) || 0))}
                  className="h-[var(--control-sm)] w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 font-mono text-[12px] text-[var(--text-primary)] tabular-nums"
                />
              </label>
              <label className="space-y-0.5">
                <span className="text-[10.5px] text-[var(--text-secondary)]">Пополнение ($/мес)</span>
                <input
                  type="number"
                  value={calcMonthlyAdd}
                  onChange={(e) => setCalcMonthlyAdd(Math.max(0, Number(e.target.value) || 0))}
                  className="h-[var(--control-sm)] w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 font-mono text-[12px] text-[var(--text-primary)] tabular-nums"
                />
              </label>
            </div>

            <div className="space-y-1">
              <div className="flex items-center justify-between text-[10.5px] text-[var(--text-secondary)]">
                <span>Налог на дивиденды (Withholding Tax)</span>
                <span className="font-mono font-semibold text-[var(--text-primary)]">{calcTaxPct}%</span>
              </div>
              <div className="flex items-center gap-1">
                {[0, 10, 15, 30].map((t) => (
                  <button
                    key={t}
                    type="button"
                    onClick={() => setCalcTaxPct(t)}
                    className={`ht-pressable h-6 flex-1 rounded-[4px] border font-mono text-[10.5px] ${
                      calcTaxPct === t
                        ? "border-[var(--color-primary)] bg-[var(--color-primary)] text-white"
                        : "border-[var(--border-subtle)] bg-[var(--bg-toolbar)] text-[var(--text-secondary)]"
                    }`}
                  >
                    {t}%
                  </button>
                ))}
                <input
                  type="number"
                  min={0}
                  max={50}
                  value={calcTaxPct}
                  onChange={(e) => setCalcTaxPct(Math.max(0, Math.min(50, Number(e.target.value) || 0)))}
                  className="h-6 w-14 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 font-mono text-[11px] text-[var(--text-primary)]"
                />
              </div>
            </div>

            <div className="space-y-2">
              <label className="block space-y-0.5">
                <div className="flex justify-between text-[10.5px] text-[var(--text-secondary)]">
                  <span>Рост дивидендов (CAGR %/год)</span>
                  <span className="font-mono text-[var(--text-primary)]">{calcDivGrowthPct.toFixed(1)}%</span>
                </div>
                <input
                  type="range"
                  min={0}
                  max={20}
                  step={0.5}
                  value={calcDivGrowthPct}
                  onChange={(e) => setCalcDivGrowthPct(Number(e.target.value))}
                  className="w-full accent-[var(--color-primary)]"
                />
              </label>
              <label className="block space-y-0.5">
                <div className="flex justify-between text-[10.5px] text-[var(--text-secondary)]">
                  <span>Рост цены акции (%/год)</span>
                  <span className="font-mono text-[var(--text-primary)]">{calcPriceGrowthPct.toFixed(1)}%</span>
                </div>
                <input
                  type="range"
                  min={0}
                  max={15}
                  step={0.5}
                  value={calcPriceGrowthPct}
                  onChange={(e) => setCalcPriceGrowthPct(Number(e.target.value))}
                  className="w-full accent-[var(--color-primary)]"
                />
              </label>
              <label className="block space-y-0.5">
                <div className="flex justify-between text-[10.5px] text-[var(--text-secondary)]">
                  <span>Горизонт инвестирования</span>
                  <span className="font-mono text-[var(--text-primary)]">{calcYears} лет</span>
                </div>
                <input
                  type="range"
                  min={1}
                  max={30}
                  step={1}
                  value={calcYears}
                  onChange={(e) => setCalcYears(Number(e.target.value))}
                  className="w-full accent-[var(--color-primary)]"
                />
              </label>
            </div>

            <label className="flex cursor-pointer items-center justify-between rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-2.5 py-2">
              <span className="text-[11.5px] font-medium text-[var(--text-primary)]">DRIP (Реинвестировать дивиденды)</span>
              <input
                type="checkbox"
                checked={calcDrip}
                onChange={(e) => setCalcDrip(e.target.checked)}
                className="size-4 accent-[var(--color-profit)]"
              />
            </label>
          </div>

          <div className="space-y-2 lg:col-span-8">
            <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-4">
              {[
                { label: "В день (чистыми)", val: formatUsd(liveCalc.dailyNetNow), sub: `До налога: ${formatUsd(liveCalc.annualGrossNow / 365)}` },
                { label: "В месяц (чистыми)", val: formatUsd(liveCalc.monthlyNetNow), sub: `До налога: ${formatUsd(liveCalc.annualGrossNow / 12)}` },
                { label: "В квартал (чистыми)", val: formatUsd(liveCalc.quarterlyNetNow), sub: `Yield: ${liveCalc.blendedYieldPct.toFixed(2)}%` },
                { label: "В год (чистыми)", val: formatUsd(liveCalc.annualNetNow), sub: `До налога: ${formatUsd(liveCalc.annualGrossNow)}` },
              ].map((k) => (
                <div key={k.label} className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5">
                  <div className="text-[10.5px] text-[var(--text-secondary)]">{k.label}</div>
                  <div className="mt-0.5 font-mono text-[15px] font-bold text-[var(--color-profit)] tabular-nums">{k.val}</div>
                  <div className="font-mono text-[10px] text-[var(--text-secondary)] tabular-nums">{k.sub}</div>
                </div>
              ))}
            </div>

            <div className="grid grid-cols-3 gap-1.5">
              <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5">
                <div className="text-[10.5px] text-[var(--text-secondary)]">Итоговый капитал ({calcYears} лет)</div>
                <div className="font-mono text-[15px] font-bold text-[var(--text-primary)] tabular-nums">{formatUsd(liveCalc.finalCap)}</div>
              </div>
              <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5">
                <div className="text-[10.5px] text-[var(--text-secondary)]">Yield on Cost (YoC)</div>
                <div className="font-mono text-[15px] font-bold text-[var(--color-primary)] tabular-nums">{liveCalc.yocPct.toFixed(2)}%</div>
              </div>
              <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5">
                <div className="text-[10.5px] text-[var(--text-secondary)]">Эффект DRIP за {calcYears} лет</div>
                <div className="font-mono text-[15px] font-bold text-[var(--color-profit)] tabular-nums">
                  +{formatUsd(Math.max(0, liveCalc.finalCap - liveCalc.finalNoDripCap))}
                </div>
              </div>
            </div>

            <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
              <div className="mb-1 flex items-center justify-between text-[11.5px] font-semibold text-[var(--text-primary)]">
                <span>Сравнение роста капитала: DRIP Вкл vs DRIP Выкл ($)</span>
                <span className="font-mono text-[10.5px] text-[var(--text-secondary)]">Корзина: {calcSymbols.join(", ")}</span>
              </div>
              <EChartBox option={liveCalc.chartOption} height={270} />
            </div>
          </div>
        </div>
      ) : null}

      {/* TAB 3: REVERSE GOAL PLANNER (MODE B) */}
      {activeTab === "goal" ? (
        <div className="space-y-2">
          <div className="grid grid-cols-1 gap-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 md:grid-cols-4">
            <label className="space-y-1">
              <span className="text-[10.5px] text-[var(--text-secondary)]">Целевой доход ($ / мес чистыми)</span>
              <input
                type="number"
                step={100}
                value={goalMonthlyNet}
                onChange={(e) => setGoalMonthlyNet(Math.max(50, Number(e.target.value) || 0))}
                className="h-8 w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 font-mono text-[13px] font-semibold text-[var(--text-primary)] tabular-nums"
              />
            </label>
            <label className="space-y-1">
              <span className="text-[10.5px] text-[var(--text-secondary)]">Налог на дивиденды (%)</span>
              <input
                type="number"
                min={0}
                max={50}
                value={goalTaxPct}
                onChange={(e) => setGoalTaxPct(Math.max(0, Math.min(50, Number(e.target.value) || 0)))}
                className="h-8 w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 font-mono text-[13px] text-[var(--text-primary)] tabular-nums"
              />
            </label>
            <div className="space-y-1 md:col-span-2">
              <span className="text-[10.5px] text-[var(--text-secondary)]">Профиль риска корзины (равномерные выплаты 12/12 мес.)</span>
              <div className="flex gap-1.5">
                {[
                  { id: "conservative" as const, label: "Консервативный Aristocrats" },
                  { id: "balanced" as const, label: "Сбалансированный ETF" },
                  { id: "high_yield" as const, label: "Высокодоходный Monthly" },
                ].map((p) => (
                  <button
                    key={p.id}
                    type="button"
                    onClick={() => setGoalProfile(p.id)}
                    className={`ht-pressable h-8 flex-1 rounded-[4px] border px-2 text-[11px] font-medium ${
                      goalProfile === p.id
                        ? "border-[var(--color-primary)] bg-[var(--color-primary)] text-white"
                        : "border-[var(--border-subtle)] bg-[var(--bg-toolbar)] text-[var(--text-secondary)]"
                    }`}
                  >
                    {p.label}
                  </button>
                ))}
              </div>
            </div>
          </div>

          {loadingGoal || !goalData ? (
            <TerminalSkeleton className="h-64 w-full" />
          ) : (
            <div className="space-y-2">
              <div className="grid grid-cols-2 gap-1.5 lg:grid-cols-4">
                <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5">
                  <div className="text-[10.5px] text-[var(--text-secondary)]">Требуемый капитал (корзина)</div>
                  <div className="font-mono text-[16px] font-bold text-[var(--text-primary)] tabular-nums">
                    {formatUsd(goalData.required_capital_usd)}
                  </div>
                </div>
                <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5">
                  <div className="text-[10.5px] text-[var(--text-secondary)]">Средняя доходность корзины</div>
                  <div className="font-mono text-[16px] font-bold text-[var(--color-profit)] tabular-nums">
                    {goalData.blended_yield_pct.toFixed(2)}%
                  </div>
                </div>
                <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5">
                  <div className="text-[10.5px] text-[var(--text-secondary)]">Покрытие месяцев выплат</div>
                  <div className="font-mono text-[16px] font-bold text-[var(--color-primary)] tabular-nums">
                    {goalData.covered_months} / 12 месяцев
                  </div>
                </div>
                <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5">
                  <div className="text-[10.5px] text-[var(--text-secondary)]">
                    Если только {goalData.single_ticker?.symbol ?? search.symbol}
                  </div>
                  <div className="font-mono text-[14px] font-semibold text-[var(--text-primary)] tabular-nums">
                    {goalData.single_ticker ? formatUsd(goalData.single_ticker.required_capital_usd) : "—"}
                  </div>
                </div>
              </div>

              <div className="grid grid-cols-1 gap-2 lg:grid-cols-12">
                <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 lg:col-span-5">
                  <div className="mb-1 text-[11.5px] font-semibold text-[var(--text-primary)]">
                    Распределение чистых выплат по месяцам ($/мес)
                  </div>
                  <EChartBox
                    height={260}
                    option={{
                      tooltip: { trigger: "axis" as const },
                      xAxis: { type: "category" as const, data: goalData.monthly_schedule.map((m) => m.label) },
                      yAxis: { type: "value" as const, axisLabel: { formatter: (v: number) => `$${v}` } },
                      series: [
                        {
                          name: "Чистыми ($)",
                          type: "bar" as const,
                          data: goalData.monthly_schedule.map((m) => m.net_usd),
                          itemStyle: { color: "#059669", borderRadius: [2, 2, 0, 0] },
                        },
                      ],
                    }}
                  />
                </div>

                <div className="overflow-x-auto rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 lg:col-span-7">
                  <div className="mb-2 flex items-center justify-between">
                    <span className="text-[11.5px] font-semibold text-[var(--text-primary)]">
                      Готовая диверсифицированная корзина ({goalData.basket.length} бумаг)
                    </span>
                    <button
                      type="button"
                      onClick={() => {
                        setCalcSymbols(goalData.basket.map((b) => b.symbol));
                        setCalcInvestment(Math.round(goalData.required_capital_usd));
                        updateSearch({ tab: "calc" });
                      }}
                      className="ht-pressable rounded-[4px] border border-[var(--color-primary)] bg-[var(--color-primary)] px-2.5 py-1 text-[11px] font-medium text-white"
                    >
                      Перенести в DRIP калькулятор
                    </button>
                  </div>
                  <DataTable
                    tableId="dividends-goal-basket"
                    data={goalData.basket}
                    getRowId={(b) => b.symbol}
                    searchable={goalData.basket.length > 5}
                    searchPlaceholder="Фильтр тикера…"
                    onRowClick={(b) => void navigate({ to: "/markets/$symbol", params: { symbol: b.symbol } })}
                    getRowContextMenu={(b) =>
                      buildDividendsContextMenu({
                        symbol: b.symbol,
                        navigate: (to, s) => void navigate({ to, search: s as never }),
                        onDownloadPdf: () => void handleDownloadPdf(),
                      })
                    }
                    columns={[
                      {
                        id: "symbol",
                        header: "Тикер",
                        sortable: true,
                        sortValue: (b) => b.symbol,
                        render: (b) => (
                          <span className="inline-flex items-center gap-1.5 font-mono font-semibold text-[var(--text-primary)]">
                            <AssetIcon symbol={b.symbol} size={15} />
                            <span>{b.symbol}</span>
                          </span>
                        ),
                      },
                      {
                        id: "frequency_label",
                        header: "Частота",
                        sortable: true,
                        sortValue: (b) => b.frequency_label,
                        render: (b) => <span className="text-[var(--text-secondary)]">{b.frequency_label}</span>,
                      },
                      {
                        id: "weight_pct",
                        header: "Вес %",
                        align: "right",
                        numeric: true,
                        sortable: true,
                        sortValue: (b) => b.weight_pct,
                        render: (b) => <span className="font-mono tabular-nums">{b.weight_pct.toFixed(1)}%</span>,
                      },
                      {
                        id: "allocation_usd",
                        header: "Аллокация ($)",
                        align: "right",
                        numeric: true,
                        sortable: true,
                        sortValue: (b) => b.allocation_usd,
                        render: (b) => <span className="font-mono tabular-nums">{formatUsd(b.allocation_usd)}</span>,
                      },
                      {
                        id: "yield_pct",
                        header: "Yield %",
                        align: "right",
                        numeric: true,
                        sortable: true,
                        sortValue: (b) => b.yield_pct,
                        render: (b) => <span className="font-mono text-[var(--color-profit)] tabular-nums">{b.yield_pct.toFixed(2)}%</span>,
                      },
                      {
                        id: "annual_net_usd",
                        header: "Чистыми/год",
                        align: "right",
                        numeric: true,
                        sortable: true,
                        sortValue: (b) => b.annual_net_usd,
                        render: (b) => <span className="font-mono font-semibold tabular-nums">{formatUsd(b.annual_net_usd)}</span>,
                      },
                      {
                        id: "safety_score",
                        header: "Safety",
                        align: "right",
                        numeric: true,
                        sortable: true,
                        sortValue: (b) => b.safety_score,
                        render: (b) => <span className="font-mono tabular-nums">{b.safety_score}/100</span>,
                      },
                    ]}
                  />
                </div>
              </div>
            </div>
          )}
        </div>
      ) : null}

      {/* TAB 4: 12-MONTH CALENDAR */}
      {activeTab === "calendar" ? (
        <div className="space-y-2">
          {/* Calendar Source Switcher */}
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-[11px] font-medium text-[var(--text-secondary)]">Источник календаря:</span>
              <div className="inline-flex flex-wrap rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-0.5">
                {(
                  [
                    { id: "portfolio", label: "Мой портфель" },
                    { id: "screener", label: "Топ скринера" },
                    { id: "goal_planner", label: "Корзина Goal Planner" },
                    { id: "selected", label: "Выбранный тикер" },
                  ] as const
                ).map((src) => (
                  <button
                    key={src.id}
                    type="button"
                    onClick={() => setCalendarSource(src.id)}
                    className={`ht-pressable rounded-[3px] px-2.5 py-1 text-[11px] font-medium transition-colors ${
                      calendarSource === src.id
                        ? "bg-[var(--color-primary)] text-white"
                        : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                    }`}
                  >
                    {src.label}
                  </button>
                ))}
              </div>
            </div>

            {calendarSource === "selected" ? (
              <div className="flex items-center gap-1.5">
                <span className="text-[11px] text-[var(--text-secondary)]">Тикер:</span>
                <div className="w-40">
                  <DropSelect
                    value={search.symbol || "SCHD"}
                    onValueChange={(val) => updateSearch({ symbol: val })}
                    options={(screener?.items ?? []).length > 0
                      ? (screener?.items ?? []).map((item) => ({
                          value: item.symbol,
                          label: `${item.symbol} · ${item.yield_pct.toFixed(1)}%`,
                        }))
                      : [
                          { value: "SCHD", label: "SCHD" },
                          { value: "O", label: "O" },
                          { value: "KO", label: "KO" },
                          { value: "JNJ", label: "JNJ" },
                          { value: "JEPI", label: "JEPI" },
                        ]}
                  />
                </div>
              </div>
            ) : null}
          </div>

          {loadingCal || !calendarData ? (
            <TerminalSkeleton className="h-72 w-full" />
          ) : (
            <div className="grid grid-cols-1 gap-2 lg:grid-cols-12">
              <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 lg:col-span-6">
                <div className="mb-1 flex flex-wrap items-center justify-between gap-1">
                  <span className="text-[12px] font-semibold text-[var(--text-primary)]">
                    Помесячный календарь выплат (Янв–Дек, $)
                  </span>
                  <span className="font-mono text-[11px] text-[var(--color-profit)] tabular-nums">
                    Чистыми/год: {formatUsd(calendarData.total_annual_net_usd)} (ср. {formatUsd(calendarData.avg_monthly_net_usd)}/мес)
                  </span>
                </div>
                <EChartBox
                  height={280}
                  option={{
                    tooltip: { trigger: "axis" as const },
                    grid: { top: 44, left: 48, right: 16, bottom: 26 },
                    legend: { top: 2, left: "center" as const, textStyle: { fontSize: 10 } },
                    xAxis: { type: "category" as const, data: calendarData.months.map((m) => m.label) },
                    yAxis: { type: "value" as const, axisLabel: { formatter: (v: number) => `$${v}` } },
                    series: [
                      {
                        name: "До налога ($)",
                        type: "bar" as const,
                        data: calendarData.months.map((m) => m.gross_usd),
                        itemStyle: { color: "#94A3B8", borderRadius: [2, 2, 0, 0] },
                      },
                      {
                        name: "Чистыми ($)",
                        type: "bar" as const,
                        data: calendarData.months.map((m) => m.net_usd),
                        itemStyle: { color: "#059669", borderRadius: [2, 2, 0, 0] },
                      },
                    ],
                  }}
                />
              </div>

              <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 lg:col-span-6">
                <div className="mb-2 flex items-center justify-between gap-2">
                  <span className="text-[12px] font-semibold text-[var(--text-primary)]">
                    Ближайшие выплаты (Ex-Date / Pay-Date)
                  </span>
                  <span className="font-mono text-[10.5px] text-[var(--text-secondary)] tabular-nums">
                    {calendarData.upcoming.length} бумаг
                  </span>
                </div>
                <DataTable
                  tableId="dividends-calendar-upcoming"
                  data={calendarData.upcoming}
                  getRowId={(u) => u.symbol}
                  searchable={calendarData.upcoming.length > 5}
                  searchPlaceholder="Поиск по тикеру…"
                  emptyText="Нет запланированных выплат для выбранного источника."
                  onRowClick={(u) => void navigate({ to: "/markets/$symbol", params: { symbol: u.symbol } })}
                  columns={[
                    {
                      id: "symbol",
                      header: "Тикер / Бумага",
                      sortable: true,
                      sortValue: (u) => u.symbol,
                      render: (u) => (
                        <div className="flex items-center gap-1.5">
                          <AssetIcon symbol={u.symbol} size={15} />
                          <span className="font-mono font-bold text-[var(--text-primary)]">{u.symbol}</span>
                          <span className="max-w-[120px] truncate text-[10.5px] text-[var(--text-secondary)]">{u.name}</span>
                        </div>
                      ),
                    },
                    {
                      id: "ex_date",
                      header: "Ex-Date",
                      sortable: true,
                      sortValue: (u) => u.ex_date,
                      render: (u) => (
                        <span className="font-mono tabular-nums">
                          <span>{u.ex_date}</span>
                          {u.days_to_ex >= 0 && u.days_to_ex <= 14 ? (
                            <span className="ml-1 rounded-[2px] bg-[var(--color-primary)]/15 px-1 text-[9.5px] text-[var(--color-primary)]">
                              {u.days_to_ex}д
                            </span>
                          ) : null}
                        </span>
                      ),
                    },
                    {
                      id: "pay_date",
                      header: "Pay-Date",
                      sortable: true,
                      sortValue: (u) => u.pay_date,
                      render: (u) => <span className="font-mono text-[var(--text-secondary)] tabular-nums">{u.pay_date}</span>,
                    },
                    {
                      id: "period_div_usd",
                      header: "Див./акц.",
                      align: "right",
                      numeric: true,
                      sortable: true,
                      sortValue: (u) => u.period_div_usd,
                      render: (u) => <span className="font-mono tabular-nums">{formatUsd(u.period_div_usd)}</span>,
                    },
                    {
                      id: "est_payout_gross_usd",
                      header: "До налога",
                      align: "right",
                      numeric: true,
                      sortable: true,
                      sortValue: (u) => u.est_payout_gross_usd,
                      render: (u) => (
                        <span className="font-mono text-[var(--text-secondary)] tabular-nums">
                          {formatUsd(u.est_payout_gross_usd)}
                        </span>
                      ),
                    },
                    {
                      id: "est_payout_net_usd",
                      header: "Чистыми ($)",
                      align: "right",
                      numeric: true,
                      sortable: true,
                      sortValue: (u) => u.est_payout_net_usd,
                      render: (u) => (
                        <span className="font-mono font-semibold text-[var(--color-profit)] tabular-nums">
                          {formatUsd(u.est_payout_net_usd)}
                        </span>
                      ),
                    },
                  ]}
                />
              </div>
            </div>
          )}
        </div>
      ) : null}

      {contextMenuNode}
    </div>
  );
}
