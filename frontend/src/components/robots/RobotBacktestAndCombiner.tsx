import { useCallback, useEffect, useRef, useState } from "react";

import * as echarts from "@/lib/echarts";
import { AlertTriangle, CheckCircle2, Layers, ShieldAlert, Upload } from "lucide-react";

import { ChartSkeleton, TerminalModal } from "@/components/core";
import { notify } from "@/components/ui/toast";
import { apiRequest, getAccessToken } from "@/framework/api-client";
import { getEChartsBaseTheme } from "@/lib/chart-theme";
import { usePreferencesStore } from "@/stores/preferences/preferences-provider";

interface DriftRow {
  key: string;
  label: string;
  unit: string;
  backtest: number;
  live: number;
  delta: number;
  delta_pct: number;
  higher_better: boolean;
}

interface DriftResponse {
  has_backtest: boolean;
  backtest_id?: string;
  filename?: string;
  uploaded_at?: string;
  drift?: {
    status: "OK" | "WARN" | "CRITICAL";
    status_label: string;
    reasons: string[];
    rows: DriftRow[];
  };
  backtest_curve?: Array<{ idx: number; date: string; balance_usd: number }>;
  live_curve?: Array<{ idx: number; date: string; cum_pnl_usd: number }>;
}

interface CombinerResult {
  count: number;
  initial_capital_usd: number;
  final_equity_usd: number;
  net_profit_usd: number;
  joint_max_dd_pct: number;
  sharpe_estimate: number;
  labels: string[];
  weights: Array<{ label: string; weight_pct: number; vol_pct: number }>;
  correlation_matrix: number[][];
  equity_curve: Array<{ date: string; equity_usd: number; drawdown_pct: number }>;
}

