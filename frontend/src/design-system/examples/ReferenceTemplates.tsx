import * as React from "react";

import {
  AnalyticsLayout,
  DashboardLayout,
  DataSourceStatus,
  EmptyState,
  FixedLayout,
  FormField,
  formatFinancialCurrency,
  getChartPalette,
  getEChartsBaseTheme,
  MetricGrid,
  MetricStrip,
  MultiPaneLayout,
  PageHeader,
  PageTabs,
  Panel,
  PanelHeader,
  PnLDisplay,
  PriceDisplay,
  RecordEditor,
  RecordInspector,
  RecordModal,
  resolveLiveFreshnessState,
  ScrollArea,
  SegmentedControl,
  Splitter,
  StaleState,
  StatusBar,
  StatusIndicator,
  TerminalButton,
  TerminalInput,
  TerminalSearchInput,
  TerminalSwitch,
  useWorkspaceLayout,
  WorkspaceToolbar,
} from "@/design-system";

/**
 * Huseynovlar Institutional Terminal UI v1.0 (rev 1.4) — Verified Reference Templates
 *
 * Non-routed, TypeScript-compiled reference implementations for the 8 canonical screen archetypes:
 *   1. FixedReferenceTemplate       — FixedLayout + MetricStrip + table scroll owner + white 36px pagination + RecordInspector
 *   2. AnalyticsReferenceTemplate   — AnalyticsLayout + white 40px PageTabs (blue active) + MetricGrid + analytical panels
 *   3. MultiPaneReferenceTemplate   — MultiPaneLayout + WorkspaceToolbar (DropSelect + Multi View) + Splitter + Focus Mode
 *   4. DashboardReferenceTemplate   — DashboardLayout + 12-widget 6-row default grid (standalone KPI cards allowed here only)
 *   5. CrudReferenceTemplate        — RecordModal + RecordInspector + RecordEditor + validation/unsaved guard
 *   6. ChartReferenceTemplate       — Unified chart theme adapter + honest LIVE/STALE/SNAPSHOT freshness
 *   7. SettingsReferenceTemplate    — Immediate appearance controls + explicit-save account/system form
 *   8. MonitoringReferenceTemplate  — Live telemetry + DataSourceStatus + StaleState + functional StatusBar
 *
 * All templates inherit Light/Dark/System themes, RU/EN typography, 40/36/32/24px controls,
 * white PageTabs with solid blue active tab, white pagination footer, and Motion System tokens automatically.
 */

/* ============================================================================
 * 1. Fixed Layout Reference (e.g. Accounts, Robots, Journal, Containers)
 * ========================================================================== */
export function FixedReferenceTemplate() {
  const [tab, setTab] = React.useState("active");
  const [search, setSearch] = React.useState("");
  const [selectedId, setSelectedId] = React.useState<string | null>(null);

  return (
    <FixedLayout
      header={
        <PageHeader
          title="Торговые роботы"
          actions={
            <TerminalButton size="sm" variant="primary" onClick={() => setSelectedId("ea-01")}>
              Открыть инспектор
            </TerminalButton>
          }
          toolbar={
            <PageTabs
              value={tab}
              onChange={setTab}
              items={[
                { id: "active", label: "Активные" },
                { id: "archive", label: "Архив" },
              ]}
            />
          }
        />
      }
      kpi={
        <MetricStrip
          items={[
            { id: "active", label: "Активные", value: "6" },
            { id: "balance", label: "Balance", value: formatFinancialCurrency(142_500, { currency: "USD" }) },
            { id: "pnl", label: "Floating P&L", value: "+$1,240.50", tone: "profit" },
          ]}
        />
      }
      toolbar={
        <div className="flex h-[var(--page-toolbar-height)] items-center justify-between gap-2 rounded-[var(--radius-panel)] border border-[var(--border-default)] bg-[var(--bg-toolbar)] px-2.5">
          <TerminalSearchInput size="sm" value={search} onChange={setSearch} placeholder="Поиск по имени или символу…" className="w-64" />
          <DataSourceStatus meta={{ state: "LIVE", source: "MT5 Bridge", updatedAt: Date.now() }} />
        </div>
      }
      inspector={
        <RecordInspector open={selectedId !== null} onClose={() => setSelectedId(null)} title={`Робот ${selectedId ?? ""}`}>
          <div className="space-y-3 text-[12px]">
            <StatusIndicator tone="live" label="MT5 Bridge активен" />
            <PnLDisplay value={1240.5} currency="USD" />
          </div>
        </RecordInspector>
      }
    >
      <Panel className="max-h-full min-h-0 flex-initial">
        <PanelHeader title="Реестр советников" meta="30px / 24px" />
        <ScrollArea axis="y" className="min-h-0 flex-initial">
          <EmptyState title="Список роботов" description="Таблица адаптируется к количеству строк; при переполнении прокручиваются только строки." />
        </ScrollArea>
      </Panel>
    </FixedLayout>
  );
}

