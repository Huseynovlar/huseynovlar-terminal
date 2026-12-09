/**
 * Huseynovlar Institutional Terminal UI v1.0 (rev 1.3) — Canonical Design System Entry Point
 *
 * Architecture:
 *   Design Tokens -> UI Primitives -> Financial Components -> Layout Engine -> CRUD Patterns
 *
 * Re-exports both new normative primitives and existing shared `@/components/core` modules
 * so feature pages have a single documented import surface without duplicate component libraries.
 */

// 1. Tokens & Contrast Utilities
export {
  type ButtonVariant,
  contrastRatio,
  type ControlSize,
  DARK_PALETTE,
  GEOMETRY_TOKENS,
  hexToRgb,
  type LayoutKind,
  LIGHT_PALETTE,
  MOTION_DURATION_MS,
  MOTION_EASING,
  MOTION_GEOMETRY,
  type MotionMode,
  type RecordMode,
  relativeLuminance,
  type TableDensityMode,
  type UiScalePercent,
  type ViewMode,
} from "./tokens";

// 2. Motion Foundation (MD §31.1-31.4)
export {
  applyMotionModeToDom,
  applyReducedMotionToDom,
  getCurrentEffectiveMotionMode,
  getEChartsAnimationOption,
  getMotionDurationMs,
  isMotionMode,
  isQuoteFlashEnabled,
  isReducedMotionEnabled,
  type MotionDurationToken,
  observeResizeRaf,
  prefersSystemReducedMotion,
  resolveEffectiveMotionMode,
  useAnimatedPresence,
  useEffectiveMotionMode,
} from "@/lib/motion";

// 3. UI Primitives (MD §5, §6, §10, §15, §16)
export {
  IconButton,
  type IconButtonProps,
  TerminalButton,
  type TerminalButtonProps,
} from "./primitives/TerminalButton";
export {
  type FieldControlSize,
  FormField,
  type FormFieldProps,
  TerminalCheckbox,
  type TerminalCheckboxProps,
  TerminalInput,
  type TerminalInputProps,
  TerminalNumberInput,
  type TerminalNumberInputProps,
  TerminalSearchInput,
  type TerminalSearchInputProps,
  TerminalSwitch,
  type TerminalSwitchProps,
} from "./primitives/FormControls";
export {
  PageTabs,
  type PageTabsProps,
  SegmentedControl,
  type SegmentedControlProps,
  type TabOption,
} from "./primitives/PageTabs";
export {
  Panel,
  PanelFooter,
  type PanelFooterProps,
  PanelHeader,
  type PanelHeaderProps,
  type PanelProps,
  ScrollArea,
  type ScrollAreaProps,
} from "./primitives/Panel";
export {
  type DataFreshnessState,
  type DataSourceMetadata,
  DataSourceStatus,
  type DataSourceStatusProps,
  DEFAULT_LIVE_FRESHNESS_MS,
  EmptyState,
  type EmptyStateProps,
  ErrorState,
  type ErrorStateProps,
  isLiveDataFresh,
  type LiveFreshnessInput,
  LoadingState,
  type LoadingStateProps,
  resolveLiveFreshnessState,
  type SemanticStatusTone,
  StaleState,
  type StaleStateProps,
  StatusIndicator,
  type StatusIndicatorProps,
} from "./primitives/DataStates";

// 4. Financial Components & Semantic Formatters (MD §8, §18)
export {
  type FinancialCurrencyOptions,
  formatFinancialCurrency,
  formatLatency,
  formatLots,
  formatPercent,
  formatPrice,
  formatSignedPnL,
  formatTerminalDate,
  formatTerminalTime,
  formatVolume,
  type FormattedPnL,
  getFinancialCurrencyPrefix,
  MISSING_VALUE,
  type SupportedCurrency,
} from "./financial/formatters";
export {
  FinancialNumber,
  type FinancialNumberProps,
  PnLDisplay,
  type PnLDisplayProps,
  PriceDisplay,
  type PriceDisplayProps,
} from "./financial/FinancialNumber";
export {
  MetricGrid,
  type MetricGridProps,
  type MetricItem,
  MetricStrip,
  type MetricStripProps,
} from "./financial/Metrics";

// 5. Layout Engine & Workspace Manager (MD §10, §12, §24.3)
export {
  AnalyticsLayout,
  type AnalyticsLayoutProps,
  DashboardLayout,
  type DashboardLayoutProps,
  FixedLayout,
  type FixedLayoutProps,
  MultiPaneLayout,
  type MultiChartSlotLayout,
  type MultiPaneLayoutProps,
  StatusBar,
  type StatusBarProps,
  WorkspaceToolbar,
  type WorkspaceToolbarProps,
} from "./layout/LayoutTemplates";
export { Splitter, type SplitterProps } from "./layout/SplitPane";
export {
  buildWorkspaceStorageKey,
  createDefaultWorkspaceState,
  deleteWorkspacePreset,
  loadWorkspaceState,
  type PersistedWorkspaceState,
  resetWorkspacePanelSize,
  resetWorkspaceToDefault,
  resizeWorkspacePanel,
  saveNamedPreset,
  saveWorkspaceState,
  selectWorkspacePreset,
  setFocusedPanel,
  setWorkspaceMode,
  toggleWorkspacePanel,
  useWorkspaceLayout,
  WORKSPACE_SCHEMA_VERSION,
  type WorkspacePanelConfig,
  type WorkspacePreset,
  type WorkspaceScope,
  type WorkspaceSnapshot,
} from "./layout/workspace-store";

// 6. CRUD, Modal & Inspector Patterns (MD §13)
export {
  RecordEditor,
  type RecordEditorProps,
  RecordInspector,
  type RecordInspectorProps,
  RecordModal,
  type RecordModalProps,
  type RecordModalWidth,
  type UnsavedChangesGuardResult,
  useUnsavedChangesGuard,
} from "./patterns/CrudPatterns";

// 7. Chart Theme Adapters (MD §19)
export {
  type ChartPalette,
  getChartPalette,
  getEChartsBaseTheme,
  getKLineChartThemeStyles,
  getResolvedThemeMode,
  type TerminalThemeMode,
} from "@/lib/chart-theme";

// 8. Re-exported Existing Shared Core Components (normalized on centralized tokens)
export {
  AnalyticsSkeleton,
  AssetIcon,
  AssetTerminalSkeleton,
  type BulkAction,
  ChartSkeleton,
  ConfirmDialog,
  ContextMenu,
  type ContextMenuItem,
  DashboardSkeleton,
  DataTable,
  type DataTableColumn,
  type DataTablePreferences,
  type DataTableProps,
  type DataTableSortState,
  DropSelect,
  type DropSelectOption,
  FixedTableSkeleton,
  FormSkeleton,
  FreshnessBadge,
  InspectorSkeleton,
  KpiGridSkeleton,
  LastUpdatedMeta,
  LivePriceCell,
  MapSkeleton,
  MultiChartSkeleton,
  PageHeader,
  type PageHeaderProps,
  resolveRouteSkeletonKind,
  RouteSkeleton,
  type RouteSkeletonKind,
  type SavedTableView,
  SegmentedTabs,
  SplitViewInspector,
  type TableDensity,
  TableSkeleton,
  TerminalModal,
  TerminalSkeleton,
  TreemapSkeleton,
  useContextMenu,
  UserAvatar,
} from "@/components/core";