function fmtUsd(v: number): string {
  const s = v < 0 ? "-" : "";
  return `${s}$${Math.abs(v).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export function RobotDriftTab({ robotId, robotName }: { robotId: string; robotName: string }) {
  const theme = usePreferencesStore((s) => s.resolvedThemeMode);
  const [data, setData] = useState<DriftResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [uploading, setUploading] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const chartRef = useRef<HTMLDivElement | null>(null);

  const loadDrift = useCallback(async () => {
    setLoading(true);
    try {
      const res = await apiRequest<DriftResponse>(`/robots/${robotId}/drift`);
      setData(res);
    } catch {
      setData({ has_backtest: false });
    } finally {
      setLoading(false);
    }
  }, [robotId]);

  useEffect(() => {
    void loadDrift();
  }, [loadDrift]);

  const handleUploadFile = async (file: File) => {
    setUploading(true);
    try {
      const fd = new FormData();
      fd.append("file", file);
      fd.append("label", robotName);
      const token = getAccessToken();
      const resp = await fetch(`/api/v1/robots/${robotId}/backtest`, {
        method: "POST",
        headers: token ? { Authorization: `Bearer ${token}` } : {},
        body: fd,
      });
      if (!resp.ok) throw new Error("Не удалось распарсить отчёт MT5 Strategy Tester");
      notify.success(`Эталон бэктеста загружен (${file.name})`);
      await loadDrift();
    } catch (e) {
      notify.error(e instanceof Error ? e.message : "Ошибка загрузки отчёта");
    } finally {
      setUploading(false);
    }
  };

  useEffect(() => {
    if (!chartRef.current || !data?.has_backtest) return;
    const inst = echarts.init(chartRef.current);
    const btPts = data.backtest_curve ?? [];
    const lvPts = data.live_curve ?? [];
    const base = getEChartsBaseTheme(theme === "light" ? "light" : "dark");
    const xLen = Math.max(btPts.length, lvPts.length);
    const xLabels = Array.from({ length: xLen }, (_, i) => btPts[i]?.date ?? lvPts[i]?.date ?? `#${i + 1}`);
    const btBase = btPts[0]?.balance_usd ?? 0;

    inst.setOption({
      ...base,
      backgroundColor: "transparent",
      tooltip: {
        ...base.tooltip,
        trigger: "axis",
        valueFormatter: (val: unknown) => fmtUsd(Number(val ?? 0)),
      },
      legend: {
        top: 2,
        right: 8,
        textStyle: { fontSize: 11, color: theme === "light" ? "#334155" : "#94A3B8" },
      },
      grid: { left: 58, right: 16, top: 28, bottom: 24 },
      xAxis: {
        type: "category",
        data: xLabels,
        axisLabel: { fontSize: 10, fontFamily: "IBM Plex Mono" },
      },
      yAxis: {
        type: "value",
        axisLabel: {
          fontSize: 10,
          fontFamily: "IBM Plex Mono",
          formatter: (v: number) => `$${v.toLocaleString("en-US")}`,
        },
      },
      series: [
        {
          name: "Тестер (Эталон, $)",
          type: "line",
          smooth: true,
          showSymbol: false,
          data: btPts.map((p) => Number((p.balance_usd - btBase).toFixed(2))),
          lineStyle: { width: 1.5, type: "dashed", color: "#3B82F6" },
        },
        {
          name: "Реал (Live, $)",
          type: "line",
          smooth: true,
          showSymbol: false,
          data: lvPts.map((p) => p.cum_pnl_usd),
          lineStyle: { width: 2, color: "#10B981" },
        },
      ],
    });
    const onResize = () => inst.resize();
    window.addEventListener("resize", onResize);
    return () => {
      window.removeEventListener("resize", onResize);
      inst.dispose();
    };
  }, [data, theme]);

  return (
    <div className="flex flex-col gap-2.5">
      {/* Drag-and-Drop MT5 Strategy Tester Report Uploader */}
      <div
        onDragOver={(e) => {
          e.preventDefault();
          setDragOver(true);
        }}
        onDragLeave={() => setDragOver(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDragOver(false);
          const f = e.dataTransfer.files?.[0];
          if (f) void handleUploadFile(f);
        }}
        className={`flex flex-wrap items-center justify-between gap-2 rounded-[4px] border border-dashed px-3 py-2 text-xs transition-colors ${
          dragOver
            ? "border-[var(--color-primary)] bg-[var(--bg-toolbar)]"
            : "border-[var(--border-subtle)] bg-[var(--bg-toolbar)]"
        }`}
      >
        <div className="flex items-center gap-2 text-[var(--text-secondary)]">
          <Upload className="size-4 text-[var(--color-primary)]" />
          <span>
            {data?.has_backtest
              ? `Эталон: ${data.filename} (перетащите новый .html / .xml для обновления)`
              : "Перетащите отчёт MT5 Strategy Tester (.html / .htm / .xml) сюда для анализа Live vs Backtest Drift"}
          </span>
        </div>
        <label className="inline-flex h-[var(--control-sm)] cursor-pointer items-center gap-1.5 rounded-[4px] bg-[var(--color-primary)] px-2.5 text-[11px] font-medium text-white hover:opacity-90">
          <span>{uploading ? "Парсинг..." : "Загрузить отчёт MT5"}</span>
          <input
            type="file"
            accept=".html,.htm,.xml"
            className="hidden"
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) void handleUploadFile(f);
            }}
          />
        </label>
      </div>

      {loading ? (
        <ChartSkeleton height={220} />
      ) : !data?.has_backtest || !data.drift ? (
        <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-6 text-center text-xs text-[var(--text-secondary)]">
          Загрузите эталонный отчёт тестера стратегий MT5, чтобы отслеживать отклонение живой торговли (Дрифт).
        </div>
      ) : (
        <>
          {/* Drift Status Banner */}
          <div
            className={`flex flex-wrap items-center justify-between gap-2 rounded-[4px] border px-3 py-2 text-xs ${
              data.drift.status === "CRITICAL"
                ? "border-[var(--color-loss)] bg-[var(--bg-flash-down)] text-[var(--color-loss)]"
                : data.drift.status === "WARN"
                  ? "border-[var(--color-warning)] bg-[var(--bg-toolbar)] text-[var(--color-warning)]"
                  : "border-[var(--color-profit)] bg-[var(--bg-flash-up)] text-[var(--color-profit)]"
            }`}
          >
            <div className="flex items-center gap-2 font-semibold">
              {data.drift.status === "CRITICAL" ? (
                <ShieldAlert className="size-4" />
              ) : data.drift.status === "WARN" ? (
                <AlertTriangle className="size-4" />
              ) : (
                <CheckCircle2 className="size-4" />
              )}
              <span>Статус дрифта: {data.drift.status_label}</span>
            </div>
            {data.drift.reasons.length > 0 ? (
              <span className="text-[11px]">{data.drift.reasons.join(" · ")}</span>
            ) : (
              <span className="text-[11px]">Показатели реала соответствуют эталону тестера MT5</span>
            )}
          </div>

          {/* 3-Column Comparison Table: Tester | Live | Delta */}
          <div className="overflow-x-auto rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
            <table className="w-full border-collapse text-xs">
              <thead className="bg-[var(--bg-toolbar)] text-[10px] uppercase text-[var(--text-secondary)]">
                <tr>
                  <th className="px-3 py-1.5 text-left">Метрика</th>
                  <th className="px-3 py-1.5 text-right">Тестер (Эталон)</th>
                  <th className="px-3 py-1.5 text-right">Реал (Live)</th>
                  <th className="px-3 py-1.5 text-right">Отклонение (Δ)</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border-subtle)] font-mono tabular-nums">
                {data.drift.rows.map((r) => {
                  const fmtVal = (v: number) => (r.unit === "$" ? fmtUsd(v) : `${v}${r.unit}`);
                  const isGood = r.higher_better ? r.delta >= 0 : r.delta <= 0;
                  return (
                    <tr key={r.key}>
                      <td className="px-3 py-1.5 font-sans font-medium text-[var(--text-primary)]">{r.label}</td>
                      <td className="px-3 py-1.5 text-right text-[var(--text-secondary)]">{fmtVal(r.backtest)}</td>
                      <td className="px-3 py-1.5 text-right font-semibold text-[var(--text-primary)]">{fmtVal(r.live)}</td>
                      <td
                        className={`px-3 py-1.5 text-right font-semibold ${
                          Math.abs(r.delta) < 1e-6
                            ? "text-[var(--text-secondary)]"
                            : isGood
                              ? "text-[var(--color-profit)]"
                              : "text-[var(--color-loss)]"
                        }`}
                      >
                        {r.delta > 0 ? "+" : ""}
                        {fmtVal(r.delta)} ({r.delta_pct > 0 ? "+" : ""}
                        {r.delta_pct}%)
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          {/* ECharts Overlay */}
          <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2">
            <div ref={chartRef} className="h-[220px] w-full" />
          </div>
        </>
      )}
    </div>
  );
}