/* ============================================================================
 * 2. Analytics Layout Reference (e.g. Risk Lab, Dividends, Seasonality)
 * ========================================================================== */
export function AnalyticsReferenceTemplate() {
  const [tab, setTab] = React.useState("overview");
  const [period, setPeriod] = React.useState("30d");

  return (
    <AnalyticsLayout
      header={
        <PageHeader
          title="Аналитика портфеля"
          toolbar={
            <PageTabs
              value={tab}
              onChange={setTab}
              items={[
                { id: "overview", label: "Обзор" },
                { id: "risk", label: "Риск" },
                { id: "execution", label: "Исполнение" },
              ]}
            />
          }
        />
      }
      filters={
        <div className="flex items-center justify-between gap-2">
          <SegmentedControl
            size="sm"
            value={period}
            onChange={setPeriod}
            items={[
              { id: "7d", label: "7D" },
              { id: "30d", label: "30D" },
              { id: "90d", label: "90D" },
              { id: "ytd", label: "YTD" },
            ]}
          />
          <DataSourceStatus meta={{ state: "DERIVED", source: "PostgreSQL Ledger", updatedAt: Date.now() }} />
        </div>
      }
    >
      <MetricGrid
        columns={4}
        items={[
          { id: "sharpe", label: "Sharpe (Ann.)", value: "2.14", tone: "profit" },
          { id: "dd", label: "Max Drawdown", value: "-4.82%", tone: "loss" },
          { id: "winrate", label: "Win Rate", value: "61.4%" },
          { id: "pf", label: "Profit Factor", value: "1.92", tone: "profit" },
        ]}
      />
      <Panel>
        <PanelHeader title="Кривая доходности (Equity Curve)" meta={period.toUpperCase()} />
        <div className="p-3 text-[12px] text-[var(--text-secondary)]">
          Контейнер аналитического графика внутри единого вертикального scroll owner.
        </div>
      </Panel>
    </AnalyticsLayout>
  );
}

/* ============================================================================
 * 3. MultiPane Layout Reference (e.g. Asset Terminal, Multi-Chart)
 * ========================================================================== */
