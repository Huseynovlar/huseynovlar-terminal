import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { createFileRoute } from "@tanstack/react-router";
import {
  Bell,
  Calculator,
  Grid2x2,
  LayoutPanelLeft,
  Maximize2,
  Pin,
  Plus,
  Table2,
  X,
} from "lucide-react";

import { ChartSkeleton, DropSelect, TableSkeleton } from "@/components/core";
import {
  DistributionEquityChart,
  MiniZScoreSparkChart,
  OverlayPricesChart,
  RollingBetaCorrChart,
  StatArbMatrixChart,
  ZScoreSpreadChart,
} from "@/components/institutional/StatArbCharts";
import { notify } from "@/components/ui/toast";
import { apiRequest } from "@/framework/api-client";
import { AssetLogo } from "@/framework/components/AssetLogo";
import { soundEngine } from "@/framework/sound-engine";
import { TerminalPageShell } from "@/framework/templates/TerminalPageShell";
import { useMarketListStream } from "@/framework/use-market-list-stream";
import { useQuantStream } from "@/framework/use-quant-stream";
import { formatUsd } from "@/lib/format-currency";

export const Route = createFileRoute("/(main)/dashboard/stat-arb/")({
  component: StatArbCockpitPage,
});

interface ScreenerPair {
  pair_id: string;
  asset_a: string;
  asset_b: string;
  price_a: number;
  price_b: number;
  z_score: number;
  signal: string;
  corr: number;
  corr_delta_7d: number;
  adf_pvalue: number;
  half_life_bars: number;
  half_life_hours: number;
  hedge_ratio: number;
  alpha: number;
  spread_mean: number;
  spread_std: number;
  hurst: number;
  winrate_pct: number;
  sharpe: number;
  trades_count: number;
  total_return_pct: number;
  spark_z: number[];
}

interface PairAnalysisResponse extends ScreenerPair {
  percentile: number;
  timestamps: string[];
  z_series: number[];
  norm_a: number[];
  norm_b: number[];
  rolling_corr: Array<number | null>;
  rolling_beta: Array<number | null>;
  histogram: { bins: string[]; counts: number[]; current_bin: number; percentile: number };
  backtest: {
    equity_curve: Array<{ ts: string; equity: number }>;
    markers: Array<{ ts: string; z: number; side: string; action: string }>;
    winrate_pct: number;
    sharpe: number;
    total_return_pct: number;
    trades_count: number;
  };
}

interface MatrixResponse {
  assets: string[];
  correlation: Array<[number, number, number]>;
  cointegration: Array<[number, number, number]>;
  abs_zscore: Array<[number, number, number]>;
}

type LayoutPreset = "focus" | "grid4" | "matrix";
type UniverseId = "crypto" | "equities" | "fx_metals";
type TimeframeId = "M5" | "M15" | "H1" | "H4" | "D1";
type PeriodId = "7D" | "30D" | "90D" | "180D" | "1Y";
type SortCol = "z_score" | "corr" | "adf_pvalue" | "half_life_bars" | "hedge_ratio" | "hurst" | "sharpe";

const PERIODS: PeriodId[] = ["7D", "30D", "90D", "180D", "1Y"];

function signalColor(sig: string): string {
  if (sig === "LONG SPREAD") return "var(--color-profit)";
  if (sig === "SHORT SPREAD" || sig.startsWith("BROKEN")) return "var(--color-loss)";
  if (sig === "MEAN REVERTED") return "var(--color-warning)";
  return "var(--text-secondary)";
}

function readUrlPeriod(): PeriodId {
  if (typeof window === "undefined") return "30D";
  const raw = (new URLSearchParams(window.location.search).get("period") || "30D").toUpperCase();
  return PERIODS.includes(raw as PeriodId) ? (raw as PeriodId) : "30D";
}

