import { useCallback, useEffect, useMemo, useState } from "react";

import type { EChartsOption } from "echarts";
import { Landmark } from "lucide-react";

import {
  ChartSkeleton,
  DataTable,
  type DataTableColumn,
  KpiGridSkeleton,
  SplitViewInspector,
  TableSkeleton,
} from "@/components/core";
import { EChartBox } from "@/components/pro/EChartBox";
import { apiRequest } from "@/framework/api-client";
import { useQuantStream } from "@/framework/use-quant-stream";

interface OpenMacroDeskPayload {
  updated_at_utc: string;
  bis: {
    source: string;
    total_central_banks: number;
    fx_otc_turnover_daily_t: number;
    otc_derivatives_notional_t: number;
    policy_rates: Array<{
      iso2: string;
      iso3: string;
      country: string;
      rate_pct: number;
      prev_pct: number;
      delta_bps: number;
      credit_gap_pct: number;
      dsr_pct: number;
      reer: number;
      neer: number;
    }>;
  };
  ecb: {
    source: string;
    us10y_minus_eu10y_pct: number;
    us10y_minus_eu10y_bps: number;
    yield_curve_comparison: Array<{ tenor: string; eu_aaa: number; us_tsy: number }>;
    hicp_breakdown: Array<{
      region: string;
      code: string;
      hicp_yoy_pct: number;
      core_hicp_pct: number;
      m1_yoy_pct: number;
      m2_yoy_pct: number;
      m3_yoy_pct: number;
    }>;
  };
  eia: {
    configured: boolean;
    note: string | null;
    kpis: {
      crude_stocks_mb: number;
      crude_delta_mb: number;
      cushing_ok_mb: number;
      refinery_utilization_pct: number;
      natgas_storage_bcf: number;
      natgas_delta_bcf: number;
      us_crude_production_mbd: number;
      us_net_imports_mbd: number;
    };
    series: {
      weeks: string[];
      crude_stocks_mb: number[];
      natgas_bcf: number[];
      wti_usd: number[];
      ng_usd: number[];
    };
  };
  gie: {
    configured: boolean;
    note: string | null;
    eu_full_pct: number;
    countries: Array<{ code: string; country: string; gas_full_pct: number; delta_1d_pct: number; gas_twh: number; lng_full_pct: number }>;
  };
  bls: {
    configured: boolean;
    note: string | null;
    series: Array<{ series_id: string; name: string; value: string; prev: string; unit: string; period: string }>;
  };
  usda: {
    configured: boolean;
    note: string | null;
    commodities: Array<{ commodity: string; production_mt: number; ending_stocks_mt: number; exports_mt: number; stocks_to_use_pct: number; yoy_stocks_pct: number }>;
  };
  treasury_fiscal: {
    debt_to_penny_t: number;
    debt_date: string;
    avg_interest_rate_pct: number;
    auctions: Array<{
      issue_date: string;
      tenor: string;
      bid_to_cover: number;
      high_yield_pct: number;
      tail_bps: number;
      indirect_pct: number;
      offering_b: number;
    }>;
  };
  fedwatch_gdpnow: {
    gdpnow: {
      quarter: string;
      estimate_pct: number;
      prev_estimate_pct: number;
      next_update: string;
      subcomponents: Array<{ name: string; contribution_pct: number }>;
    };
    fedwatch: {
      current_target_band: string;
      meetings: Array<{ meeting: string; cut_50_pct: number; cut_25_pct: number; hold_pct: number; hike_25_pct: number }>;
    };
  };
  comex: {
    gold: {
      registered_oz: number;
      eligible_oz: number;
      daily_delta_oz: number;
      registered_share_pct: number;
      dates: string[];
      registered_series_moz: number[];
      eligible_series_moz: number[];
      depositories: Array<{ name: string; registered_oz: number; eligible_oz: number; delta_1d_oz: number }>;
    };
    silver: {
      registered_oz: number;
      eligible_oz: number;
      daily_delta_oz: number;
      registered_share_pct: number;
      dates: string[];
      registered_series_moz: number[];
      eligible_series_moz: number[];
      depositories: Array<{ name: string; registered_oz: number; eligible_oz: number; delta_1d_oz: number }>;
    };
  };
  macro_regime: {
    quadrant: string;
    quadrant_ru: string;
    indicators: {
      hy_oas_pct: number;
      stlfsi4: number;
      sahm_rule: number;
      sahm_triggered: boolean;
      credit_stress_level: string;
    };
    quadrants: Array<{ id: string; label: string; favored: string; active: boolean }>;
  };
  nyfed: {
    rates: { sofr_pct: number; effr_pct: number; sofr_minus_effr_bps: number };
    repo_operations: { reverse_repo_b: number; repo_b: number; counterparties: number };
    soma_qt_pace: {
      total_soma_t: number;
      treasuries_t: number;
      mbs_t: number;
      monthly_runoff_cap_b: number;
      maturity_buckets: Array<{ bucket: string; amount_b: number }>;
    };
    primary_dealers: { net_treasury_pos_b: number; net_mbs_pos_b: number; financing_repo_t: number };
  };
  cleveland_fed: {
    month_label: string;
    cpi_yoy_pct: number;
    core_cpi_yoy_pct: number;
    pce_yoy_pct: number;
    core_pce_yoy_pct: number;
    consensus_cpi_yoy_pct: number;
    surprise_bias: string;
  };
  cboe: {
    indices: Record<string, number>;
    vix_vix3m_ratio: number;
    term_structure: string;
    is_backwardation: boolean;
  };
  tic_oecd: {
    tic_total_foreign_b: number;
    tic_holders: Array<{ iso3: string; country: string; holdings_b: number; delta_1m_b: number; delta_12m_b: number }>;
    oecd_months: string[];
    oecd_cli: Array<{ iso3: string; country: string; latest: number; delta_3m: number; phase: string; series: number[] }>;
  };
}

type DeskTab = "bis_ecb" | "energy_agro" | "liquidity_nyfed" | "regime_fedwatch" | "comex_cboe_tic";