export function MultiPaneReferenceTemplate() {
  const workspace = useWorkspaceLayout(
    { userId: "ref", pageKey: "reference-multipane", windowId: "main" },
    [
      { id: "watchlist", label: "Watchlist", visible: true, size: 220, defaultSize: 220, minSize: 180, maxSize: 360 },
      { id: "chart", label: "Chart", visible: true, size: 640, defaultSize: 640, minSize: 320 },
      { id: "dom", label: "DOM / Tape", visible: true, size: 260, defaultSize: 260, minSize: 200, maxSize: 420 },
    ],
    "multi",
  );

  const focused = workspace.state.focusedPanelId;
  const watchlist = workspace.state.panels.find((p) => p.id === "watchlist");
  const dom = workspace.state.panels.find((p) => p.id === "dom");

  return (
    <MultiPaneLayout
      docked
      toolbar={
        {/* Generic template. Asset Terminal (Stage 5.2) does NOT use WorkspaceToolbar: see AssetWorkspaceBar + `⋮` layout menu. */}
        <WorkspaceToolbar
          mode={workspace.state.mode}
          onModeChange={workspace.setMode}
          panels={workspace.state.panels}
          onTogglePanel={workspace.togglePanel}
          focusedPanelId={focused}
          onExitFocus={() => workspace.focusPanel(null)}
          presets={workspace.state.presets}
          activePresetId={workspace.state.activePresetId}
          onSelectPreset={workspace.selectPreset}
          onSavePreset={workspace.savePreset}
          onResetLayout={workspace.resetLayout}
        />
      }
    >
      {watchlist?.visible && (!focused || focused === "watchlist") ? (
        <>
          <Panel docked style={{ width: focused === "watchlist" ? "100%" : watchlist.size }} className="shrink-0">
            <PanelHeader
              title="Watchlist"
              focused={focused === "watchlist"}
              onToggleFocus={() => workspace.focusPanel("watchlist")}
            />
            <ScrollArea axis="y" className="flex-1 p-2 text-[12px]">XAUUSD · USTEC · EURUSD</ScrollArea>
          </Panel>
          {!focused ? (
            <Splitter
              orientation="vertical"
              value={watchlist.size}
              min={watchlist.minSize}
              max={watchlist.maxSize ?? 360}
              defaultSize={watchlist.defaultSize}
              onResize={(nextSize) => workspace.commitPanelSize("watchlist", nextSize)}
              onReset={() => workspace.resetPanelSize("watchlist")}
            />
          ) : null}
        </>
      ) : null}

      {/* Main Chart Pane stays mounted (hidden via CSS only during non-first panel Focus) */}
      <Panel docked className={focused && focused !== "chart" ? "hidden" : "min-w-0 flex-1"}>
        <PanelHeader
          title="XAUUSD · M5"
          focused={focused === "chart"}
          onToggleFocus={() => workspace.focusPanel("chart")}
        />
        <div className="flex flex-1 items-center justify-center text-[12px] text-[var(--text-secondary)]">
          График остаётся смонтированным при переключении Focus/Split/Multi
        </div>
      </Panel>

      {dom?.visible && (!focused || focused === "dom") ? (
        <>
          {!focused ? (
            <Splitter
              orientation="vertical"
              reverse
              value={dom.size}
              min={dom.minSize}
              max={dom.maxSize ?? 420}
              defaultSize={dom.defaultSize}
              onResize={(nextSize) => workspace.commitPanelSize("dom", nextSize)}
              onReset={() => workspace.resetPanelSize("dom")}
            />
          ) : null}
          <Panel docked style={{ width: focused === "dom" ? "100%" : dom.size }} className="shrink-0">
            <PanelHeader
              title="DOM / Tick Tape"
              focused={focused === "dom"}
              onToggleFocus={() => workspace.focusPanel("dom")}
            />
            <ScrollArea axis="y" className="flex-1 p-2 text-[12px]">22px DOM / 24px Tick rows</ScrollArea>
          </Panel>
        </>
      ) : null}
    </MultiPaneLayout>
  );
}

/* ============================================================================
 * 4. Dashboard Layout Reference (standalone KPI widgets allowed ONLY here)
 * ========================================================================== */
export function DashboardReferenceTemplate() {
  return (
    <DashboardLayout header={<PageHeader title="Главная панель" />}>
      <div className="grid grid-cols-1 gap-[var(--panel-gap)] md:grid-cols-2 xl:grid-cols-4">
        <Panel>
          <PanelHeader title="Balance" meta="USD" />
          <div className="p-3 financial-number text-[var(--font-kpi)] font-semibold">
            {formatFinancialCurrency(250_000, { currency: "USD" })}
          </div>
        </Panel>
        <Panel>
          <PanelHeader title="Today P&L (UTC)" />
          <div className="p-3">
            <PnLDisplay value={845.2} currency="USD" className="text-[var(--font-kpi)] font-semibold" />
          </div>
        </Panel>
      </div>
    </DashboardLayout>
  );
}

/* ============================================================================
 * 5. CRUD Pattern Reference (Modal + Inspector + Full Editor)
 * ========================================================================== */
export function CrudReferenceTemplate() {
  const [modalOpen, setModalOpen] = React.useState(false);
  const [name, setName] = React.useState("");
  const [error, setError] = React.useState<string | null>(null);
  const isDirty = name.trim().length > 0;

  return (
    <FixedLayout
      header={
        <PageHeader
          title="Управление счетами"
          actions={
            <TerminalButton size="sm" variant="primary" onClick={() => setModalOpen(true)}>
              Добавить счёт
            </TerminalButton>
          }
        />
      }
    >
      <RecordEditor
        title="Редактор конфигурации счёта"
        isDirty={isDirty}
        onCancel={() => setName("")}
        onSave={() => {
          if (!name.trim()) setError("Укажите название счёта");
        }}
      >
        <FormField label="Название счёта" htmlFor="ref-account-name" error={error ?? undefined}>
          <TerminalInput
            id="ref-account-name"
            size="md"
            value={name}
            invalid={Boolean(error)}
            onChange={(e) => {
              setName(e.target.value);
              setError(null);
            }}
          />
        </FormField>
      </RecordEditor>

      <RecordModal
        open={modalOpen}
        onClose={() => setModalOpen(false)}
        title="Новый торговый счёт"
        width="md"
        isDirty={isDirty}
        onSubmit={() => setModalOpen(false)}
      >
        <FormField label="Логин MT5" htmlFor="ref-mt5-login">
          <TerminalInput id="ref-mt5-login" size="md" placeholder="253752700" />
        </FormField>
      </RecordModal>
    </FixedLayout>
  );
}

