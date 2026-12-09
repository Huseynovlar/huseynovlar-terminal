import * as React from "react";

import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { BookmarkPlus, Calendar, Grid2x2, LayoutGrid, Newspaper, ScatterChart, Table2 } from "lucide-react";

import { PageHeader, SplitViewInspector, TerminalModal, TerminalSkeleton } from "@/components/core";
import { getChartPalette, getResolvedThemeMode } from "@/lib/chart-theme";
import * as echarts from "@/lib/echarts";
import {
  createSelection,
  getSelectionBreadth,
  getSelectionMap,
  getSelectionMembers,
  listSelections,
  type SavedSelectionSummary,
  type SelectionBreadthResponse,
  type SelectionMapResponse,
  type SelectionMember,
  type SelectionSnapshot,
} from "@/lib/research-api";

type ExplorerView = "table" | "map" | "breadth" | "scatter";

const ASSET_CLASSES = [
  { id: "all", label: "Все классы" },
  { id: "equities", label: "Акции" },
  { id: "etf", label: "ETF" },
  { id: "metals", label: "Металлы" },
  { id: "commodities", label: "Сырьё" },
  { id: "forex", label: "Форекс" },
  { id: "crypto", label: "Крипто" },
];

export const Route = createFileRoute("/(main)/_terminal/research/markets")({
  validateSearch: (search: Record<string, unknown>) => ({
    selection_id: typeof search.selection_id === "string" ? search.selection_id : undefined,
    view: (typeof search.view === "string" ? search.view : "table") as ExplorerView,
  }),
  component: MarketExplorerPage,
});

