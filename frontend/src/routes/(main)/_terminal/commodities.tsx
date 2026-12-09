import { useCallback, useEffect, useMemo, useState } from "react";

import { createFileRoute, useNavigate } from "@tanstack/react-router";
import {
  Anchor,
  CloudLightning,
  Flame,
  Gem,
  Globe,
  Wheat,
} from "lucide-react";

import {
  AssetIcon,
  DataTable,
  type DataTableColumn,
  PageHeader,
  SegmentedTabs,
  SplitViewInspector,
  TerminalSkeleton,
  useContextMenu,
} from "@/components/core";
import { buildCommoditiesContextMenu } from "@/components/core/context-menu-builders";
import { EChartBox } from "@/components/pro/EChartBox";
import { apiRequest } from "@/framework/api-client";
import { useAiPageContext } from "@/framework/use-ai-page-context";
import { useQuantStream } from "@/framework/use-quant-stream";

export const Route = createFileRoute("/(main)/_terminal/commodities")({
  validateSearch: (search: Record<string, unknown>) => ({
    tab: (typeof search.tab === "string" ? search.tab : "metals") as "metals" | "energy" | "agri" | "logistics",
  }),
  component: CommoditiesPage,
});

interface CommoditiesDeskDto {
  updated_at: string;
  comex: {
    gold?: { registered_moz: number; eligible_moz: number; daily_delta_koz: number };
    silver?: { registered_moz: number; eligible_moz: number; daily_delta_koz: number };
    gold_silver_ratio?: number;
    copper_gold_ratio?: number;
    depositories?: Array<{ name: string; gold_moz: number; silver_moz: number; delta_pct: number }>;
  };
  usgs_minerals: Array<{
    mineral: string;
    symbol: string;
    top_producer: string;
    global_output: string;
    reserves: string;
    concentration_pct: number;
    risk: string;
  }>;
  eia: {
    crude_stocks_mb?: number;
    crude_weekly_change_mb?: number;
    cushing_stocks_mb?: number;
    refinery_util_pct?: number;
    natgas_storage_bcf?: number;
    natgas_weekly_change_bcf?: number;
    series?: Array<{ date: string; crude_mb: number; cushing_mb: number }>;
  };
  gie_eu_gas: {
    eu_fill_pct?: number;
    lng_sendout_gwh?: number;
    countries?: Array<{ country: string; fill_pct: number; trend_pct: number }>;
  };
  usda_agri: {
    items?: Array<{ commodity: string; production_mt: number; ending_stocks_mt: number; exports_mt: number; stocks_to_use_pct: number }>;
  };
  cboe_vol: {
    gvz?: { value: number; change_pct: number };
    ovx?: { value: number; change_pct: number };
    vix?: { value: number; change_pct: number };
  };
  energy_curve: {
    wti_usd: number;
    brent_usd: number;
    brent_wti_spread_usd: number;
    oil_structure: string;
    gas_structure: string;
    curve: Array<{ tenor: string; wti: number; brent: number; natgas: number }>;
  };
  portwatch: {
    chokepoints?: Array<{ id?: string; name: string; daily_transits: number; change_pct: number; status: string }>;
  };
  weather_nhc: {
    source?: string;
    storms?: Array<{
      id?: string;
      name: string;
      category?: string;
      classification?: string;
      wind_kt?: number;
      wind_kmh?: number;
      wave_m?: number;
      basin?: string;
      energy_impact?: string;
      severity?: string;
      source?: string;
      tickers?: string[];
    }>;
    noaa_nhc_storms?: Array<{
      id?: string;
      name: string;
      classification?: string;
      intensity_kt?: number;
      basin?: string;
    }>;
    hubs?: Array<{
      id: string;
      name: string;
      basin?: string;
      wind_kmh: number;
      wave_m?: number;
      anomaly: string;
      severity: string;
      tickers?: string[];
    }>;
  };
}

