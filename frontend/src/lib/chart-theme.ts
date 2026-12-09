/**
 * Unified Dark <-> Light chart theme adapter for KLineChart v10 and Apache ECharts v6.
 * Strictly aligned with TERMINAL_DESIGN_SYSTEM.md v1.2 (§2, §4, §19):
 * Light plot #FFFFFF, Dark plot #171E28, Inter UI typography + tabular-nums, divider grid.
 */
import { DARK_PALETTE, LIGHT_PALETTE } from "../design-system/tokens/index.ts";

export type TerminalThemeMode = "dark" | "light";

export interface ChartPalette {
  mode: TerminalThemeMode;
  bgPanel: string;
  bgElevated: string;
  gridLine: string;
  axisLine: string;
  axisText: string;
  textPrimary: string;
  textSecondary: string;
  textMuted: string;
  borderSubtle: string;
  borderStrong: string;
  bull: string;
  bullBg: string;
  bear: string;
  bearBg: string;
  amber: string;
  blue: string;
  crosshairLine: string;
  crosshairBadgeBg: string;
  crosshairBadgeText: string;
  fontSans: string;
  fontMono: string;
}

const FONT_UI = '"Inter", ui-sans-serif, system-ui, -apple-system, sans-serif';
const FONT_CODE = '"IBM Plex Mono", ui-monospace, SFMono-Regular, Menlo, monospace';

export function getResolvedThemeMode(): TerminalThemeMode {
  if (typeof document === "undefined") return "dark";
  const attr = document.documentElement.getAttribute("data-theme");
  if (attr === "light" || attr === "dark") return attr;
  return document.documentElement.classList.contains("dark") ? "dark" : "light";
}

export function getChartPalette(mode: TerminalThemeMode = getResolvedThemeMode()): ChartPalette {
  if (mode === "light") {
    return {
      mode: "light",
      bgPanel: LIGHT_PALETTE.chartBackground,
      bgElevated: LIGHT_PALETTE.toolbar,
      gridLine: LIGHT_PALETTE.chartGrid,
      axisLine: LIGHT_PALETTE.border,
      axisText: LIGHT_PALETTE.textSecondary,
      textPrimary: LIGHT_PALETTE.text,
      textSecondary: LIGHT_PALETTE.textSecondary,
      textMuted: LIGHT_PALETTE.textSecondary,
      borderSubtle: LIGHT_PALETTE.divider,
      borderStrong: LIGHT_PALETTE.borderActive,
      bull: LIGHT_PALETTE.profit,
      bullBg: LIGHT_PALETTE.flashUp,
      bear: LIGHT_PALETTE.loss,
      bearBg: LIGHT_PALETTE.flashDown,
      amber: LIGHT_PALETTE.warning,
      blue: LIGHT_PALETTE.primary,
      crosshairLine: LIGHT_PALETTE.borderActive,
      crosshairBadgeBg: LIGHT_PALETTE.text,
      crosshairBadgeText: "#FFFFFF",
      fontSans: FONT_UI,
      fontMono: FONT_CODE,
    };
  }

  return {
    mode: "dark",
    bgPanel: DARK_PALETTE.chartBackground,
    bgElevated: DARK_PALETTE.toolbar,
    gridLine: DARK_PALETTE.chartGrid,
    axisLine: DARK_PALETTE.border,
    axisText: DARK_PALETTE.textSecondary,
    textPrimary: DARK_PALETTE.text,
    textSecondary: DARK_PALETTE.textSecondary,
    textMuted: DARK_PALETTE.textSecondary,
    borderSubtle: DARK_PALETTE.divider,
    borderStrong: DARK_PALETTE.borderActive,
    bull: DARK_PALETTE.profit,
    bullBg: DARK_PALETTE.flashUp,
    bear: DARK_PALETTE.loss,
    bearBg: DARK_PALETTE.flashDown,
    amber: DARK_PALETTE.warning,
    blue: DARK_PALETTE.primary,
    crosshairLine: DARK_PALETTE.borderActive,
    crosshairBadgeBg: DARK_PALETTE.toolbar,
    crosshairBadgeText: DARK_PALETTE.text,
    fontSans: FONT_UI,
    fontMono: FONT_CODE,
  };
}

/**
 * KLineChart v10 `chart.setStyles(...)` preset synchronized with Dark <-> Light theme.
 */
export function getKLineChartThemeStyles(mode: TerminalThemeMode = getResolvedThemeMode()) {
  const p = getChartPalette(mode);
  return {
    grid: {
      show: true,
      horizontal: { show: true, size: 1, color: p.gridLine, style: "solid" as const },
      vertical: { show: true, size: 1, color: p.gridLine, style: "solid" as const },
    },
    candle: {
      bar: {
        upColor: p.bull,
        downColor: p.bear,
        noChangeColor: p.textMuted,
        upBorderColor: p.bull,
        downBorderColor: p.bear,
        noChangeBorderColor: p.textMuted,
        upWickColor: p.bull,
        downWickColor: p.bear,
        noChangeWickColor: p.textMuted,
      },
      priceMark: {
        last: {
          upColor: p.bull,
          downColor: p.bear,
          noChangeColor: p.textMuted,
          text: { color: "#FFFFFF", family: p.fontSans },
        },
      },
    },
    xAxis: {
      axisLine: { color: p.axisLine },
      tickLine: { color: p.axisLine },
      tickText: { color: p.axisText, family: p.fontSans, size: 11 },
    },
    yAxis: {
      axisLine: { color: p.axisLine },
      tickLine: { color: p.axisLine },
      tickText: { color: p.axisText, family: p.fontSans, size: 11 },
    },
    separator: { color: p.borderSubtle },
    crosshair: {
      horizontal: {
        line: { color: p.crosshairLine, style: "dashed" as const },
        text: { color: p.crosshairBadgeText, backgroundColor: p.crosshairBadgeBg, family: p.fontSans },
      },
      vertical: {
        line: { color: p.crosshairLine, style: "dashed" as const },
        text: { color: p.crosshairBadgeText, backgroundColor: p.crosshairBadgeBg, family: p.fontSans },
      },
    },
  };
}

/**
 * Shared Apache ECharts v6 base theme options (transparent canvas, opaque tooltip, Inter 11px axes).
 */
export function getEChartsBaseTheme(mode: TerminalThemeMode = getResolvedThemeMode()) {
  const p = getChartPalette(mode);
  return {
    backgroundColor: "transparent",
    textStyle: {
      color: p.textPrimary,
      fontFamily: p.fontSans,
    },
    tooltip: {
      backgroundColor: p.bgPanel,
      borderColor: p.borderStrong,
      borderWidth: 1,
      textStyle: {
        color: p.textPrimary,
        fontFamily: p.fontSans,
        fontSize: 12,
      },
      extraCssText: "border-radius: 4px; box-shadow: var(--shadow-overlay);",
    },
    axisLine: { lineStyle: { color: p.axisLine } },
    splitLine: { lineStyle: { color: p.gridLine } },
    axisLabel: { color: p.axisText, fontFamily: p.fontSans, fontSize: 11 },
  };
}
