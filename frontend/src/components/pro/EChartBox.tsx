import { useEffect, useRef } from "react";

import * as echarts from "@/lib/echarts";
import { isReducedMotionEnabled } from "@/lib/motion";

import { usePreferencesStore } from "@/stores/preferences/preferences-provider";

interface EChartBoxProps {
  option: echarts.EChartsOption;
  height?: number | string;
  className?: string;
  notMerge?: boolean;
}

/**
 * Reusable institutional Apache ECharts v6 container:
 * - Initializes chart instance once on mount; disposes & cleans up ResizeObserver on unmount.
 * - Uses partial `setOption` merges by default (never disposes/re-inits on live updates).
 * - Pauses visual updates/resizes while tab is hidden and resyncs immediately on visibility restore.
 */
export function EChartBox({ option, height = 280, className = "", notMerge = false }: EChartBoxProps) {
  const ref = useRef<HTMLDivElement>(null);
  const instRef = useRef<echarts.ECharts | null>(null);
  const prevThemeRef = useRef<boolean | null>(null);
  const pendingApplyRef = useRef<(() => void) | null>(null);
  const resolvedThemeMode = usePreferencesStore((s) => s.resolvedThemeMode);
  const isDark = resolvedThemeMode !== "light";

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const chart = echarts.init(el, undefined, { renderer: "canvas" });
    instRef.current = chart;

    let resizeRaf: number | null = null;
    const ro = new ResizeObserver(() => {
      if (typeof document !== "undefined" && document.hidden) return;
      if (resizeRaf !== null) return;
      resizeRaf = window.requestAnimationFrame(() => {
        resizeRaf = null;
        if (!chart.isDisposed()) chart.resize();
      });
    });
    ro.observe(el);

    const onVisibilityChange = () => {
      if (document.hidden || chart.isDisposed()) return;
      const pending = pendingApplyRef.current;
      if (pending) {
        pendingApplyRef.current = null;
        pending();
      }
      chart.resize();
    };
    document.addEventListener("visibilitychange", onVisibilityChange);

    return () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
      if (resizeRaf !== null) window.cancelAnimationFrame(resizeRaf);
      ro.disconnect();
      pendingApplyRef.current = null;
      chart.dispose();
      instRef.current = null;
    };
  }, []);

  useEffect(() => {
    const apply = () => {
      const chart = instRef.current;
      if (!chart || chart.isDisposed()) return;
      const themeChanged = prevThemeRef.current !== null && prevThemeRef.current !== isDark;
      prevThemeRef.current = isDark;

      const textColor = isDark ? "#94A3B8" : "#475569";
      const splitLine = isDark ? "#1E2634" : "#E2E8F0";
      const baseTooltip = {
        backgroundColor: isDark ? "#11161F" : "#FFFFFF",
        borderColor: isDark ? "#2A3446" : "#CBD5E1",
        borderWidth: 1,
        textStyle: {
          color: isDark ? "#F1F5F9" : "#0F172A",
          fontFamily: "IBM Plex Mono, monospace",
          fontSize: 11,
        },
      };
      const mergedTooltip =
        option.tooltip && !Array.isArray(option.tooltip)
          ? {
              ...baseTooltip,
              ...option.tooltip,
              textStyle: {
                ...baseTooltip.textStyle,
                ...(option.tooltip.textStyle ?? {}),
              },
            }
          : option.tooltip ?? baseTooltip;

      const reduced = isReducedMotionEnabled();
      chart.setOption(
        {
          backgroundColor: "transparent",
          animation: !reduced,
          animationDuration: reduced ? 0 : 320,
          animationEasing: "cubicOut",
          animationDurationUpdate: reduced ? 0 : 220,
          animationEasingUpdate: "cubicOut",
          textStyle: {
            fontFamily: "IBM Plex Mono, IBM Plex Sans, monospace",
            color: textColor,
            fontSize: 11,
          },
          grid: {
            left: 48,
            right: 20,
            top: 28,
            bottom: 32,
            containLabel: true,
          },
          ...option,
          ...(reduced
            ? {
                animation: false,
                animationDuration: 0,
                animationDurationUpdate: 0,
              }
            : {}),
          tooltip: mergedTooltip,
          ...(option.xAxis && !Array.isArray(option.xAxis)
            ? {
                xAxis: {
                  axisLine: { lineStyle: { color: splitLine } },
                  axisLabel: { color: textColor, fontSize: 10 },
                  ...option.xAxis,
                },
              }
            : {}),
          ...(option.yAxis && !Array.isArray(option.yAxis)
            ? {
                yAxis: {
                  splitLine: { lineStyle: { color: splitLine } },
                  axisLabel: { color: textColor, fontSize: 10 },
                  ...option.yAxis,
                },
              }
            : {}),
        },
        { notMerge: notMerge || themeChanged, lazyUpdate: true },
      );
    };

    if (typeof document !== "undefined" && document.hidden) {
      pendingApplyRef.current = apply;
      return;
    }
    pendingApplyRef.current = null;
    apply();
  }, [option, isDark, notMerge]);

  return <div ref={ref} style={{ height }} className={`w-full ${className}`} />;
}
