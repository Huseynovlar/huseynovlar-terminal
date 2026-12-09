/**
 * Huseynovlar Institutional Terminal UI v1.0 (rev 1.2) — Typed Design Tokens
 * Single source of truth for JS/TS consumers (charts, canvas, tests, layout engine).
 */

export const LIGHT_PALETTE = {
  workspace: "#E9EEF5",
  surface: "#FFFFFF",
  toolbar: "#F1F4F8",
  controlTrack: "#DDE5EF",
  border: "#C9D4E2",
  divider: "#E2E8F0",
  borderActive: "#A8B7CA",
  text: "#172033",
  textSecondary: "#53627A",
  primary: "#2563EB",
  primaryHover: "#1D4ED8",
  primaryPressed: "#1E40AF",
  textOnPrimary: "#FFFFFF",
  activeText: "#2563EB",
  profit: "#00875F",
  loss: "#DC264C",
  warning: "#A65D08",
  selected: "#E8F0FF",
  hover: "#F1F5F9",
  sidebarActive: "#DDE8FA",
  disabledBg: "#DCE4ED",
  disabledText: "#64748B",
  focusRing: "#2563EB",
  focusRingSoft: "#93C5FD",
  flashUp: "#E2F3EB",
  flashDown: "#FCE7EB",
  staleBg: "#FFF4E2",
  tradingBuyBg: "#007A55",
  tradingSellBg: "#C81E42",
  textOnTrading: "#FFFFFF",
  chartBackground: "#FFFFFF",
  chartGrid: "#E2E8F0",
} as const;

export const DARK_PALETTE = {
  workspace: "#10151D",
  surface: "#171E28",
  toolbar: "#202936",
  controlTrack: "#111821",
  border: "#303C4C",
  divider: "#26313F",
  borderActive: "#47586E",
  text: "#E2E8F0",
  textSecondary: "#9BAABC",
  primary: "#2563EB",
  primaryHover: "#1D4ED8",
  primaryPressed: "#1E40AF",
  textOnPrimary: "#FFFFFF",
  activeText: "#80ABFF",
  profit: "#35C49A",
  loss: "#F0677E",
  warning: "#E5B35B",
  selected: "#203759",
  hover: "#202D3D",
  sidebarActive: "#203759",
  disabledBg: "#1C2532",
  disabledText: "#64748B",
  focusRing: "#60A5FA",
  focusRingSoft: "rgba(96, 165, 250, 0.35)",
  flashUp: "rgba(53, 196, 154, 0.18)",
  flashDown: "rgba(240, 103, 126, 0.18)",
  staleBg: "rgba(229, 179, 91, 0.14)",
  tradingBuyBg: "#007A55",
  tradingSellBg: "#C81E42",
  textOnTrading: "#FFFFFF",
  chartBackground: "#171E28",
  chartGrid: "#26313F",
} as const;

export const GEOMETRY_TOKENS = {
  borderWidth: 1,
  radiusControl: 4,
  radiusPanel: 4,
  radiusMenu: 4,
  radiusModal: 6,
  radiusProfile: 6,
  radiusInternalDocked: 0,
  spacing: [4, 8, 12, 16, 24] as const,
  pagePadding: 12,
  panelPadding: 12,
  panelGap: 8,
  relatedControlGap: 6,
  tightlyRelatedGap: 4,
  dockedPanelGap: 0,
  panelHeaderHeight: 32,
  pageHeaderHeight: 44,
  pageToolbarHeight: 40,
  topbarHeight: 44,
  statusBarHeight: 26,
  sidebarWidth: 216,
  sidebarCollapsed: 48,
  sidebarRowHeight: 32,
  scrollbarWidth: 6,
  splitterLine: 1,
  splitterHitArea: 6,
  inspectorDefaultWidth: 360,
  inspectorMinWidth: 280,
  profileWidth: 320,
  menuRowHeight: 30,
  controlHeights: {
    lg: 40,
    md: 36,
    sm: 32,
    xs: 24,
  } as const,
  table: {
    standardRow: 30,
    compactRow: 24,
    standardHeader: 30,
    compactHeader: 28,
    domRow: 22,
    tickRow: 24,
  } as const,
  modalWidths: {
    sm: 360,
    md: 480,
    lg: 640,
    xl: 800,
  } as const,
} as const;

export const MOTION_DURATION_MS = {
  instant: 0,
  micro: 80,
  fast: 120,
  standard: 160,
  panel: 200,
  workspace: 240,
  priceFlash: 300,
} as const;

export const MOTION_EASING = {
  standard: "cubic-bezier(0.2, 0, 0, 1)",
  enter: "cubic-bezier(0, 0, 0.2, 1)",
  exit: "cubic-bezier(0.4, 0, 1, 1)",
  layout: "cubic-bezier(0.4, 0, 0.2, 1)",
} as const;

export const MOTION_GEOMETRY = {
  distanceXs: 4,
  distanceSm: 8,
  scaleEnter: 0.98,
} as const;

export type ControlSize = "lg" | "md" | "sm" | "xs";
export type ButtonVariant = "primary" | "secondary" | "ghost" | "destructive" | "trading-buy" | "trading-sell";
export type TableDensityMode = "standard" | "compact";
export type ViewMode = "single" | "split" | "multi";
export type LayoutKind = "fixed" | "analytics" | "multipane" | "dashboard";
export type RecordMode = "create" | "view" | "edit";
export type UiScalePercent = "90" | "100" | "110" | "125" | "150";
export type MotionMode = "standard" | "fast" | "reduced" | "off";

/**
 * Relative luminance & WCAG 2.1 contrast ratio helper for automated palette verification.
 */
export function hexToRgb(hex: string): [number, number, number] {
  const clean = hex.replace("#", "").trim();
  const full = clean.length === 3 ? clean.split("").map((c) => c + c).join("") : clean;
  const num = Number.parseInt(full, 16);
  return [(num >> 16) & 255, (num >> 8) & 255, num & 255];
}

export function relativeLuminance(hex: string): number {
  const [r, g, b] = hexToRgb(hex).map((v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function contrastRatio(fgHex: string, bgHex: string): number {
  const l1 = relativeLuminance(fgHex);
  const l2 = relativeLuminance(bgHex);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}
