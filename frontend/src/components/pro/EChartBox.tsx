import { useEffect, useRef } from "react";

import * as echarts from "echarts";

import { usePreferencesStore } from "@/stores/preferences/preferences-provider";

interface EChartBoxProps {
  option: echarts.EChartsOption;
  height?: number | string;
  className?: string;
  notMerge?: boolean;
}

/**
 * Reusable institutional Apache ECharts v6 container with ResizeObserver and Dark/Light theme reactivity.
 */
export function EChartBox({ option, height = 280, className = "", notMerge = true }: EChartBoxProps) {
  const ref = useRef<HTMLDivElement>(null);
  const instRef = useRef<echarts.ECharts | null>(null);
  const resolvedThemeMode = usePreferencesStore((s) => s.resolvedThemeMode);
  const isDark = resolvedThemeMode !== "light";

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const chart = echarts.init(el, undefined, { renderer: "canvas" });
    instRef.current = chart;
    const ro = new ResizeObserver(() => {
      chart.resize();
    });
    ro.observe(el);
    return () => {
      ro.disconnect();
      chart.dispose();
      instRef.current = null;
    };
  }, []);

  useEffect(() => {
    const chart = instRef.current;
    if (!chart) return;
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

    chart.setOption(
      {
        backgroundColor: "transparent",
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
      notMerge,
    );
  }, [option, isDark, notMerge]);

  return <div ref={ref} style={{ height }} className={`w-full ${className}`} />;
}
