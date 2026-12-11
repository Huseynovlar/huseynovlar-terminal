import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { createFileRoute, useNavigate } from "@tanstack/react-router";
import {
  Activity,
  BarChart2,
  BookOpen,
  Calculator,
  Compass,
  Filter,
  Globe,
  Grid,
  Layers,
  Percent,
  Shield,
  TrendingUp,
} from "lucide-react";

import {
  AssetIcon,
  DataTable,
  type DataTableColumn,
  PageHeader,
  SegmentedTabs,
  SplitViewInspector,
  TerminalSkeleton,
  useContextMenu,
} from "@/components/core";
import { buildAnalyticsWidgetContextMenu, buildAssetContextMenu } from "@/components/core/context-menu-builders";
import { EChartBox } from "@/components/pro/EChartBox";
import { notify } from "@/components/ui/toast";
import { apiRequest } from "@/framework/api-client";
import { historyChanged, useLiveEvents } from "@/framework/use-live-socket";
import { formatUsd } from "@/lib/format-currency";

type QuantTab =
  | "seasonality"
  | "comp"
  | "formula"
  | "fxc"
  | "rrg"
  | "wei"
  | "farv"
  | "gex"
  | "levels"
  | "carry"
  | "screener"
  | "risk";

export const Route = createFileRoute("/(main)/_terminal/seasonality")({
  validateSearch: (search: Record<string, unknown>) => ({
    tab: (typeof search.tab === "string" ? search.tab : "seasonality") as QuantTab,
    symbol: typeof search.symbol === "string" ? search.symbol : "XAUUSD",
    symbols: typeof search.symbols === "string" ? search.symbols : "XAUUSD,SPY,BTCUSD",
    expr: typeof search.expr === "string" ? search.expr : "XAUUSD/XAGUSD",
  }),
  component: ProQuantHubPage,
});

const TABS: Array<{ id: QuantTab; label: string; icon: typeof Activity }> = [
  { id: "seasonality", label: "Сезонность & Session Edge", icon: BarChart2 },
  { id: "comp", label: "COMP (до 5 тикеров)", icon: TrendingUp },
  { id: "formula", label: "Formula Chart", icon: Calculator },
  { id: "fxc", label: "FXC 9×9", icon: Grid },
  { id: "rrg", label: "RRG Ротация", icon: Compass },
  { id: "wei", label: "WEI / GLCO", icon: Globe },
  { id: "farv", label: "FA / RV", icon: BookOpen },
  { id: "gex", label: "OMON / OVDV / GEX", icon: Layers },
  { id: "levels", label: "Market Levels", icon: Activity },
  { id: "carry", label: "FX Carry Matrix", icon: Percent },
  { id: "screener", label: "Multi-Factor Screener", icon: Filter },
  { id: "risk", label: "Kelly / Playbook / Multi-EA", icon: Shield },
];

function safeNum(val: unknown, fallback = 0): number {
  const n = Number(val);
  return Number.isFinite(n) ? n : fallback;
}

function safeFmtTs(ts: unknown): string {
  const n = Number(ts);
  if (!Number.isFinite(n) || n <= 0) return "—";
  const d = new Date(n);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toISOString().slice(5, 16).replace("T", " ");
}