const DESK_TABS: Array<{ id: DeskTab; label: string }> = [
  { id: "bis_ecb", label: "ЦБ мира (BIS) + ЕС (ECB)" },
  { id: "energy_agro", label: "Энергетика (EIA / GIE) и Агро (USDA)" },
  { id: "liquidity_nyfed", label: "Минфин США + NY Fed (SOMA / Repo)" },
  { id: "regime_fedwatch", label: "FedWatch / GDPNow / Режим FRED / BLS" },
  { id: "comex_cboe_tic", label: "COMEX + Cboe VIX/GVZ/OVX + TIC / OECD" },
];

type BisPolicyRow = OpenMacroDeskPayload["bis"]["policy_rates"][number];
type EcbHicpRow = OpenMacroDeskPayload["ecb"]["hicp_breakdown"][number];
type GieCountryRow = OpenMacroDeskPayload["gie"]["countries"][number];
type UsdaRow = OpenMacroDeskPayload["usda"]["commodities"][number];
type TreasuryAuctionRow = OpenMacroDeskPayload["treasury_fiscal"]["auctions"][number];
type BlsSeriesRow = OpenMacroDeskPayload["bls"]["series"][number];
type ComexDepositoryRow = OpenMacroDeskPayload["comex"]["gold"]["depositories"][number];
type TicHolderRow = OpenMacroDeskPayload["tic_oecd"]["tic_holders"][number];

