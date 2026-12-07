/**
 * Unified Dark <-> Light chart theme specification for KLineChart v10 and Apache ECharts v6.
 * Follows theme_light.md and anti_ai_pro_ui_guidelines.md (IBM Plex Mono, 100% opaque tooltips, transparent ECharts canvas).
 */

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
      bgPanel: "#FFFFFF",
      bgElevated: "#F1F5F9",
      gridLine: "#E2E8F0",
      axisLine: "#CBD5E1",
      axisText: "#475569",
      textPrimary: "#0F172A",
      textSecondary: "#334155",
      textMuted: "#64748B",
      borderSubtle: "#CBD5E1",
      borderStrong: "#94A3B8",
      bull: "#059669",
      bullBg: "rgba(5, 150, 105, 0.12)",
      bear: "#E11D48",
      bearBg: "rgba(225, 29, 72, 0.12)",
      amber: "#D97706",
      blue: "#2563EB",
      crosshairLine: "#64748B",
      crosshairBadgeBg: "#0F172A",
      crosshairBadgeText: "#FFFFFF",
      fontSans: '"IBM Plex Sans", ui-sans-serif, system-ui, sans-serif',
      fontMono: '"IBM Plex Mono", ui-monospace, SFMono-Regular, Menlo, monospace',
    };
  }

  return {
    mode: "dark",
    bgPanel: "#11161F",
    bgElevated: "#171E2B",
    gridLine: "#1E2634",
    axisLine: "#2C3649",
    axisText: "#A8B4C7",
    textPrimary: "#F1F5F9",
    textSecondary: "#A8B4C7",
    textMuted: "#8995A8",
    borderSubtle: "#1E2634",
    borderStrong: "#2C3649",
    bull: "#10B981",
    bullBg: "rgba(16, 185, 129, 0.15)",
    bear: "#F43F5E",
    bearBg: "rgba(244, 63, 94, 0.15)",
    amber: "#F59E0B",
    blue: "#2563EB",
    crosshairLine: "#64748B",
    crosshairBadgeBg: "#171E2B",
    crosshairBadgeText: "#F1F5F9",
    fontSans: '"IBM Plex Sans", ui-sans-serif, system-ui, sans-serif',
    fontMono: '"IBM Plex Mono", ui-monospace, SFMono-Regular, Menlo, monospace',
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
          text: { color: "#FFFFFF", family: p.fontMono },
        },
      },
    },
    xAxis: {
      axisLine: { color: p.axisLine },
      tickLine: { color: p.axisLine },
      tickText: { color: p.axisText, family: p.fontMono, size: 11 },
    },
    yAxis: {
      axisLine: { color: p.axisLine },
      tickLine: { color: p.axisLine },
      tickText: { color: p.axisText, family: p.fontMono, size: 11 },
    },
    separator: { color: p.borderSubtle },
    crosshair: {
      horizontal: {
        line: { color: p.crosshairLine, style: "dashed" as const },
        text: { color: p.crosshairBadgeText, backgroundColor: p.crosshairBadgeBg, family: p.fontMono },
      },
      vertical: {
        line: { color: p.crosshairLine, style: "dashed" as const },
        text: { color: p.crosshairBadgeText, backgroundColor: p.crosshairBadgeBg, family: p.fontMono },
      },
    },
  };
}

/**
 * Shared Apache ECharts v6 base theme options (transparent background to prevent dark/light flash,
 * 100% opaque tooltip, IBM Plex Mono axis labels).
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
        fontFamily: p.fontMono,
        fontSize: 11,
      },
      extraCssText: "border-radius: 4px; box-shadow: none;",
    },
    axisLine: { lineStyle: { color: p.axisLine } },
    splitLine: { lineStyle: { color: p.gridLine } },
    axisLabel: { color: p.axisText, fontFamily: p.fontMono, fontSize: 11 },
  };
}