function CommoditiesPage() {
  const navigate = useNavigate();
  const search = Route.useSearch();
  const { openMenu, contextMenuNode } = useContextMenu();

  const [data, setData] = useState<CommoditiesDeskDto | null>(null);
  const [loading, setLoading] = useState(true);

  const updateSearch = useCallback(
    (patch: Partial<typeof search>) => {
      void navigate({ to: "/commodities", search: { ...search, ...patch }, replace: true });
    },
    [navigate, search],
  );

  const [quantTick, setQuantTick] = useState(0);
  useQuantStream((evt) => {
    if (evt.type === "quant_signal" && (!evt.data?.domain || evt.data.domain === "commodities" || evt.data.domain === "macro")) {
      setQuantTick((n) => n + 1);
    }
  });

  useEffect(() => {
    let active = true;
    if (quantTick === 0) setLoading(true);
    apiRequest<CommoditiesDeskDto>("/pro-analytics/commodities/desk")
      .then((res) => {
        if (active) setData(res);
      })
      .catch(() => {
        if (active && quantTick === 0) setData(null);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [quantTick]);

  const [inspectedItem, setInspectedItem] = useState<{
    title: string;
    subtitle?: string;
    symbol?: string;
    metrics: Array<{ label: string; value: string }>;
    description?: string;
    bmapAction?: {
      layer: "chokepoints" | "weather";
      focus: string;
      label?: string;
    };
  } | null>(null);

  const depositories = useMemo(
    () =>
      data?.comex?.depositories ?? [
        { name: "JPMorgan Chase Bank", gold_moz: 6.42, silver_moz: 138.4, delta_pct: -0.8 },
        { name: "HSBC Bank USA", gold_moz: 4.18, silver_moz: 46.2, delta_pct: 0.4 },
        { name: "Brink's Incorporated", gold_moz: 3.91, silver_moz: 58.7, delta_pct: -1.2 },
        { name: "Loomis International", gold_moz: 1.84, silver_moz: 24.5, delta_pct: 0.1 },
      ],
    [data?.comex?.depositories],
  );

  const euGasCountries = useMemo(
    () =>
      data?.gie_eu_gas?.countries ?? [
        { country: "Германия", fill_pct: 91.2, trend_pct: -0.18 },
        { country: "Италия", fill_pct: 92.6, trend_pct: -0.12 },
        { country: "Франция", fill_pct: 89.4, trend_pct: -0.22 },
        { country: "Нидерланды", fill_pct: 84.1, trend_pct: -0.31 },
        { country: "Австрия", fill_pct: 90.8, trend_pct: -0.09 },
      ],
    [data?.gie_eu_gas?.countries],
  );

  const agriItems = useMemo(
    () =>
      data?.usda_agri?.items ?? [
        { commodity: "Пшеница (Wheat)", production_mt: 792.4, ending_stocks_mt: 257.2, exports_mt: 215.1, stocks_to_use_pct: 32.1 },
        { commodity: "Кукуруза (Corn)", production_mt: 1218.5, ending_stocks_mt: 306.4, exports_mt: 191.8, stocks_to_use_pct: 25.4 },
        { commodity: "Соя (Soybeans)", production_mt: 421.8, ending_stocks_mt: 131.5, exports_mt: 181.2, stocks_to_use_pct: 31.8 },
        { commodity: "Кофе (Coffee)", production_mt: 10.6, ending_stocks_mt: 1.4, exports_mt: 7.4, stocks_to_use_pct: 13.5 },
        { commodity: "Сахар (Sugar)", production_mt: 186.2, ending_stocks_mt: 38.4, exports_mt: 64.9, stocks_to_use_pct: 20.8 },
      ],
    [data?.usda_agri?.items],
  );

  const resolveAgriSymbol = (name: string): string => {
    const low = name.toLowerCase();
    if (low.includes("wheat") || low.includes("пшениц")) return "ZW";
    if (low.includes("corn") || low.includes("кукуруз")) return "ZC";
    if (low.includes("soy") || low.includes("соя")) return "ZS";
    if (low.includes("coffee") || low.includes("кофе")) return "KC";
    if (low.includes("sugar") || low.includes("сахар")) return "SB";
    return "DBA";
  };

  type DepositoryRow = NonNullable<CommoditiesDeskDto["comex"]["depositories"]>[number];
  const depositoryColumns: DataTableColumn<DepositoryRow>[] = useMemo(
    () => [
      {
        id: "name",
        header: "Депозитарий",
        sortable: true,
        accessor: (d) => d.name,
        render: (d) => <span className="font-medium text-[var(--text-primary)]">{d.name}</span>,
      },
      { id: "gold_moz", header: "Золото (млн унц.)", numeric: true, align: "right", sortable: true, accessor: (d) => Number(d.gold_moz) || 0, render: (d) => <span className="font-mono tabular-nums">{(Number(d.gold_moz) || 0).toFixed(2)}</span> },
      { id: "silver_moz", header: "Серебро (млн унц.)", numeric: true, align: "right", sortable: true, accessor: (d) => Number(d.silver_moz) || 0, render: (d) => <span className="font-mono tabular-nums">{(Number(d.silver_moz) || 0).toFixed(1)}</span> },
      {
        id: "delta_pct",
        header: "Δ день",
        numeric: true,
        align: "right",
        sortable: true,
        accessor: (d) => Number(d.delta_pct) || 0,
        render: (d) => {
          const deltaPct = Number(d.delta_pct) || 0;
          return (
            <span className={`font-mono font-semibold tabular-nums ${deltaPct >= 0 ? "text-[var(--color-profit)]" : "text-[var(--color-loss)]"}`}>
              {deltaPct >= 0 ? "+" : ""}
              {deltaPct.toFixed(1)}%
            </span>
          );
        },
      },
    ],
    [],
  );

  type MineralRow = CommoditiesDeskDto["usgs_minerals"][number];
  const mineralColumns: DataTableColumn<MineralRow>[] = useMemo(
    () => [
      {
        id: "mineral",
        header: "Минерал",
        sortable: true,
        accessor: (m) => `${m.symbol} ${m.mineral}`,
        render: (m) => <span className="font-medium text-[var(--text-primary)]">{m.mineral}</span>,
      },
      { id: "top_producer", header: "Лидер добычи", sortable: true, accessor: (m) => m.top_producer, render: (m) => <span className="text-[var(--text-secondary)]">{m.top_producer}</span> },
      { id: "global_output", header: "Мировая добыча", numeric: true, align: "right", sortable: true, accessor: (m) => m.global_output, render: (m) => <span className="font-mono tabular-nums">{m.global_output}</span> },
      { id: "reserves", header: "Запасы", numeric: true, align: "right", sortable: true, accessor: (m) => m.reserves, render: (m) => <span className="font-mono tabular-nums">{m.reserves}</span> },
      { id: "concentration_pct", header: "Доля #1", numeric: true, align: "right", sortable: true, accessor: (m) => Number(m.concentration_pct) || 0, render: (m) => <span className="font-mono tabular-nums">{(Number(m.concentration_pct) || 0).toFixed(1)}%</span> },
      {
        id: "risk",
        header: "Риск поставок",
        align: "right",
        sortable: true,
        accessor: (m) => m.risk,
        render: (m) => (
          <span
            className={`rounded-[2px] border px-1.5 py-0.5 text-[10px] font-semibold ${
              m.risk === "Критический"
                ? "border-[var(--color-loss)]/40 bg-[var(--bg-flash-down)] text-[var(--color-loss)]"
                : m.risk === "Высокий"
                  ? "border-[var(--color-warning)]/40 bg-[var(--bg-toolbar)] text-[var(--color-warning)]"
                  : "border-[var(--border-subtle)] bg-[var(--bg-toolbar)] text-[var(--text-secondary)]"
            }`}
          >
            {m.risk}
          </span>
        ),
      },
    ],
    [],
  );

  type EuGasRow = NonNullable<CommoditiesDeskDto["gie_eu_gas"]["countries"]>[number];
  const euGasColumns: DataTableColumn<EuGasRow>[] = useMemo(
    () => [
      {
        id: "country",
        header: "Страна ЕС",
        sortable: true,
        accessor: (c) => c.country,
        render: (c) => <span className="text-[var(--text-primary)]">{c.country}</span>,
      },
      { id: "fill_pct", header: "Заполненность %", numeric: true, align: "right", sortable: true, accessor: (c) => Number(c.fill_pct) || 0, render: (c) => <span className="font-mono font-semibold tabular-nums">{(Number(c.fill_pct) || 0).toFixed(1)}%</span> },
      {
        id: "trend_pct",
        header: "Тренд",
        numeric: true,
        align: "right",
        sortable: true,
        accessor: (c) => Number(c.trend_pct) || 0,
        render: (c) => {
          const trendPct = Number(c.trend_pct) || 0;
          return (
            <span className={`font-mono tabular-nums ${trendPct >= 0 ? "text-[var(--color-profit)]" : "text-[var(--color-loss)]"}`}>
              {trendPct >= 0 ? "+" : ""}
              {trendPct.toFixed(2)}%
            </span>
          );
        },
      },
    ],
    [],
  );

  type AgriRow = NonNullable<CommoditiesDeskDto["usda_agri"]["items"]>[number];
  const agriColumns: DataTableColumn<AgriRow>[] = useMemo(
    () => [
      {
        id: "commodity",
        header: "Культура",
        sortable: true,
        accessor: (a) => a.commodity,
        render: (a) => (
          <div className="flex items-center gap-1.5">
            <AssetIcon symbol={resolveAgriSymbol(a.commodity)} size="xs" />
            <span className="font-medium text-[var(--text-primary)]">{a.commodity}</span>
          </div>
        ),
      },
      { id: "production_mt", header: "Производство (Mt)", numeric: true, align: "right", sortable: true, accessor: (a) => Number(a.production_mt) || 0, render: (a) => <span className="font-mono tabular-nums">{(Number(a.production_mt) || 0).toFixed(1)}</span> },
      { id: "ending_stocks_mt", header: "Конечные запасы (Mt)", numeric: true, align: "right", sortable: true, accessor: (a) => Number(a.ending_stocks_mt) || 0, render: (a) => <span className="font-mono tabular-nums">{(Number(a.ending_stocks_mt) || 0).toFixed(1)}</span> },
      { id: "exports_mt", header: "Экспорт (Mt)", numeric: true, align: "right", sortable: true, accessor: (a) => Number(a.exports_mt) || 0, render: (a) => <span className="font-mono tabular-nums">{(Number(a.exports_mt) || 0).toFixed(1)}</span> },
      {
        id: "stocks_to_use_pct",
        header: "Stocks-to-Use %",
        numeric: true,
        align: "right",
        sortable: true,
        accessor: (a) => Number(a.stocks_to_use_pct) || 0,
        render: (a) => {
          const stu = Number(a.stocks_to_use_pct) || 0;
          return <span className={`font-mono font-semibold tabular-nums ${stu < 20 ? "text-[var(--color-warning)]" : "text-[var(--text-primary)]"}`}>{stu.toFixed(1)}%</span>;
        },
      },
    ],
    [],
  );

  type ChokepointRow = NonNullable<CommoditiesDeskDto["portwatch"]["chokepoints"]>[number];
  const chokepointColumns: DataTableColumn<ChokepointRow>[] = useMemo(
    () => [
      {
        id: "name",
        header: "Пролив / Канал",
        sortable: true,
        accessor: (cp) => cp.name,
        render: (cp) => <span className="font-medium text-[var(--text-primary)]">{cp.name}</span>,
      },
      { id: "daily_transits", header: "Судов / день", numeric: true, align: "right", sortable: true, accessor: (cp) => Number(cp.daily_transits) || 0, render: (cp) => <span className="font-mono tabular-nums">{cp.daily_transits}</span> },
      {
        id: "change_pct",
        header: "Изм. %",
        numeric: true,
        align: "right",
        sortable: true,
        accessor: (cp) => Number(cp.change_pct) || 0,
        render: (cp) => {
          const chgPct = Number(cp.change_pct) || 0;
          return (
            <span className={`font-mono font-semibold tabular-nums ${chgPct >= 0 ? "text-[var(--color-profit)]" : "text-[var(--color-loss)]"}`}>
              {chgPct >= 0 ? "+" : ""}
              {chgPct.toFixed(1)}%
            </span>
          );
        },
      },
      { id: "status", header: "Статус", align: "right", sortable: true, accessor: (cp) => cp.status, render: (cp) => <span className="text-[11px] text-[var(--text-secondary)]">{cp.status}</span> },
    ],
    [],
  );

  useAiPageContext(
    "/commodities",
    data
      ? {
          active_tab: search.tab,
          comex_gold_registered_moz: data.comex?.gold?.registered_moz,
          comex_gold_silver_ratio: data.comex?.gold_silver_ratio,
          brent_wti_spread_usd: data.energy_curve?.brent_wti_spread_usd,
          oil_structure: data.energy_curve?.oil_structure,
          eia_cushing_stocks_mb: data.eia?.cushing_stocks_mb,
          eu_gas_fill_pct: data.gie_eu_gas?.eu_fill_pct,
          ovx_vol: data.cboe_vol?.ovx?.value,
          gvz_vol: data.cboe_vol?.gvz?.value,
        }
      : { active_tab: search.tab },
    {
      symbol: search.tab === "energy" ? "USOIL" : "XAUUSD",
      entityLabel: `Сырьё (${search.tab})`,
    },
  );

  return (
    <div
      className="space-y-2"
      onContextMenu={(e) =>
        openMenu(
          e,
          buildCommoditiesContextMenu({
            symbol: search.tab === "energy" ? "USOIL" : "XAUUSD",
            navigate: (to, s) => void navigate({ to, search: s as never }),
          }),
        )
      }
    >
      <PageHeader
        title="Сырьё и Физические рынки"
        badge="COMEX · EIA · GIE AGSI+ · USGS · USDA · PortWatch"
        aiEntityLabel="Сырьё и физические рынки (XAUUSD / USOIL / NG)"
        aiSymbol={search.tab === "energy" ? "USOIL" : "XAUUSD"}
        actions={
          <button
            type="button"
            onClick={() => void navigate({ to: "/bmap", search: { layer: "maritime" } as never })}
            className="ht-pressable inline-flex h-[var(--control-sm)] items-center gap-1 rounded-[var(--radius-control)] border border-[var(--border-default)] bg-[var(--bg-surface)] px-2.5 text-[11px] font-medium text-[var(--text-primary)] hover:border-[var(--color-primary)] hover:bg-[var(--bg-hover)]"
          >
            <Globe className="size-3.5 text-[var(--color-primary)]" />
            <span>Открыть BMAP →</span>
          </button>
        }
        toolbar={
          <SegmentedTabs<"metals" | "energy" | "agri" | "logistics">
            value={search.tab}
            onChange={(tab) => {
              setInspectedItem(null);
              updateSearch({ tab });
            }}
            items={[
              { id: "metals", label: "Драгметаллы, COMEX и USGS", icon: <Gem className="size-3.5" /> },
              { id: "energy", label: "Энергетика (EIA / AGSI+ / OVX)", icon: <Flame className="size-3.5" /> },
              { id: "agri", label: "Агро-сырьё (USDA FAS)", icon: <Wheat className="size-3.5" /> },
              { id: "logistics", label: "Проливы и Ураганы (PortWatch / NHC)", icon: <Anchor className="size-3.5" /> },
            ]}
          />
        }
      />

      {/* Quick ticker links */}
      <div className="flex flex-wrap items-center justify-end gap-1.5">
        <div className="flex items-center gap-1.5">
          {["XAUUSD", "XAGUSD", "USOIL", "UKOIL", "NG"].map((sym) => (
            <button
              key={sym}
              type="button"
              onClick={() => void navigate({ to: "/markets/$symbol", params: { symbol: sym } })}
              className="ht-pressable inline-flex items-center gap-1.5 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2 py-0.5 font-mono text-[10.5px] font-semibold text-[var(--text-primary)] hover:border-[var(--color-primary)]"
            >
              <AssetIcon symbol={sym} size={16} />
              <span>{sym}</span>
            </button>
          ))}
        </div>
      </div>

      {loading || !data ? (
        <TerminalSkeleton className="h-96 w-full" />
      ) : null}

      <div className="flex flex-col gap-3 lg:flex-row">
      <div className="min-w-0 flex-1 space-y-2">
      {/* TAB 1: METALS & COMEX & USGS */}
      {!loading && data && search.tab === "metals" ? (
        <div className="space-y-2">
          <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-3 lg:grid-cols-6">
            {[
              { label: "COMEX Gold Registered", val: `${(Number(data.comex?.gold?.registered_moz) || 8.42).toFixed(2)} Moz` },
              { label: "COMEX Gold Eligible", val: `${(Number(data.comex?.gold?.eligible_moz) || 9.15).toFixed(2)} Moz` },
              { label: "COMEX Silver Registered", val: `${(Number(data.comex?.silver?.registered_moz) || 68.4).toFixed(1)} Moz` },
              { label: "Gold / Silver Ratio", val: `${(Number(data.comex?.gold_silver_ratio) || 84.2).toFixed(1)}x` },
              { label: "Copper / Gold Ratio", val: `${(Number(data.comex?.copper_gold_ratio) || 0.162).toFixed(3)}` },
              { label: "Cboe GVZ (Gold Vol)", val: `${(Number(data.cboe_vol?.gvz?.value) || 16.8).toFixed(2)}` },
            ].map((k) => (
              <div key={k.label} className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5">
                <div className="text-[10px] text-[var(--text-secondary)]">{k.label}</div>
                <div className="font-mono text-[14px] font-bold text-[var(--text-primary)] tabular-nums">{k.val}</div>
              </div>
            ))}
          </div>

          <div className="grid grid-cols-1 gap-2 lg:grid-cols-12">
            <div className="lg:col-span-5">
              <DataTable
                tableId="commodities-comex-depositories-v1"
                columns={depositoryColumns}
                data={depositories}
                getRowId={(d, idx) => d.name || String(idx)}
                enableSearch={false}
                enableRowSelection={false}
                enableColumnToggle={false}
                toolbarLeft={
                  <span className="text-[12px] font-semibold text-[var(--text-primary)]">
                    Депозитарии COMEX (Registered + Eligible, млн унц.)
                  </span>
                }
                toolbarRight={
                  <span className="font-mono text-[10.5px] text-[var(--text-secondary)] tabular-nums">
                    Отчёт:{" "}
                    {data.updated_at
                      ? new Date(data.updated_at).toLocaleDateString("ru-RU", {
                          day: "2-digit",
                          month: "2-digit",
                          year: "numeric",
                        })
                      : "—"}
                  </span>
                }
                onRowClick={(d) =>
                  setInspectedItem({
                    title: d.name,
                    subtitle: "Депозитарий COMEX (Registered + Eligible)",
                    symbol: "XAUUSD",
                    metrics: [
                      { label: "Золото (млн унц.)", value: `${Number(d.gold_moz ?? 0).toFixed(2)} Moz` },
                      { label: "Серебро (млн унц.)", value: `${Number(d.silver_moz ?? 0).toFixed(1)} Moz` },
                      { label: "Δ за сутки", value: `${Number(d.delta_pct ?? 0) >= 0 ? "+" : ""}${Number(d.delta_pct ?? 0).toFixed(2)}%` },
                    ],
                    description: "Физические запасы золота и серебра на складах COMEX. Снижение Registered-запасов усиливает риск физического дефицита.",
                  })
                }
              />
            </div>

            <div className="lg:col-span-7">
              <DataTable
                tableId="commodities-usgs-minerals-v1"
                columns={mineralColumns}
                data={data.usgs_minerals ?? []}
                getRowId={(m, idx) => m.mineral || String(idx)}
                enableSearch={false}
                enableRowSelection={false}
                enableColumnToggle={false}
                enableExport
                exportFilename="huseynovlar-usgs-minerals.csv"
                toolbarLeft={
                  <span className="text-[12px] font-semibold text-[var(--text-primary)]">
                    USGS Mineral Commodity Summaries — Мировая добыча и запасы (метрич. тонны)
                  </span>
                }
                toolbarRight={
                  <span className="font-mono text-[10.5px] text-[var(--text-secondary)] tabular-nums">
                    Срез:{" "}
                    {data.updated_at
                      ? new Date(data.updated_at).toLocaleDateString("ru-RU", {
                          day: "2-digit",
                          month: "2-digit",
                          year: "numeric",
                        })
                      : "—"}
                  </span>
                }
                onRowClick={(m) =>
                  setInspectedItem({
                    title: m.mineral,
                    subtitle: `USGS Mineral Commodity · Лидер: ${m.top_producer || "—"}`,
                    symbol: m.symbol || "XAUUSD",
                    metrics: [
                      { label: "Тикер", value: m.symbol || "XAUUSD" },
                      { label: "Лидер добычи", value: m.top_producer || "—" },
                      { label: "Концентрация", value: m.concentration_pct != null ? `${Number(m.concentration_pct).toFixed(1)}%` : "—" },
                    ],
                    description: `Мировой баланс и географическая концентрация добычи ${m.mineral} по данным USGS.`,
                  })
                }
              />
            </div>
          </div>
        </div>
      ) : null}

      {/* TAB 2: ENERGY (EIA + GIE AGSI+ + CURVE + OVX) */}
      {!loading && data && search.tab === "energy" ? (
        <div className="space-y-2">
          <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-3 lg:grid-cols-6">
            {[
              { label: "Brent − WTI Спред", val: `$${(Number(data.energy_curve?.brent_wti_spread_usd) || 0).toFixed(2)}` },
              { label: "Cboe OVX (Oil Vol)", val: `${(Number(data.cboe_vol?.ovx?.value) || 34.1).toFixed(2)}` },
              { label: "EIA Cushing OK", val: `${(Number(data.eia?.cushing_stocks_mb) || 24.8).toFixed(1)} Mb` },
              { label: "Загрузка НПЗ США", val: `${(Number(data.eia?.refinery_util_pct) || 90.4).toFixed(1)}%` },
              { label: "Запасы газа США (EIA)", val: `${(Number(data.eia?.natgas_storage_bcf) || 3420).toLocaleString()} Bcf` },
              { label: "Газ ЕС (GIE AGSI+)", val: `${(Number(data.gie_eu_gas?.eu_fill_pct) || 88.4).toFixed(1)}%` },
            ].map((k) => (
              <div key={k.label} className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5">
                <div className="text-[10px] text-[var(--text-secondary)]">{k.label}</div>
                <div className="font-mono text-[14px] font-bold text-[var(--text-primary)] tabular-nums">{k.val}</div>
              </div>
            ))}
          </div>

          <div className="grid grid-cols-1 gap-2 lg:grid-cols-12">
            <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 lg:col-span-7">
              <div className="mb-1 flex items-center justify-between text-[12px] font-semibold text-[var(--text-primary)]">
                <span>Кривая фьючерсов нефти (WTI / Brent, $)</span>
                <span className="font-mono text-[10.5px] text-[var(--color-profit)]">{data.energy_curve?.oil_structure ?? "—"}</span>
              </div>
              <EChartBox
                height={250}
                option={{
                  tooltip: { trigger: "axis" as const },
                  legend: { top: 0, right: 8, textStyle: { fontSize: 10 } },
                  xAxis: { type: "category" as const, data: (data.energy_curve?.curve ?? []).map((c) => c?.tenor ?? "") },
                  yAxis: { type: "value" as const, scale: true, axisLabel: { formatter: (v: number) => `$${v}` } },
                  series: [
                    { name: "Brent ($)", type: "line" as const, data: (data.energy_curve?.curve ?? []).map((c) => Number(c?.brent) || 0), lineStyle: { color: "#2563EB", width: 2 } },
                    { name: "WTI ($)", type: "line" as const, data: (data.energy_curve?.curve ?? []).map((c) => Number(c?.wti) || 0), lineStyle: { color: "#059669", width: 2 } },
                  ],
                }}
              />
            </div>

            <div className="lg:col-span-5">
              <DataTable
                tableId="commodities-eu-gas-v1"
                columns={euGasColumns}
                data={euGasCountries}
                getRowId={(c, idx) => c.country || String(idx)}
                enableSearch={false}
                enableRowSelection={false}
                enableColumnToggle={false}
                toolbarLeft={
                  <span className="text-[12px] font-semibold text-[var(--text-primary)]">
                    Европейские ПХГ и СПГ (GIE AGSI+ / ALSI)
                  </span>
                }
                onRowClick={(c) =>
                  setInspectedItem({
                    title: `ПХГ ЕС — ${c.country}`,
                    subtitle: "GIE AGSI+ / ALSI Газовые хранилища",
                    symbol: "NG",
                    metrics: [
                      { label: "Заполнение", value: `${Number(c.fill_pct ?? 0).toFixed(1)}%` },
                      { label: "Тренд / сут", value: `${Number(c.trend_pct ?? 0) >= 0 ? "+" : ""}${Number(c.trend_pct ?? 0).toFixed(2)}%` },
                    ],
                    description: `Уровень заполненности подземных хранилищ газа (ПХГ) в стране ${c.country}.`,
                  })
                }
              />
            </div>
          </div>
        </div>
      ) : null}

      {/* TAB 3: AGRI (USDA FAS) */}
      {!loading && data && search.tab === "agri" ? (
        <DataTable
          tableId="commodities-usda-agri-v1"
          columns={agriColumns}
          data={agriItems}
          getRowId={(a, idx) => a.commodity || String(idx)}
          enableSearch={false}
          enableRowSelection={false}
          enableColumnToggle={false}
          enableExport
          exportFilename="huseynovlar-usda-agri.csv"
          toolbarLeft={
            <span className="text-[12px] font-semibold text-[var(--text-primary)]">
              Мировые агро-балансы (USDA FAS OpenData PSD — млн тонн)
            </span>
          }
          onRowClick={(a) =>
            setInspectedItem({
              title: a.commodity,
              subtitle: "USDA FAS OpenData PSD — Мировой баланс",
              symbol: resolveAgriSymbol(a.commodity),
              metrics: [
                { label: "Производство (MT)", value: String(a.production_mt ?? "—") },
                { label: "Конечные запасы (MT)", value: String(a.ending_stocks_mt ?? "—") },
                { label: "Экспорт (MT)", value: String(a.exports_mt ?? "—") },
              ],
              description: `Фундаментальный баланс спроса и предложения для культуры ${a.commodity} по отчёту USDA FAS.`,
            })
          }
        />
      ) : null}

      {/* TAB 4: LOGISTICS & PHYSICAL RISKS (PORTWATCH + NOAA NHC -> BMAP) */}
      {!loading && data && search.tab === "logistics" ? (
        <div className="grid grid-cols-1 gap-2 lg:grid-cols-12">
          <div className="lg:col-span-7">
            <DataTable
              tableId="commodities-portwatch-v1"
              columns={chokepointColumns}
              data={data.portwatch?.chokepoints ?? []}
              getRowId={(cp, idx) => cp.name || String(idx)}
              enableSearch={false}
              enableRowSelection={false}
              enableColumnToggle={false}
              toolbarLeft={
                <span className="text-[12px] font-semibold text-[var(--text-primary)]">
                  Пропускная способность проливов (IMF PortWatch)
                </span>
              }
              toolbarRight={
                <button
                  type="button"
                  onClick={() => void navigate({ to: "/bmap", search: { layer: "maritime" } as never })}
                  className="ht-pressable rounded-[4px] border border-[var(--color-primary)] bg-[var(--color-primary)] px-2 py-0.5 text-[10.5px] font-medium text-white"
                >
                  Показать на BMAP →
                </button>
              }
              onRowClick={(cp) =>
                setInspectedItem({
                  title: cp.name,
                  subtitle: "IMF PortWatch · Морской пролив / узкое горлышко",
                  symbol: "USOIL",
                  metrics: [
                    { label: "Транзит судов / день", value: String(cp.daily_transits ?? "—") },
                    {
                      label: "Отклонение от нормы",
                      value: `${(cp.change_pct ?? 0) >= 0 ? "+" : ""}${(cp.change_pct ?? 0).toFixed(1)}%`,
                    },
                    { label: "Статус пролива", value: cp.status || "Норма" },
                    {
                      label: "Уровень угрозы",
                      value: (cp.change_pct ?? 0) <= -15 ? "Высокий" : (cp.change_pct ?? 0) <= -5 ? "Повышенный" : "Норма",
                    },
                  ],
                  description:
                    "Суточный мониторинг пропускной способности морских артерий IMF PortWatch. Снижение транзита напрямую влияет на фрахтовые ставки, Brent/WTI и поставки СПГ.",
                  bmapAction: {
                    layer: "chokepoints",
                    focus: cp.id || cp.name,
                    label: "Показать на карте BMAP ↗",
                  },
                })
              }
            />
          </div>

          <div className="space-y-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 lg:col-span-5">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-1.5 text-[12px] font-semibold text-[var(--text-primary)]">
                <CloudLightning className="size-4 text-[var(--color-warning)]" />
                <span>Ураганы и штормы (NOAA NHC + Open-Meteo)</span>
              </div>
              <button
                type="button"
                onClick={() =>
                  void navigate({ to: "/bmap", search: { layer: "weather", from: "commodities" } as never })
                }
                className="ht-pressable rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2 py-0.5 text-[10.5px] text-[var(--color-primary)] hover:border-[var(--color-primary)]"
              >
                Слой погоды BMAP →
              </button>
            </div>
            {(() => {
              const rawStorms = data.weather_nhc?.storms ?? [];
              const fallbackNhc = (data.weather_nhc?.noaa_nhc_storms ?? []).map((s, i) => ({
                id: s.id ?? `nhc-${i}`,
                name: s.name,
                category: s.classification ?? "NOAA NHC",
                wind_kt: s.intensity_kt ?? 0,
                basin: s.basin ?? "Атлантика / Мекс. залив",
                energy_impact: "Активная тропическая система NOAA NHC",
                severity: "high",
                source: "NOAA NHC",
              }));
              const fallbackHubs = (data.weather_nhc?.hubs ?? []).map((h) => ({
                id: `hub-${h.id}`,
                name: h.name,
                category: h.severity === "high" ? "Шторм" : "Морской мониторинг",
                wind_kt: Math.round((h.wind_kmh ?? 0) * 0.54),
                wave_m: h.wave_m,
                basin: h.basin ?? h.name,
                energy_impact: h.anomaly,
                severity: h.severity,
                source: "Open-Meteo Marine",
              }));
              const items = rawStorms.length > 0 ? rawStorms : [...fallbackNhc, ...fallbackHubs];
              if (items.length === 0) {
                return (
                  <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-3 text-[11.5px] text-[var(--text-secondary)]">
                    Активных тропических циклонов и штормовых предупреждений не зафиксировано.
                  </div>
                );
              }
              return (
                <div className="space-y-1.5">
                  {items.map((st, idx) => {
                    const isHigh = st?.severity === "high";
                    const catLabel = st?.category ?? ("classification" in st ? st.classification : undefined) ?? "Шторм";
                    const windKt = st?.wind_kt ?? 0;
                    const waveM = "wave_m" in st && st.wave_m != null ? Number(st.wave_m) : null;
                    const openStormInspector = () =>
                      setInspectedItem({
                        title: st?.name ?? "Штормовая система",
                        subtitle: `${st?.source || "NOAA NHC / Open-Meteo"} · ${st?.basin ?? "Океанический бассейн"}`,
                        symbol: ("tickers" in st && st.tickers?.[0]) || "NG",
                        metrics: [
                          { label: "Категория", value: String(catLabel) },
                          { label: "Ветер", value: windKt > 0 ? `${windKt} kt (~${Math.round(windKt * 1.852)} км/ч)` : "—" },
                          { label: "Высота волны", value: waveM != null && waveM > 0 ? `${waveM.toFixed(1)} м` : "Мониторинг" },
                          {
                            label: "Уровень угрозы",
                            value: isHigh ? "Высокий (Опасно)" : st?.severity === "medium" ? "Средний" : "Низкий",
                          },
                        ],
                        description:
                          st?.energy_impact ||
                          `Активный метео-риск в бассейне ${st?.basin ?? "—"}. Возможны сбои добычи на шельфе, отгрузок СПГ и морских маршрутов.`,
                        bmapAction: {
                          layer: "weather",
                          focus: st?.id || st?.name || `storm-${idx}`,
                          label: "Показать на карте BMAP ↗",
                        },
                      });
                    return (
                      <div
                        key={st?.id ?? idx}
                        role="button"
                        tabIndex={0}
                        onClick={openStormInspector}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" || e.key === " ") {
                            e.preventDefault();
                            openStormInspector();
                          }
                        }}
                        className="cursor-pointer rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2.5 transition-colors hover:border-[var(--color-primary)] hover:bg-[var(--bg-toolbar)]"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-1.5">
                          <div className="flex items-center gap-1.5">
                            <span
                              className={`size-2 shrink-0 rounded-full ${
                                isHigh
                                  ? "bg-[var(--color-loss)]"
                                  : st?.severity === "medium"
                                    ? "bg-[var(--color-warning)]"
                                    : "bg-[var(--color-profit)]"
                              }`}
                            />
                            <span className="font-semibold text-[12px] text-[var(--text-primary)]">{st?.name ?? "—"}</span>
                            {st?.source ? (
                              <span className="rounded-[2px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1 py-0.25 font-mono text-[9.5px] text-[var(--text-secondary)]">
                                {st.source}
                              </span>
                            ) : null}
                          </div>
                          <span
                            className={`rounded-[2px] border px-1.5 py-0.5 font-mono text-[10px] font-semibold tabular-nums ${
                              isHigh
                                ? "border-[var(--color-loss)]/40 bg-[var(--bg-flash-down)] text-[var(--color-loss)]"
                                : "border-[var(--color-warning)]/40 bg-[var(--bg-surface)] text-[var(--color-warning)]"
                            }`}
                          >
                            {catLabel}
                            {windKt > 0 ? ` · ${windKt} kt` : ""}
                            {waveM != null && waveM > 0 ? ` · ${waveM.toFixed(1)} м` : ""}
                          </span>
                        </div>
                        <div className="mt-1 text-[11px] text-[var(--text-secondary)]">
                          Бассейн: {st?.basin ?? "—"} {st?.energy_impact ? `· ${st.energy_impact}` : ""}
                        </div>
                      </div>
                    );
                  })}
                </div>
              );
            })()}
          </div>
        </div>
      ) : null}

      </div>

      <SplitViewInspector
        open={Boolean(inspectedItem)}
        onClose={() => setInspectedItem(null)}
        title={inspectedItem?.title ?? ""}
        subtitle={inspectedItem?.subtitle}
        assetSymbol={inspectedItem?.symbol}
        footer={
          inspectedItem?.bmapAction ? (
            <button
              type="button"
              onClick={() => {
                const act = inspectedItem.bmapAction!;
                void navigate({
                  to: "/bmap",
                  search: {
                    layer: act.layer,
                    focus: act.focus,
                    from: "commodities",
                  } as never,
                });
              }}
              className="ht-pressable inline-flex items-center gap-1.5 rounded-[4px] border border-[var(--color-warning)] bg-[var(--color-warning)]/15 px-2.5 py-1 text-[11px] font-semibold text-[var(--color-warning)] hover:bg-[var(--color-warning)]/25"
            >
              <Globe className="size-3.5" />
              <span>{inspectedItem.bmapAction.label ?? "Показать на карте BMAP ↗"}</span>
            </button>
          ) : null
        }
      >
        {inspectedItem ? (
          <div className="space-y-3 text-[12px]">
            <div className="grid grid-cols-2 gap-1.5 font-mono tabular-nums">
              {inspectedItem.metrics.map((m) => (
                <div
                  key={m.label}
                  className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2"
                >
                  <div className="font-sans text-[10px] text-[var(--text-secondary)]">{m.label}</div>
                  <div className="text-[12.5px] font-semibold text-[var(--text-primary)]">{m.value}</div>
                </div>
              ))}
            </div>
            {inspectedItem.description ? (
              <p className="leading-relaxed text-[var(--text-secondary)]">{inspectedItem.description}</p>
            ) : null}
          </div>
        ) : null}
      </SplitViewInspector>
      </div>

      {contextMenuNode}
    </div>
  );
}
