import { observeResizeRaf } from "@/lib/motion";
import { memo, useEffect, useMemo, useRef, useState } from "react";

import * as echarts from "@/lib/echarts";

import { getChartPalette, getResolvedThemeMode } from "@/lib/chart-theme";
import { usePreferencesStore } from "@/stores/preferences/preferences-provider";

function useEChartsPalette() {
  const resolved = usePreferencesStore((s) => s.resolvedThemeMode);
  const [domMode, setDomMode] = useState<"dark" | "light">(() => getResolvedThemeMode());

  useEffect(() => {
    const sync = () => setDomMode(getResolvedThemeMode());
    sync();
    const obs = new MutationObserver(sync);
    obs.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "class"] });
    return () => obs.disconnect();
  }, [resolved]);

  const mode: "dark" | "light" = resolved === "light" || domMode === "light" ? "light" : "dark";
  return useMemo(() => {
    const pal = getChartPalette(mode);
    return {
      isLight: mode === "light",
      panelBg: pal.bgPanel,
      border: pal.borderSubtle,
      borderStrong: pal.borderStrong,
      text: pal.textPrimary,
      muted: pal.axisText,
      grid: pal.gridLine,
      axis: pal.axisLine,
      blue: pal.blue,
      amber: pal.amber,
      bull: pal.bull,
      bear: pal.bear,
      purple: mode === "light" ? "#7C3AED" : "#A855F7",
      fontMono: pal.fontMono,
      fontSans: pal.fontSans,
    };
  }, [mode]);
}

function useSyncedChart(groupId?: string) {
  const ref = useRef<HTMLDivElement | null>(null);
  const chartRef = useRef<echarts.ECharts | null>(null);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const chart = echarts.init(el);
    if (groupId) {
      chart.group = groupId;
      echarts.connect(groupId);
    }
    chartRef.current = chart;
    const stopResize = observeResizeRaf(el, () => chart.resize());
    return () => {
      stopResize();
      chart.dispose();
      chartRef.current = null;
    };
  }, [groupId]);

  return { ref, chartRef };
}