function ProQuantHubPage() {
  const navigate = useNavigate();
  const search = Route.useSearch();
  const tab = search.tab;
  const { openMenu, contextMenuNode } = useContextMenu();

  // Per-tab isolated data cache so switching tabs NEVER leaks old shapes into the new tab
  const [tabData, setTabData] = useState<Partial<Record<QuantTab, Record<string, any>>>>({});
  const [loading, setLoading] = useState(false);
  const [riskBundle, setRiskBundle] = useState<{
    budget?: Record<string, any> | null;
    playbook?: Record<string, any> | null;
    multiEa?: Record<string, any> | null;
    portRisk?: Record<string, any> | null;
  }>({});
  const [inspectedQuant, setInspectedQuant] = useState<{
    title: string;
    subtitle?: string;
    symbol?: string;
    metrics: Array<{ label: string; value: string }>;
    description?: string;
  } | null>(null);

  // Local input states (NEVER unmounted during loading!) + debounced applied states
  const [symbolInput, setSymbolInput] = useState(search.symbol);
  const [appliedSymbol, setAppliedSymbol] = useState(search.symbol);
  const [compInput, setCompInput] = useState(search.symbols);
  const [appliedComp, setAppliedComp] = useState(search.symbols);
  const [formulaInput, setFormulaInput] = useState(search.expr);
  const [appliedFormula, setAppliedFormula] = useState(search.expr);
  const [scrRsiMin, setScrRsiMin] = useState("");
  const [appliedRsiMin, setAppliedRsiMin] = useState("");

  const [fxcTf, setFxcTf] = useState("1h");
  const [rrgUniverse, setRrgUniverse] = useState<"sp500" | "crypto">("sp500");
  const [gexAsset, setGexAsset] = useState<"BTC" | "ETH">("BTC");
  const [scrAboveEma, setScrAboveEma] = useState(true);
  const [scrSqueeze, setScrSqueeze] = useState(false);
  const [presetName, setPresetName] = useState("");

  // Interactive Kelly Calculator state (seeded from DB budget if available)
  const [kellyWinRate, setKellyWinRate] = useState("56");
  const [kellyPayoff, setKellyPayoff] = useState("1.8");
  const [kellyDdLimit, setKellyDdLimit] = useState("10");

  // Debounce text inputs so typing & Ctrl+V / ⌘V paste never interrupt focus
  useEffect(() => {
    const id = window.setTimeout(() => {
      if (symbolInput.trim()) setAppliedSymbol(symbolInput.trim().toUpperCase());
    }, 450);
    return () => window.clearTimeout(id);
  }, [symbolInput]);

  useEffect(() => {
    const id = window.setTimeout(() => {
      if (compInput.trim()) setAppliedComp(compInput.trim().toUpperCase());
    }, 450);
    return () => window.clearTimeout(id);
  }, [compInput]);

  useEffect(() => {
    const id = window.setTimeout(() => {
      if (formulaInput.trim()) setAppliedFormula(formulaInput.trim().toUpperCase());
    }, 450);
    return () => window.clearTimeout(id);
  }, [formulaInput]);

  useEffect(() => {
    const id = window.setTimeout(() => {
      setAppliedRsiMin(scrRsiMin.trim());
    }, 450);
    return () => window.clearTimeout(id);
  }, [scrRsiMin]);

  const setTab = (next: QuantTab) => {
    void navigate({ to: "/seasonality", search: { ...search, tab: next }, replace: true });
  };

  const liveRisk = useRef<{ timer?: number; request?: AbortController }>({});
  const loadRisk = useCallback(async (signal: AbortSignal) => {
    const [budget, playbook, multiEa, portRisk] = await Promise.allSettled([
      apiRequest<Record<string, any>>("/pro-analytics/risk-budget?env=live", { signal }),
      apiRequest<Record<string, any>>("/pro-analytics/playbook?env=live", { signal }),
      apiRequest<Record<string, any>>("/pro-analytics/multi-ea-drawdown?env=live", { signal }),
      apiRequest<Record<string, any>>("/pro-analytics/port-risk?env=live", { signal }),
    ]);
    if (!signal.aborted) {
      setRiskBundle((previous) => ({
        budget: budget.status === "fulfilled" ? budget.value : previous?.budget ?? null,
        playbook: playbook.status === "fulfilled" ? playbook.value : previous?.playbook ?? null,
        multiEa: multiEa.status === "fulfilled" ? multiEa.value : previous?.multiEa ?? null,
        portRisk: portRisk.status === "fulfilled" ? portRisk.value : previous?.portRisk ?? null,
      }));
    }
  }, []);
  useLiveEvents(["account_update", "entity.changed", "ledger.updated", "welcome"], (event) => {
    if (tab !== "risk" || (event.type === "entity.changed" && !historyChanged(event))) return;
    if (event.type === "account_update" && event.data?.is_demo === true) return;
    const refresh = liveRisk.current;
    if (refresh.timer !== undefined || refresh.request) return;
    refresh.timer = window.setTimeout(() => {
      refresh.timer = undefined;
      const request = new AbortController();
      refresh.request = request;
      void loadRisk(request.signal).finally(() => {
        if (refresh.request === request) refresh.request = undefined;
      });
    }, 3500);
  });

  useEffect(() => {
    let cancelled = false;
    const riskRequest = new AbortController();
    const refresh = liveRisk.current;
    setLoading(true);

    const run = async () => {
      try {
        if (tab === "seasonality") {
          const res = await apiRequest<Record<string, any>>(
            `/pro-analytics/seasonality?symbol=${encodeURIComponent(appliedSymbol || "XAUUSD")}&years=10`,
          );
          if (!cancelled) setTabData((prev) => ({ ...prev, seasonality: res }));
        } else if (tab === "comp") {
          const res = await apiRequest<Record<string, any>>(
            `/pro-analytics/comp?symbols=${encodeURIComponent(appliedComp || "XAUUSD,SPY,BTCUSD")}&points=90`,
          );
          if (!cancelled) setTabData((prev) => ({ ...prev, comp: res }));
        } else if (tab === "formula") {
          const res = await apiRequest<Record<string, any>>(
            `/pro-analytics/formula?expr=${encodeURIComponent(appliedFormula || "XAUUSD/XAGUSD")}&tf=H1&bars=120`,
          );
          if (!cancelled) setTabData((prev) => ({ ...prev, formula: res }));
        } else if (tab === "fxc") {
          const res = await apiRequest<Record<string, any>>(`/pro-analytics/fxc?tf=${fxcTf}`);
          if (!cancelled) setTabData((prev) => ({ ...prev, fxc: res }));
        } else if (tab === "rrg") {
          const res = await apiRequest<Record<string, any>>(`/pro-analytics/rrg?universe=${rrgUniverse}&tail=5`);
          if (!cancelled) setTabData((prev) => ({ ...prev, rrg: res }));
        } else if (tab === "wei") {
          const res = await apiRequest<Record<string, any>>("/pro-analytics/wei-glco");
          if (!cancelled) setTabData((prev) => ({ ...prev, wei: res }));
        } else if (tab === "farv") {
          const res = await apiRequest<Record<string, any>>(
            `/pro-analytics/fa-rv?symbol=${encodeURIComponent(appliedSymbol || "AAPL")}`,
          );
          if (!cancelled) setTabData((prev) => ({ ...prev, farv: res }));
        } else if (tab === "gex") {
          const res = await apiRequest<Record<string, any>>(`/pro-analytics/options/gex?underlying=${gexAsset}`);
          if (!cancelled) setTabData((prev) => ({ ...prev, gex: res }));
        } else if (tab === "levels") {
          const res = await apiRequest<Record<string, any>>(
            `/pro-analytics/market-levels?symbol=${encodeURIComponent(appliedSymbol || "XAUUSD")}`,
          );
          if (!cancelled) setTabData((prev) => ({ ...prev, levels: res }));
        } else if (tab === "carry") {
          const res = await apiRequest<Record<string, any>>("/pro-analytics/fx-carry");
          if (!cancelled) setTabData((prev) => ({ ...prev, carry: res }));
        } else if (tab === "screener") {
          const qs = new URLSearchParams();
          if (appliedRsiMin) qs.set("rsi_min", appliedRsiMin);
          if (scrAboveEma) qs.set("above_ema200", "true");
          if (scrSqueeze) qs.set("bb_squeeze", "true");
          const res = await apiRequest<Record<string, any>>(`/pro-analytics/screener?${qs.toString()}`);
          if (!cancelled) setTabData((prev) => ({ ...prev, screener: res }));
        } else if (tab === "risk") {
          await loadRisk(riskRequest.signal);
        }
      } catch {
        // handled gracefully
      } finally {
        if (!cancelled) setLoading(false);
      }
    };
    void run();
    return () => {
      cancelled = true;
      riskRequest.abort();
      window.clearTimeout(refresh.timer);
      refresh.timer = undefined;
      refresh.request?.abort();
      refresh.request = undefined;
    };
  }, [loadRisk, tab, appliedSymbol, appliedComp, appliedFormula, fxcTf, rrgUniverse, gexAsset, appliedRsiMin, scrAboveEma, scrSqueeze]);

  const d = tabData[tab] ?? null;

  // Interactive Kelly calculations
  const kellyCalc = useMemo(() => {
    const p = Math.min(0.99, Math.max(0.01, (Number(kellyWinRate) || 50) / 100));
    const q = 1 - p;
    const b = Math.max(0.1, Number(kellyPayoff) || 1.5);
    const ddLimit = Math.min(80, Math.max(1, Number(kellyDdLimit) || 10));
    const fullKelly = Math.max(0, (p * b - q) / b);
    const fullPct = fullKelly * 100;
    const halfPct = fullPct / 2;
    const quarterPct = fullPct / 4;
    const edge = p * b - q;
    const riskPerTrade = Math.min(halfPct || 1, ddLimit / 5);
    const unitsToRuin = Math.max(1, ddLimit / Math.max(0.25, riskPerTrade));
    const ror =
      edge <= 0
        ? 100
        : Math.min(100, Math.max(0, Math.pow((1 - edge / b) / (1 + edge / b), unitsToRuin) * 100));

    // Expected geometric growth curve across leverage fractions 0%..2*FullKelly
    const maxF = Math.max(0.1, Math.min(0.8, fullKelly * 2 || 0.25));
    const points: Array<[number, number]> = [];
    for (let i = 0; i <= 20; i++) {
      const f = (maxF * i) / 20;
      const g = p * Math.log(Math.max(1e-6, 1 + f * b)) + q * Math.log(Math.max(1e-6, 1 - f));
      points.push([Number((f * 100).toFixed(1)), Number((g * 100).toFixed(3))]);
    }
    return {
      fullPct,
      halfPct,
      quarterPct,
      riskPerTrade,
      ror,
      expectancyR: edge,
      points,
    };
  }, [kellyWinRate, kellyPayoff, kellyDdLimit]);

  const openMarket = (symbol: string) => {
    if (!symbol) return;
    void navigate({ to: "/markets/$symbol" as never, params: { symbol: symbol.toUpperCase() } as never });
  };

  type SeasonalityRow = { year: number; months?: number[]; ytd_pct?: number };
  const seasonalityMonths = useMemo<string[]>(
    () => (Array.isArray(tabData.seasonality?.months) ? (tabData.seasonality?.months as string[]) : []),
    [tabData.seasonality?.months],
  );
  const seasonalityColumns: DataTableColumn<SeasonalityRow>[] = useMemo(
    () => [
      {
        id: "year",
        header: "Год",
        sortable: true,
        accessor: (row) => row.year,
        render: (row) => (
          <div className="flex items-center gap-1.5">
            <AssetIcon symbol={appliedSymbol} size="xs" />
            <span className="font-mono font-semibold text-[var(--text-primary)]">{row.year}</span>
          </div>
        ),
      },
      ...seasonalityMonths.map(
        (m, idx): DataTableColumn<SeasonalityRow> => ({
          id: `m_${idx}`,
          header: m,
          numeric: true,
          align: "right",
          sortable: true,
          accessor: (row) => safeNum(row.months?.[idx]),
          render: (row) => {
            const num = safeNum(row.months?.[idx]);
            return (
              <span
                className="inline-block rounded-[2px] px-1 py-0.5 font-mono text-[10.5px] tabular-nums"
                style={{
                  color: num >= 0 ? "var(--color-profit)" : "var(--color-loss)",
                  backgroundColor: num >= 0 ? "var(--bg-flash-up)" : "var(--bg-flash-down)",
                }}
              >
                {num >= 0 ? "+" : ""}
                {num.toFixed(1)}%
              </span>
            );
          },
        }),
      ),
      {
        id: "ytd_pct",
        header: "YTD %",
        numeric: true,
        align: "right",
        sortable: true,
        accessor: (row) => safeNum(row.ytd_pct),
        render: (row) => (
          <span className={`font-mono font-semibold tabular-nums ${safeNum(row.ytd_pct) >= 0 ? "text-[var(--color-profit)]" : "text-[var(--color-loss)]"}`}>
            {safeNum(row.ytd_pct) >= 0 ? "+" : ""}
            {safeNum(row.ytd_pct).toFixed(1)}%
          </span>
        ),
      },
    ],
    [seasonalityMonths, appliedSymbol],
  );

  const fxcCurrencies = useMemo<string[]>(
    () => (Array.isArray(tabData.fxc?.currencies) ? (tabData.fxc?.currencies as string[]) : []),
    [tabData.fxc?.currencies],
  );
  const fxcColumns: DataTableColumn<Record<string, any>>[] = useMemo(
    () => [
      {
        id: "base",
        header: "Base\\Quote",
        sortable: true,
        accessor: (row) => String(row?.base ?? ""),
        render: (row) => (
          <div className="flex items-center gap-1.5">
            <AssetIcon symbol={String(row?.base ?? "USD")} size="xs" />
            <span className="font-mono font-semibold text-[var(--color-primary)]">{row?.base ?? "—"}</span>
          </div>
        ),
      },
      ...fxcCurrencies.map(
        (q): DataTableColumn<Record<string, any>> => ({
          id: `q_${q}`,
          header: q,
          numeric: true,
          align: "right",
          sortable: true,
          accessor: (row) => safeNum(row?.rates?.[q]?.rate),
          render: (row) => {
            const cell = row?.rates?.[q];
            const isDiag = row?.base === q || !cell;
            return (
              <span
                onClick={(e) => {
                  if (!isDiag) {
                    e.stopPropagation();
                    openMarket(`${row.base}${q}`);
                  }
                }}
                className={`font-mono text-[10.5px] tabular-nums ${
                  isDiag
                    ? "text-[var(--text-secondary)]"
                    : safeNum(cell?.change_pct) >= 0
                      ? "cursor-pointer text-[var(--color-profit)] hover:underline"
                      : "cursor-pointer text-[var(--color-loss)] hover:underline"
                }`}
              >
                {isDiag ? "—" : cell?.rate ?? "—"}
              </span>
            );
          },
        }),
      ),
    ],
    [fxcCurrencies],
  );

  const weiColumns: DataTableColumn<Record<string, any>>[] = useMemo(
    () => [
      {
        id: "symbol",
        header: "Индекс",
        sortable: true,
        accessor: (i) => `${i?.symbol ?? ""} ${i?.name ?? ""}`,
        render: (i) => (
          <div className="flex items-center gap-1.5">
            <AssetIcon symbol={String(i?.symbol ?? "")} size="xs" />
            <span className="font-mono font-semibold text-[var(--color-primary)]">{i?.symbol ?? "—"}</span>
          </div>
        ),
      },
      { id: "name", header: "Название", sortable: true, accessor: (i) => String(i?.name ?? "") },
      { id: "price", header: "Цена", numeric: true, align: "right", sortable: true, accessor: (i) => safeNum(i?.price), render: (i) => <span className="font-mono tabular-nums">{safeNum(i?.price).toLocaleString()}</span> },
      {
        id: "change_pct",
        header: "24ч %",
        numeric: true,
        align: "right",
        sortable: true,
        accessor: (i) => safeNum(i?.change_pct),
        render: (i) => (
          <span className={`font-mono tabular-nums ${safeNum(i?.change_pct) >= 0 ? "text-[var(--color-profit)]" : "text-[var(--color-loss)]"}`}>
            {safeNum(i?.change_pct) >= 0 ? "+" : ""}
            {safeNum(i?.change_pct).toFixed(2)}%
          </span>
        ),
      },
      { id: "ytd_pct", header: "YTD %", numeric: true, align: "right", sortable: true, accessor: (i) => safeNum(i?.ytd_pct), render: (i) => <span className="font-mono text-[var(--text-secondary)] tabular-nums">{safeNum(i?.ytd_pct).toFixed(1)}%</span> },
    ],
    [],
  );

  const glcoColumns: DataTableColumn<Record<string, any>>[] = useMemo(
    () => [
      {
        id: "symbol",
        header: "Сырьё",
        sortable: true,
        accessor: (c) => `${c?.symbol ?? ""} ${c?.name ?? ""}`,
        render: (c) => (
          <div className="flex items-center gap-1.5">
            <AssetIcon symbol={String(c?.symbol ?? "")} size="xs" />
            <span className="font-mono font-semibold text-[var(--color-warning)]">{c?.symbol ?? "—"}</span>
          </div>
        ),
      },
      { id: "name", header: "Название", sortable: true, accessor: (c) => String(c?.name ?? "") },
      { id: "price", header: "Цена ($)", numeric: true, align: "right", sortable: true, accessor: (c) => safeNum(c?.price), render: (c) => <span className="font-mono tabular-nums">${safeNum(c?.price).toLocaleString()}</span> },
      {
        id: "change_pct",
        header: "24ч %",
        numeric: true,
        align: "right",
        sortable: true,
        accessor: (c) => safeNum(c?.change_pct),
        render: (c) => (
          <span className={`font-mono tabular-nums ${safeNum(c?.change_pct) >= 0 ? "text-[var(--color-profit)]" : "text-[var(--color-loss)]"}`}>
            {safeNum(c?.change_pct) >= 0 ? "+" : ""}
            {safeNum(c?.change_pct).toFixed(2)}%
          </span>
        ),
      },
    ],
    [],
  );

  const farvColumns: DataTableColumn<Record<string, any>>[] = useMemo(
    () => [
      {
        id: "symbol",
        header: "Тикер",
        sortable: true,
        accessor: (p) => String(p?.symbol ?? ""),
        render: (p) => (
          <div className="flex items-center gap-1.5">
            <AssetIcon symbol={String(p?.symbol ?? "")} size="xs" />
            <span className="font-mono font-semibold text-[var(--color-primary)]">{p?.symbol ?? "—"}</span>
          </div>
        ),
      },
      { id: "pe_ratio", header: "P/E", numeric: true, align: "right", sortable: true, accessor: (p) => safeNum(p?.pe_ratio), render: (p) => <span className="font-mono tabular-nums">{p?.pe_ratio ?? "—"}</span> },
      { id: "forward_pe", header: "Fwd P/E", numeric: true, align: "right", sortable: true, accessor: (p) => safeNum(p?.forward_pe), render: (p) => <span className="font-mono tabular-nums">{p?.forward_pe ?? "—"}</span> },
      { id: "ev_ebitda", header: "EV/EBITDA", numeric: true, align: "right", sortable: true, accessor: (p) => safeNum(p?.ev_ebitda), render: (p) => <span className="font-mono tabular-nums">{p?.ev_ebitda ?? "—"}</span> },
      { id: "roe_pct", header: "ROE %", numeric: true, align: "right", sortable: true, accessor: (p) => safeNum(p?.roe_pct), render: (p) => <span className="font-mono tabular-nums">{p?.roe_pct != null ? `${p.roe_pct}%` : "—"}</span> },
      { id: "debt_equity", header: "Debt/Eq", numeric: true, align: "right", sortable: true, accessor: (p) => safeNum(p?.debt_equity), render: (p) => <span className="font-mono tabular-nums">{p?.debt_equity ?? "—"}</span> },
      { id: "revenue_growth_pct", header: "Rev Growth", numeric: true, align: "right", sortable: true, accessor: (p) => safeNum(p?.revenue_growth_pct), render: (p) => <span className="font-mono text-[var(--color-profit)] tabular-nums">+{safeNum(p?.revenue_growth_pct)}%</span> },
      { id: "fcf_margin_pct", header: "FCF Margin", numeric: true, align: "right", sortable: true, accessor: (p) => safeNum(p?.fcf_margin_pct), render: (p) => <span className="font-mono tabular-nums">{p?.fcf_margin_pct != null ? `${p.fcf_margin_pct}%` : "—"}</span> },
    ],
    [],
  );

  const carryColumns: DataTableColumn<Record<string, any>>[] = useMemo(
    () => [
      {
        id: "pair",
        header: "Пара",
        sortable: true,
        accessor: (p) => String(p?.pair ?? ""),
        render: (p) => (
          <div className="flex items-center gap-1.5">
            <AssetIcon symbol={String(p?.pair ?? "")} size="xs" />
            <span className="font-mono font-semibold text-[var(--color-primary)]">{p?.pair ?? "—"}</span>
          </div>
        ),
      },
      { id: "base_rate_pct", header: "Ставка A %", numeric: true, align: "right", sortable: true, accessor: (p) => safeNum(p?.base_rate_pct), render: (p) => <span className="font-mono tabular-nums">{safeNum(p?.base_rate_pct).toFixed(2)}%</span> },
      { id: "quote_rate_pct", header: "Ставка B %", numeric: true, align: "right", sortable: true, accessor: (p) => safeNum(p?.quote_rate_pct), render: (p) => <span className="font-mono tabular-nums">{safeNum(p?.quote_rate_pct).toFixed(2)}%</span> },
      {
        id: "differential_pct",
        header: "Дифференциал %",
        numeric: true,
        align: "right",
        sortable: true,
        accessor: (p) => safeNum(p?.differential_pct),
        render: (p) => {
          const diff = safeNum(p?.differential_pct);
          return (
            <span className={`font-mono font-semibold tabular-nums ${diff >= 0 ? "text-[var(--color-profit)]" : "text-[var(--color-loss)]"}`}>
              {diff >= 0 ? "+" : ""}
              {diff.toFixed(2)}%
            </span>
          );
        },
      },
      { id: "direction_bias", header: "Направление", align: "right", sortable: true, accessor: (p) => String(p?.direction_bias ?? "") },
      { id: "est_daily_swap_usd", header: "Оценка Swap/день (1 лот)", numeric: true, align: "right", sortable: true, accessor: (p) => safeNum(p?.est_daily_swap_usd), render: (p) => <span className="font-mono tabular-nums">{formatUsd(safeNum(p?.est_daily_swap_usd))}</span> },
    ],
    [],
  );

  const screenerColumns: DataTableColumn<Record<string, any>>[] = useMemo(
    () => [
      {
        id: "symbol",
        header: "Тикер",
        sortable: true,
        accessor: (row) => String(row?.symbol ?? ""),
        render: (row) => (
          <div className="flex items-center gap-1.5">
            <AssetIcon symbol={String(row?.symbol ?? "")} size="xs" />
            <span className="font-mono font-semibold text-[var(--color-primary)]">{row?.symbol ?? "—"}</span>
          </div>
        ),
      },
      { id: "price", header: "Цена ($)", numeric: true, align: "right", sortable: true, accessor: (row) => safeNum(row?.price), render: (row) => <span className="font-mono tabular-nums">{formatUsd(safeNum(row?.price))}</span> },
      { id: "rsi", header: "RSI", numeric: true, align: "right", sortable: true, accessor: (row) => safeNum(row?.rsi), render: (row) => <span className="font-mono tabular-nums">{row?.rsi ?? "—"}</span> },
      { id: "rvol", header: "RVOL", numeric: true, align: "right", sortable: true, accessor: (row) => safeNum(row?.rvol), render: (row) => <span className="font-mono tabular-nums">{row?.rvol != null ? `${row.rvol}×` : "—"}</span> },
      { id: "atr_pct", header: "ATR %", numeric: true, align: "right", sortable: true, accessor: (row) => safeNum(row?.atr_pct), render: (row) => <span className="font-mono tabular-nums">{row?.atr_pct != null ? `${row.atr_pct}%` : "—"}</span> },
      { id: "pe", header: "P/E", numeric: true, align: "right", sortable: true, accessor: (row) => safeNum(row?.pe), render: (row) => <span className="font-mono tabular-nums">{row?.pe || "—"}</span> },
      { id: "div_yield_pct", header: "Div %", numeric: true, align: "right", sortable: true, accessor: (row) => safeNum(row?.div_yield_pct), render: (row) => <span className="font-mono tabular-nums">{row?.div_yield_pct != null ? `${row.div_yield_pct}%` : "—"}</span> },
      { id: "short_vol_pct", header: "Short Vol %", numeric: true, align: "right", sortable: true, accessor: (row) => safeNum(row?.short_vol_pct), render: (row) => <span className="font-mono tabular-nums">{row?.short_vol_pct != null ? `${row.short_vol_pct}%` : "—"}</span> },
    ],
    [],
  );

  const playbookColumns: DataTableColumn<Record<string, any>>[] = useMemo(
    () => [
      { id: "tag", header: "Тег / Сетап", sortable: true, accessor: (s) => String(s?.tag ?? "") },
      { id: "deals_count", header: "Сделок", numeric: true, align: "right", sortable: true, accessor: (s) => safeNum(s?.deals_count), render: (s) => <span className="font-mono tabular-nums">{s?.deals_count ?? 0}</span> },
      { id: "winrate_pct", header: "WinRate", numeric: true, align: "right", sortable: true, accessor: (s) => safeNum(s?.winrate_pct), render: (s) => <span className="font-mono tabular-nums">{safeNum(s?.winrate_pct).toFixed(1)}%</span> },
      { id: "avg_r", header: "Avg R", numeric: true, align: "right", sortable: true, accessor: (s) => safeNum(s?.avg_r), render: (s) => <span className="font-mono tabular-nums">{safeNum(s?.avg_r).toFixed(2)}R</span> },
      {
        id: "net_pnl_usd",
        header: "Net PnL ($)",
        numeric: true,
        align: "right",
        sortable: true,
        accessor: (s) => safeNum(s?.net_pnl_usd),
        render: (s) => (
          <span className={`font-mono tabular-nums ${safeNum(s?.net_pnl_usd) >= 0 ? "text-[var(--color-profit)]" : "text-[var(--color-loss)]"}`}>
            {formatUsd(safeNum(s?.net_pnl_usd))}
          </span>
        ),
      },
    ],
    [],
  );

  return (
    <div
      className="space-y-3"
      onContextMenu={(e) =>
        openMenu(
          e,
          buildAnalyticsWidgetContextMenu({
            title: TABS.find((t) => t.id === tab)?.label ?? "Pro Quant",
          }),
          "Pro Quant Модули",
        )
      }
    >
      <PageHeader
        title="Pro Quant и Аналитические модули"
        badge="12 модулей"
        toolbar={
          <SegmentedTabs<QuantTab>
            value={tab}
            onChange={setTab}
            items={TABS.map((t) => {
              const Icon = t.icon;
              return { id: t.id, label: t.label, icon: <Icon className="size-3" /> };
            })}
          />
        }
      />

      {/* Persistent Control Bar OUTSIDE loading state so <input> NEVER unmounts or loses focus */}
      {(tab === "seasonality" || tab === "farv" || tab === "levels") ? (
        <div className="flex flex-wrap items-center gap-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2">
          <span className="text-[11px] text-[var(--text-secondary)]">Тикер:</span>
          <input
            type="text"
            value={symbolInput}
            onChange={(e) => setSymbolInput(e.target.value.toUpperCase())}
            onKeyDown={(e) => {
              if (e.key === "Enter" && symbolInput.trim()) setAppliedSymbol(symbolInput.trim().toUpperCase());
            }}
            placeholder="XAUUSD"
            className="h-8 w-36 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 font-mono text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--color-primary)]"
          />
          <button
            type="button"
            onClick={() => {
              if (symbolInput.trim()) setAppliedSymbol(symbolInput.trim().toUpperCase());
            }}
            className="ht-pressable h-8 rounded-[4px] border border-[var(--color-primary)] bg-[var(--color-primary)] px-2.5 text-[11px] font-medium text-white"
          >
            Применить
          </button>
          <div className="flex flex-wrap items-center gap-1">
            {(tab === "farv" ? ["AAPL", "NVDA", "MSFT", "TSLA", "SPY"] : ["XAUUSD", "USTEC", "BTCUSD", "EURUSD", "USOIL"]).map((sym) => (
              <button
                key={sym}
                type="button"
                onClick={() => {
                  setSymbolInput(sym);
                  setAppliedSymbol(sym);
                }}
                className="h-[var(--control-sm)] rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2 font-mono text-[10.5px] text-[var(--text-secondary)] hover:border-[var(--color-primary)] hover:text-[var(--text-primary)]"
              >
                {sym}
              </button>
            ))}
          </div>
        </div>
      ) : null}

      {tab === "comp" ? (
        <div className="flex flex-wrap items-center gap-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2">
          <span className="text-[11px] text-[var(--text-secondary)]">Тикеры (до 5):</span>
          <input
            type="text"
            value={compInput}
            onChange={(e) => setCompInput(e.target.value.toUpperCase())}
            onKeyDown={(e) => {
              if (e.key === "Enter" && compInput.trim()) setAppliedComp(compInput.trim().toUpperCase());
            }}
            placeholder="XAUUSD,SPY,BTCUSD"
            className="h-8 w-72 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 font-mono text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--color-primary)]"
          />
          <button
            type="button"
            onClick={() => {
              if (compInput.trim()) setAppliedComp(compInput.trim().toUpperCase());
            }}
            className="ht-pressable h-8 rounded-[4px] border border-[var(--color-primary)] bg-[var(--color-primary)] px-2.5 text-[11px] font-medium text-white"
          >
            Сравнить
          </button>
        </div>
      ) : null}

      {tab === "formula" ? (
        <div className="flex flex-wrap items-center gap-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2">
          <span className="text-[11px] text-[var(--text-secondary)]">Формула:</span>
          <input
            type="text"
            value={formulaInput}
            onChange={(e) => setFormulaInput(e.target.value.toUpperCase())}
            onKeyDown={(e) => {
              if (e.key === "Enter" && formulaInput.trim()) setAppliedFormula(formulaInput.trim().toUpperCase());
            }}
            placeholder="XAUUSD/XAGUSD"
            className="h-8 w-64 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 font-mono text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--color-primary)]"
          />
          <button
            type="button"
            onClick={() => {
              if (formulaInput.trim()) setAppliedFormula(formulaInput.trim().toUpperCase());
            }}
            className="ht-pressable h-8 rounded-[4px] border border-[var(--color-primary)] bg-[var(--color-primary)] px-2.5 text-[11px] font-medium text-white"
          >
            Построить
          </button>
          {["XAUUSD/XAGUSD", "ETHUSD/BTCUSD", "USTEC/SPX", "USOIL-UKOIL"].map((preset) => (
            <button
              key={preset}
              type="button"
              onClick={() => {
                setFormulaInput(preset);
                setAppliedFormula(preset);
              }}
              className="h-[var(--control-sm)] rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2 font-mono text-[10.5px] text-[var(--text-secondary)] hover:border-[var(--color-primary)]"
            >
              {preset}
            </button>
          ))}
        </div>
      ) : null}

      {tab === "screener" ? (
        <div className="flex flex-wrap items-center gap-3 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 text-[11px]">
          <label className="flex items-center gap-1.5">
            <span>RSI ≥</span>
            <input
              type="number"
              value={scrRsiMin}
              onChange={(e) => setScrRsiMin(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") setAppliedRsiMin(scrRsiMin.trim());
              }}
              placeholder="50"
              className="h-[var(--control-sm)] w-16 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 font-mono text-[var(--text-primary)] outline-none focus:border-[var(--color-primary)]"
            />
          </label>
          <label className="inline-flex cursor-pointer items-center gap-1.5">
            <input type="checkbox" checked={scrAboveEma} onChange={(e) => setScrAboveEma(e.target.checked)} />
            <span>Выше EMA200</span>
          </label>
          <label className="inline-flex cursor-pointer items-center gap-1.5">
            <input type="checkbox" checked={scrSqueeze} onChange={(e) => setScrSqueeze(e.target.checked)} />
            <span>Bollinger Squeeze</span>
          </label>
          <div className="ml-auto flex items-center gap-1.5">
            <input
              type="text"
              value={presetName}
              onChange={(e) => setPresetName(e.target.value)}
              placeholder="Название пресета…"
              className="h-[var(--control-sm)] w-40 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 text-[11px] text-[var(--text-primary)] outline-none focus:border-[var(--color-primary)]"
            />
            <button
              type="button"
              onClick={() => {
                if (!presetName.trim()) return;
                void apiRequest("/pro-analytics/screener/presets", {
                  method: "POST",
                  body: JSON.stringify({
                    name: presetName.trim(),
                    filters: { rsi_min: scrRsiMin || null, above_ema200: scrAboveEma, bb_squeeze: scrSqueeze },
                    auto_alert: true,
                  }),
                }).then(() => {
                  notify.success("Пресет скринера сохранён", "Авто-алерт включён");
                  setPresetName("");
                });
              }}
              className="ht-pressable h-[var(--control-sm)] rounded-[4px] bg-[var(--color-primary)] px-2.5 text-[11px] font-medium text-white"
            >
              Сохранить пресет
            </button>
          </div>
        </div>
      ) : null}

      {loading && tab !== "risk" ? <TerminalSkeleton className="h-72 w-full" /> : null}

      {/* 1. SEASONALITY & SESSION EDGE */}
      {!loading && tab === "seasonality" && d ? (
        <div className="space-y-3">
          <DataTable
            tableId={`quant-seasonality-v1-${seasonalityMonths.length}`}
            columns={seasonalityColumns}
            data={(d?.grid as SeasonalityRow[] | undefined) ?? []}
            getRowId={(row) => String(row.year)}
            searchable
            searchPlaceholder="Фильтр по году…"
            enableExport
            exportFilename={`huseynovlar-seasonality-${appliedSymbol}.csv`}
            toolbarLeft={
              <span className="text-[11px] font-semibold uppercase text-[var(--text-secondary)]">
                Матрица сезонности {appliedSymbol} ({d.years ?? 10} лет)
              </span>
            }
            onRowClick={() => openMarket(appliedSymbol)}
          />
          {Array.isArray(d?.session_edge) && d.session_edge.length > 0 ? (
            <div className="space-y-3">
              <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
                <div className="mb-2 text-[11px] font-semibold uppercase text-[var(--text-secondary)]">
                  Session Edge (24ч UTC · Средняя доходность в bps)
                </div>
                <EChartBox
                  height={220}
                  option={{
                    tooltip: { trigger: "axis" as const },
                    xAxis: {
                      type: "category",
                      data: (d.session_edge as Array<{ label?: string; hour_utc?: number; hour?: number }>).map(
                        (h) => h?.label ?? `${String(h?.hour_utc ?? h?.hour ?? 0).padStart(2, "0")}:00`,
                      ),
                    },
                    yAxis: { type: "value", name: "Avg Return (bps)" },
                    series: [
                      {
                        name: "Avg Return (bps)",
                        type: "bar",
                        data: (d.session_edge as Array<{ avg_return_bps?: number; avg_return_pct?: number }>).map((h) => {
                          const v =
                            h?.avg_return_bps != null
                              ? safeNum(h.avg_return_bps)
                              : Number((safeNum(h?.avg_return_pct) * 100).toFixed(2));
                          return { value: v, itemStyle: { color: v >= 0 ? "#10B981" : "#F43F5E" } };
                        }),
                      },
                    ],
                  }}
                />
              </div>

              <DataTable<Record<string, any>>
                tableId="quant-session-edge-24h-v1"
                data={d.session_edge as Array<Record<string, any>>}
                getRowId={(h, idx) => String(h?.hour_utc ?? h?.hour ?? idx)}
                selectable={false}
                searchable
                searchPlaceholder="Фильтр по часу или сессии…"
                enableExport
                exportFilename={`huseynovlar-session-edge-${appliedSymbol}.csv`}
                toolbarLeft={
                  <span className="text-[11px] font-semibold uppercase text-[var(--text-secondary)]">
                    Session Edge — Почасовая статистика 24ч UTC ({appliedSymbol})
                  </span>
                }
                columns={[
                  {
                    id: "label",
                    header: "Час (UTC)",
                    label: "Час (UTC)",
                    sortable: true,
                    render: (h) => (
                      <span className="font-mono font-semibold text-[var(--text-primary)] tabular-nums">
                        {h?.label ?? `${String(h?.hour_utc ?? h?.hour ?? 0).padStart(2, "0")}:00`}
                      </span>
                    ),
                    exportValue: (h) => h?.label ?? `${h?.hour_utc ?? h?.hour ?? 0}:00`,
                  },
                  {
                    id: "session",
                    header: "Торговая сессия",
                    label: "Сессия",
                    sortable: true,
                    render: (h) => (
                      <span className="rounded-[2px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-1.5 py-0.5 text-[10.5px] text-[var(--text-secondary)]">
                        {h?.session ?? "—"}
                      </span>
                    ),
                    exportValue: (h) => h?.session ?? "",
                  },
                  {
                    id: "avg_return_bps",
                    header: "Ср. доходность (bps)",
                    label: "Доходность (bps)",
                    align: "right",
                    numeric: true,
                    sortable: true,
                    render: (h) => {
                      const v =
                        h?.avg_return_bps != null
                          ? safeNum(h.avg_return_bps)
                          : Number((safeNum(h?.avg_return_pct) * 100).toFixed(2));
                      return (
                        <span
                          className="font-mono font-semibold tabular-nums"
                          style={{ color: v >= 0 ? "var(--color-profit)" : "var(--color-loss)" }}
                        >
                          {v >= 0 ? "+" : ""}
                          {v.toFixed(2)} bps
                        </span>
                      );
                    },
                    exportValue: (h) => h?.avg_return_bps ?? 0,
                  },
                  {
                    id: "winrate_pct",
                    header: "Win Rate %",
                    label: "Win Rate %",
                    align: "right",
                    numeric: true,
                    sortable: true,
                    render: (h) => {
                      const wr = safeNum(h?.winrate_pct);
                      return (
                        <span
                          className="font-mono tabular-nums"
                          style={{ color: wr >= 50 ? "var(--color-profit)" : "var(--color-loss)" }}
                        >
                          {wr.toFixed(1)}%
                        </span>
                      );
                    },
                    exportValue: (h) => h?.winrate_pct ?? 0,
                  },
                  {
                    id: "avg_range_pct",
                    header: "Ср. диапазон (ATR %)",
                    label: "Диапазон %",
                    align: "right",
                    numeric: true,
                    sortable: true,
                    render: (h) => (
                      <span className="font-mono text-[var(--text-secondary)] tabular-nums">
                        {safeNum(h?.avg_range_pct).toFixed(2)}%
                      </span>
                    ),
                    exportValue: (h) => h?.avg_range_pct ?? 0,
                  },
                ]}
              />
            </div>
          ) : null}
        </div>
      ) : null}

      {/* 2. COMP */}
      {!loading && tab === "comp" && d ? (
        <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
          <div className="mb-2 text-[11px] font-semibold uppercase text-[var(--text-secondary)]">
            Нормализованное сравнение доходности (% от базы 0%)
          </div>
          <EChartBox
            height={360}
            option={{
              legend: { top: 0, textStyle: { color: "#94A3B8" } },
              xAxis: { type: "category", data: Array.isArray(d?.dates) ? d.dates : [] },
              yAxis: { type: "value", name: "%" },
              series: (Array.isArray(d?.series) ? d.series : []).map((s: any) => ({
                name: s?.symbol ?? "—",
                type: "line",
                smooth: true,
                showSymbol: false,
                data: Array.isArray(s?.values) ? s.values : [],
              })),
            }}
          />
        </div>
      ) : null}

      {/* 3. FORMULA CHART */}
      {!loading && tab === "formula" && d ? (
        <div className="space-y-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
          <div className="flex items-center justify-between font-mono text-[12px] tabular-nums">
            <span className="font-semibold text-[var(--text-primary)]">{d?.expression ?? appliedFormula}</span>
            <span className={safeNum(d?.change_pct) >= 0 ? "text-[var(--color-profit)]" : "text-[var(--color-loss)]"}>
              {d?.last_value ?? "—"} ({safeNum(d?.change_pct) >= 0 ? "+" : ""}{safeNum(d?.change_pct).toFixed(2)}%)
            </span>
          </div>
          <EChartBox
            height={340}
            option={{
              xAxis: {
                type: "category",
                data: (Array.isArray(d?.bars) ? d.bars : []).map((b: any) => safeFmtTs(b?.timestamp)),
              },
              yAxis: { type: "value", scale: true },
              series: [
                {
                  type: "candlestick",
                  itemStyle: { color: "#10B981", color0: "#F43F5E", borderColor: "#10B981", borderColor0: "#F43F5E" },
                  data: (Array.isArray(d?.bars) ? d.bars : []).map((b: any) => [
                    safeNum(b?.open),
                    safeNum(b?.close),
                    safeNum(b?.low),
                    safeNum(b?.high),
                  ]),
                },
              ],
            }}
          />
        </div>
      ) : null}

      {/* 4. FXC 9x9 */}
      {!loading && tab === "fxc" && d ? (
        <div className="space-y-3">
          <div className="flex items-center gap-1.5">
            {["15m", "1h", "4h", "24h"].map((tf) => (
              <button
                key={tf}
                type="button"
                onClick={() => setFxcTf(tf)}
                className={`h-[var(--control-sm)] rounded-[4px] border px-2.5 font-mono text-[11px] ${
                  fxcTf === tf ? "border-[var(--color-primary)] bg-[var(--color-primary)] text-white" : "border-[var(--border-subtle)] bg-[var(--bg-surface)]"
                }`}
              >
                {tf}
              </button>
            ))}
          </div>
          <div className="grid grid-cols-1 gap-3 lg:grid-cols-12">
            <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 lg:col-span-4">
              <div className="mb-2 text-[11px] font-semibold uppercase text-[var(--text-secondary)]">Индекс силы валют + XAU</div>
              <div className="space-y-2">
                {(Array.isArray(d?.strength) ? d.strength : []).map((s: any, idx: number) => {
                  const strVal = safeNum(s?.strength);
                  const chgVal = safeNum(s?.change_pct);
                  return (
                    <div key={s?.currency ?? idx} className="space-y-0.5 font-mono text-[11px] tabular-nums">
                      <div className="flex justify-between">
                        <span className="font-semibold">{s?.currency ?? "—"}</span>
                        <span className={chgVal >= 0 ? "text-[var(--color-profit)]" : "text-[var(--color-loss)]"}>
                          {strVal.toFixed(1)} ({chgVal >= 0 ? "+" : ""}{chgVal.toFixed(2)}%)
                        </span>
                      </div>
                      <div className="h-1.5 w-full rounded-[2px] bg-[var(--bg-workspace)]">
                        <div
                          className="ht-bar-fill h-full rounded-[2px]"
                          style={{ width: `${Math.min(100, Math.max(0, strVal))}%`, backgroundColor: strVal >= 50 ? "#10B981" : "#F43F5E" }}
                        />
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
            <div className="lg:col-span-8">
              <DataTable
                tableId={`quant-fxc-9x9-v1-${fxcCurrencies.length}`}
                columns={fxcColumns}
                data={Array.isArray(d?.matrix) ? d.matrix : []}
                getRowId={(row, idx) => String(row?.base ?? idx)}
                searchable
                searchPlaceholder="Поиск валюты…"
                toolbarLeft={
                  <span className="text-[11px] font-semibold uppercase text-[var(--text-secondary)]">
                    Матрица кросс-курсов 9×9
                  </span>
                }
                onRowClick={(row) => {
                  const base = String(row?.base ?? "");
                  if (base) openMarket(base === "USD" ? "EURUSD" : `${base}USD`);
                }}
              />
            </div>
          </div>
        </div>
      ) : null}

      {/* 5. RRG */}
      {!loading && tab === "rrg" && d ? (
        <div className="space-y-3 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
          <div className="flex items-center gap-2">
            {(["sp500", "crypto"] as const).map((u) => (
              <button
                key={u}
                type="button"
                onClick={() => setRrgUniverse(u)}
                className={`h-[var(--control-sm)] rounded-[4px] border px-2.5 text-[11px] font-medium ${
                  rrgUniverse === u ? "border-[var(--color-primary)] bg-[var(--color-primary)] text-white" : "border-[var(--border-subtle)] bg-[var(--bg-workspace)]"
                }`}
              >
                {u === "sp500" ? "Сектора S&P 500 (vs SPY)" : "Топ Крипта (vs BTC)"}
              </button>
            ))}
          </div>
          <EChartBox
            height={380}
            option={{
              xAxis: { type: "value", name: "RS-Ratio", min: 94, max: 106 },
              yAxis: { type: "value", name: "RS-Momentum", min: 94, max: 106 },
              series: (Array.isArray(d?.nodes) ? d.nodes : []).map((n: any) => ({
                name: `${n?.symbol ?? "—"} (${n?.quadrant ?? ""})`,
                type: "line",
                symbolSize: 7,
                lineStyle: { width: 2 },
                data: (Array.isArray(n?.tail) ? n.tail : []).map((pt: any) => [safeNum(pt?.rs_ratio, 100), safeNum(pt?.rs_momentum, 100)]),
              })),
            }}
          />
        </div>
      ) : null}

      {/* 6. WEI / GLCO */}
      {!loading && tab === "wei" && d ? (
        <div className="space-y-3">
          <div className="grid grid-cols-2 gap-2">
            <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
              <div className="text-[10px] uppercase text-[var(--text-secondary)]">Gold / Silver Ratio</div>
              <div className="mt-1 font-mono text-[20px] font-bold text-[var(--color-warning)] tabular-nums">
                {d?.spreads?.gold_silver_ratio != null ? `${d.spreads.gold_silver_ratio}×` : "—"}
              </div>
            </div>
            <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
              <div className="text-[10px] uppercase text-[var(--text-secondary)]">Brent – WTI Spread ($)</div>
              <div className="mt-1 font-mono text-[20px] font-bold text-[var(--text-primary)] tabular-nums">
                {formatUsd(safeNum(d?.spreads?.brent_wti_spread_usd))}
              </div>
            </div>
          </div>
          <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
            <DataTable
              tableId="quant-wei-indices-v1"
              columns={weiColumns}
              data={Array.isArray(d?.indices) ? d.indices : []}
              getRowId={(i, idx) => String(i?.symbol ?? idx)}
              searchable
              searchPlaceholder="Поиск индекса…"
              toolbarLeft={
                <span className="text-[11px] font-semibold uppercase text-[var(--text-secondary)]">
                  Мировые индексы (WEI)
                </span>
              }
              getRowContextMenu={(i) =>
                buildAssetContextMenu({
                  symbol: i?.symbol ?? "",
                  price: safeNum(i?.price),
                  navigate: (to, s) => void navigate({ to: to as never, search: s as never }),
                })
              }
              onRowClick={(i) => openMarket(i?.symbol)}
            />
            <DataTable
              tableId="quant-glco-commodities-v1"
              columns={glcoColumns}
              data={Array.isArray(d?.commodities) ? d.commodities : []}
              getRowId={(c, idx) => String(c?.symbol ?? idx)}
              searchable
              searchPlaceholder="Поиск сырья…"
              toolbarLeft={
                <span className="text-[11px] font-semibold uppercase text-[var(--text-secondary)]">
                  Сырьевая доска (GLCO)
                </span>
              }
              onRowClick={(c) => openMarket(c?.symbol)}
            />
          </div>
        </div>
      ) : null}

      {/* 7. FA / RV */}
      {!loading && tab === "farv" && d ? (
        <div className="space-y-3">
          <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
            <div className="mb-2 text-[11px] text-[var(--text-secondary)]">
              {d?.source ?? "SEC XBRL"} — Квартальная выручка/EPS (10Q) и Сравнение конкурентов (RV)
            </div>
            <EChartBox
              height={240}
              option={{
                legend: { top: 0, textStyle: { color: "#94A3B8" } },
                xAxis: { type: "category", data: (Array.isArray(d?.quarters) ? d.quarters : []).map((q: any) => q?.quarter ?? "") },
                yAxis: [{ type: "value", name: "Rev ($B)" }, { type: "value", name: "EPS ($)" }],
                series: [
                  { name: "Revenue ($B)", type: "bar", itemStyle: { color: "#3B82F6" }, data: (Array.isArray(d?.quarters) ? d.quarters : []).map((q: any) => safeNum(q?.revenue_b)) },
                  { name: "EPS ($)", type: "line", yAxisIndex: 1, itemStyle: { color: "#10B981" }, data: (Array.isArray(d?.quarters) ? d.quarters : []).map((q: any) => safeNum(q?.eps_usd)) },
                ],
              }}
            />
          </div>
          <DataTable
            tableId="quant-farv-peers-v1"
            columns={farvColumns}
            data={Array.isArray(d?.peers) ? d.peers : []}
            getRowId={(p, idx) => String(p?.symbol ?? idx)}
            searchable
            searchPlaceholder="Поиск конкурента…"
            enableExport
            exportFilename={`huseynovlar-farv-${appliedSymbol}.csv`}
            onRowClick={(p) => openMarket(p?.symbol)}
          />
        </div>
      ) : null}

      {/* 8. OMON / OVDV / CRYPTO GEX */}
      {!loading && tab === "gex" && d ? (
        <div className="space-y-3">
          <div className="flex items-center gap-2">
            {(["BTC", "ETH"] as const).map((a) => (
              <button
                key={a}
                type="button"
                onClick={() => setGexAsset(a)}
                className={`h-[var(--control-sm)] rounded-[4px] border px-3 font-mono text-[11px] font-semibold ${
                  gexAsset === a ? "border-[var(--color-primary)] bg-[var(--color-primary)] text-white" : "border-[var(--border-subtle)] bg-[var(--bg-surface)]"
                }`}
              >
                {a} Options & GEX (Deribit)
              </button>
            ))}
            <button
              type="button"
              onClick={() => openMarket(`${gexAsset}USD`)}
              className="ml-auto h-[var(--control-sm)] rounded-[4px] border border-[var(--color-primary)] px-2.5 text-[11px] text-[var(--color-primary)] hover:bg-[var(--color-primary)] hover:text-white"
            >
              Открыть {gexAsset}USD со слоем GEX →
            </button>
          </div>
          <div className="grid grid-cols-2 gap-2 lg:grid-cols-5">
            {[
              { label: "Spot", val: formatUsd(safeNum(d?.spot_usd)) },
              { label: "Zero-Gamma", val: formatUsd(safeNum(d?.zero_gamma_usd)) },
              { label: "Call Wall", val: formatUsd(safeNum(d?.call_wall_usd)) },
              { label: "Put Wall", val: formatUsd(safeNum(d?.put_wall_usd)) },
              { label: "Max Pain / 25D Skew", val: `${formatUsd(safeNum(d?.max_pain_usd))} · ${safeNum(d?.skew_25d)}%` },
            ].map((k) => (
              <div key={k.label} className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5">
                <div className="text-[10px] uppercase text-[var(--text-secondary)]">{k.label}</div>
                <div className="mt-0.5 font-mono text-[14px] font-bold text-[var(--text-primary)] tabular-nums">{k.val}</div>
              </div>
            ))}
          </div>
          <div className="grid grid-cols-1 gap-3 lg:grid-cols-12">
            <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 lg:col-span-7">
              <div className="mb-2 text-[11px] font-semibold uppercase text-[var(--text-secondary)]">Gamma Exposure (Net GEX $M по страйкам)</div>
              <EChartBox
                height={260}
                option={{
                  xAxis: { type: "category", data: (Array.isArray(d?.chain) ? d.chain : []).map((c: any) => `$${c?.strike ?? 0}`) },
                  yAxis: { type: "value", name: "$M" },
                  series: [
                    {
                      type: "bar",
                      data: (Array.isArray(d?.chain) ? d.chain : []).map((c: any) => {
                        const v = safeNum(c?.net_gex_m);
                        return { value: v, itemStyle: { color: v >= 0 ? "#10B981" : "#F43F5E" } };
                      }),
                    },
                  ],
                }}
              />
            </div>
            <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 lg:col-span-5">
              <div className="mb-2 text-[11px] font-semibold uppercase text-[var(--text-secondary)]">Term Structure IV (7D..180D)</div>
              <EChartBox
                height={260}
                option={{
                  xAxis: { type: "category", data: (Array.isArray(d?.term_structure) ? d.term_structure : []).map((t: any) => t?.tenor ?? "") },
                  yAxis: { type: "value", name: "IV %" },
                  series: [
                    {
                      type: "line",
                      smooth: true,
                      itemStyle: { color: "#3B82F6" },
                      data: (Array.isArray(d?.term_structure) ? d.term_structure : []).map((t: any) => safeNum(t?.atm_iv)),
                    },
                  ],
                }}
              />
            </div>
          </div>
        </div>
      ) : null}

      {/* 9. MARKET LEVELS */}
      {!loading && tab === "levels" && d ? (
        <div className="space-y-3 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
          <div className="font-mono text-[12px] text-[var(--text-secondary)]">
            RSI(14): {d?.rsi_14 ?? "—"} · Divergence: {d?.rsi_divergence ?? "—"} · Squeeze: {d?.volatility_squeeze ? "ACTIVE" : "OFF"} (BB {d?.bb_width_pct ?? 0}%)
          </div>
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            {[
              ["PDH / PDL", `${d?.pdh ?? "—"} / ${d?.pdl ?? "—"}`],
              ["PWH / PWL", `${d?.pwh ?? "—"} / ${d?.pwl ?? "—"}`],
              ["Asia Range", `${d?.asia_high ?? "—"} / ${d?.asia_low ?? "—"}`],
              ["Session VWAP", `${d?.vwap ?? "—"}`],
              ["VWAP ±1σ", `${d?.vwap_plus_1s ?? "—"} / ${d?.vwap_minus_1s ?? "—"}`],
              ["VWAP ±2σ", `${d?.vwap_plus_2s ?? "—"} / ${d?.vwap_minus_2s ?? "—"}`],
              ["VPVR POC", `${d?.vpvr_poc ?? "—"}`],
              ["VPVR VAH / VAL", `${d?.vpvr_vah ?? "—"} / ${d?.vpvr_val ?? "—"}`],
            ].map(([lbl, val]) => (
              <div key={lbl} className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2.5">
                <div className="text-[10px] uppercase text-[var(--text-secondary)]">{lbl}</div>
                <div className="mt-0.5 font-mono text-[13px] font-semibold text-[var(--text-primary)] tabular-nums">{val}</div>
              </div>
            ))}
          </div>
        </div>
      ) : null}

      {/* 10. FX CARRY TRADE MATRIX */}
      {!loading && tab === "carry" && d ? (
        <DataTable
          tableId="quant-fx-carry-v1"
          columns={carryColumns}
          data={Array.isArray(d?.pairs) ? d.pairs : []}
          getRowId={(p, idx) => String(p?.pair ?? idx)}
          searchable
          searchPlaceholder="Поиск валютной пары…"
          enableExport
          exportFilename="huseynovlar-fx-carry.csv"
          toolbarLeft={
            <span className="text-[11px] font-semibold uppercase text-[var(--text-secondary)]">
              Матрица Керри-трейда (Rate A − Rate B · {d?.source ?? "Central Banks"})
            </span>
          }
          onRowClick={(p) => openMarket(p?.pair)}
        />
      ) : null}

      {/* 11. MULTI-FACTOR SCREENER */}
      {!loading && tab === "screener" && d ? (
        <DataTable
          tableId="quant-multi-factor-screener-v1"
          columns={screenerColumns}
          data={Array.isArray(d?.items) ? d.items : []}
          getRowId={(row, idx) => String(row?.symbol ?? idx)}
          searchable
          searchPlaceholder="Поиск тикера в скринере…"
          enableExport
          exportFilename="huseynovlar-screener.csv"
          enableColumnManager
          onRowClick={(row) => openMarket(row?.symbol)}
        />
      ) : null}

      {/* 12. KELLY / PLAYBOOK / MULTI-EA / PORT RISK */}
      {tab === "risk" ? (
        <div className="space-y-3">
          {/* DB Live Risk Metrics */}
          <div className="grid grid-cols-2 gap-2 lg:grid-cols-5">
            {[
              { label: "Max Trailing DD (БД)", val: `${safeNum(riskBundle.budget?.max_trailing_dd_pct).toFixed(2)}%` },
              { label: "Consistency Score", val: `${safeNum(riskBundle.budget?.consistency_score_pct).toFixed(1)}%` },
              {
                label: "Full / Half / Quarter Kelly",
                val: `${kellyCalc.fullPct.toFixed(1)}% / ${kellyCalc.halfPct.toFixed(1)}% / ${kellyCalc.quarterPct.toFixed(1)}%`,
              },
              { label: "Risk of Ruin (DD Limit)", val: `${kellyCalc.ror.toFixed(2)}%` },
              { label: "Стоимость ошибок", val: formatUsd(safeNum(riskBundle.playbook?.total_mistake_cost_usd)) },
            ].map((k) => (
              <div key={k.label} className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5">
                <div className="text-[10px] uppercase text-[var(--text-secondary)]">{k.label}</div>
                <div className="mt-0.5 font-mono text-[14px] font-bold text-[var(--text-primary)] tabular-nums">{k.val}</div>
              </div>
            ))}
          </div>

          {/* Interactive Kelly & Risk of Ruin Calculator + Growth Curve */}
          <div className="grid grid-cols-1 gap-3 lg:grid-cols-12">
            <div className="space-y-3 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 lg:col-span-5">
              <div className="border-b border-[var(--border-subtle)] pb-2 text-[11px] font-semibold uppercase text-[var(--text-secondary)]">
                Калькулятор Kelly Criterion & Risk of Ruin
              </div>
              <div className="grid grid-cols-3 gap-2 text-[11px]">
                <div className="space-y-1">
                  <label className="text-[var(--text-secondary)]">Win Rate (%)</label>
                  <input
                    type="number"
                    min={1}
                    max={99}
                    step={0.5}
                    value={kellyWinRate}
                    onChange={(e) => setKellyWinRate(e.target.value)}
                    className="h-8 w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 font-mono text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--color-primary)]"
                  />
                </div>
                <div className="space-y-1">
                  <label className="text-[var(--text-secondary)]">Payoff Ratio (R)</label>
                  <input
                    type="number"
                    min={0.1}
                    max={20}
                    step={0.1}
                    value={kellyPayoff}
                    onChange={(e) => setKellyPayoff(e.target.value)}
                    className="h-8 w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 font-mono text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--color-primary)]"
                  />
                </div>
                <div className="space-y-1">
                  <label className="text-[var(--text-secondary)]">DD Limit (%)</label>
                  <input
                    type="number"
                    min={1}
                    max={80}
                    step={1}
                    value={kellyDdLimit}
                    onChange={(e) => setKellyDdLimit(e.target.value)}
                    className="h-8 w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 font-mono text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--color-primary)]"
                  />
                </div>
              </div>
              <div className="grid grid-cols-2 gap-2 font-mono text-[11px] tabular-nums">
                <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2">
                  <div className="text-[10px] text-[var(--text-secondary)]">Оптимальный риск / сделку</div>
                  <div className="mt-0.5 text-[14px] font-bold text-[var(--color-profit)]">{kellyCalc.riskPerTrade.toFixed(2)}%</div>
                </div>
                <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2">
                  <div className="text-[10px] text-[var(--text-secondary)]">Матожидание (Edge)</div>
                  <div className={`mt-0.5 text-[14px] font-bold ${kellyCalc.expectancyR >= 0 ? "text-[var(--color-profit)]" : "text-[var(--color-loss)]"}`}>
                    {kellyCalc.expectancyR >= 0 ? "+" : ""}{kellyCalc.expectancyR.toFixed(3)}R
                  </div>
                </div>
              </div>
            </div>

            <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 lg:col-span-7">
              <div className="mb-1 text-[11px] font-semibold uppercase text-[var(--text-secondary)]">
                Кривая геометрического роста капитала (Log Growth vs Risk %)
              </div>
              <EChartBox
                height={200}
                option={{
                  xAxis: { type: "category", data: kellyCalc.points.map((pt) => `${pt[0]}%`) },
                  yAxis: { type: "value", name: "Growth %" },
                  series: [
                    {
                      name: "Log Growth",
                      type: "line",
                      smooth: true,
                      itemStyle: { color: "#3B82F6" },
                      areaStyle: { color: "rgba(59,130,246,0.12)" },
                      data: kellyCalc.points.map((pt) => pt[1]),
                    },
                  ],
                }}
              />
            </div>
          </div>

          <div className="flex flex-col gap-3 lg:flex-row">
            <div className="grid min-w-0 flex-1 grid-cols-1 gap-3 lg:grid-cols-2">
              <DataTable
                tableId="quant-playbook-setups-v1"
                columns={playbookColumns}
                data={(riskBundle.playbook?.setups ?? []) as Array<Record<string, any>>}
                getRowId={(s, idx) => String(s?.tag ?? idx)}
                searchable
                searchPlaceholder="Поиск сетапа…"
                emptyText="Добавьте теги сетапов в Журнале сделок для расчёта статистики Playbook."
                toolbarLeft={
                  <span className="text-[11px] font-semibold uppercase text-[var(--text-secondary)]">
                    Trade Playbook Analytics (Сетапы и Аудит ошибок)
                  </span>
                }
                onRowClick={(s) =>
                  setInspectedQuant({
                    title: `Сетап: ${String(s?.tag ?? s?.name ?? "Без тега")}`,
                    subtitle: "Trade Playbook Analytics — Разбор эффективности сетапа",
                    metrics: [
                      { label: "Сделок", value: String(s?.trades ?? s?.count ?? 0) },
                      { label: "Win Rate", value: `${safeNum(s?.winrate_pct ?? s?.win_rate).toFixed(1)}%` },
                      { label: "Чистый PnL", value: formatUsd(safeNum(s?.net_pnl_usd ?? s?.pnl_usd)) },
                      { label: "Profit Factor", value: safeNum(s?.profit_factor).toFixed(2) },
                      { label: "Avg R-Multiple", value: `${safeNum(s?.avg_r).toFixed(2)}R` },
                      { label: "Стоимость ошибок", value: formatUsd(safeNum(s?.mistake_cost_usd)) },
                    ],
                    description:
                      String(s?.notes ?? "") ||
                      "Аналитический разбор торгового сетапа на основе закрытых сделок MT5 и тегов ошибок без перехода в журнал.",
                  })
                }
              />

              <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
                <div className="mb-2 text-[11px] font-semibold uppercase text-[var(--text-secondary)]">
                  PORT RISK — Факторная экспозиция открытых позиций MT5
                </div>
                {((riskBundle.portRisk?.factor_exposure ?? []) as Array<Record<string, any>>).length === 0 ? (
                  <div className="py-6 text-center text-[11px] text-[var(--text-secondary)]">
                    Нет открытых позиций MT5 в выбранной среде.
                  </div>
                ) : (
                  <div className="divide-y divide-[var(--border-subtle)] font-mono text-[11px] tabular-nums">
                    {((riskBundle.portRisk?.factor_exposure ?? []) as Array<Record<string, any>>).map((f, idx) => (
                      <button
                        key={f?.factor ?? idx}
                        type="button"
                        onClick={() =>
                          setInspectedQuant({
                            title: `Фактор риска: ${String(f?.factor ?? "—")}`,
                            subtitle: "PORT RISK — Факторная экспозиция открытых позиций MT5",
                            symbol: typeof f?.primary_symbol === "string" ? f.primary_symbol : undefined,
                            metrics: [
                              { label: "Чистая экспозиция", value: formatUsd(safeNum(f?.net_usd)) },
                              { label: "Доля в портфеле", value: `${safeNum(f?.share_pct).toFixed(1)}%` },
                              { label: "Gross USD", value: formatUsd(safeNum(f?.gross_usd ?? Math.abs(safeNum(f?.net_usd)))) },
                              { label: "Позиций", value: String(f?.positions_count ?? f?.count ?? "—") },
                            ],
                            description: `Суммарный факторный риск по направлению «${String(f?.factor ?? "—")}» среди всех открытых ордеров MT5.`,
                          })
                        }
                        className="flex w-full items-center justify-between px-2 py-2 text-left transition-colors hover:bg-[var(--bg-toolbar)]"
                      >
                        <span className="font-semibold text-[var(--text-primary)]">{f?.factor ?? "—"}</span>
                        <span className="text-[var(--text-secondary)]">
                          {formatUsd(safeNum(f?.net_usd))} ({safeNum(f?.share_pct).toFixed(1)}%)
                        </span>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            </div>

            <SplitViewInspector
              open={Boolean(inspectedQuant)}
              onClose={() => setInspectedQuant(null)}
              title={inspectedQuant?.title ?? ""}
              subtitle={inspectedQuant?.subtitle}
              assetSymbol={inspectedQuant?.symbol}
            >
              {inspectedQuant ? (
                <div className="space-y-3 text-[12px]">
                  <div className="grid grid-cols-2 gap-1.5 font-mono tabular-nums">
                    {inspectedQuant.metrics.map((m) => (
                      <div
                        key={m.label}
                        className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2"
                      >
                        <div className="font-sans text-[10px] text-[var(--text-secondary)]">{m.label}</div>
                        <div className="text-[12.5px] font-semibold text-[var(--text-primary)]">{m.value}</div>
                      </div>
                    ))}
                  </div>
                  {inspectedQuant.description ? (
                    <p className="leading-relaxed text-[var(--text-secondary)]">{inspectedQuant.description}</p>
                  ) : null}
                </div>
              ) : null}
            </SplitViewInspector>
          </div>
        </div>
      ) : null}

      {contextMenuNode}
    </div>
  );
}
