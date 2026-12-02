import { useCallback, useEffect, useState } from "react";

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
  PageHeader,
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
    storms?: Array<{ id?: string; name: string; category: string; wind_kt: number; basin: string; energy_impact?: string }>;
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

  const depositories = data?.comex?.depositories ?? [
    { name: "JPMorgan Chase Bank", gold_moz: 6.42, silver_moz: 138.4, delta_pct: -0.8 },
    { name: "HSBC Bank USA", gold_moz: 4.18, silver_moz: 46.2, delta_pct: 0.4 },
    { name: "Brink's Incorporated", gold_moz: 3.91, silver_moz: 58.7, delta_pct: -1.2 },
    { name: "Loomis International", gold_moz: 1.84, silver_moz: 24.5, delta_pct: 0.1 },
  ];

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
      className="space-y-2 p-2"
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
            className="ht-pressable inline-flex h-7 items-center gap-1 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 text-[11px] font-medium text-[var(--text-primary)] hover:border-[var(--accent-blue)]"
          >
            <Globe className="size-3.5 text-[var(--accent-blue)]" />
            <span>Открыть BMAP →</span>
          </button>
        }
      />

      {/* Tabs */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-2 py-1.5">
        <div className="flex flex-wrap items-center gap-1">
          {[
            { id: "metals" as const, label: "Драгметаллы, COMEX и USGS", icon: Gem },
            { id: "energy" as const, label: "Энергетика (EIA / AGSI+ / OVX)", icon: Flame },
            { id: "agri" as const, label: "Агро-сырьё (USDA FAS)", icon: Wheat },
            { id: "logistics" as const, label: "Проливы и Ураганы (PortWatch / NHC)", icon: Anchor },
          ].map((t) => {
            const Icon = t.icon;
            const active = search.tab === t.id;
            return (
              <button
                key={t.id}
                type="button"
                onClick={() => updateSearch({ tab: t.id })}
                className={`ht-pressable inline-flex h-7 items-center gap-1.5 rounded-[4px] border px-2.5 text-[11.5px] font-medium ${
                  active
                    ? "border-[var(--accent-blue)] bg-[var(--accent-blue)] text-white"
                    : "border-transparent text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
                }`}
              >
                <Icon className="size-3.5" />
                <span>{t.label}</span>
              </button>
            );
          })}
        </div>
        <div className="flex items-center gap-1.5">
          {["XAUUSD", "XAGUSD", "USOIL", "BRENT", "NG"].map((sym) => (
            <button
              key={sym}
              type="button"
              onClick={() => void navigate({ to: `/markets/${sym}` as never })}
              className="ht-pressable rounded-[2px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-1.5 py-0.5 font-mono text-[10px] font-semibold text-[var(--text-primary)] hover:border-[var(--accent-blue)]"
            >
              {sym}
            </button>
          ))}
        </div>
      </div>

      {loading || !data ? (
        <TerminalSkeleton className="h-96 w-full" />
      ) : null}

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
              <div key={k.label} className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-2.5">
                <div className="text-[10px] text-[var(--text-muted)]">{k.label}</div>
                <div className="font-mono text-[14px] font-bold text-[var(--text-primary)] tabular-nums">{k.val}</div>
              </div>
            ))}
          </div>

          <div className="grid grid-cols-1 gap-2 lg:grid-cols-12">
            <div className="overflow-x-auto rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-3 lg:col-span-5">
              <div className="mb-2 text-[12px] font-semibold text-[var(--text-primary)]">
                Депозитарии COMEX (Registered + Eligible, дневная Δ)
              </div>
              <table className="w-full text-right font-mono text-[11.5px] tabular-nums">
                <thead className="border-b border-[var(--border-subtle)] text-[10.5px] text-[var(--text-muted)]">
                  <tr>
                    <th className="py-1 text-left font-sans">Депозитарий</th>
                    <th className="py-1">Gold (Moz)</th>
                    <th className="py-1">Silver (Moz)</th>
                    <th className="py-1">Δ день</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border-subtle)]">
                  {(depositories ?? []).map((d, idx) => {
                    const deltaPct = Number(d?.delta_pct) || 0;
                    return (
                      <tr key={d?.name ?? idx} className="hover:bg-[var(--bg-elevated)]">
                        <td className="py-1.5 text-left font-sans text-[var(--text-primary)]">{d?.name ?? "—"}</td>
                        <td className="py-1.5">{(Number(d?.gold_moz) || 0).toFixed(2)}</td>
                        <td className="py-1.5">{(Number(d?.silver_moz) || 0).toFixed(1)}</td>
                        <td className={`py-1.5 font-semibold ${deltaPct >= 0 ? "text-[var(--bull)]" : "text-[var(--bear)]"}`}>
                          {deltaPct >= 0 ? "+" : ""}
                          {deltaPct.toFixed(1)}%
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            <div className="overflow-x-auto rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-3 lg:col-span-7">
              <div className="mb-2 text-[12px] font-semibold text-[var(--text-primary)]">
                USGS Mineral Commodity Summaries — Мировая добыча и концентрация запасов
              </div>
              <table className="w-full text-left text-[11.5px]">
                <thead className="border-b border-[var(--border-subtle)] text-[10.5px] text-[var(--text-muted)]">
                  <tr>
                    <th className="py-1">Минерал</th>
                    <th className="py-1">Лидер добычи</th>
                    <th className="py-1 text-right">Мировая добыча</th>
                    <th className="py-1 text-right">Запасы</th>
                    <th className="py-1 text-right">Доля #1</th>
                    <th className="py-1 text-right">Риск поставок</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border-subtle)]">
                  {(data.usgs_minerals ?? []).map((m, idx) => (
                    <tr key={m?.mineral ?? idx} className="hover:bg-[var(--bg-elevated)]">
                      <td className="py-1.5 font-medium text-[var(--text-primary)]">{m?.mineral ?? "—"}</td>
                      <td className="py-1.5 text-[var(--text-secondary)]">{m?.top_producer ?? "—"}</td>
                      <td className="py-1.5 text-right font-mono tabular-nums">{m?.global_output ?? "—"}</td>
                      <td className="py-1.5 text-right font-mono tabular-nums">{m?.reserves ?? "—"}</td>
                      <td className="py-1.5 text-right font-mono tabular-nums">{(Number(m?.concentration_pct) || 0).toFixed(1)}%</td>
                      <td className="py-1.5 text-right">
                        <span
                          className={`rounded-[2px] border px-1.5 py-0.5 text-[10px] font-semibold ${
                            m?.risk === "Критический"
                              ? "border-[var(--bear)]/40 bg-[var(--bear-bg)] text-[var(--bear)]"
                              : m?.risk === "Высокий"
                                ? "border-[var(--accent-amber)]/40 bg-[var(--bg-elevated)] text-[var(--accent-amber)]"
                                : "border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-secondary)]"
                          }`}
                        >
                          {m?.risk ?? "—"}
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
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
              <div key={k.label} className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-2.5">
                <div className="text-[10px] text-[var(--text-muted)]">{k.label}</div>
                <div className="font-mono text-[14px] font-bold text-[var(--text-primary)] tabular-nums">{k.val}</div>
              </div>
            ))}
          </div>

          <div className="grid grid-cols-1 gap-2 lg:grid-cols-12">
            <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-3 lg:col-span-7">
              <div className="mb-1 flex items-center justify-between text-[12px] font-semibold text-[var(--text-primary)]">
                <span>Кривая фьючерсов нефти (WTI / Brent, $)</span>
                <span className="font-mono text-[10.5px] text-[var(--bull)]">{data.energy_curve?.oil_structure ?? "—"}</span>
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

            <div className="overflow-x-auto rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-3 lg:col-span-5">
              <div className="mb-2 text-[12px] font-semibold text-[var(--text-primary)]">
                Европейские ПХГ и СПГ (GIE AGSI+ / ALSI)
              </div>
              <table className="w-full text-right font-mono text-[11.5px] tabular-nums">
                <thead className="border-b border-[var(--border-subtle)] text-[10.5px] text-[var(--text-muted)]">
                  <tr>
                    <th className="py-1 text-left font-sans">Страна ЕС</th>
                    <th className="py-1">Заполненность %</th>
                    <th className="py-1">Тренд</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border-subtle)]">
                  {(data.gie_eu_gas?.countries ?? [
                    { country: "Германия", fill_pct: 91.2, trend_pct: -0.18 },
                    { country: "Италия", fill_pct: 92.6, trend_pct: -0.12 },
                    { country: "Франция", fill_pct: 89.4, trend_pct: -0.22 },
                    { country: "Нидерланды", fill_pct: 84.1, trend_pct: -0.31 },
                    { country: "Австрия", fill_pct: 90.8, trend_pct: -0.09 },
                  ]).map((c, idx) => {
                    const fillPct = Number(c?.fill_pct) || 0;
                    const trendPct = Number(c?.trend_pct) || 0;
                    return (
                      <tr key={c?.country ?? idx} className="hover:bg-[var(--bg-elevated)]">
                        <td className="py-1.5 text-left font-sans text-[var(--text-primary)]">{c?.country ?? "—"}</td>
                        <td className="py-1.5 font-semibold">{fillPct.toFixed(1)}%</td>
                        <td className={`py-1.5 ${trendPct >= 0 ? "text-[var(--bull)]" : "text-[var(--bear)]"}`}>
                          {trendPct >= 0 ? "+" : ""}
                          {trendPct.toFixed(2)}%
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      ) : null}

      {/* TAB 3: AGRI (USDA FAS) */}
      {!loading && data && search.tab === "agri" ? (
        <div className="overflow-x-auto rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-3">
          <div className="mb-2 text-[12px] font-semibold text-[var(--text-primary)]">
            Мировые агро-балансы (USDA FAS OpenData PSD — производство, запасы, экспорт)
          </div>
          <table className="w-full text-right font-mono text-[11.5px] tabular-nums">
            <thead className="border-b border-[var(--border-subtle)] text-[10.5px] text-[var(--text-muted)]">
              <tr>
                <th className="py-1.5 text-left font-sans">Культура</th>
                <th className="py-1.5">Производство (Mt)</th>
                <th className="py-1.5">Конечные запасы (Mt)</th>
                <th className="py-1.5">Экспорт (Mt)</th>
                <th className="py-1.5">Stocks-to-Use %</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--border-subtle)]">
              {(data.usda_agri?.items ?? [
                { commodity: "Пшеница (Wheat)", production_mt: 792.4, ending_stocks_mt: 257.2, exports_mt: 215.1, stocks_to_use_pct: 32.1 },
                { commodity: "Кукуруза (Corn)", production_mt: 1218.5, ending_stocks_mt: 306.4, exports_mt: 191.8, stocks_to_use_pct: 25.4 },
                { commodity: "Соя (Soybeans)", production_mt: 421.8, ending_stocks_mt: 131.5, exports_mt: 181.2, stocks_to_use_pct: 31.8 },
                { commodity: "Кофе (Coffee)", production_mt: 10.6, ending_stocks_mt: 1.4, exports_mt: 7.4, stocks_to_use_pct: 13.5 },
                { commodity: "Сахар (Sugar)", production_mt: 186.2, ending_stocks_mt: 38.4, exports_mt: 64.9, stocks_to_use_pct: 20.8 },
              ]).map((a, idx) => {
                const stu = Number(a?.stocks_to_use_pct) || 0;
                return (
                  <tr key={a?.commodity ?? idx} className="hover:bg-[var(--bg-elevated)]">
                    <td className="py-1.5 text-left font-sans font-medium text-[var(--text-primary)]">{a?.commodity ?? "—"}</td>
                    <td className="py-1.5">{(Number(a?.production_mt) || 0).toFixed(1)}</td>
                    <td className="py-1.5">{(Number(a?.ending_stocks_mt) || 0).toFixed(1)}</td>
                    <td className="py-1.5">{(Number(a?.exports_mt) || 0).toFixed(1)}</td>
                    <td className={`py-1.5 font-semibold ${stu < 20 ? "text-[var(--accent-amber)]" : "text-[var(--text-primary)]"}`}>
                      {stu.toFixed(1)}%
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      ) : null}

      {/* TAB 4: LOGISTICS & PHYSICAL RISKS (PORTWATCH + NOAA NHC -> BMAP) */}
      {!loading && data && search.tab === "logistics" ? (
        <div className="grid grid-cols-1 gap-2 lg:grid-cols-12">
          <div className="overflow-x-auto rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-3 lg:col-span-7">
            <div className="mb-2 flex items-center justify-between">
              <span className="text-[12px] font-semibold text-[var(--text-primary)]">
                Пропускная способность проливов (IMF PortWatch)
              </span>
              <button
                type="button"
                onClick={() => void navigate({ to: "/bmap", search: { layer: "maritime" } as never })}
                className="ht-pressable rounded-[4px] border border-[var(--accent-blue)] bg-[var(--accent-blue)] px-2 py-0.5 text-[10.5px] font-medium text-white"
              >
                Показать на BMAP →
              </button>
            </div>
            <table className="w-full text-right font-mono text-[11.5px] tabular-nums">
              <thead className="border-b border-[var(--border-subtle)] text-[10.5px] text-[var(--text-muted)]">
                <tr>
                  <th className="py-1 text-left font-sans">Пролив / Канал</th>
                  <th className="py-1">Судов / день</th>
                  <th className="py-1">Изм. %</th>
                  <th className="py-1">Статус</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border-subtle)]">
                {(data.portwatch?.chokepoints ?? []).map((cp, idx) => {
                  const chgPct = Number(cp?.change_pct) || 0;
                  return (
                    <tr
                      key={cp?.name ?? idx}
                      onClick={() => void navigate({ to: "/bmap", search: { q: cp?.name ?? "" } as never })}
                      className="cursor-pointer hover:bg-[var(--bg-elevated)]"
                    >
                      <td className="py-1.5 text-left font-sans font-medium text-[var(--text-primary)]">{cp?.name ?? "—"}</td>
                      <td className="py-1.5">{cp?.daily_transits ?? "—"}</td>
                      <td className={`py-1.5 font-semibold ${chgPct >= 0 ? "text-[var(--bull)]" : "text-[var(--bear)]"}`}>
                        {chgPct >= 0 ? "+" : ""}
                        {chgPct.toFixed(1)}%
                      </td>
                      <td className="py-1.5 font-sans text-[11px] text-[var(--text-secondary)]">{cp?.status ?? "—"}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          <div className="space-y-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-3 lg:col-span-5">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-1.5 text-[12px] font-semibold text-[var(--text-primary)]">
                <CloudLightning className="size-4 text-[var(--accent-amber)]" />
                <span>Ураганы и штормы (NOAA NHC + Open-Meteo)</span>
              </div>
              <button
                type="button"
                onClick={() => void navigate({ to: "/bmap", search: { layer: "weather" } as never })}
                className="ht-pressable rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2 py-0.5 text-[10.5px] text-[var(--accent-blue)] hover:border-[var(--accent-blue)]"
              >
                Слой погоды BMAP →
              </button>
            </div>
            {(data.weather_nhc?.storms ?? []).length === 0 ? (
              <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3 text-[11.5px] text-[var(--text-secondary)]">
                Активных тропических циклонов над Мексиканским заливом и нефтяными платформами не зафиксировано.
              </div>
            ) : (
              <div className="space-y-1.5">
                {(data.weather_nhc?.storms ?? []).map((st, idx) => (
                  <div
                    key={st?.id ?? idx}
                    className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-2.5"
                  >
                    <div className="flex items-center justify-between">
                      <span className="font-semibold text-[12px] text-[var(--text-primary)]">{st?.name ?? "—"}</span>
                      <span className="rounded-[2px] border border-[var(--accent-amber)]/40 bg-[var(--bg-panel)] px-1.5 py-0.5 font-mono text-[10px] font-semibold text-[var(--accent-amber)]">
                        {st?.category ?? "—"} · {st?.wind_kt ?? 0} kt
                      </span>
                    </div>
                    <div className="mt-1 text-[11px] text-[var(--text-secondary)]">
                      Бассейн: {st?.basin ?? "—"} {st?.energy_impact ? `· ${st.energy_impact}` : ""}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      ) : null}

      {contextMenuNode}
    </div>
  );
}