function MarketExplorerPage() {
  const search = Route.useSearch();
  const navigate = useNavigate();

  const [view, setView] = React.useState<ExplorerView>(search.view || "table");
  const [assetClass, setAssetClass] = React.useState<string>("all");
  const [sectorFilter, setSectorFilter] = React.useState<string>("all");
  const [queryText, setQueryText] = React.useState<string>("");

  const [savedSelections, setSavedSelections] = React.useState<SavedSelectionSummary[]>([]);
  const [activeSelectionId, setActiveSelectionId] = React.useState<string | null>(search.selection_id ?? null);
  const [snapshot, setSnapshot] = React.useState<SelectionSnapshot | null>(null);
  const [mapData, setMapData] = React.useState<SelectionMapResponse | null>(null);
  const [breadthData, setBreadthData] = React.useState<SelectionBreadthResponse | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState<string | null>(null);
  const [selectedMember, setSelectedMember] = React.useState<SelectionMember | null>(null);

  // Save selection modal
  const [saveModalOpen, setSaveModalOpen] = React.useState(false);
  const [saveName, setSaveName] = React.useState("");
  const [saving, setSaving] = React.useState(false);

  const treemapRef = React.useRef<HTMLDivElement | null>(null);
  const scatterRef = React.useRef<HTMLDivElement | null>(null);
  const [themeTick, setThemeTick] = React.useState(0);

  React.useEffect(() => {
    const obs = new MutationObserver(() => setThemeTick((t) => t + 1));
    obs.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "class"] });
    return () => obs.disconnect();
  }, []);

  const loadAllViewsForSelection = React.useCallback(async (selId: string) => {
    setLoading(true);
    setError(null);
    try {
      const [membersRes, mapRes, breadthRes] = await Promise.all([
        getSelectionMembers(selId),
        getSelectionMap(selId),
        getSelectionBreadth(selId),
      ]);
      setSnapshot(membersRes);
      setMapData(mapRes);
      setBreadthData(breadthRes);
      setActiveSelectionId(selId);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "Ошибка загрузки выборки");
    } finally {
      setLoading(false);
    }
  }, []);

  // Bootstrap initial selection on mount
  React.useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const listRes = await listSelections(25);
        if (alive) setSavedSelections(listRes.items);
        if (search.selection_id) {
          await loadAllViewsForSelection(search.selection_id);
        } else {
          const created = await createSelection({
            name: "Глобальный обзор рынков",
            asset_class: "all",
          });
          if (alive) {
            await loadAllViewsForSelection(created.selection_id);
          }
        }
      } catch (err: unknown) {
        if (alive) {
          setError(err instanceof Error ? err.message : "Ошибка инициализации Market Explorer");
          setLoading(false);
        }
      }
    })();
    return () => {
      alive = false;
    };
  }, [search.selection_id, loadAllViewsForSelection]);

  const applyFilters = async (e?: React.FormEvent) => {
    e?.preventDefault();
    setLoading(true);
    setError(null);
    try {
      const created = await createSelection({
        name: saveName.trim() || `Выборка (${assetClass === "all" ? "Все" : assetClass})`,
        parent_id: activeSelectionId,
        asset_class: assetClass,
        sector: sectorFilter,
        query: queryText.trim(),
      });
      await loadAllViewsForSelection(created.selection_id);
      const listRes = await listSelections(25);
      setSavedSelections(listRes.items);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "Ошибка применения фильтров");
      setLoading(false);
    }
  };

  const handleSaveSelection = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!saveName.trim()) return;
    setSaving(true);
    try {
      const created = await createSelection({
        name: saveName.trim(),
        parent_id: activeSelectionId,
        asset_class: assetClass,
        sector: sectorFilter,
        query: queryText.trim(),
      });
      await loadAllViewsForSelection(created.selection_id);
      const listRes = await listSelections(25);
      setSavedSelections(listRes.items);
      setSaveModalOpen(false);
      setSaveName("");
    } finally {
      setSaving(false);
    }
  };

  // ECharts Treemap (Карта)
  React.useEffect(() => {
    const el = treemapRef.current;
    if (view !== "map" || !el || !mapData) return;

    const palette = getChartPalette(getResolvedThemeMode());
    const chart = echarts.getInstanceByDom(el) ?? echarts.init(el);

    const seriesData = mapData.tree.map((sec) => ({
      name: sec.name,
      value: sec.value,
      children: sec.children.map((c) => {
        const chg = c.change_pct;
        const bg =
          !c.is_priced || chg === null
            ? palette.bgElevated
            : chg > 1.5
              ? "#059669"
              : chg > 0
                ? "#047857"
                : chg < -1.5
                  ? "#E11D48"
                  : chg < 0
                    ? "#BE123C"
                    : palette.borderStrong;
        return {
          name: c.symbol,
          value: c.value,
          symbol: c.symbol,
          change_pct: c.change_pct,
          price: c.price,
          is_priced: c.is_priced,
          itemStyle: { color: bg, borderColor: palette.bgPanel, borderWidth: 1 },
        };
      }),
    }));

    chart.setOption({
      backgroundColor: "transparent",
      tooltip: {
        backgroundColor: palette.bgPanel,
        borderColor: palette.borderSubtle,
        borderWidth: 1,
        textStyle: { color: palette.textPrimary, fontFamily: palette.fontMono, fontSize: 11 },
        formatter: (info: unknown) => {
          const d = (info as { data?: { name?: string; change_pct?: number | null; price?: number | null; is_priced?: boolean } }).data;
          if (!d) return "";
          if (d.is_priced === false) return `<b>${d.name}</b><br/>Котировка: нет данных`;
          const chgStr = d.change_pct !== null && d.change_pct !== undefined ? `${d.change_pct >= 0 ? "+" : ""}${d.change_pct.toFixed(2)}%` : "—";
          return `<b>${d.name}</b><br/>Цена: ${d.price ?? "—"}<br/>Изменение: ${chgStr}`;
        },
      },
      series: [
        {
          type: "treemap",
          roam: false,
          nodeClick: false,
          breadcrumb: { show: false },
          upperLabel: {
            show: true,
            height: 20,
            color: palette.textPrimary,
            backgroundColor: palette.bgElevated,
            fontFamily: palette.fontSans,
            fontSize: 10.5,
          },
          label: {
            show: true,
            fontFamily: palette.fontMono,
            fontSize: 11,
            color: "#FFFFFF",
            formatter: (params: unknown) => {
              const d = (params as { data?: { name?: string; change_pct?: number | null; is_priced?: boolean } }).data;
              if (!d) return "";
              if (!d.is_priced || d.change_pct === null || d.change_pct === undefined) return `${d.name}\nн/д`;
              return `${d.name}\n${d.change_pct >= 0 ? "+" : ""}${d.change_pct.toFixed(2)}%`;
            },
          },
          data: seriesData,
        },
      ],
    });

    chart.off("click");
    chart.on("click", (params: echarts.ECElementEvent) => {
      const sym = (params.data as { symbol?: string } | null)?.symbol;
      if (sym && snapshot) {
        const hit = snapshot.members.find((m) => m.symbol === sym);
        if (hit) setSelectedMember(hit);
      }
    });

    const onResize = () => chart.resize();
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [view, mapData, snapshot, themeTick]);

  // ECharts Scatter (Рассеяние)
  React.useEffect(() => {
    const el = scatterRef.current;
    if (view !== "scatter" || !el || !breadthData) return;

    const palette = getChartPalette(getResolvedThemeMode());
    const chart = echarts.getInstanceByDom(el) ?? echarts.init(el);
    const pts = breadthData.scatter.filter((p) => p.is_priced && p.x_change_pct !== null);

    chart.setOption({
      backgroundColor: "transparent",
      tooltip: {
        backgroundColor: palette.bgPanel,
        borderColor: palette.borderSubtle,
        borderWidth: 1,
        textStyle: { color: palette.textPrimary, fontFamily: palette.fontMono, fontSize: 11 },
        formatter: (params: unknown) => {
          const d = (params as { data?: { symbol?: string; sector?: string; value?: [number, number, number] } }).data;
          if (!d || !d.value) return "";
          return `<b>${d.symbol}</b> (${d.sector})<br/>Δ%: ${d.value[0] >= 0 ? "+" : ""}${d.value[0].toFixed(2)}%<br/>RVOL: ${d.value[1].toFixed(2)}×`;
        },
      },
      grid: { top: 24, right: 24, bottom: 36, left: 52 },
      xAxis: {
        type: "value",
        name: "Изменение (%)",
        nameLocation: "middle",
        nameGap: 22,
        nameTextStyle: { color: palette.axisText, fontFamily: palette.fontSans, fontSize: 10.5 },
        axisLine: { lineStyle: { color: palette.axisLine } },
        axisLabel: { color: palette.axisText, fontFamily: palette.fontMono, fontSize: 10, formatter: "{value}%" },
        splitLine: { lineStyle: { color: palette.gridLine } },
      },
      yAxis: {
        type: "value",
        name: "RVOL (×)",
        nameTextStyle: { color: palette.axisText, fontFamily: palette.fontSans, fontSize: 10.5 },
        axisLine: { lineStyle: { color: palette.axisLine } },
        axisLabel: { color: palette.axisText, fontFamily: palette.fontMono, fontSize: 10 },
        splitLine: { lineStyle: { color: palette.gridLine } },
      },
      series: [
        {
          type: "scatter",
          data: pts.map((p) => ({
            symbol: p.symbol,
            sector: p.sector,
            value: [p.x_change_pct ?? 0, p.y_rvol ?? 1, p.size_weight],
            symbolSize: Math.min(Math.max(p.size_weight, 8), 30),
            itemStyle: {
              color: (p.x_change_pct ?? 0) >= 0 ? palette.bull : palette.bear,
              opacity: 0.85,
            },
          })),
          label: {
            show: true,
            position: "top",
            fontFamily: palette.fontMono,
            fontSize: 9.5,
            color: palette.textSecondary,
            formatter: (params: unknown) => (params as { data?: { symbol?: string } }).data?.symbol ?? "",
          },
        },
      ],
    });

    chart.off("click");
    chart.on("click", (params: echarts.ECElementEvent) => {
      const sym = (params.data as { symbol?: string } | null)?.symbol;
      if (sym && snapshot) {
        const hit = snapshot.members.find((m) => m.symbol === sym);
        if (hit) setSelectedMember(hit);
      }
    });

    const onResize = () => chart.resize();
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [view, breadthData, snapshot, themeTick]);

  const availableSectors = React.useMemo(() => {
    const set = new Set<string>();
    for (const m of snapshot?.members ?? []) {
      if (m.sector) set.add(m.sector);
    }
    return ["all", ...Array.from(set).sort()];
  }, [snapshot]);

  return (
    <div className="flex h-full min-h-0 flex-col gap-1 p-1">
      <PageHeader
        title="Market Explorer"
        badge={snapshot ? `${snapshot.name} · v${snapshot.version}` : "selection_id"}
        actions={
          <div className="flex flex-wrap items-center gap-1.5">
            {activeSelectionId && (
              <>
                <button
                  type="button"
                  onClick={() =>
                    void navigate({ to: "/news", search: { selection_id: activeSelectionId } as Record<string, string> })
                  }
                  className="inline-flex h-8 items-center gap-1.5 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2.5 text-[11px] font-medium text-[var(--text-primary)] hover:border-[var(--border-active)]"
                >
                  <Newspaper className="size-3.5 text-[var(--color-primary)]" />
                  Новости выборки
                </button>
                <button
                  type="button"
                  onClick={() =>
                    void navigate({
                      to: "/calendars",
                      search: { selection_id: activeSelectionId } as Record<string, string>,
                    })
                  }
                  className="inline-flex h-8 items-center gap-1.5 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2.5 text-[11px] font-medium text-[var(--text-primary)] hover:border-[var(--border-active)]"
                >
                  <Calendar className="size-3.5 text-[var(--color-primary)]" />
                  Календарь выборки
                </button>
              </>
            )}
            <button
              type="button"
              onClick={() => setSaveModalOpen(true)}
              className="inline-flex h-8 items-center gap-1.5 rounded-[4px] border border-[var(--color-primary)] bg-[var(--color-primary)] px-2.5 text-[11.5px] font-semibold text-white hover:opacity-90"
            >
              <BookmarkPlus className="size-3.5" />
              Сохранить выборку
            </button>
          </div>
        }
      />

      {/* Filter Toolbar + 4-View Switcher */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-2">
        <form onSubmit={applyFilters} className="flex flex-wrap items-center gap-1.5">
          <select
            value={assetClass}
            onChange={(e) => setAssetClass(e.target.value)}
            aria-label="Класс активов"
            className="h-8 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 text-[11.5px] text-[var(--text-primary)]"
          >
            {ASSET_CLASSES.map((c) => (
              <option key={c.id} value={c.id}>
                {c.label}
              </option>
            ))}
          </select>

          <select
            value={sectorFilter}
            onChange={(e) => setSectorFilter(e.target.value)}
            aria-label="Сектор"
            className="h-8 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 text-[11.5px] text-[var(--text-primary)]"
          >
            {availableSectors.map((sec) => (
              <option key={sec} value={sec}>
                {sec === "all" ? "Все секторы" : sec}
              </option>
            ))}
          </select>

          <input
            value={queryText}
            onChange={(e) => setQueryText(e.target.value)}
            placeholder="Тикер или название..."
            className="h-8 w-40 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 text-[11.5px] text-[var(--text-primary)]"
          />

          <button
            type="submit"
            className="h-8 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2.5 text-[11.5px] font-medium text-[var(--text-primary)] hover:border-[var(--border-active)]"
          >
            Применить
          </button>

          {savedSelections.length > 0 && (
            <select
              value={activeSelectionId ?? ""}
              onChange={(e) => {
                if (e.target.value) void loadAllViewsForSelection(e.target.value);
              }}
              aria-label="Сохранённые выборки"
              className="h-8 max-w-[200px] rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 text-[11.5px] text-[var(--text-secondary)]"
            >
              <option value="">Сохранённые выборки...</option>
              {savedSelections.map((s) => (
                <option key={s.selection_id} value={s.selection_id}>
                  {s.name} (v{s.version})
                </option>
              ))}
            </select>
          )}
        </form>

        {/* 4 Views of the exact same selection_id */}
        <div className="inline-flex h-8 items-center rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] p-0.5">
          {(
            [
              { id: "table", label: "Таблица", icon: Table2 },
              { id: "map", label: "Карта", icon: Grid2x2 },
              { id: "breadth", label: "Матрица ширины", icon: LayoutGrid },
              { id: "scatter", label: "Рассеяние", icon: ScatterChart },
            ] as const
          ).map((t) => {
            const Icon = t.icon;
            return (
              <button
                key={t.id}
                type="button"
                onClick={() => setView(t.id)}
                className={`inline-flex h-[var(--control-sm)] items-center gap-1 rounded-[3px] px-2.5 text-[11px] font-medium transition-colors ${
                  view === t.id
                    ? "bg-[var(--color-primary)] text-white"
                    : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                }`}
              >
                <Icon className="size-3.5" />
                {t.label}
              </button>
            );
          })}
        </div>
      </div>

      {/* Unified Snapshot & Coverage Strip */}
      {snapshot && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 font-mono text-[11px] tabular-nums">
          <div className="flex flex-wrap items-center gap-3">
            <span className="text-[var(--text-secondary)]">
              snapshot: <strong className="text-[var(--text-primary)]">{snapshot.snapshot_id}</strong>
            </span>
            <span>
              Ожидалось: <strong>{snapshot.counts.expected}</strong>
            </span>
            <span>
              С ценой: <strong className="text-[var(--color-primary)]">{snapshot.counts.priced}</strong>
            </span>
            <span className="text-[var(--color-profit)]">Рост: {snapshot.counts.advancing}</span>
            <span className="text-[var(--color-loss)]">Падение: {snapshot.counts.declining}</span>
            <span className="text-[var(--color-warning)]">Нет цены: {snapshot.counts.missing}</span>
          </div>
          <div className="flex items-center gap-2">
            <span
              className={`rounded-[2px] px-1.5 py-0.5 text-[10px] font-semibold ${
                snapshot.coverage.status === "complete"
                  ? "bg-[var(--bg-flash-up)] text-[var(--color-profit)]"
                  : "border border-[var(--color-warning)] text-[var(--color-warning)]"
              }`}
            >
              Покрытие: {snapshot.coverage.pct.toFixed(1)}% ({snapshot.coverage.status})
            </span>
            {snapshot.quality_flags.map((flag) => (
              <span
                key={flag}
                className="rounded-[2px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-1.5 py-0.5 text-[10px] text-[var(--text-secondary)]"
              >
                {flag}
              </span>
            ))}
          </div>
        </div>
      )}

      {/* Main Split Workspace */}
      <div className="flex min-h-0 flex-1 gap-1 overflow-hidden">
        <div className="pro-scroll min-h-0 min-w-0 flex-1 overflow-y-auto rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
          {loading && !snapshot ? (
            <div className="p-3">
              <TerminalSkeleton className="h-[420px] w-full" />
            </div>
          ) : error && !snapshot ? (
            <div className="p-3 text-[12px] text-[var(--color-loss)]">{error}</div>
          ) : view === "table" && snapshot ? (
            <table className="w-full border-collapse text-left text-[11.5px]">
              <thead className="sticky top-0 z-10 bg-[var(--bg-toolbar)] text-[10.5px] uppercase tracking-wider text-[var(--text-secondary)]">
                <tr className="border-b border-[var(--border-subtle)]">
                  <th className="px-2.5 py-1.5 font-medium">Тикер</th>
                  <th className="px-2.5 py-1.5 font-medium">Наименование</th>
                  <th className="px-2.5 py-1.5 font-medium">Сектор</th>
                  <th className="px-2.5 py-1.5 font-medium">Класс</th>
                  <th className="px-2.5 py-1.5 text-right font-medium">Цена</th>
                  <th className="px-2.5 py-1.5 text-right font-medium">Δ %</th>
                  <th className="px-2.5 py-1.5 text-right font-medium">RVOL</th>
                  <th className="px-2.5 py-1.5 text-right font-medium">Бета</th>
                  <th className="px-2.5 py-1.5 font-medium">Источник</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border-subtle)]">
                {snapshot.members.map((m) => (
                  <tr
                    key={m.symbol}
                    onClick={() => setSelectedMember(m)}
                    className={`cursor-pointer hover:bg-[var(--bg-toolbar)] ${
                      selectedMember?.symbol === m.symbol ? "bg-[var(--bg-toolbar)]" : ""
                    }`}
                  >
                    <td className="px-2.5 py-1.5 font-mono font-semibold text-[var(--text-primary)]">{m.symbol}</td>
                    <td className="max-w-[220px] truncate px-2.5 py-1.5 text-[var(--text-secondary)]">{m.name}</td>
                    <td className="px-2.5 py-1.5 text-[var(--text-secondary)]">{m.sector}</td>
                    <td className="px-2.5 py-1.5 font-mono text-[10.5px] uppercase text-[var(--text-secondary)]">
                      {m.asset_class}
                    </td>
                    <td className="px-2.5 py-1.5 text-right font-mono tabular-nums">
                      {m.price !== null ? m.price.toLocaleString("en-US", { maximumFractionDigits: 4 }) : "н/д"}
                    </td>
                    <td
                      className={`px-2.5 py-1.5 text-right font-mono font-semibold tabular-nums ${
                        m.change_pct === null
                          ? "text-[var(--text-secondary)]"
                          : m.change_pct >= 0
                            ? "text-[var(--color-profit)]"
                            : "text-[var(--color-loss)]"
                      }`}
                    >
                      {m.change_pct !== null ? `${m.change_pct >= 0 ? "+" : ""}${m.change_pct.toFixed(2)}%` : "—"}
                    </td>
                    <td className="px-2.5 py-1.5 text-right font-mono tabular-nums text-[var(--text-secondary)]">
                      {m.rvol !== null ? `${m.rvol.toFixed(2)}×` : "—"}
                    </td>
                    <td className="px-2.5 py-1.5 text-right font-mono tabular-nums text-[var(--text-secondary)]">
                      {m.beta.toFixed(2)}
                    </td>
                    <td className="px-2.5 py-1.5 font-mono text-[10px] text-[var(--text-secondary)]">{m.quote_source}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : view === "map" ? (
            <div ref={treemapRef} className="h-[540px] w-full p-2" />
          ) : view === "breadth" && breadthData ? (
            <div className="p-3">
              <div className="mb-2 flex flex-wrap items-center gap-3 font-mono text-[11.5px] tabular-nums">
                <span>
                  A/D Line: <strong>{breadthData.summary.ad_line}</strong>
                </span>
                <span>
                  A/D Ratio: <strong>{breadthData.summary.ad_ratio ?? "—"}</strong>
                </span>
                <span className="text-[var(--color-profit)]">
                  Растущих: {breadthData.summary.pct_advancing !== null ? `${breadthData.summary.pct_advancing}%` : "—"}
                </span>
                <span className="text-[var(--color-loss)]">
                  Падающих: {breadthData.summary.pct_declining !== null ? `${breadthData.summary.pct_declining}%` : "—"}
                </span>
              </div>
              <table className="w-full border-collapse text-left text-[11.5px]">
                <thead className="bg-[var(--bg-toolbar)] text-[10.5px] uppercase tracking-wider text-[var(--text-secondary)]">
                  <tr className="border-b border-[var(--border-subtle)]">
                    <th className="px-2.5 py-1.5 font-medium">Сектор / Группа</th>
                    <th className="px-2.5 py-1.5 text-right font-medium">Всего</th>
                    <th className="px-2.5 py-1.5 text-right font-medium">Рост</th>
                    <th className="px-2.5 py-1.5 text-right font-medium">Пад.</th>
                    <th className="px-2.5 py-1.5 text-right font-medium">Нет цены</th>
                    <th className="px-2.5 py-1.5 text-right font-medium">Ширина (% роста)</th>
                    <th className="px-2.5 py-1.5 text-right font-medium">Средн. Δ%</th>
                    <th className="px-2.5 py-1.5 text-right font-medium">Дисперсия</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border-subtle)]">
                  {breadthData.matrix.map((row) => (
                    <tr key={row.group} className="hover:bg-[var(--bg-toolbar)]">
                      <td className="px-2.5 py-1.5 font-medium text-[var(--text-primary)]">{row.group}</td>
                      <td className="px-2.5 py-1.5 text-right font-mono tabular-nums">{row.expected}</td>
                      <td className="px-2.5 py-1.5 text-right font-mono tabular-nums text-[var(--color-profit)]">
                        {row.advancing}
                      </td>
                      <td className="px-2.5 py-1.5 text-right font-mono tabular-nums text-[var(--color-loss)]">
                        {row.declining}
                      </td>
                      <td className="px-2.5 py-1.5 text-right font-mono tabular-nums text-[var(--text-secondary)]">
                        {row.missing}
                      </td>
                      <td className="px-2.5 py-1.5 text-right font-mono tabular-nums">
                        {row.adv_pct !== null ? `${row.adv_pct.toFixed(1)}%` : "—"}
                      </td>
                      <td
                        className={`px-2.5 py-1.5 text-right font-mono tabular-nums ${
                          (row.avg_change_pct ?? 0) >= 0 ? "text-[var(--color-profit)]" : "text-[var(--color-loss)]"
                        }`}
                      >
                        {row.avg_change_pct !== null
                          ? `${row.avg_change_pct >= 0 ? "+" : ""}${row.avg_change_pct.toFixed(2)}%`
                          : "—"}
                      </td>
                      <td className="px-2.5 py-1.5 text-right font-mono tabular-nums text-[var(--text-secondary)]">
                        {row.dispersion_pct !== null ? `${row.dispersion_pct.toFixed(2)}%` : "—"}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : view === "scatter" ? (
            <div ref={scatterRef} className="h-[540px] w-full p-2" />
          ) : null}
        </div>

        {/* Unified Right SplitViewInspector */}
        <SplitViewInspector
          open={Boolean(selectedMember)}
          onClose={() => setSelectedMember(null)}
          title={selectedMember ? `${selectedMember.symbol} — ${selectedMember.name}` : ""}
          subtitle={selectedMember ? `${selectedMember.sector} · ${selectedMember.exchange}` : undefined}
          badge={selectedMember?.is_priced ? selectedMember.quote_source : "Нет котировки"}
          assetSymbol={selectedMember?.symbol}
        >
          {selectedMember && (
            <div className="flex flex-col gap-3 text-[12px]">
              <div className="grid grid-cols-2 gap-1 font-mono tabular-nums">
                <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] p-2">
                  <div className="text-[10px] text-[var(--text-secondary)]">Цена</div>
                  <div className="text-[15px] font-semibold">
                    {selectedMember.price !== null ? selectedMember.price.toFixed(4) : "н/д"}
                  </div>
                </div>
                <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] p-2">
                  <div className="text-[10px] text-[var(--text-secondary)]">Изменение</div>
                  <div
                    className={`text-[15px] font-semibold ${
                      (selectedMember.change_pct ?? 0) >= 0 ? "text-[var(--color-profit)]" : "text-[var(--color-loss)]"
                    }`}
                  >
                    {selectedMember.change_pct !== null
                      ? `${selectedMember.change_pct >= 0 ? "+" : ""}${selectedMember.change_pct.toFixed(2)}%`
                      : "—"}
                  </div>
                </div>
              </div>

              <div className="flex flex-col gap-1 text-[11.5px]">
                <div className="flex justify-between border-b border-[var(--border-subtle)] py-1">
                  <span className="text-[var(--text-secondary)]">RVOL</span>
                  <span className="font-mono tabular-nums">
                    {selectedMember.rvol !== null ? `${selectedMember.rvol.toFixed(2)}×` : "—"}
                  </span>
                </div>
                <div className="flex justify-between border-b border-[var(--border-subtle)] py-1">
                  <span className="text-[var(--text-secondary)]">Волатильность</span>
                  <span className="font-mono tabular-nums">
                    {selectedMember.volatility_pct !== null ? `${selectedMember.volatility_pct.toFixed(2)}%` : "—"}
                  </span>
                </div>
                <div className="flex justify-between border-b border-[var(--border-subtle)] py-1">
                  <span className="text-[var(--text-secondary)]">Бета</span>
                  <span className="font-mono tabular-nums">{selectedMember.beta.toFixed(2)}</span>
                </div>
                <div className="flex justify-between py-1">
                  <span className="text-[var(--text-secondary)]">Флаги качества</span>
                  <span className="font-mono text-[10.5px]">
                    {selectedMember.quality_flags.length > 0 ? selectedMember.quality_flags.join(", ") : "ok"}
                  </span>
                </div>
              </div>
            </div>
          )}
        </SplitViewInspector>
      </div>

      {/* Save Selection Modal */}
      <TerminalModal
        open={saveModalOpen}
        onClose={() => setSaveModalOpen(false)}
        title="Сохранить выборку (selection_id)"
        subtitle="Создаст версионированный снимок фильтров для Market Explorer, Новостей и Календаря"
        size="sm"
      >
        <form onSubmit={handleSaveSelection} className="flex flex-col gap-3 text-[12px]">
          <label className="flex flex-col gap-1">
            <span className="text-[11px] text-[var(--text-secondary)]">Название выборки</span>
            <input
              value={saveName}
              onChange={(e) => setSaveName(e.target.value)}
              required
              placeholder="Например: US Tech + Золото"
              className="h-8 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 text-[12px] text-[var(--text-primary)]"
            />
          </label>
          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setSaveModalOpen(false)}
              className="h-8 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-3 text-[11.5px]"
            >
              Отмена
            </button>
            <button
              type="submit"
              disabled={saving}
              className="h-8 rounded-[4px] border border-[var(--color-primary)] bg-[var(--color-primary)] px-3 text-[11.5px] font-semibold text-white"
            >
              {saving ? "Сохранение..." : "Сохранить"}
            </button>
          </div>
        </form>
      </TerminalModal>
    </div>
  );
}