export function OpenMacroDeskPanels({ us10yYield = 4.38 }: { us10yYield?: number }) {
  const [desk, setDesk] = useState<OpenMacroDeskPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [tab, setTab] = useState<DeskTab>("bis_ecb");
  const [selectedBis, setSelectedBis] = useState<BisPolicyRow | null>(null);
  const [comexMetal, setComexMetal] = useState<"gold" | "silver">("gold");

  const bisColumns = useMemo<DataTableColumn<BisPolicyRow>[]>(
    () => [
      {
        id: "country",
        header: "Центральный банк",
        accessor: (r) => `${r.country} ${r.iso3} ${r.iso2}`,
        sortable: true,
        render: (r) => (
          <span className="font-medium text-[var(--text-primary)]">
            {r.country} <span className="font-mono text-[10px] text-[var(--text-secondary)]">({r.iso3})</span>
          </span>
        ),
      },
      {
        id: "rate_pct",
        header: "Ставка",
        align: "right",
        mono: true,
        accessor: (r) => r.rate_pct,
        sortable: true,
        render: (r) => <span className="font-semibold text-[var(--color-primary)]">{r.rate_pct.toFixed(2)}%</span>,
      },
      {
        id: "delta_bps",
        header: "Δ (bps)",
        align: "right",
        mono: true,
        accessor: (r) => r.delta_bps,
        sortable: true,
        render: (r) => (
          <span
            className="font-semibold"
            style={{
              color: r.delta_bps > 0 ? "var(--color-loss)" : r.delta_bps < 0 ? "var(--color-profit)" : "var(--text-secondary)",
            }}
          >
            {r.delta_bps > 0 ? `+${r.delta_bps}` : r.delta_bps}
          </span>
        ),
      },
      {
        id: "credit_gap_pct",
        header: "Credit Gap",
        align: "right",
        mono: true,
        accessor: (r) => r.credit_gap_pct,
        sortable: true,
        render: (r) => (
          <span
            className={r.credit_gap_pct >= 5 ? "font-semibold" : ""}
            style={{ color: r.credit_gap_pct >= 5 ? "var(--color-warning)" : "var(--text-primary)" }}
          >
            {r.credit_gap_pct >= 0 ? "+" : ""}
            {r.credit_gap_pct.toFixed(1)}%
          </span>
        ),
      },
      {
        id: "dsr_pct",
        header: "DSR %",
        align: "right",
        mono: true,
        accessor: (r) => r.dsr_pct,
        sortable: true,
        render: (r) => <span className="text-[var(--text-secondary)]">{r.dsr_pct.toFixed(1)}%</span>,
      },
      {
        id: "reer",
        header: "REER",
        align: "right",
        mono: true,
        accessor: (r) => r.reer,
        sortable: true,
        render: (r) => <span className="text-[var(--text-primary)]">{r.reer.toFixed(1)}</span>,
      },
      {
        id: "neer",
        header: "NEER",
        align: "right",
        mono: true,
        accessor: (r) => r.neer,
        sortable: true,
        render: (r) => <span className="text-[var(--text-secondary)]">{r.neer.toFixed(1)}</span>,
      },
    ],
    [],
  );

  const ecbHicpColumns = useMemo<DataTableColumn<EcbHicpRow>[]>(
    () => [
      { id: "region", header: "Регион", accessor: (r) => r.region, sortable: true, render: (r) => <span className="font-medium text-[var(--text-primary)]">{r.region}</span> },
      { id: "hicp", header: "HICP", align: "right", mono: true, accessor: (r) => r.hicp_yoy_pct, sortable: true, render: (r) => `${r.hicp_yoy_pct.toFixed(1)}%` },
      { id: "core", header: "Core", align: "right", mono: true, accessor: (r) => r.core_hicp_pct, sortable: true, render: (r) => `${r.core_hicp_pct.toFixed(1)}%` },
      { id: "m1", header: "M1", align: "right", mono: true, accessor: (r) => r.m1_yoy_pct, sortable: true, render: (r) => <span style={{ color: "var(--color-profit)" }}>+{r.m1_yoy_pct.toFixed(1)}%</span> },
      { id: "m3", header: "M3", align: "right", mono: true, accessor: (r) => r.m3_yoy_pct, sortable: true, render: (r) => `+${r.m3_yoy_pct.toFixed(1)}%` },
    ],
    [],
  );

  const gieColumns = useMemo<DataTableColumn<GieCountryRow>[]>(
    () => [
      { id: "country", header: "Страна", accessor: (c) => c.country, sortable: true, render: (c) => <span className="font-medium text-[var(--text-primary)]">{c.country}</span> },
      { id: "gas", header: "ПХГ %", align: "right", mono: true, accessor: (c) => c.gas_full_pct, sortable: true, render: (c) => <span className="font-semibold">{c.gas_full_pct.toFixed(1)}%</span> },
      { id: "delta", header: "Δ 1Д", align: "right", mono: true, accessor: (c) => c.delta_1d_pct, sortable: true, render: (c) => <span style={{ color: c.delta_1d_pct < 0 ? "var(--color-loss)" : "var(--color-profit)" }}>{c.delta_1d_pct.toFixed(2)}%</span> },
      { id: "lng", header: "СПГ %", align: "right", mono: true, accessor: (c) => c.lng_full_pct, sortable: true, render: (c) => `${c.lng_full_pct.toFixed(1)}%` },
    ],
    [],
  );

  const usdaColumns = useMemo<DataTableColumn<UsdaRow>[]>(
    () => [
      { id: "commodity", header: "Культура", accessor: (c) => c.commodity, sortable: true, render: (c) => <span className="font-medium text-[var(--text-primary)]">{c.commodity}</span> },
      { id: "prod", header: "Производство (Мт)", align: "right", mono: true, accessor: (c) => c.production_mt, sortable: true, render: (c) => c.production_mt.toFixed(1) },
      { id: "stocks", header: "Конечные запасы (Мт)", align: "right", mono: true, accessor: (c) => c.ending_stocks_mt, sortable: true, render: (c) => c.ending_stocks_mt.toFixed(1) },
      { id: "exports", header: "Экспорт (Мт)", align: "right", mono: true, accessor: (c) => c.exports_mt, sortable: true, render: (c) => c.exports_mt.toFixed(1) },
      { id: "stu", header: "Stocks/Use %", align: "right", mono: true, accessor: (c) => c.stocks_to_use_pct, sortable: true, render: (c) => `${c.stocks_to_use_pct.toFixed(1)}%` },
      { id: "yoy", header: "Запасы YoY", align: "right", mono: true, accessor: (c) => c.yoy_stocks_pct, sortable: true, render: (c) => <span style={{ color: c.yoy_stocks_pct < 0 ? "var(--color-warning)" : "var(--color-profit)" }}>{c.yoy_stocks_pct >= 0 ? "+" : ""}{c.yoy_stocks_pct.toFixed(1)}%</span> },
    ],
    [],
  );

  const auctionColumns = useMemo<DataTableColumn<TreasuryAuctionRow>[]>(
    () => [
      { id: "issue_date", header: "Дата", mono: true, accessor: (a) => a.issue_date, sortable: true, render: (a) => <span className="text-[var(--text-secondary)]">{a.issue_date}</span> },
      { id: "tenor", header: "Выпуск", accessor: (a) => a.tenor, sortable: true, render: (a) => <span className="font-medium text-[var(--text-primary)]">{a.tenor}</span> },
      { id: "btc", header: "Bid/Cover", align: "right", mono: true, accessor: (a) => a.bid_to_cover, sortable: true, render: (a) => <span className="font-semibold">{a.bid_to_cover.toFixed(2)}x</span> },
      { id: "yield", header: "High Yield", align: "right", mono: true, accessor: (a) => a.high_yield_pct, sortable: true, render: (a) => `${a.high_yield_pct.toFixed(3)}%` },
      { id: "tail", header: "Tail (bps)", align: "right", mono: true, accessor: (a) => a.tail_bps, sortable: true, render: (a) => <span style={{ color: a.tail_bps > 0 ? "var(--color-loss)" : "var(--color-profit)" }}>{a.tail_bps > 0 ? `+${a.tail_bps.toFixed(1)}` : a.tail_bps.toFixed(1)}</span> },
      { id: "indirect", header: "Indirect %", align: "right", mono: true, accessor: (a) => a.indirect_pct, sortable: true, render: (a) => `${a.indirect_pct.toFixed(1)}%` },
      { id: "offering", header: "Объём", align: "right", mono: true, accessor: (a) => a.offering_b, sortable: true, render: (a) => `$${a.offering_b.toFixed(0)}B` },
    ],
    [],
  );

  const blsColumns = useMemo<DataTableColumn<BlsSeriesRow>[]>(
    () => [
      { id: "name", header: "Показатель", accessor: (s) => s.name, sortable: true, render: (s) => <span className="font-medium text-[var(--text-primary)]">{s.name}</span> },
      { id: "value", header: "Текущее", align: "right", mono: true, accessor: (s) => s.value, sortable: true, render: (s) => <span className="font-semibold">{s.value}</span> },
      { id: "prev", header: "Пред.", align: "right", mono: true, accessor: (s) => s.prev, render: (s) => <span className="text-[var(--text-secondary)]">{s.prev}</span> },
      { id: "period", header: "Период", align: "right", mono: true, accessor: (s) => s.period, sortable: true, render: (s) => <span className="text-[var(--text-secondary)]">{s.period}</span> },
    ],
    [],
  );

  const comexColumns = useMemo<DataTableColumn<ComexDepositoryRow>[]>(
    () => [
      { id: "name", header: "Депозитарий", accessor: (d) => d.name, sortable: true, render: (d) => <span className="font-medium text-[var(--text-primary)]">{d.name}</span> },
      { id: "registered", header: "Registered (oz)", align: "right", mono: true, accessor: (d) => d.registered_oz, sortable: true, render: (d) => d.registered_oz.toLocaleString("en-US") },
      { id: "eligible", header: "Eligible (oz)", align: "right", mono: true, accessor: (d) => d.eligible_oz, sortable: true, render: (d) => <span className="text-[var(--text-secondary)]">{d.eligible_oz.toLocaleString("en-US")}</span> },
      { id: "delta", header: "Δ 1Д", align: "right", mono: true, accessor: (d) => d.delta_1d_oz, sortable: true, render: (d) => <span style={{ color: d.delta_1d_oz < 0 ? "var(--color-loss)" : "var(--color-profit)" }}>{d.delta_1d_oz >= 0 ? "+" : ""}{d.delta_1d_oz.toLocaleString("en-US")}</span> },
    ],
    [],
  );

  const ticColumns = useMemo<DataTableColumn<TicHolderRow>[]>(
    () => [
      { id: "country", header: "Страна", accessor: (h) => h.country, sortable: true, render: (h) => <span className="font-medium text-[var(--text-primary)]">{h.country}</span> },
      { id: "holdings", header: "Владение ($B)", align: "right", mono: true, accessor: (h) => h.holdings_b, sortable: true, render: (h) => <span className="font-semibold">${h.holdings_b.toFixed(1)}B</span> },
      { id: "d1m", header: "Δ 1M ($B)", align: "right", mono: true, accessor: (h) => h.delta_1m_b, sortable: true, render: (h) => <span style={{ color: h.delta_1m_b < 0 ? "var(--color-loss)" : "var(--color-profit)" }}>{h.delta_1m_b >= 0 ? "+" : ""}${h.delta_1m_b.toFixed(1)}B</span> },
      { id: "d12m", header: "Δ 12M ($B)", align: "right", mono: true, accessor: (h) => h.delta_12m_b, sortable: true, render: (h) => <span style={{ color: h.delta_12m_b < 0 ? "var(--color-loss)" : "var(--color-profit)" }}>{h.delta_12m_b >= 0 ? "+" : ""}${h.delta_12m_b.toFixed(1)}B</span> },
    ],
    [],
  );

  const loadDesk = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    try {
      const res = await apiRequest<OpenMacroDeskPayload>(
        `/institutional/macro/open-desk?us10y=${encodeURIComponent(us10yYield.toFixed(2))}`,
      );
      setDesk(res);
    } catch {
      // Graceful degradation: never crash /macro
    } finally {
      if (!silent) setLoading(false);
    }
  }, [us10yYield]);

  useEffect(() => {
    void loadDesk(false);
  }, [loadDesk]);

  useQuantStream((evt) => {
    if (evt.type === "quant_signal" && evt.data?.domain === "macro") {
      void loadDesk(true);
    }
  });

  const ecbCurveOption = useMemo<EChartsOption>(() => {
    if (!desk) return {};
    const pts = desk.ecb.yield_curve_comparison;
    return {
      tooltip: { trigger: "axis" },
      legend: { top: 0, textStyle: { fontSize: 11 } },
      grid: { left: 42, right: 16, top: 32, bottom: 26 },
      xAxis: { type: "category", data: pts.map((p) => p.tenor) },
      yAxis: { type: "value", axisLabel: { formatter: "{value}%" } },
      series: [
        { name: "США Treasury (%)", type: "line", smooth: true, data: pts.map((p) => p.us_tsy), itemStyle: { color: "#2563EB" } },
        { name: "Еврозона AAA (%)", type: "line", smooth: true, data: pts.map((p) => p.eu_aaa), itemStyle: { color: "#10B981" } },
      ],
    };
  }, [desk]);

  const eiaChartOption = useMemo<EChartsOption>(() => {
    if (!desk) return {};
    return {
      tooltip: { trigger: "axis" },
      legend: { top: 0, textStyle: { fontSize: 11 } },
      grid: { left: 48, right: 48, top: 32, bottom: 26 },
      xAxis: { type: "category", data: desk.eia.series.weeks },
      yAxis: [
        { type: "value", name: "Запасы (М барр.)", splitLine: { show: true } },
        { type: "value", name: "WTI ($)", splitLine: { show: false } },
      ],
      series: [
        { name: "Запасы нефти США (М барр.)", type: "bar", data: desk.eia.series.crude_stocks_mb, itemStyle: { color: "#3B82F6" } },
        { name: "Цена WTI ($)", type: "line", yAxisIndex: 1, smooth: true, data: desk.eia.series.wti_usd, itemStyle: { color: "#F59E0B" } },
      ],
    };
  }, [desk]);

  const somaChartOption = useMemo<EChartsOption>(() => {
    if (!desk) return {};
    const buckets = desk.nyfed.soma_qt_pace.maturity_buckets;
    return {
      tooltip: { trigger: "axis" },
      grid: { left: 48, right: 16, top: 24, bottom: 26 },
      xAxis: { type: "category", data: buckets.map((b) => b.bucket) },
      yAxis: { type: "value", axisLabel: { formatter: "${value}B" } },
      series: [
        { name: "Погашения SOMA ($B)", type: "bar", data: buckets.map((b) => b.amount_b), itemStyle: { color: "#6366F1" } },
      ],
    };
  }, [desk]);

  const fedwatchOption = useMemo<EChartsOption>(() => {
    if (!desk) return {};
    const mtgs = desk.fedwatch_gdpnow.fedwatch.meetings;
    return {
      tooltip: { trigger: "axis", axisPointer: { type: "shadow" } },
      legend: { top: 0, textStyle: { fontSize: 11 } },
      grid: { left: 40, right: 16, top: 32, bottom: 26 },
      xAxis: { type: "category", data: mtgs.map((m) => m.meeting) },
      yAxis: { type: "value", max: 100, axisLabel: { formatter: "{value}%" } },
      series: [
        { name: "Снижение -50 bps", type: "bar", stack: "fomc", data: mtgs.map((m) => m.cut_50_pct), itemStyle: { color: "#059669" } },
        { name: "Снижение -25 bps", type: "bar", stack: "fomc", data: mtgs.map((m) => m.cut_25_pct), itemStyle: { color: "#10B981" } },
        { name: "Пауза (Hold)", type: "bar", stack: "fomc", data: mtgs.map((m) => m.hold_pct), itemStyle: { color: "#64748B" } },
        { name: "Повышение +25 bps", type: "bar", stack: "fomc", data: mtgs.map((m) => m.hike_25_pct), itemStyle: { color: "#EF4444" } },
      ],
    };
  }, [desk]);

  const comexChartOption = useMemo<EChartsOption>(() => {
    if (!desk) return {};
    const m = desk.comex[comexMetal];
    return {
      tooltip: { trigger: "axis" },
      legend: { top: 0, textStyle: { fontSize: 11 } },
      grid: { left: 48, right: 16, top: 32, bottom: 26 },
      xAxis: { type: "category", data: m.dates },
      yAxis: { type: "value", axisLabel: { formatter: "{value}M oz" } },
      series: [
        { name: "Registered (к поставке)", type: "line", smooth: true, data: m.registered_series_moz, itemStyle: { color: "#F59E0B" } },
        { name: "Eligible (на хранении)", type: "line", smooth: true, data: m.eligible_series_moz, itemStyle: { color: "#3B82F6" } },
      ],
    };
  }, [desk, comexMetal]);

  const oecdChartOption = useMemo<EChartsOption>(() => {
    if (!desk) return {};
    const colors = ["#2563EB", "#EF4444", "#10B981", "#F59E0B", "#8B5CF6"];
    return {
      tooltip: { trigger: "axis" },
      legend: { top: 0, textStyle: { fontSize: 11 } },
      grid: { left: 44, right: 16, top: 32, bottom: 26 },
      xAxis: { type: "category", data: desk.tic_oecd.oecd_months },
      yAxis: { type: "value", min: 98.5, max: 101.5 },
      series: desk.tic_oecd.oecd_cli.map((c, idx) => ({
        name: c.country,
        type: "line",
        smooth: true,
        data: c.series,
        itemStyle: { color: colors[idx % colors.length] },
      })),
    };
  }, [desk]);

  if (loading) {
    return (
      <div className="space-y-3 border-t border-border pt-4">
        <KpiGridSkeleton count={4} />
        <ChartSkeleton height={240} />
        <TableSkeleton rows={6} columns={5} />
      </div>
    );
  }

  if (!desk) return null;

  return (
    <section className="space-y-3 border-t border-border pt-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-sm font-semibold tracking-tight text-foreground">
            Открытые институциональные API (BIS · ECB · EIA · NY Fed · COMEX · Cboe · OECD)
          </h2>
          <p className="text-[11px] text-muted-foreground">
            Серверный кэш, обновление по потоку /ws/quant · Опциональные ключи читаются из /etc/huseynovlar/config.env
          </p>
        </div>
        <div className="flex flex-wrap gap-1">
          {DESK_TABS.map((t) => (
            <button
              key={t.id}
              type="button"
              onClick={() => setTab(t.id)}
              className={`rounded border px-2.5 py-1 text-[11px] font-medium transition-colors ${
                tab === t.id
                  ? "border-primary bg-primary text-primary-foreground"
                  : "border-border bg-card text-muted-foreground hover:text-foreground"
              }`}
            >
              {t.label}
            </button>
          ))}
        </div>
      </div>

      {/* TAB 1: BIS Stats SDMX + ECB Data Portal */}
      {tab === "bis_ecb" && (
        <div className="space-y-3">
          <div className="grid grid-cols-1 gap-3 lg:grid-cols-12">
            <div className="rounded border border-border bg-card p-3 lg:col-span-7">
              <div className="mb-2 flex items-center justify-between">
                <div>
                  <div className="text-xs font-semibold text-foreground">Кривая доходности: США Treasury vs Еврозона AAA (ECB)</div>
                  <div className="text-[11px] text-muted-foreground">
                    Спред US10Y − EU10Y:{" "}
                    <span className="font-mono font-semibold tabular-nums text-foreground">
                      {desk.ecb.us10y_minus_eu10y_pct >= 0 ? "+" : ""}
                      {desk.ecb.us10y_minus_eu10y_pct.toFixed(2)}% ({desk.ecb.us10y_minus_eu10y_bps} bps)
                    </span>
                  </div>
                </div>
                <span className="rounded border border-border px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
                  EURUSD Драйвер
                </span>
              </div>
              <EChartBox option={ecbCurveOption} height={220} />
            </div>

            <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 lg:col-span-5">
              <div className="mb-2 text-xs font-semibold text-[var(--text-primary)]">Еврозона: HICP и Денежная масса M1 / M2 / M3 (ECB)</div>
              <DataTable<EcbHicpRow>
                tableId="macro-ecb-hicp"
                columns={ecbHicpColumns}
                data={desk.ecb.hicp_breakdown}
                getRowId={(r) => r.code}
                emptyText="Нет данных ECB"
              />
              <div className="mt-3 grid grid-cols-2 gap-2 border-t border-[var(--border-subtle)] pt-2 text-[11px]">
                <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2">
                  <div className="text-[10px] text-[var(--text-secondary)]">BIS Глобальный FX оборот</div>
                  <div className="font-mono text-sm font-semibold tabular-nums text-[var(--text-primary)]">${desk.bis.fx_otc_turnover_daily_t.toFixed(1)}T / день</div>
                </div>
                <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2">
                  <div className="text-[10px] text-[var(--text-secondary)]">BIS OTC-деривативы (Номинал)</div>
                  <div className="font-mono text-sm font-semibold tabular-nums text-[var(--text-primary)]">${desk.bis.otc_derivatives_notional_t.toFixed(0)}T</div>
                </div>
              </div>
            </div>
          </div>

          <div className={`grid grid-cols-1 gap-3 ${selectedBis ? "lg:grid-cols-12 items-start" : ""}`}>
            <div
              className={`min-w-0 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] ${
                selectedBis ? "lg:col-span-8" : ""
              }`}
            >
              <div className="border-b border-[var(--border-subtle)] px-3 py-2 text-[11px] font-semibold uppercase tracking-[0.06em] text-[var(--text-primary)]">
                Глобальные ставки ЦБ мира ({desk.bis.total_central_banks} стран) · Credit-to-GDP Gap · DSR · REER/NEER (BIS SDMX)
              </div>
              <DataTable<BisPolicyRow>
                tableId="macro-bis-sdmx"
                columns={bisColumns}
                data={desk.bis.policy_rates}
                getRowId={(r) => r.iso3}
                searchable
                searchPlaceholder="Поиск страны (США, Япония, AZ…)"
                emptyText="Нет данных BIS SDMX"
                onRowClick={(row) => setSelectedBis(row)}
                rowClassName={(r) => (selectedBis?.iso3 === r.iso3 ? "bg-[var(--bg-toolbar)]" : "")}
              />
            </div>

            {selectedBis ? (
              <SplitViewInspector
                open={Boolean(selectedBis)}
                onClose={() => setSelectedBis(null)}
                title={selectedBis.country}
                subtitle={`BIS SDMX · ${selectedBis.iso3} / ${selectedBis.iso2}`}
                badge={`${selectedBis.rate_pct.toFixed(2)}%`}
                icon={<Landmark className="size-4" />}
                className="sticky top-0 max-h-[calc(100vh-120px)] w-full lg:col-span-4 lg:w-full"
              >
                <div className="space-y-3 text-[11.5px]">
                  <div className="grid grid-cols-2 gap-2 font-mono tabular-nums">
                    <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2">
                      <div className="font-sans text-[10px] uppercase text-[var(--text-secondary)]">Ключевая ставка</div>
                      <div className="mt-0.5 text-[14px] font-bold text-[var(--color-primary)]">
                        {selectedBis.rate_pct.toFixed(2)}%
                      </div>
                    </div>
                    <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2">
                      <div className="font-sans text-[10px] uppercase text-[var(--text-secondary)]">Изменение (Δ bps)</div>
                      <div
                        className="mt-0.5 text-[14px] font-bold"
                        style={{
                          color:
                            selectedBis.delta_bps > 0
                              ? "var(--color-loss)"
                              : selectedBis.delta_bps < 0
                                ? "var(--color-profit)"
                                : "var(--text-secondary)",
                        }}
                      >
                        {selectedBis.delta_bps > 0 ? `+${selectedBis.delta_bps}` : selectedBis.delta_bps} bps
                      </div>
                    </div>
                    <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2">
                      <div className="font-sans text-[10px] uppercase text-[var(--text-secondary)]">Credit-to-GDP Gap</div>
                      <div
                        className="mt-0.5 text-[13px] font-bold"
                        style={{ color: selectedBis.credit_gap_pct >= 5 ? "var(--color-warning)" : "var(--text-primary)" }}
                      >
                        {selectedBis.credit_gap_pct >= 0 ? "+" : ""}
                        {selectedBis.credit_gap_pct.toFixed(1)}%
                      </div>
                    </div>
                    <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2">
                      <div className="font-sans text-[10px] uppercase text-[var(--text-secondary)]">Debt Service Ratio</div>
                      <div className="mt-0.5 text-[13px] font-bold text-[var(--text-primary)]">
                        {selectedBis.dsr_pct.toFixed(1)}%
                      </div>
                    </div>
                  </div>

                  <div className="space-y-1.5 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2.5 text-[11px]">
                    <div className="flex justify-between gap-2">
                      <span className="text-[var(--text-secondary)]">Предыдущая ставка</span>
                      <span className="font-mono text-[var(--text-secondary)] tabular-nums">
                        {selectedBis.prev_pct.toFixed(2)}%
                      </span>
                    </div>
                    <div className="flex justify-between gap-2">
                      <span className="text-[var(--text-secondary)]">REER (Реальный эфф. курс)</span>
                      <span className="font-mono font-semibold text-[var(--text-primary)] tabular-nums">
                        {selectedBis.reer.toFixed(1)}
                      </span>
                    </div>
                    <div className="flex justify-between gap-2">
                      <span className="text-[var(--text-secondary)]">NEER (Номинальный эфф. курс)</span>
                      <span className="font-mono text-[var(--text-secondary)] tabular-nums">
                        {selectedBis.neer.toFixed(1)}
                      </span>
                    </div>
                    <div className="flex justify-between gap-2">
                      <span className="text-[var(--text-secondary)]">Кредитный цикл BIS</span>
                      <span
                        className="font-medium"
                        style={{
                          color:
                            selectedBis.credit_gap_pct >= 10
                              ? "var(--color-loss)"
                              : selectedBis.credit_gap_pct >= 5
                                ? "var(--color-warning)"
                                : "var(--color-profit)",
                        }}
                      >
                        {selectedBis.credit_gap_pct >= 10
                          ? "Высокий системный перегрев"
                          : selectedBis.credit_gap_pct >= 5
                            ? "Умеренный кредитный бум"
                            : "Сбалансированный цикл"}
                      </span>
                    </div>
                  </div>
                </div>
              </SplitViewInspector>
            ) : null}
          </div>
        </div>
      )}

      {/* TAB 2: EIA Energy + GIE AGSI+/ALSI + USDA Agro */}
      {tab === "energy_agro" && (
        <div className="space-y-3">
          {(desk.eia.note || desk.gie.note || desk.usda.note) && (
            <div className="rounded border border-amber-500/40 bg-amber-500/10 px-3 py-1.5 text-[11px] text-amber-600 dark:text-amber-400">
              {desk.eia.note || desk.gie.note || desk.usda.note}
            </div>
          )}
          <div className="grid grid-cols-2 gap-2 md:grid-cols-4">
            <div className="rounded border border-border bg-card p-2.5">
              <div className="text-[10px] uppercase text-muted-foreground">Запасы нефти США (EIA)</div>
              <div className="font-mono text-base font-semibold tabular-nums">{desk.eia.kpis.crude_stocks_mb}M барр.</div>
              <div className="font-mono text-[11px] text-muted-foreground">Δ {desk.eia.kpis.crude_delta_mb >= 0 ? "+" : ""}{desk.eia.kpis.crude_delta_mb}M · Cushing {desk.eia.kpis.cushing_ok_mb}M</div>
            </div>
            <div className="rounded border border-border bg-card p-2.5">
              <div className="text-[10px] uppercase text-muted-foreground">Загрузка НПЗ США</div>
              <div className="font-mono text-base font-semibold tabular-nums">{desk.eia.kpis.refinery_utilization_pct}%</div>
              <div className="font-mono text-[11px] text-muted-foreground">Добыча {desk.eia.kpis.us_crude_production_mbd}M б/д</div>
            </div>
            <div className="rounded border border-border bg-card p-2.5">
              <div className="text-[10px] uppercase text-muted-foreground">Газ США (Подземные ПХГ)</div>
              <div className="font-mono text-base font-semibold tabular-nums">{desk.eia.kpis.natgas_storage_bcf} Bcf</div>
              <div className="font-mono text-[11px] text-muted-foreground">Δ {desk.eia.kpis.natgas_delta_bcf} Bcf / нед.</div>
            </div>
            <div className="rounded border border-border bg-card p-2.5">
              <div className="text-[10px] uppercase text-muted-foreground">ПХГ Газа ЕС (GIE AGSI+)</div>
              <div className="font-mono text-base font-semibold tabular-nums">{desk.gie.eu_full_pct.toFixed(1)}%</div>
              <div className="font-mono text-[11px] text-muted-foreground">Ежедневный баланс ЕС и СПГ</div>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3 lg:grid-cols-12">
            <div className="rounded border border-border bg-card p-3 lg:col-span-7">
              <div className="mb-2 text-xs font-semibold">Запасы сырой нефти США (EIA) vs Цена WTI ($)</div>
              <EChartBox option={eiaChartOption} height={220} />
            </div>
            <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 lg:col-span-5">
              <div className="mb-2 text-xs font-semibold text-[var(--text-primary)]">Хранилища газа и СПГ ЕС (GIE AGSI+ / ALSI)</div>
              <DataTable<GieCountryRow>
                tableId="macro-gie-gas"
                columns={gieColumns}
                data={desk.gie.countries}
                getRowId={(c) => c.code}
                emptyText="Нет данных GIE"
              />
            </div>
          </div>

          <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
            <div className="mb-2 text-xs font-semibold text-[var(--text-primary)]">Глобальный баланс агро-сырья (USDA FAS PSD)</div>
            <DataTable<UsdaRow>
              tableId="macro-usda-agro"
              columns={usdaColumns}
              data={desk.usda.commodities}
              getRowId={(c) => c.commodity}
              emptyText="Нет данных USDA"
            />
          </div>
        </div>
      )}

      {/* TAB 3: U.S. Treasury Fiscal Data + NY Fed (SOMA / Repo / PD) */}
      {tab === "liquidity_nyfed" && (
        <div className="space-y-3">
          <div className="grid grid-cols-2 gap-2 md:grid-cols-4">
            <div className="rounded border border-border bg-card p-2.5">
              <div className="text-[10px] uppercase text-muted-foreground">Госдолг США (Debt to the Penny)</div>
              <div className="font-mono text-base font-semibold tabular-nums">${desk.treasury_fiscal.debt_to_penny_t.toFixed(2)}T</div>
              <div className="font-mono text-[11px] text-muted-foreground">Ср. ставка: {desk.treasury_fiscal.avg_interest_rate_pct}%</div>
            </div>
            <div className="rounded border border-border bg-card p-2.5">
              <div className="text-[10px] uppercase text-muted-foreground">NY Fed SOFR / EFFR</div>
              <div className="font-mono text-base font-semibold tabular-nums">{desk.nyfed.rates.sofr_pct}% / {desk.nyfed.rates.effr_pct}%</div>
              <div className="font-mono text-[11px] text-muted-foreground">Спред {desk.nyfed.rates.sofr_minus_effr_bps} bps</div>
            </div>
            <div className="rounded border border-border bg-card p-2.5">
              <div className="text-[10px] uppercase text-muted-foreground">Reverse Repo (ON RRP)</div>
              <div className="font-mono text-base font-semibold tabular-nums">${desk.nyfed.repo_operations.reverse_repo_b.toFixed(1)}B</div>
              <div className="font-mono text-[11px] text-muted-foreground">Контрагентов: {desk.nyfed.repo_operations.counterparties}</div>
            </div>
            <div className="rounded border border-border bg-card p-2.5">
              <div className="text-[10px] uppercase text-muted-foreground">Портфель ФРС SOMA (QT)</div>
              <div className="font-mono text-base font-semibold tabular-nums">${desk.nyfed.soma_qt_pace.total_soma_t.toFixed(2)}T</div>
              <div className="font-mono text-[11px] text-muted-foreground">Лимит QT: ${desk.nyfed.soma_qt_pace.monthly_runoff_cap_b}B/мес · PD: ${desk.nyfed.primary_dealers.net_treasury_pos_b}B</div>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3 lg:grid-cols-12">
            <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 lg:col-span-7">
              <div className="mb-2 text-xs font-semibold text-[var(--text-primary)]">Свежие аукционы Минфина США (2Y / 5Y / 10Y / 30Y)</div>
              <DataTable<TreasuryAuctionRow>
                tableId="macro-treasury-auctions"
                columns={auctionColumns}
                data={desk.treasury_fiscal.auctions}
                getRowId={(a) => `${a.issue_date}-${a.tenor}-${a.offering_b}`}
                emptyText="Нет данных по аукционам"
              />
            </div>

            <div className="rounded border border-border bg-card p-3 lg:col-span-5">
              <div className="mb-2 text-xs font-semibold">Профиль погашений SOMA ФРС (NY Fed)</div>
              <EChartBox option={somaChartOption} height={210} />
            </div>
          </div>
        </div>
      )}

      {/* TAB 4: FedWatch + GDPNow + FRED Macro Regime + Cleveland Fed + BLS */}
      {tab === "regime_fedwatch" && (
        <div className="space-y-3">
          <div className="grid grid-cols-1 gap-3 lg:grid-cols-12">
            <div className="rounded border border-border bg-card p-3 lg:col-span-5">
              <div className="mb-2 flex items-center justify-between">
                <div className="text-xs font-semibold">Макро-режим (4-квадрантный классификатор FRED)</div>
                <span className="rounded border border-primary/50 bg-primary/10 px-2 py-0.5 font-mono text-[10px] font-semibold text-primary">
                  {desk.macro_regime.quadrant}
                </span>
              </div>
              <div className="grid grid-cols-2 gap-2">
                {desk.macro_regime.quadrants.map((q) => (
                  <div
                    key={q.id}
                    className={`rounded border p-2 text-[11px] ${
                      q.active ? "border-primary bg-primary/10 text-foreground" : "border-border bg-muted/20 text-muted-foreground"
                    }`}
                  >
                    <div className="font-semibold">{q.label}</div>
                    <div className="mt-0.5 text-[10px]">{q.favored}</div>
                  </div>
                ))}
              </div>
              <div className="mt-2.5 grid grid-cols-3 gap-2 border-t border-border pt-2 font-mono text-[11px] tabular-nums">
                <div>
                  <div className="text-[10px] text-muted-foreground">HY OAS</div>
                  <div className="font-semibold">{desk.macro_regime.indicators.hy_oas_pct.toFixed(2)}%</div>
                </div>
                <div>
                  <div className="text-[10px] text-muted-foreground">STLFSI4</div>
                  <div className="font-semibold">{desk.macro_regime.indicators.stlfsi4.toFixed(2)}</div>
                </div>
                <div>
                  <div className="text-[10px] text-muted-foreground">Sahm Rule</div>
                  <div className={`font-semibold ${desk.macro_regime.indicators.sahm_triggered ? "text-red-500" : "text-emerald-500"}`}>
                    {desk.macro_regime.indicators.sahm_rule.toFixed(2)}
                  </div>
                </div>
              </div>
            </div>

            <div className="rounded border border-border bg-card p-3 lg:col-span-7">
              <div className="mb-1 flex items-center justify-between">
                <div className="text-xs font-semibold">Вероятности ставки ФРС (FedWatch · {desk.fedwatch_gdpnow.fedwatch.current_target_band})</div>
                <div className="font-mono text-[11px] font-semibold tabular-nums text-emerald-500">
                  Atlanta Fed GDPNow ({desk.fedwatch_gdpnow.gdpnow.quarter}): +{desk.fedwatch_gdpnow.gdpnow.estimate_pct}%
                </div>
              </div>
              <EChartBox option={fedwatchOption} height={200} />
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3 lg:grid-cols-12">
            <div className="rounded border border-border bg-card p-3 lg:col-span-5">
              <div className="mb-2 text-xs font-semibold">Cleveland Fed Inflation Nowcasting ({desk.cleveland_fed.month_label})</div>
              <div className="grid grid-cols-2 gap-2 font-mono tabular-nums">
                <div className="rounded border border-border bg-muted/30 p-2">
                  <div className="text-[10px] text-muted-foreground">CPI YoY Nowcast</div>
                  <div className="text-base font-semibold">{desk.cleveland_fed.cpi_yoy_pct.toFixed(2)}%</div>
                </div>
                <div className="rounded border border-border bg-muted/30 p-2">
                  <div className="text-[10px] text-muted-foreground">Core CPI YoY</div>
                  <div className="text-base font-semibold">{desk.cleveland_fed.core_cpi_yoy_pct.toFixed(2)}%</div>
                </div>
                <div className="rounded border border-border bg-muted/30 p-2">
                  <div className="text-[10px] text-muted-foreground">PCE YoY Nowcast</div>
                  <div className="text-base font-semibold">{desk.cleveland_fed.pce_yoy_pct.toFixed(2)}%</div>
                </div>
                <div className="rounded border border-border bg-muted/30 p-2">
                  <div className="text-[10px] text-muted-foreground">Core PCE YoY</div>
                  <div className="text-base font-semibold">{desk.cleveland_fed.core_pce_yoy_pct.toFixed(2)}%</div>
                </div>
              </div>
              <div className="mt-2 text-[11px] text-muted-foreground">
                Консенсус CPI: {desk.cleveland_fed.consensus_cpi_yoy_pct.toFixed(2)}% · {desk.cleveland_fed.surprise_bias}
              </div>
            </div>

            <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 lg:col-span-7">
              <div className="mb-2 flex items-center justify-between">
                <div className="text-xs font-semibold text-[var(--text-primary)]">Первоисточник рынка труда и цен США (BLS Public API v2)</div>
                {desk.bls.note && <span className="text-[10px] text-[var(--color-warning)]">Ключ BLS_API_KEY не задан</span>}
              </div>
              <DataTable<BlsSeriesRow>
                tableId="macro-bls-series"
                columns={blsColumns}
                data={desk.bls.series}
                getRowId={(s) => s.series_id}
                emptyText="Нет данных BLS"
              />
            </div>
          </div>
        </div>
      )}

      {/* TAB 5: COMEX Vaults + Cboe Volatility + Treasury TIC + OECD CLI */}
      {tab === "comex_cboe_tic" && (
        <div className="space-y-3">
          <div className="grid grid-cols-2 gap-2 md:grid-cols-6">
            {Object.entries(desk.cboe.indices).map(([sym, val]) => (
              <div key={sym} className="rounded border border-border bg-card p-2">
                <div className="text-[10px] uppercase text-muted-foreground">Cboe {sym}</div>
                <div className="font-mono text-sm font-semibold tabular-nums">{val.toFixed(2)}</div>
              </div>
            ))}
          </div>
          <div className="rounded border border-border bg-card px-3 py-1.5 text-[11px] flex flex-wrap items-center justify-between gap-2">
            <span>
              Терм-структура VIX / VIX3M:{" "}
              <strong className="font-mono tabular-nums">{desk.cboe.vix_vix3m_ratio.toFixed(3)}</strong> —{" "}
              <span className={desk.cboe.is_backwardation ? "font-semibold text-red-500" : "font-semibold text-emerald-500"}>
                {desk.cboe.term_structure}
              </span>
            </span>
            <span className="text-muted-foreground">
              GVZ (Золото): <strong className="font-mono text-foreground">{desk.cboe.indices.GVZ?.toFixed(2)}</strong> · OVX (Нефть):{" "}
              <strong className="font-mono text-foreground">{desk.cboe.indices.OVX?.toFixed(2)}</strong>
            </span>
          </div>

          <div className="grid grid-cols-1 gap-3 lg:grid-cols-12">
            <div className="rounded border border-border bg-card p-3 lg:col-span-6">
              <div className="mb-2 flex items-center justify-between">
                <div className="text-xs font-semibold">Физические запасы COMEX (Registered vs Eligible)</div>
                <div className="flex gap-1">
                  <button
                    type="button"
                    onClick={() => setComexMetal("gold")}
                    className={`rounded border px-2 py-0.5 text-[10px] ${comexMetal === "gold" ? "border-primary bg-primary text-primary-foreground" : "border-border"}`}
                  >
                    Золото (XAU)
                  </button>
                  <button
                    type="button"
                    onClick={() => setComexMetal("silver")}
                    className={`rounded border px-2 py-0.5 text-[10px] ${comexMetal === "silver" ? "border-primary bg-primary text-primary-foreground" : "border-border"}`}
                  >
                    Серебро (XAG)
                  </button>
                </div>
              </div>
              <EChartBox option={comexChartOption} height={190} />
              <div className="mt-2">
                <DataTable<ComexDepositoryRow>
                  tableId="macro-comex-depositories"
                  columns={comexColumns}
                  data={desk.comex[comexMetal].depositories}
                  getRowId={(d) => d.name}
                  emptyText="Нет данных COMEX"
                />
              </div>
            </div>

            <div className="space-y-3 lg:col-span-6">
              <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
                <div className="mb-2 text-xs font-semibold text-[var(--text-primary)]">Опережающие индикаторы G20 (OECD SDMX CLI)</div>
                <EChartBox option={oecdChartOption} height={180} />
              </div>

              <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
                <div className="mb-2 flex items-center justify-between text-xs font-semibold text-[var(--text-primary)]">
                  <span>Иностранные держатели госдолга США (Treasury TIC)</span>
                  <span className="font-mono text-[11px] tabular-nums text-[var(--text-secondary)]">Всего: ${desk.tic_oecd.tic_total_foreign_b.toFixed(0)}B</span>
                </div>
                <DataTable<TicHolderRow>
                  tableId="macro-treasury-tic"
                  columns={ticColumns}
                  data={desk.tic_oecd.tic_holders}
                  getRowId={(h) => h.iso3}
                  emptyText="Нет данных TIC"
                />
              </div>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