/** Окно А — Живой график Z-Score спреда в чистом институциональном виде */
export function ZScoreSpreadChart({
  timestamps,
  zSeries,
  entryZ,
  stopZ,
  markers,
  assetA,
  assetB,
  normA,
  normB,
  priceA,
  priceB,
  spreadMean,
  spreadStd,
}: {
  timestamps: string[];
  zSeries: number[];
  entryZ: number;
  stopZ: number;
  markers: Array<{ ts: string; z: number; side: string; action: string }>;
  assetA?: string;
  assetB?: string;
  normA?: number[];
  normB?: number[];
  priceA?: number;
  priceB?: number;
  spreadMean?: number;
  spreadStd?: number;
}) {
  const { ref, chartRef } = useSyncedChart("stat-arb-sync");
  const p = useEChartsPalette();

  useEffect(() => {
    const chart = chartRef.current;
    if (!chart) return;

    const thr = Number.isFinite(entryZ) && entryZ > 0 ? entryZ : 2.0;
    const lastNormA = normA && normA.length > 0 ? normA[normA.length - 1] || 100 : 100;
    const lastNormB = normB && normB.length > 0 ? normB[normB.length - 1] || 100 : 100;

    const fmtPx = (v: number) => {
      if (!Number.isFinite(v) || v <= 0) return "—";
      if (v >= 1000) return `$${v.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
      if (v >= 10) return `$${v.toFixed(2)}`;
      return `$${v.toFixed(4)}`;
    };

    const markPoints = markers.map((m) => ({
      coord: [m.ts, m.z],
      value: m.action === "ENTRY" ? (m.side === "LONG" ? "L" : "S") : m.action === "STOP" ? "X" : "✓",
      itemStyle: {
        color:
          m.action === "STOP"
            ? p.bear
            : m.action === "EXIT"
              ? p.amber
              : m.side === "LONG"
                ? p.bull
                : p.bear,
      },
    }));

    chart.setOption(
      {
        backgroundColor: "transparent",
        animation: false,
        tooltip: {
          trigger: "axis",
          backgroundColor: p.panelBg,
          borderColor: p.borderStrong,
          borderWidth: 1,
          textStyle: { color: p.text, fontSize: 11, fontFamily: p.fontMono },
          extraCssText: "border-radius: 4px; box-shadow: none;",
          formatter: (params: unknown) => {
            const arr = Array.isArray(params) ? params : [params];
            const first = arr[0] as { dataIndex?: number; axisValueLabel?: string; value?: number } | undefined;
            if (!first) return "";
            const idx = typeof first.dataIndex === "number" ? first.dataIndex : -1;
            const z = Number(first.value ?? 0);
            const zStr = `${z >= 0 ? "+" : ""}${z.toFixed(2)}σ`;
            const zCol = z >= thr ? p.bear : z <= -thr ? p.bull : p.blue;
            const dateStr = first.axisValueLabel || (idx >= 0 ? timestamps[idx] : "") || "—";
            const spreadVal =
              typeof spreadMean === "number" && typeof spreadStd === "number"
                ? spreadMean + z * spreadStd
                : null;
            const estA =
              idx >= 0 && normA?.[idx] && priceA && lastNormA > 0
                ? priceA * (normA[idx]! / lastNormA)
                : priceA;
            const estB =
              idx >= 0 && normB?.[idx] && priceB && lastNormB > 0
                ? priceB * (normB[idx]! / lastNormB)
                : priceB;
            const lines = [
              `<div style="font-weight:600;margin-bottom:3px;color:${p.muted}">${dateStr}</div>`,
              `<div>Z-Score: <b style="color:${zCol}">${zStr}</b></div>`,
            ];
            if (spreadVal !== null && Number.isFinite(spreadVal)) {
              lines.push(`<div>Спред: <b>${spreadVal.toFixed(4)}</b></div>`);
            }
            if (assetA && estA) {
              lines.push(`<div>${assetA}: <b>${fmtPx(estA)}</b></div>`);
            }
            if (assetB && estB) {
              lines.push(`<div>${assetB}: <b>${fmtPx(estB)}</b></div>`);
            }
            return lines.join("");
          },
        },
        grid: { left: 44, right: 128, top: 14, bottom: 22 },
        xAxis: {
          type: "category",
          data: timestamps,
          axisLine: { lineStyle: { color: p.axis } },
          axisLabel: { color: p.muted, fontSize: 10, fontFamily: p.fontMono },
        },
        yAxis: {
          type: "value",
          min: (v: { min: number }) => Math.min(-Math.max(stopZ, thr + 0.5) - 0.3, Math.floor(v.min - 0.5)),
          max: (v: { max: number }) => Math.max(Math.max(stopZ, thr + 0.5) + 0.3, Math.ceil(v.max + 0.5)),
          splitLine: { lineStyle: { color: p.grid, type: "dashed", opacity: 0.45 } },
          axisLabel: { color: p.muted, fontSize: 10, fontFamily: p.fontMono, formatter: "{value}σ" },
        },
        visualMap: {
          show: false,
          dimension: 1,
          pieces: [
            { lte: -thr, color: p.bull },
            { gt: -thr, lt: thr, color: p.blue },
            { gte: thr, color: p.bear },
          ],
        },
        series: [
          {
            name: "Z-Score",
            type: "line",
            data: zSeries,
            showSymbol: false,
            lineStyle: { width: 2 },
            markLine: {
              silent: true,
              symbol: "none",
              label: {
                position: "end",
                distance: 6,
                fontSize: 9.5,
                fontFamily: p.fontSans,
              },
              data: [
                {
                  yAxis: 0,
                  lineStyle: { color: p.muted, type: "dashed", width: 1.2 },
                  label: { formatter: "0.0 Среднее", color: p.muted },
                },
                {
                  yAxis: 1,
                  lineStyle: { color: p.grid, type: "dotted", width: 1 },
                  label: { formatter: "+1.0σ", color: p.muted },
                },
                {
                  yAxis: -1,
                  lineStyle: { color: p.grid, type: "dotted", width: 1 },
                  label: { formatter: "-1.0σ", color: p.muted },
                },
                {
                  yAxis: thr,
                  lineStyle: { color: p.bear, type: "dashed", width: 1.2 },
                  label: { formatter: `+${thr.toFixed(1)}σ Шорт спреда`, color: p.bear, fontWeight: 600 },
                },
                {
                  yAxis: -thr,
                  lineStyle: { color: p.bull, type: "dashed", width: 1.2 },
                  label: { formatter: `-${thr.toFixed(1)}σ Лонг спреда`, color: p.bull, fontWeight: 600 },
                },
              ],
            },
            markPoint: {
              symbolSize: 20,
              label: { fontSize: 9, color: "#FFFFFF", fontWeight: 700, fontFamily: p.fontMono },
              data: markPoints,
            },
          },
        ],
      },
      true,
    );
  }, [timestamps, zSeries, entryZ, stopZ, markers, assetA, assetB, normA, normB, priceA, priceB, spreadMean, spreadStd, p, chartRef]);

  return <div ref={ref} className="h-[230px] w-full" />;
}

/** Окно Б — Наложенный график цен Asset A vs Asset B (Base = 100) */
export function OverlayPricesChart({
  timestamps,
  assetA,
  assetB,
  normA,
  normB,
}: {
  timestamps: string[];
  assetA: string;
  assetB: string;
  normA: number[];
  normB: number[];
}) {
  const { ref, chartRef } = useSyncedChart("stat-arb-sync");
  const p = useEChartsPalette();

  useEffect(() => {
    const chart = chartRef.current;
    if (!chart) return;
    chart.setOption(
      {
        backgroundColor: "transparent",
        animation: false,
        tooltip: {
          trigger: "axis",
          backgroundColor: p.panelBg,
          borderColor: p.borderStrong,
          borderWidth: 1,
          textStyle: { color: p.text, fontSize: 11, fontFamily: p.fontMono },
          extraCssText: "border-radius: 4px; box-shadow: none;",
        },
        legend: {
          top: 0,
          right: 8,
          textStyle: { color: p.muted, fontSize: 10, fontFamily: p.fontSans },
        },
        grid: { left: 46, right: 16, top: 24, bottom: 22 },
        xAxis: {
          type: "category",
          data: timestamps,
          axisLine: { lineStyle: { color: p.axis } },
          axisLabel: { color: p.muted, fontSize: 10, fontFamily: p.fontMono },
        },
        yAxis: {
          type: "value",
          scale: true,
          splitLine: { lineStyle: { color: p.grid, type: "dashed" } },
          axisLabel: { color: p.muted, fontSize: 10, fontFamily: p.fontMono },
        },
        series: [
          {
            name: `${assetA} (Base=100)`,
            type: "line",
            data: normA,
            showSymbol: false,
            lineStyle: { width: 1.8, color: p.blue },
          },
          {
            name: `${assetB} (Base=100)`,
            type: "line",
            data: normB,
            showSymbol: false,
            lineStyle: { width: 1.8, color: p.amber },
          },
        ],
      },
      { lazyUpdate: true },
    );
  }, [timestamps, assetA, assetB, normA, normB, p, chartRef]);

  return <div ref={ref} className="h-[200px] w-full" />;
}

/** Окно В — Динамический Hedge Ratio (β) и Rolling Correlation */
export function RollingBetaCorrChart({
  timestamps,
  rollingCorr,
  rollingBeta,
}: {
  timestamps: string[];
  rollingCorr: Array<number | null>;
  rollingBeta: Array<number | null>;
}) {
  const { ref, chartRef } = useSyncedChart("stat-arb-sync");
  const p = useEChartsPalette();

  useEffect(() => {
    const chart = chartRef.current;
    if (!chart) return;
    chart.setOption(
      {
        backgroundColor: "transparent",
        animation: false,
        tooltip: {
          trigger: "axis",
          backgroundColor: p.panelBg,
          borderColor: p.borderStrong,
          borderWidth: 1,
          textStyle: { color: p.text, fontSize: 11, fontFamily: p.fontMono },
          extraCssText: "border-radius: 4px; box-shadow: none;",
        },
        legend: {
          top: 0,
          right: 8,
          textStyle: { color: p.muted, fontSize: 10, fontFamily: p.fontSans },
        },
        grid: { left: 42, right: 44, top: 24, bottom: 22 },
        xAxis: {
          type: "category",
          data: timestamps,
          axisLine: { lineStyle: { color: p.axis } },
          axisLabel: { color: p.muted, fontSize: 10, fontFamily: p.fontMono },
        },
        yAxis: [
          {
            type: "value",
            min: -1,
            max: 1,
            splitLine: { lineStyle: { color: p.grid, type: "dashed" } },
            axisLabel: { color: p.muted, fontSize: 10, fontFamily: p.fontMono },
          },
          {
            type: "value",
            scale: true,
            splitLine: { show: false },
            axisLabel: { color: p.purple, fontSize: 10, fontFamily: p.fontMono },
          },
        ],
        series: [
          {
            name: "Rolling Corr",
            type: "line",
            yAxisIndex: 0,
            data: rollingCorr,
            showSymbol: false,
            lineStyle: { width: 1.8, color: p.bull },
            markLine: {
              silent: true,
              symbol: "none",
              data: [{ yAxis: 0.6, lineStyle: { color: p.bear, type: "dashed" } }],
            },
          },
          {
            name: "Hedge Ratio (β)",
            type: "line",
            yAxisIndex: 1,
            data: rollingBeta,
            showSymbol: false,
            lineStyle: { width: 1.5, color: p.purple },
          },
        ],
      },
      { lazyUpdate: true },
    );
  }, [timestamps, rollingCorr, rollingBeta, p, chartRef]);

  return <div ref={ref} className="h-[190px] w-full" />;
}

/** Окно Г — Распределение Z-Score (Histogram) или Кривая Эквити Бэктеста */
export function DistributionEquityChart({
  mode,
  histogram,
  equityCurve,
}: {
  mode: "equity" | "histogram";
  histogram: { bins: string[]; counts: number[]; current_bin: number; percentile: number };
  equityCurve: Array<{ ts: string; equity: number }>;
}) {
  const { ref, chartRef } = useSyncedChart();
  const p = useEChartsPalette();

  useEffect(() => {
    const chart = chartRef.current;
    if (!chart) return;

    if (mode === "histogram") {
      chart.setOption(
        {
          backgroundColor: "transparent",
          animation: false,
          tooltip: {
            trigger: "axis",
            backgroundColor: p.panelBg,
            borderColor: p.borderStrong,
            borderWidth: 1,
            textStyle: { color: p.text, fontSize: 11, fontFamily: p.fontMono },
            extraCssText: "border-radius: 4px; box-shadow: none;",
          },
          grid: { left: 36, right: 12, top: 14, bottom: 24 },
          xAxis: {
            type: "category",
            data: histogram.bins,
            axisLine: { lineStyle: { color: p.axis } },
            axisLabel: { color: p.muted, fontSize: 9, fontFamily: p.fontMono },
          },
          yAxis: {
            type: "value",
            splitLine: { lineStyle: { color: p.grid, type: "dashed" } },
            axisLabel: { color: p.muted, fontSize: 10, fontFamily: p.fontMono },
          },
          series: [
            {
              type: "bar",
              data: histogram.counts.map((val, idx) => ({
                value: val,
                itemStyle: {
                  color: idx === histogram.current_bin ? p.amber : p.blue,
                  borderRadius: [2, 2, 0, 0],
                },
              })),
            },
          ],
        },
        true,
      );
    } else {
      chart.setOption(
        {
          backgroundColor: "transparent",
          animation: false,
          tooltip: {
            trigger: "axis",
            backgroundColor: p.panelBg,
            borderColor: p.borderStrong,
            borderWidth: 1,
            textStyle: { color: p.text, fontSize: 11, fontFamily: p.fontMono },
            extraCssText: "border-radius: 4px; box-shadow: none;",
          },
          grid: { left: 42, right: 12, top: 14, bottom: 24 },
          xAxis: {
            type: "category",
            data: equityCurve.map((pt) => pt.ts),
            axisLine: { lineStyle: { color: p.axis } },
            axisLabel: { color: p.muted, fontSize: 9, fontFamily: p.fontMono },
          },
          yAxis: {
            type: "value",
            scale: true,
            splitLine: { lineStyle: { color: p.grid, type: "dashed" } },
            axisLabel: { color: p.muted, fontSize: 10, fontFamily: p.fontMono },
          },
          series: [
            {
              name: "Spread Equity",
              type: "line",
              data: equityCurve.map((pt) => pt.equity),
              showSymbol: false,
              lineStyle: { width: 1.8, color: p.bull },
              areaStyle: { color: p.isLight ? "rgba(5,150,105,0.12)" : "rgba(16,185,129,0.14)" },
            },
          ],
        },
        true,
      );
    }
  }, [mode, histogram, equityCurve, p, chartRef]);

  return <div ref={ref} className="h-[190px] w-full" />;
}

/** Mini Z-Score Chart for Multi-Chart 4-Grid */
export function MiniZScoreSparkChart({
  values,
  entryZ,
  stopZ,
}: {
  values: number[];
  entryZ: number;
  stopZ: number;
}) {
  const { ref, chartRef } = useSyncedChart();
  const p = useEChartsPalette();

  useEffect(() => {
    const chart = chartRef.current;
    if (!chart) return;
    chart.setOption(
      {
        backgroundColor: "transparent",
        animation: false,
        grid: { left: 28, right: 8, top: 8, bottom: 16 },
        xAxis: { type: "category", show: false, data: values.map((_, i) => i) },
        yAxis: {
          type: "value",
          min: -stopZ - 0.5,
          max: stopZ + 0.5,
          splitLine: { show: false },
          axisLabel: { color: p.muted, fontSize: 9, fontFamily: p.fontMono },
        },
        series: [
          {
            type: "line",
            data: values,
            showSymbol: false,
            lineStyle: { width: 1.6, color: p.blue },
            markLine: {
              silent: true,
              symbol: "none",
              label: { show: false },
              data: [
                { yAxis: 0, lineStyle: { color: p.grid, type: "solid" } },
                { yAxis: entryZ, lineStyle: { color: p.bear, type: "dashed" } },
                { yAxis: -entryZ, lineStyle: { color: p.bull, type: "dashed" } },
                { yAxis: stopZ, lineStyle: { color: p.bear, type: "dotted" } },
                { yAxis: -stopZ, lineStyle: { color: p.bear, type: "dotted" } },
              ],
            },
          },
        ],
      },
      { lazyUpdate: true },
    );
  }, [values, entryZ, stopZ, p, chartRef]);

  return <div ref={ref} className="h-[135px] w-full" />;
}

/** Interactive N x N Correlation / Cointegration / |Z-Score| Matrix */
export const StatArbMatrixChart = memo(function StatArbMatrixChart({
  assets,
  cells,
  mode,
  onSelectPair,
}: {
  assets: string[];
  cells: Array<[number, number, number]>;
  mode: "correlation" | "cointegration" | "abs_zscore";
  onSelectPair: (assetA: string, assetB: string) => void;
}) {
  const { ref, chartRef } = useSyncedChart();
  const onSelectRef = useRef(onSelectPair);
  onSelectRef.current = onSelectPair;
  const assetsRef = useRef(assets);
  assetsRef.current = assets;
  const lastSignatureRef = useRef<string>("");
  const p = useEChartsPalette();

  // Bind click handler once per chart instance (reads latest assets/onSelect via refs)
  useEffect(() => {
    const chart = chartRef.current;
    if (!chart) return;
    const handleClick = (params: unknown) => {
      const pr = params as { value?: [number, number, number] };
      if (Array.isArray(pr.value) && pr.value.length >= 2) {
        const [i, j] = pr.value;
        const list = assetsRef.current;
        if (i !== j && list[i] && list[j]) {
          onSelectRef.current(list[i], list[j]);
        }
      }
    };
    chart.off("click");
    chart.on("click", handleClick);
    return () => {
      chart.off("click", handleClick);
    };
  }, [chartRef]);

  const dataSignature = useMemo(() => {
    return `${mode}|${p.isLight ? "L" : "D"}|${assets.join(",")}|${cells.map((c) => `${c[0]}:${c[1]}:${c[2]}`).join(";")}`;
  }, [assets, cells, mode, p.isLight]);

  const option = useMemo<echarts.EChartsOption>(() => {
    const neutralCell = p.isLight ? "#E2E8F0" : "#1E293B";
    const visualCfg =
      mode === "correlation"
        ? { min: -1, max: 1, inRange: { color: ["#E11D48", neutralCell, "#059669"] } }
        : mode === "cointegration"
          ? { min: 0, max: 0.25, inRange: { color: ["#059669", "#D97706", neutralCell] } }
          : { min: 0, max: 3.5, inRange: { color: [neutralCell, "#2563EB", "#D97706", "#E11D48"] } };

    return {
      backgroundColor: "transparent",
      animation: false,
      tooltip: {
        trigger: "item",
        position: "top",
        confine: true,
        backgroundColor: p.panelBg,
        borderColor: p.borderStrong,
        borderWidth: 1,
        textStyle: { color: p.text, fontSize: 11, fontFamily: p.fontMono },
        extraCssText: "border-radius: 4px; box-shadow: none;",
        formatter: (params: unknown) => {
          const pr = params as { value?: [number, number, number] };
          const [i, j, v] = pr.value ?? [0, 0, 0];
          const lbl =
            mode === "correlation" ? "Pearson Corr" : mode === "cointegration" ? "ADF p-value" : "|Z-Score|";
          return `<b>${assets[i]} / ${assets[j]}</b><br/>${lbl}: <b>${v}</b><br/><span style="color:${p.blue}">Клик — открыть анализ пары</span>`;
        },
      },
      grid: { left: 68, right: 16, top: 14, bottom: 54 },
      xAxis: {
        type: "category",
        data: assets,
        splitArea: { show: false },
        axisLabel: { color: p.muted, fontSize: 10, rotate: 35, fontFamily: p.fontMono },
      },
      yAxis: {
        type: "category",
        data: assets,
        splitArea: { show: false },
        axisLabel: { color: p.muted, fontSize: 10, fontFamily: p.fontMono },
      },
      visualMap: {
        ...visualCfg,
        calculable: false,
        show: false,
      },
      series: [
        {
          id: "stat-arb-matrix-heatmap",
          type: "heatmap",
          data: cells,
          label: {
            show: assets.length <= 14,
            fontSize: 9,
            fontFamily: p.fontMono,
            fontWeight: 600,
            color: "#FFFFFF",
            formatter: (params: unknown) => {
              const pr = params as { value?: [number, number, number] };
              const v = pr.value?.[2] ?? 0;
              return v.toFixed(2);
            },
          },
          itemStyle: {
            borderColor: p.panelBg,
            borderWidth: 1,
          },
        },
      ],
    };
  }, [assets, cells, mode, p]);

  useEffect(() => {
    const chart = chartRef.current;
    if (!chart) return;
    if (lastSignatureRef.current === dataSignature) return;
    lastSignatureRef.current = dataSignature;
    chart.setOption(option, { notMerge: false, lazyUpdate: true });
  }, [option, dataSignature, chartRef]);

  return <div ref={ref} className="h-[460px] w-full" />;
});