export function MultiBacktestCombinerModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const theme = usePreferencesStore((s) => s.resolvedThemeMode);
  const [files, setFiles] = useState<File[]>([]);
  const [capital, setCapital] = useState("10000");
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<CombinerResult | null>(null);
  const chartRef = useRef<HTMLDivElement | null>(null);

  const handleCombine = async () => {
    if (files.length < 2) {
      notify.error("Выберите от 2 до 10 отчётов тестера MT5 (.html / .xml)");
      return;
    }
    setRunning(true);
    try {
      const fd = new FormData();
      for (const f of files.slice(0, 10)) fd.append("files", f);
      fd.append("initial_capital_usd", capital || "10000");
      const token = getAccessToken();
      const resp = await fetch("/api/v1/robots/backtests/combine", {
        method: "POST",
        headers: token ? { Authorization: `Bearer ${token}` } : {},
        body: fd,
      });
      if (!resp.ok) throw new Error("Ошибка расчёта связки бэктестов");
      const json = (await resp.json()) as CombinerResult;
      setResult(json);
    } catch (e) {
      notify.error(e instanceof Error ? e.message : "Ошибка склейки");
    } finally {
      setRunning(false);
    }
  };

  useEffect(() => {
    if (!chartRef.current || !result) return;
    const inst = echarts.init(chartRef.current);
    const base = getEChartsBaseTheme(theme === "light" ? "light" : "dark");
    inst.setOption({
      ...base,
      backgroundColor: "transparent",
      tooltip: { ...base.tooltip, trigger: "axis" },
      grid: { left: 60, right: 16, top: 18, bottom: 24 },
      xAxis: {
        type: "category",
        data: result.equity_curve.map((p) => p.date),
        axisLabel: { fontSize: 10, fontFamily: "IBM Plex Mono" },
      },
      yAxis: {
        type: "value",
        axisLabel: { fontSize: 10, fontFamily: "IBM Plex Mono", formatter: (v: number) => `$${v.toLocaleString("en-US")}` },
      },
      series: [
        {
          name: "Общая эквити ($)",
          type: "line",
          smooth: true,
          showSymbol: false,
          data: result.equity_curve.map((p) => p.equity_usd),
          lineStyle: { width: 2, color: "#10B981" },
          areaStyle: { color: "rgba(16, 185, 129, 0.10)" },
        },
      ],
    });
    return () => inst.dispose();
  }, [result, theme]);

  return (
    <TerminalModal
      open={open}
      onClose={onClose}
      title="Склейка бэктестов MT5 в единый портфель (Multi-Backtest Combiner)"
      size="xl"
    >
      <div className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] p-2.5">
          <div className="flex flex-wrap items-center gap-2">
            <label className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 text-xs font-medium text-[var(--text-primary)] hover:border-[var(--border-active)]">
              <Layers className="size-3.5 text-[var(--color-primary)]" />
              Выбрать 2–10 отчётов MT5 (.html / .xml)
              <input
                type="file"
                multiple
                accept=".html,.htm,.xml"
                className="hidden"
                onChange={(e) => setFiles(Array.from(e.target.files ?? []).slice(0, 10))}
              />
            </label>
            <span className="font-mono text-xs text-[var(--text-secondary)]">Выбрано: {files.length}</span>
          </div>
          <div className="flex items-center gap-2">
            <span className="text-xs text-[var(--text-secondary)]">Капитал ($):</span>
            <input
              type="number"
              value={capital}
              onChange={(e) => setCapital(e.target.value)}
              className="h-8 w-[110px] rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 font-mono text-xs text-[var(--text-primary)]"
            />
            <button
              type="button"
              disabled={running || files.length < 2}
              onClick={() => void handleCombine()}
              className="h-8 rounded-[4px] bg-[var(--color-primary)] px-3 text-xs font-medium text-white disabled:opacity-50"
            >
              {running ? "Расчёт..." : "Построить связку"}
            </button>
          </div>
        </div>

        {result ? (
          <div className="flex flex-col gap-3">
            <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-4">
              <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] p-2">
                <div className="text-[10px] uppercase text-[var(--text-secondary)]">Итоговый капитал</div>
                <div className="font-mono text-sm font-semibold text-[var(--text-primary)] tabular-nums">
                  {fmtUsd(result.final_equity_usd)}
                </div>
              </div>
              <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] p-2">
                <div className="text-[10px] uppercase text-[var(--text-secondary)]">Чистая прибыль</div>
                <div
                  className={`font-mono text-sm font-semibold tabular-nums ${
                    result.net_profit_usd >= 0 ? "text-[var(--color-profit)]" : "text-[var(--color-loss)]"
                  }`}
                >
                  {fmtUsd(result.net_profit_usd)}
                </div>
              </div>
              <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] p-2">
                <div className="text-[10px] uppercase text-[var(--text-secondary)]">Совместная Max DD</div>
                <div className="font-mono text-sm font-semibold text-[var(--color-loss)] tabular-nums">
                  -{result.joint_max_dd_pct.toFixed(2)}%
                </div>
              </div>
              <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] p-2">
                <div className="text-[10px] uppercase text-[var(--text-secondary)]">Оценка Sharpe</div>
                <div className="font-mono text-sm font-semibold text-[var(--text-primary)] tabular-nums">
                  {result.sharpe_estimate.toFixed(2)}
                </div>
              </div>
            </div>

            <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2">
              <div ref={chartRef} className="h-[210px] w-full" />
            </div>

            <div className="grid grid-cols-1 gap-2 md:grid-cols-2">
              {/* Optimal Capital Weights */}
              <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5">
                <div className="mb-1.5 text-[11px] font-semibold uppercase tracking-wider text-[var(--text-secondary)]">
                  Оптимальные доли капитала (Risk Parity)
                </div>
                <div className="flex flex-col gap-1 font-mono text-xs tabular-nums">
                  {result.weights.map((w) => (
                    <div key={w.label} className="flex items-center justify-between">
                      <span className="truncate font-sans text-[var(--text-primary)]">{w.label}</span>
                      <span className="font-semibold text-[var(--color-primary)]">
                        {w.weight_pct.toFixed(1)}% ({fmtUsd((result.initial_capital_usd * w.weight_pct) / 100)})
                      </span>
                    </div>
                  ))}
                </div>
              </div>

              {/* Correlation Matrix */}
              <div className="overflow-x-auto rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5">
                <div className="mb-1.5 text-[11px] font-semibold uppercase tracking-wider text-[var(--text-secondary)]">
                  Матрица корреляций (дневные результаты)
                </div>
                <table className="w-full border-collapse font-mono text-[11px] tabular-nums">
                  <thead>
                    <tr>
                      <th className="p-1 text-left text-[var(--text-secondary)]" />
                      {result.labels.map((l) => (
                        <th key={l} className="p-1 text-right text-[var(--text-secondary)]">
                          {l.slice(0, 8)}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {result.correlation_matrix.map((row, i) => (
                      <tr key={result.labels[i]}>
                        <td className="p-1 font-sans text-[var(--text-secondary)]">{result.labels[i].slice(0, 10)}</td>
                        {row.map((val, j) => (
                          <td
                            key={`${i}-${j}`}
                            className={`p-1 text-right ${
                              i === j
                                ? "text-[var(--text-secondary)]"
                                : val > 0.5
                                  ? "text-[var(--color-loss)] font-semibold"
                                  : val < 0
                                    ? "text-[var(--color-profit)]"
                                    : "text-[var(--text-primary)]"
                            }`}
                          >
                            {val.toFixed(2)}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        ) : null}
      </div>
    </TerminalModal>
  );
}