function StatArbCockpitPage() {
  const [preset, setPreset] = useState<LayoutPreset>("focus");
  const [universe, setUniverse] = useState<UniverseId>("crypto");
  const [tf, setTf] = useState<TimeframeId>("H1");
  const [period, setPeriod] = useState<PeriodId>(() => readUrlPeriod());
  const [lookback, setLookback] = useState<number>(200);
  const [entryZ, setEntryZ] = useState<number>(2.0);
  const [exitZ, setExitZ] = useState<number>(0.2);
  const [stopZ, setStopZ] = useState<number>(3.5);
  const [sortCol, setSortCol] = useState<SortCol>("z_score");
  const [sortAsc, setSortAsc] = useState(false);

  const [pairs, setPairs] = useState<ScreenerPair[]>([]);
  const [selectedPair, setSelectedPair] = useState<{ a: string; b: string }>({ a: "ETHUSD", b: "BTCUSD" });
  const [analysis, setAnalysis] = useState<PairAnalysisResponse | null>(null);
  const [pinnedIds, setPinnedIds] = useState<string[]>([]);
  const [matrix, setMatrix] = useState<MatrixResponse | null>(null);
  const [matrixLoading, setMatrixLoading] = useState(false);
  const [matrixMode, setMatrixMode] = useState<"correlation" | "cointegration" | "abs_zscore">("correlation");
  const [distMode, setDistMode] = useState<"equity" | "histogram">("equity");

  // Dollar-Neutral Position Sizing Calculator
  const [capitalUsd, setCapitalUsd] = useState<number>(1000);

  // Custom Pair modal state
  const [showCustomModal, setShowCustomModal] = useState(false);
  const [customA, setCustomA] = useState("XAUUSD");
  const [customB, setCustomB] = useState("XAGUSD");

  const [loading, setLoading] = useState(true);
  const [analyzing, setAnalyzing] = useState(false);
  const alertedPairsRef = useRef<Set<string>>(new Set());

  const handleChangePeriod = (next: PeriodId) => {
    setPeriod(next);
    if (typeof window !== "undefined") {
      const u = new URL(window.location.href);
      u.searchParams.set("period", next);
      window.history.replaceState(null, "", u.toString());
    }
  };

  const loadScreener = useCallback(
    async (silent = false) => {
      if (!silent) setLoading(true);
      try {
        const qs = new URLSearchParams({
          universe,
          tf,
          period,
          lookback: String(lookback),
          entry_z: String(entryZ),
          exit_z: String(exitZ),
          stop_z: String(stopZ),
        });
        const res = await apiRequest<{ pairs: ScreenerPair[] }>(`/stat-arb/screener?${qs.toString()}`);
        const list = res.pairs ?? [];
        setPairs(list);
        if (list.length > 0) {
          setSelectedPair((prev) =>
            list.some((p) => p.asset_a === prev.a && p.asset_b === prev.b)
              ? prev
              : { a: list[0].asset_a, b: list[0].asset_b },
          );
          setPinnedIds((prev) => (prev.length > 0 ? prev : list.slice(0, 4).map((p) => p.pair_id)));
        }
      } catch (err) {
        if (!silent) notify.error("Ошибка сканера Stat-Arb", err instanceof Error ? err.message : String(err));
      } finally {
        if (!silent) setLoading(false);
      }
    },
    [universe, tf, period, lookback, entryZ, exitZ, stopZ],
  );

  const loadAnalysis = useCallback(
    async (a: string, b: string, silent = false) => {
      if (!silent) setAnalyzing(true);
      try {
        const qs = new URLSearchParams({
          asset_a: a,
          asset_b: b,
          tf,
          period,
          lookback: String(lookback),
          entry_z: String(entryZ),
          exit_z: String(exitZ),
          stop_z: String(stopZ),
        });
        const res = await apiRequest<PairAnalysisResponse>(`/stat-arb/analyze?${qs.toString()}`);
        setAnalysis(res);
      } catch (err) {
        if (!silent) notify.error("Ошибка анализа пары", err instanceof Error ? err.message : String(err));
      } finally {
        if (!silent) setAnalyzing(false);
      }
    },
    [tf, period, lookback, entryZ, exitZ, stopZ],
  );

  const loadMatrix = useCallback(async () => {
    setMatrixLoading(true);
    try {
      const qs = new URLSearchParams({ universe, tf, period, lookback: String(lookback) });
      const res = await apiRequest<MatrixResponse>(`/stat-arb/matrix?${qs.toString()}`);
      setMatrix(res);
    } catch (err) {
      notify.error("Ошибка загрузки матрицы", err instanceof Error ? err.message : String(err));
    } finally {
      setMatrixLoading(false);
    }
  }, [universe, tf, period, lookback]);

  useEffect(() => {
    void loadScreener(false);
  }, [loadScreener]);

  useEffect(() => {
    void loadAnalysis(selectedPair.a, selectedPair.b, false);
  }, [selectedPair.a, selectedPair.b, loadAnalysis]);

  useEffect(() => {
    if (preset === "matrix") void loadMatrix();
  }, [preset, loadMatrix]);

  // Dedicated /ws/quant stream for real-time quant signal updates (auto-unsubscribes on unmount)
  useQuantStream(
    useCallback(
      (evt) => {
        if (evt.type === "stat_arb_update" || evt.type === "quant_signal") {
          void loadScreener(true);
          void loadAnalysis(selectedPair.a, selectedPair.b, true);
        }
      },
      [loadScreener, loadAnalysis, selectedPair.a, selectedPair.b],
    ),
  );

  // Live /ws/market streaming for all visible pair legs (zero REST polling!)
  const wsSymbols = useMemo(() => {
    const s = new Set<string>([selectedPair.a, selectedPair.b]);
    for (const p of pairs) {
      s.add(p.asset_a);
      s.add(p.asset_b);
    }
    return Array.from(s).slice(0, 30);
  }, [pairs, selectedPair.a, selectedPair.b]);

  const liveQuotes = useMarketListStream(wsSymbols);

  // Compute live Z-score from incoming /ws/market quotes (Spread = ln(A) - beta * ln(B))
  const computeLiveZ = useCallback(
    (pair: ScreenerPair): { z: number; pxA: number; pxB: number; signal: string } => {
      const pxA = liveQuotes[pair.asset_a]?.price ?? pair.price_a;
      const pxB = liveQuotes[pair.asset_b]?.price ?? pair.price_b;
      if (!(pxA > 0) || !(pxB > 0) || !(pair.spread_std > 0)) {
        return { z: pair.z_score, pxA: pair.price_a, pxB: pair.price_b, signal: pair.signal };
      }
      const sp = Math.log(pxA) - (pair.alpha + pair.hedge_ratio * Math.log(pxB));
      const z = Number(((sp - pair.spread_mean) / pair.spread_std).toFixed(3));
      const signal =
        Math.abs(z) >= stopZ
          ? "BROKEN (Stop)"
          : z <= -entryZ
            ? "LONG SPREAD"
            : z >= entryZ
              ? "SHORT SPREAD"
              : Math.abs(z) <= exitZ
                ? "MEAN REVERTED"
                : "NEUTRAL";
      return { z, pxA, pxB, signal };
    },
    [liveQuotes, entryZ, exitZ, stopZ],
  );

  // SoundEngine alert ONLY on live crossings after initial load (silent on page open)
  const initialPairsLoadedRef = useRef(false);
  useEffect(() => {
    if (!pairs.length) return;
    if (!initialPairsLoadedRef.current) {
      for (const p of pairs) {
        const live = computeLiveZ(p);
        if (Math.abs(live.z) >= entryZ) {
          alertedPairsRef.current.add(p.pair_id);
        }
      }
      initialPairsLoadedRef.current = true;
      return;
    }
    for (const p of pairs) {
      const live = computeLiveZ(p);
      if (Math.abs(live.z) >= entryZ && !alertedPairsRef.current.has(p.pair_id)) {
        alertedPairsRef.current.add(p.pair_id);
        soundEngine.play("priceAlert");
      }
    }
  }, [pairs, computeLiveZ, entryZ]);

  const sortedPairs = useMemo(() => {
    const arr = [...pairs];
    arr.sort((a, b) => {
      const va = sortCol === "z_score" ? Math.abs(computeLiveZ(a).z) : a[sortCol];
      const vb = sortCol === "z_score" ? Math.abs(computeLiveZ(b).z) : b[sortCol];
      return sortAsc ? va - vb : vb - va;
    });
    return arr;
  }, [pairs, sortCol, sortAsc, computeLiveZ]);

  const handleSort = (col: SortCol) => {
    if (sortCol === col) setSortAsc((v) => !v);
    else {
      setSortCol(col);
      setSortAsc(col === "adf_pvalue" || col === "half_life_bars" || col === "hurst");
    }
  };

  const togglePin = (pairId: string) => {
    setPinnedIds((prev) =>
      prev.includes(pairId) ? prev.filter((id) => id !== pairId) : [...prev, pairId].slice(-6),
    );
  };

  async function handleSendAlert(pair: ScreenerPair) {
    const live = computeLiveZ(pair);
    try {
      const res = await apiRequest<{ ok: boolean; error?: string }>("/stat-arb/alert", {
        method: "POST",
        body: JSON.stringify({
          asset_a: pair.asset_a,
          asset_b: pair.asset_b,
          z_score: live.z,
          hedge_ratio: pair.hedge_ratio,
          adf_pvalue: pair.adf_pvalue,
          half_life_hours: pair.half_life_hours,
          signal: live.signal,
        }),
      });
      if (res.ok) {
        soundEngine.play("snapshotCopy", true);
        notify.success("Карточка отправлена в Telegram", `${pair.asset_a}/${pair.asset_b} · Z ${live.z >= 0 ? "+" : ""}${live.z.toFixed(2)}σ`);
      } else {
        notify.error("Ошибка Telegram", res.error || "Проверьте серверный webhook huseynovlar-core");
      }
    } catch (err) {
      notify.error("Ошибка отправки алерта", err instanceof Error ? err.message : String(err));
    }
  }

  // Dollar-Neutral Sizing Calculation for selected pair
  const sizing = useMemo(() => {
    if (!analysis) return null;
    const live = computeLiveZ(analysis);
    const absBeta = Math.max(0.05, Math.abs(analysis.hedge_ratio));
    const cap = Math.max(10, capitalUsd);
    const usdA = cap / (1 + absBeta);
    const usdB = cap - usdA;
    const qtyA = live.pxA > 0 ? usdA / live.pxA : 0;
    const qtyB = live.pxB > 0 ? usdB / live.pxB : 0;
    const isLongSpread = live.z <= 0;
    return {
      sideA: isLongSpread ? "LONG" : "SHORT",
      sideB: isLongSpread ? "SHORT" : "LONG",
      usdA,
      usdB,
      qtyA,
      qtyB,
      liveZ: live.z,
      signal: live.signal,
    };
  }, [analysis, capitalUsd, computeLiveZ]);

  const liveZSeries = useMemo(() => {
    if (!analysis) return [];
    const live = computeLiveZ(analysis);
    if (analysis.z_series.length === 0) return [];
    return [...analysis.z_series.slice(0, -1), live.z];
  }, [analysis, computeLiveZ]);

  const handleSelectMatrixPair = useCallback((a: string, b: string) => {
    setSelectedPair({ a, b });
    setPreset("focus");
  }, []);

  return (
    <TerminalPageShell
      title="Статистический арбитраж и Спреды"
      badge={analysis ? `${analysis.asset_a}/${analysis.asset_b} · Z ${sizing?.liveZ.toFixed(2) ?? analysis.z_score.toFixed(2)}σ` : "QUANT"}
      actions={
        <div className="flex flex-wrap items-center gap-1.5">
          {/* Global Period Switcher (URL ?period=) */}
          <div className="inline-flex rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-0.5 font-mono text-[11px] tabular-nums">
            {PERIODS.map((p) => (
              <button
                key={p}
                type="button"
                onClick={() => handleChangePeriod(p)}
                className={`h-[var(--control-sm)] rounded-[2px] px-2 font-semibold transition-colors ${
                  period === p
                    ? "bg-[var(--color-primary)] text-white"
                    : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                }`}
              >
                {p}
              </button>
            ))}
          </div>

          {/* 3 Layout Presets */}
          <div className="inline-flex rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-0.5 text-[11px]">
            {[
              { id: "focus", label: "Focus 3-Pane", icon: LayoutPanelLeft },
              { id: "grid4", label: "Multi-Chart 4-Grid", icon: Grid2x2 },
              { id: "matrix", label: "Matrix & Quant Lab", icon: Table2 },
            ].map((p) => {
              const Icon = p.icon;
              return (
                <button
                  key={p.id}
                  type="button"
                  onClick={() => setPreset(p.id as LayoutPreset)}
                  className={`inline-flex h-[var(--control-sm)] items-center gap-1 rounded-[2px] px-2.5 font-semibold ${
                    preset === p.id
                      ? "bg-[var(--color-primary)] text-white"
                      : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  <Icon className="size-3.5" />
                  <span className="hidden sm:inline">{p.label}</span>
                </button>
              );
            })}
          </div>

          <button
            type="button"
            onClick={() => setShowCustomModal((v) => !v)}
            className="inline-flex h-8 items-center gap-1 rounded-[4px] bg-[var(--color-primary)] px-2.5 text-xs font-semibold text-white hover:opacity-90"
          >
            <Plus className="size-3.5" />
            Своя пара
          </button>
        </div>
      }
    >
      <div className="space-y-2.5">
        {/* 44px Top Control & Filter Bar */}
        <div className="flex min-h-[44px] flex-wrap items-center justify-between gap-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-[11px]">
          <div className="flex flex-wrap items-center gap-2">
            {/* Universe */}
            <div className="inline-flex rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-0.5">
              {[
                { id: "crypto", label: "Крипто" },
                { id: "equities", label: "Акции США" },
                { id: "fx_metals", label: "Форекс и Металлы" },
              ].map((u) => (
                <button
                  key={u.id}
                  type="button"
                  onClick={() => setUniverse(u.id as UniverseId)}
                  className={`h-6 rounded-[2px] px-2 font-semibold ${
                    universe === u.id ? "bg-[var(--bg-toolbar)] text-[var(--text-primary)]" : "text-[var(--text-secondary)]"
                  }`}
                >
                  {u.label}
                </button>
              ))}
            </div>

            {/* Timeframe */}
            <div className="inline-flex rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-0.5 font-mono tabular-nums">
              {(["M5", "M15", "H1", "H4", "D1"] as TimeframeId[]).map((t) => (
                <button
                  key={t}
                  type="button"
                  onClick={() => setTf(t)}
                  className={`h-6 rounded-[2px] px-2 font-semibold ${
                    tf === t ? "bg-[var(--color-primary)] text-white" : "text-[var(--text-secondary)]"
                  }`}
                >
                  {t}
                </button>
              ))}
            </div>

            {/* Lookback */}
            <div className="w-28">
              <DropSelect
                value={String(lookback)}
                onValueChange={(v) => setLookback(Number(v))}
                className="h-[var(--control-sm)] text-[11px]"
                options={[
                  { value: "100", label: "100 баров" },
                  { value: "200", label: "200 баров" },
                  { value: "500", label: "500 баров" },
                  { value: "1000", label: "1000 баров" },
                ]}
              />
            </div>
          </div>

          {/* Thresholds */}
          <div className="flex flex-wrap items-center gap-2 tabular-nums">
            <label className="flex items-center gap-1 text-[10px] text-[var(--text-secondary)]">
              Вход |Z|≥
              <input
                type="number"
                step="0.1"
                value={entryZ}
                onChange={(e) => setEntryZ(Number(e.target.value) || 2.0)}
                className="h-6 w-12 rounded-[3px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-1 text-center text-[11px] font-semibold text-[var(--text-primary)]"
              />
            </label>
            <label className="flex items-center gap-1 text-[10px] text-[var(--text-secondary)]">
              Выход |Z|≤
              <input
                type="number"
                step="0.1"
                value={exitZ}
                onChange={(e) => setExitZ(Number(e.target.value) || 0.2)}
                className="h-6 w-12 rounded-[3px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-1 text-center text-[11px] font-semibold text-[var(--text-primary)]"
              />
            </label>
            <label className="flex items-center gap-1 text-[10px] text-[var(--text-secondary)]">
              Стоп |Z|≥
              <input
                type="number"
                step="0.1"
                value={stopZ}
                onChange={(e) => setStopZ(Number(e.target.value) || 3.5)}
                className="h-6 w-12 rounded-[3px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-1 text-center text-[11px] font-semibold text-[var(--text-primary)]"
              />
            </label>
          </div>
        </div>

        {/* Inline Custom Pair Builder */}
        {showCustomModal ? (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-[4px] border border-[var(--color-primary)] bg-[var(--bg-surface)] px-3 py-2 text-xs">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-semibold text-[var(--text-primary)]">Произвольная пара:</span>
              <input
                type="text"
                value={customA}
                onChange={(e) => setCustomA(e.target.value.toUpperCase())}
                placeholder="XAUUSD"
                className="h-[var(--control-sm)] w-28 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-2 font-semibold text-[var(--text-primary)]"
              />
              <span className="text-[var(--text-secondary)]">vs</span>
              <input
                type="text"
                value={customB}
                onChange={(e) => setCustomB(e.target.value.toUpperCase())}
                placeholder="XAGUSD"
                className="h-[var(--control-sm)] w-28 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-2 font-semibold text-[var(--text-primary)]"
              />
              <button
                type="button"
                onClick={() => {
                  if (!customA.trim() || !customB.trim()) return;
                  setSelectedPair({ a: customA.trim(), b: customB.trim() });
                  setPreset("focus");
                  setShowCustomModal(false);
                }}
                className="h-[var(--control-sm)] rounded-[4px] bg-[var(--color-primary)] px-3 font-semibold text-white"
              >
                Прогнать коинтеграцию
              </button>
            </div>
            <button type="button" onClick={() => setShowCustomModal(false)} className="text-[var(--text-secondary)] hover:text-[var(--text-primary)]">
              <X className="size-4" />
            </button>
          </div>
        ) : null}

        {/* PRESET 2: Multi-Chart 4-Grid (simultaneous 4-6 pairs) */}
        {preset === "grid4" ? (
          <div className="grid grid-cols-1 gap-2.5 md:grid-cols-2 xl:grid-cols-3">
            {pairs
              .filter((p) => pinnedIds.includes(p.pair_id))
              .concat(pairs.filter((p) => !pinnedIds.includes(p.pair_id)))
              .slice(0, 6)
              .map((p) => {
                const live = computeLiveZ(p);
                const spark = [...p.spark_z.slice(0, -1), live.z];
                return (
                  <div
                    key={p.pair_id}
                    className="flex flex-col rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5"
                  >
                    <div className="mb-1.5 flex items-center justify-between border-b border-[var(--border-subtle)] pb-1.5">
                      <div className="flex items-center gap-1.5">
                        <AssetLogo symbol={p.asset_a} size={15} />
                        <span className="text-xs font-semibold text-[var(--text-primary)]">
                          {p.asset_a} / {p.asset_b}
                        </span>
                        <span
                          className="rounded-[3px] px-1.5 py-0.5 text-[9px] font-bold"
                          style={{
                            backgroundColor: `color-mix(in srgb, ${signalColor(live.signal)} 16%, transparent)`,
                            color: signalColor(live.signal),
                          }}
                        >
                          {live.signal}
                        </span>
                      </div>
                      <div className="flex items-center gap-1.5 tabular-nums">
                        <span className="text-xs font-bold" style={{ color: signalColor(live.signal) }}>
                          {live.z >= 0 ? "+" : ""}
                          {live.z.toFixed(2)}σ
                        </span>
                        <button
                          type="button"
                          onClick={() => {
                            setSelectedPair({ a: p.asset_a, b: p.asset_b });
                            setPreset("focus");
                          }}
                          className="rounded-[3px] border border-[var(--border-subtle)] p-1 text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                          title="Развернуть в Focus"
                        >
                          <Maximize2 className="size-3" />
                        </button>
                      </div>
                    </div>
                    <MiniZScoreSparkChart values={spark} entryZ={entryZ} stopZ={stopZ} />
                    <div className="mt-1 flex items-center justify-between text-[10px] tabular-nums text-[var(--text-secondary)]">
                      <span>β: {p.hedge_ratio.toFixed(3)}</span>
                      <span>ADF p: {p.adf_pvalue.toFixed(3)}</span>
                      <span>HL: {p.half_life_bars}b</span>
                      <span>H: {p.hurst.toFixed(2)}</span>
                    </div>
                  </div>
                );
              })}
          </div>
        ) : null}

        {/* PRESET 3: Matrix & Quant Lab */}
        {preset === "matrix" ? (
          <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
            <div className="mb-2 flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] pb-2">
              <span className="text-xs font-semibold uppercase tracking-[0.06em] text-[var(--text-primary)]">
                Матрица корреляции и коинтеграции (клик по ячейке → анализ пары)
              </span>
              <div className="inline-flex rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-0.5 text-[11px]">
                {[
                  { id: "correlation", label: "Корреляция (Pearson)" },
                  { id: "cointegration", label: "Коинтеграция (ADF p)" },
                  { id: "abs_zscore", label: "Текущий |Z-Score|" },
                ].map((m) => (
                  <button
                    key={m.id}
                    type="button"
                    onClick={() => setMatrixMode(m.id as typeof matrixMode)}
                    className={`rounded-[3px] px-2.5 py-0.5 font-semibold ${
                      matrixMode === m.id ? "bg-[var(--color-primary)] text-white" : "text-[var(--text-secondary)]"
                    }`}
                  >
                    {m.label}
                  </button>
                ))}
              </div>
            </div>
            {matrixLoading || !matrix ? (
              <ChartSkeleton height={460} />
            ) : (
              <StatArbMatrixChart
                assets={matrix.assets}
                cells={matrix[matrixMode]}
                mode={matrixMode}
                onSelectPair={handleSelectMatrixPair}
              />
            )}
          </div>
        ) : null}

        {/* PRESET 1: Focus 3-Pane (Screener + 4 Synced Charts + Dollar-Neutral Calculator) */}
        {preset === "focus" ? (
          <div className="grid grid-cols-1 gap-3 xl:grid-cols-12">
            {/* Panel 1 — Quant Screener Table */}
            <div className="flex flex-col overflow-hidden rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] xl:col-span-5">
              <div className="flex h-8 items-center justify-between border-b border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-3 text-[10px] font-semibold uppercase tracking-[0.06em] text-[var(--text-secondary)]">
                <span>Сканер коинтегрированных пар ({sortedPairs.length})</span>
                <span>Клик по строке → 4 графика</span>
              </div>
              <div className="max-h-[760px] overflow-x-auto overflow-y-auto">
                {loading ? (
                  <div className="p-2">
                    <TableSkeleton rows={8} columns={6} showFilterBar={false} showAvatar={false} />
                  </div>
                ) : (
                  <table className="w-full border-collapse text-left text-[11px] tabular-nums">
                    <thead>
                      <tr className="h-[var(--active-table-row-height)] border-b border-[var(--border-subtle)] bg-[var(--bg-workspace)] text-[9px] uppercase text-[var(--text-secondary)]">
                        <th className="px-2">Пара</th>
                        <th className="cursor-pointer px-1.5 text-right" onClick={() => handleSort("z_score")}>Z-Score</th>
                        <th className="px-1.5">Сигнал</th>
                        <th className="cursor-pointer px-1.5 text-right" onClick={() => handleSort("corr")}>Corr</th>
                        <th className="cursor-pointer px-1.5 text-right" onClick={() => handleSort("adf_pvalue")}>ADF p</th>
                        <th className="cursor-pointer px-1.5 text-right" onClick={() => handleSort("half_life_bars")}>HL</th>
                        <th className="cursor-pointer px-1.5 text-right" onClick={() => handleSort("hedge_ratio")}>β</th>
                        <th className="cursor-pointer px-1.5 text-right" onClick={() => handleSort("hurst")}>H</th>
                        <th className="cursor-pointer px-1.5 text-right" onClick={() => handleSort("sharpe")}>WR/Sh</th>
                        <th className="px-1.5 text-right">Действ.</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[var(--border-subtle)]">
                      {sortedPairs.map((p) => {
                        const live = computeLiveZ(p);
                        const isSel = selectedPair.a === p.asset_a && selectedPair.b === p.asset_b;
                        const isPinned = pinnedIds.includes(p.pair_id);
                        return (
                          <tr
                            key={p.pair_id}
                            onClick={() => setSelectedPair({ a: p.asset_a, b: p.asset_b })}
                            className={`h-9 cursor-pointer transition-colors ${
                              isSel ? "bg-[var(--bg-toolbar)]" : "hover:bg-[var(--bg-toolbar)]/40"
                            }`}
                          >
                            <td className="px-2 font-semibold text-[var(--text-primary)]">
                              <div className="flex items-center gap-1">
                                <AssetLogo symbol={p.asset_a} size={13} />
                                <span>
                                  {p.asset_a.replace("USD", "")}/{p.asset_b.replace("USD", "")}
                                </span>
                              </div>
                            </td>
                            <td className="px-1.5 text-right font-mono font-bold" style={{ color: signalColor(live.signal) }}>
                              {live.z >= 0 ? "+" : ""}
                              {live.z.toFixed(2)}
                            </td>
                            <td className="px-1.5">
                              <span
                                className="rounded-[2px] px-1 py-0.5 text-[9px] font-bold"
                                style={{
                                  backgroundColor: `color-mix(in srgb, ${signalColor(live.signal)} 15%, transparent)`,
                                  color: signalColor(live.signal),
                                }}
                              >
                                {live.signal.replace(" SPREAD", "")}
                              </span>
                            </td>
                            <td className="px-1.5 text-right font-mono text-[var(--text-secondary)]">
                              {p.corr.toFixed(2)}
                            </td>
                            <td className="px-1.5 text-right font-mono">
                              <span
                                className="rounded-[2px] px-1 py-0.5 text-[10px] font-semibold"
                                style={{
                                  color: p.adf_pvalue < 0.05 ? "var(--color-profit)" : "var(--text-secondary)",
                                }}
                              >
                                {p.adf_pvalue.toFixed(3)}
                              </span>
                            </td>
                            <td className="px-1.5 text-right font-mono text-[var(--text-secondary)]">{p.half_life_bars}b</td>
                            <td className="px-1.5 text-right font-mono text-[var(--text-secondary)]">{p.hedge_ratio.toFixed(2)}</td>
                            <td
                              className="px-1.5 text-right font-mono font-semibold"
                              style={{ color: p.hurst < 0.5 ? "var(--color-profit)" : "var(--color-warning)" }}
                            >
                              {p.hurst.toFixed(2)}
                            </td>
                            <td className="px-1.5 text-right font-mono text-[10px] text-[var(--text-secondary)]">
                              {p.winrate_pct.toFixed(0)}%/{p.sharpe.toFixed(1)}
                            </td>
                            <td className="px-1.5 text-right">
                              <div className="inline-flex items-center gap-1">
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    togglePin(p.pair_id);
                                  }}
                                  className="rounded p-0.5 hover:bg-[var(--bg-workspace)]"
                                  style={{ color: isPinned ? "var(--color-primary)" : "var(--text-secondary)" }}
                                  title="Закрепить в 4-Grid"
                                >
                                  <Pin className="size-3" />
                                </button>
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    void handleSendAlert(p);
                                  }}
                                  className="rounded p-0.5 text-[var(--text-secondary)] hover:text-[var(--color-warning)]"
                                  title="Отправить карточку в Telegram"
                                >
                                  <Bell className="size-3" />
                                </button>
                              </div>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                )}
              </div>
            </div>

            {/* Panel 2 & 3 — 4 Synchronized Charts + Dollar-Neutral Sizing Calculator */}
            <div className="space-y-2.5 xl:col-span-7">
              {analyzing || !analysis ? (
                <div className="space-y-2.5">
                  <ChartSkeleton height={240} />
                  <div className="grid grid-cols-1 gap-2.5 md:grid-cols-2">
                    <ChartSkeleton height={220} />
                    <ChartSkeleton height={220} />
                  </div>
                  <ChartSkeleton height={210} />
                </div>
              ) : (
                <>
                  {/* Window A: Live Z-Score */}
                  <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5">
                    <div className="mb-1 flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] pb-1.5 text-[11px]">
                      <span className="font-semibold uppercase tracking-[0.06em] text-[var(--text-primary)]">
                        Окно А · Живой Z-Score ({analysis.asset_a} / {analysis.asset_b})
                      </span>
                      <div className="flex items-center gap-3 tabular-nums text-[10px] text-[var(--text-secondary)]">
                        <span>ADF p: <b style={{ color: analysis.adf_pvalue < 0.05 ? "var(--color-profit)" : "var(--text-primary)" }}>{analysis.adf_pvalue.toFixed(4)}</b></span>
                        <span>Half-Life: <b className="text-[var(--text-primary)]">{analysis.half_life_bars}b ({analysis.half_life_hours}h)</b></span>
                        <span>Hurst: <b style={{ color: analysis.hurst < 0.5 ? "var(--color-profit)" : "var(--color-warning)" }}>{analysis.hurst.toFixed(3)}</b></span>
                        <span>Перцентиль: <b className="text-[var(--color-warning)]">{analysis.percentile.toFixed(1)}%</b></span>
                      </div>
                    </div>
                    {(() => {
                      const curZ = liveZSeries.length > 0 ? liveZSeries[liveZSeries.length - 1]! : analysis.z_score;
                      const zTxt = `${curZ >= 0 ? "+" : ""}${curZ.toFixed(2)}σ`;
                      const legA = analysis.asset_a.replace(/USD$/, "");
                      const legB = analysis.asset_b.replace(/USD$/, "");
                      const isOverbought = curZ >= entryZ;
                      const isOversold = curZ <= -entryZ;
                      const summaryText = isOverbought
                        ? `Z = ${zTxt} · Перекуплен (Шорт ${legA} / Лонг ${legB})`
                        : isOversold
                          ? `Z = ${zTxt} · Перепродан (Лонг ${legA} / Шорт ${legB})`
                          : `Z = ${zTxt} · Внутри диапазона (Нет сигнала)`;
                      const summaryColor = isOverbought
                        ? "var(--color-loss)"
                        : isOversold
                          ? "var(--color-profit)"
                          : "var(--text-secondary)";
                      return (
                        <div
                          className="mb-1.5 flex items-center justify-between rounded-[2px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2.5 py-1 text-[11px] font-medium tabular-nums"
                          style={{ color: summaryColor }}
                        >
                          <span>{summaryText}</span>
                          <span className="text-[10px] font-normal text-[var(--text-secondary)]">
                            Порог входа: ±{entryZ.toFixed(1)}σ
                          </span>
                        </div>
                      );
                    })()}
                    <ZScoreSpreadChart
                      timestamps={analysis.timestamps}
                      zSeries={liveZSeries}
                      entryZ={entryZ}
                      stopZ={stopZ}
                      markers={analysis.backtest.markers}
                      assetA={analysis.asset_a}
                      assetB={analysis.asset_b}
                      normA={analysis.norm_a}
                      normB={analysis.norm_b}
                      priceA={analysis.price_a}
                      priceB={analysis.price_b}
                      spreadMean={analysis.spread_mean}
                      spreadStd={analysis.spread_std}
                    />
                  </div>

                  {/* Window B + Window C */}
                  <div className="grid grid-cols-1 gap-2.5 md:grid-cols-2">
                    <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5">
                      <div className="mb-1 border-b border-[var(--border-subtle)] pb-1 text-[10px] font-semibold uppercase tracking-[0.06em] text-[var(--text-primary)]">
                        Окно Б · Наложенные цены (Base = 100)
                      </div>
                      <OverlayPricesChart
                        timestamps={analysis.timestamps}
                        assetA={analysis.asset_a}
                        assetB={analysis.asset_b}
                        normA={analysis.norm_a}
                        normB={analysis.norm_b}
                      />
                    </div>

                    <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5">
                      <div className="mb-1 border-b border-[var(--border-subtle)] pb-1 text-[10px] font-semibold uppercase tracking-[0.06em] text-[var(--text-primary)]">
                        Окно В · Rolling Correlation & Hedge Ratio (β)
                      </div>
                      <RollingBetaCorrChart
                        timestamps={analysis.timestamps}
                        rollingCorr={analysis.rolling_corr}
                        rollingBeta={analysis.rolling_beta}
                      />
                    </div>
                  </div>

                  {/* Window D + Panel 3 Dollar-Neutral Sizing */}
                  <div className="grid grid-cols-1 gap-2.5 md:grid-cols-12">
                    <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5 md:col-span-7">
                      <div className="mb-1 flex items-center justify-between border-b border-[var(--border-subtle)] pb-1">
                        <span className="text-[10px] font-semibold uppercase tracking-[0.06em] text-[var(--text-primary)]">
                          Окно Г · {distMode === "equity" ? `Эквити бэктеста (${analysis.backtest.total_return_pct >= 0 ? "+" : ""}${analysis.backtest.total_return_pct}%)` : `Гистограмма Z (${analysis.percentile.toFixed(1)}th)`}
                        </span>
                        <div className="inline-flex rounded-[3px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-0.5 text-[9px]">
                          <button
                            type="button"
                            onClick={() => setDistMode("equity")}
                            className={`rounded-[2px] px-1.5 py-0.5 font-semibold ${distMode === "equity" ? "bg-[var(--color-primary)] text-white" : "text-[var(--text-secondary)]"}`}
                          >
                            Эквити
                          </button>
                          <button
                            type="button"
                            onClick={() => setDistMode("histogram")}
                            className={`rounded-[2px] px-1.5 py-0.5 font-semibold ${distMode === "histogram" ? "bg-[var(--color-primary)] text-white" : "text-[var(--text-secondary)]"}`}
                          >
                            Гистограмма
                          </button>
                        </div>
                      </div>
                      <DistributionEquityChart
                        mode={distMode}
                        histogram={analysis.histogram}
                        equityCurve={analysis.backtest.equity_curve}
                      />
                    </div>

                    {/* Panel 3: Dollar-Neutral Position Sizing Calculator */}
                    <div className="flex flex-col justify-between rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 md:col-span-5">
                      <div className="space-y-2.5">
                        <div className="flex items-center gap-1.5 border-b border-[var(--border-subtle)] pb-1.5 text-[10px] font-semibold uppercase tracking-[0.06em] text-[var(--text-primary)]">
                          <Calculator className="size-3.5 text-[var(--color-primary)]" />
                          Dollar-Neutral Sizing (β = {analysis.hedge_ratio.toFixed(3)})
                        </div>

                        <div className="flex items-center justify-between gap-2 text-xs">
                          <span className="text-[var(--text-secondary)]">Капитал ($ USD):</span>
                          <input
                            type="number"
                            min={10}
                            step={100}
                            value={capitalUsd}
                            onChange={(e) => setCapitalUsd(Number(e.target.value) || 1000)}
                            className="h-[var(--control-sm)] w-28 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-2 text-right font-semibold tabular-nums text-[var(--text-primary)]"
                          />
                        </div>

                        {sizing ? (
                          <div className="space-y-1.5 text-[11px] tabular-nums">
                            <div className="flex items-center justify-between rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-2.5 py-1.5">
                              <span
                                className="font-bold"
                                style={{ color: sizing.sideA === "LONG" ? "var(--color-profit)" : "var(--color-loss)" }}
                              >
                                {sizing.sideA} {analysis.asset_a}
                              </span>
                              <span className="font-mono font-semibold text-[var(--text-primary)]">
                                {formatUsd(sizing.usdA)} ({sizing.qtyA.toFixed(4)})
                              </span>
                            </div>
                            <div className="flex items-center justify-between rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-2.5 py-1.5">
                              <span
                                className="font-bold"
                                style={{ color: sizing.sideB === "LONG" ? "var(--color-profit)" : "var(--color-loss)" }}
                              >
                                {sizing.sideB} {analysis.asset_b}
                              </span>
                              <span className="font-mono font-semibold text-[var(--text-primary)]">
                                {formatUsd(sizing.usdB)} ({sizing.qtyB.toFixed(4)})
                              </span>
                            </div>
                          </div>
                        ) : null}
                      </div>

                      <button
                        type="button"
                        onClick={() => void handleSendAlert(analysis)}
                        className="mt-3 inline-flex h-8 w-full items-center justify-center gap-1.5 rounded-[4px] border border-[var(--color-primary)] bg-[var(--color-primary)]/15 text-xs font-semibold text-[var(--color-primary)] hover:bg-[var(--color-primary)] hover:text-white"
                      >
                        <Bell className="size-3.5" />
                        Отправить карточку в Telegram
                      </button>
                    </div>
                  </div>
                </>
              )}
            </div>
          </div>
        ) : null}
      </div>
    </TerminalPageShell>
  );
}