/* ============================================================================
 * 6. Chart + Honest Freshness Reference
 * ========================================================================== */
export function ChartReferenceTemplate({
  wsConnected,
  lastTickAt,
  price,
}: {
  wsConnected: boolean;
  lastTickAt: number | null;
  price: number | null;
}) {
  const freshness = resolveLiveFreshnessState({
    connected: wsConnected,
    hasValue: price !== null,
    lastUpdatedAt: lastTickAt,
  });
  const palette = getChartPalette("dark");
  const echartsTheme = getEChartsBaseTheme("dark");

  return (
    <Panel data-chart-bg={palette.bgPanel} data-echarts-font={String(echartsTheme.textStyle.fontFamily)}>
      <PanelHeader
        title="XAUUSD"
        meta={<PriceDisplay value={price} precision={2} />}
        actions={<DataSourceStatus meta={{ state: freshness, source: "MT5 Bridge", updatedAt: lastTickAt }} />}
      />
      <div className="p-3 text-[12px] text-[var(--text-secondary)]">
        Единый адаптер темы графиков (`getChartPalette` / `getEChartsBaseTheme` / `getKLineChartThemeStyles`).
      </div>
    </Panel>
  );
}

/* ============================================================================
 * 7. Settings Reference (Immediate Appearance + Explicit Save)
 * ========================================================================== */
export function SettingsReferenceTemplate() {
  const [quoteFlash, setQuoteFlash] = React.useState(true);
  const [timezone, setTimezone] = React.useState("UTC");

  return (
    <AnalyticsLayout header={<PageHeader title="Настройки" />}>
      <Panel>
        <PanelHeader title="Внешний вид" meta="Применяется мгновенно" />
        <div className="flex items-center justify-between p-3">
          <span className="text-[12px] text-[var(--text-primary)]">Подсветка изменения котировок (300ms)</span>
          <TerminalSwitch checked={quoteFlash} onChange={setQuoteFlash} aria-label="Подсветка котировок" />
        </div>
      </Panel>
      <Panel>
        <PanelHeader title="Часовой пояс" meta="Явное сохранение" />
        <div className="flex items-end gap-2 p-3">
          <FormField label="Часовой пояс терминала" htmlFor="ref-tz" className="flex-1">
            <TerminalInput id="ref-tz" size="md" value={timezone} onChange={(e) => setTimezone(e.target.value)} />
          </FormField>
          <TerminalButton size="md" variant="primary">
            Сохранить
          </TerminalButton>
        </div>
      </Panel>
    </AnalyticsLayout>
  );
}

/* ============================================================================
 * 8. Monitoring Reference (Telemetry + StaleState + Functional StatusBar)
 * ========================================================================== */
export function MonitoringReferenceTemplate({ stale }: { stale?: boolean }) {
  return (
    <FixedLayout
      header={<PageHeader title="Инфраструктура MT5" />}
      kpi={
        <MetricGrid
          columns={3}
          items={[
            { id: "bridges", label: "MT5 Мосты", value: "2 / 2", tone: "profit" },
            { id: "rtt", label: "WSS RTT", value: "14 ms" },
            { id: "containers", label: "Контейнеры", value: "Running" },
          ]}
        />
      }
    >
      <Panel className="min-h-0 flex-1">
        <PanelHeader
          title="Телеметрия узлов"
          actions={<DataSourceStatus meta={{ state: stale ? "STALE" : "LIVE", source: "Docker Proxy" }} />}
        />
        <ScrollArea axis="y" className="flex-1 p-3">
          {stale ? (
            <StaleState updatedAt={Date.now() - 90_000} onRefresh={() => {}} />
          ) : (
            <StatusIndicator tone="live" label="Все потоки актуальны" />
          )}
        </ScrollArea>
        <StatusBar
          left={<StatusIndicator tone={stale ? "warning" : "live"} label={stale ? "STALE" : "LIVE · 14 ms"} />}
          right={<span className="financial-number">UTC</span>}
        />
      </Panel>
    </FixedLayout>
  );
}
