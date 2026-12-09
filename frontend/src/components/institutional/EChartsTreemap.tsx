import { observeResizeRaf } from "@/lib/motion";
import { useEffect, useMemo, useRef, useState } from "react";

import * as echarts from "@/lib/echarts";

import { type LanguageMode, useTerminalStore } from "@/framework/terminal-store";
import type { LiveRowQuote } from "@/framework/use-market-list-stream";
import { getChartPalette, getResolvedThemeMode } from "@/lib/chart-theme";
import { usePreferencesStore } from "@/stores/preferences/preferences-provider";

const SECTOR_LABELS: Record<string, { ru: string; en: string; az: string }> = {
  financials: { ru: "Финансы", en: "Financials", az: "Maliyyə" },
  finance: { ru: "Финансы", en: "Financials", az: "Maliyyə" },
  technology: { ru: "Технологии", en: "Technology", az: "Texnologiya" },
  "information technology": { ru: "Технологии", en: "Technology", az: "Texnologiya" },
  tech: { ru: "Технологии", en: "Technology", az: "Texnologiya" },
  healthcare: { ru: "Здравоохранение", en: "Healthcare", az: "Səhiyyə" },
  "health care": { ru: "Здравоохранение", en: "Healthcare", az: "Səhiyyə" },
  energy: { ru: "Энергетика", en: "Energy", az: "Enerji" },
  industrials: { ru: "Промышленность", en: "Industrials", az: "Sənaye" },
  "consumer discretionary": { ru: "Потреб. цикличные", en: "Consumer Discretionary", az: "İstehlak (tsiklik)" },
  "consumer cyclical": { ru: "Потреб. цикличные", en: "Consumer Cyclical", az: "İstehlak (tsiklik)" },
  "consumer staples": { ru: "Потреб. товары", en: "Consumer Staples", az: "Əsas istehlak" },
  "consumer defensive": { ru: "Потреб. товары", en: "Consumer Defensive", az: "Əsas istehlak" },
  communication: { ru: "Коммуникации", en: "Communications", az: "Kommunikasiya" },
  communications: { ru: "Коммуникации", en: "Communications", az: "Kommunikasiya" },
  "communication services": { ru: "Коммуникации", en: "Communication Services", az: "Kommunikasiya" },
  materials: { ru: "Материалы", en: "Materials", az: "Materiallar" },
  "basic materials": { ru: "Материалы", en: "Materials", az: "Materiallar" },
  utilities: { ru: "Коммунальные", en: "Utilities", az: "Kommunal" },
  "real estate": { ru: "Недвижимость", en: "Real Estate", az: "Daşınmaz əmlak" },
  semiconductors: { ru: "Полупроводники", en: "Semiconductors", az: "Yarımkeçiricilər" },
  metals: { ru: "Металлы", en: "Metals", az: "Metallar" },
  "precious metals": { ru: "Драгметаллы", en: "Precious Metals", az: "Qiymətli metallar" },
  agriculture: { ru: "Агро", en: "Agriculture", az: "Kənd təsərrüfatı" },
  majors: { ru: "Мажоры", en: "Majors", az: "Əsas cütlüklər" },
  crosses: { ru: "Кроссы", en: "Crosses", az: "Kross cütlüklər" },
  indices: { ru: "Индексы", en: "Indices", az: "İndekslər" },
  commodities: { ru: "Сырьё", en: "Commodities", az: "Əmtəə" },
  crypto: { ru: "Крипто", en: "Crypto", az: "Kripto" },
  other: { ru: "Прочее", en: "Other", az: "Digər" },
};

function localizeSectorName(raw: string, lang: LanguageMode): string {
  const clean = String(raw || "").trim();
  if (!clean) return "";
  const entry = SECTOR_LABELS[clean.toLowerCase()];
  if (!entry) return clean;
  return entry[lang] || entry.en;
}

export interface TreemapItem {
  ticker: string;
  canonical_symbol?: string;
  name: string;
  price: number | null;
  change_pct: number;
  market_cap: number | null;
  volume: number | null;
  weight: number;
  live: boolean;
}

export interface TreemapSector {
  sector: string;
  items: TreemapItem[];
}

function useIsLightTheme(): boolean {
  const resolved = usePreferencesStore((s) => s.resolvedThemeMode);
  const [domLight, setDomLight] = useState(() => getResolvedThemeMode() === "light");

  useEffect(() => {
    const sync = () => setDomLight(getResolvedThemeMode() === "light");
    sync();
    const obs = new MutationObserver(sync);
    obs.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "class"] });
    return () => obs.disconnect();
  }, [resolved]);

  return resolved === "light" || domLight;
}

/** Discrete institutional color scale synchronized with dark/light theme */
function getDiscreteTileColor(pct: number, isLight: boolean): string {
  if (pct <= -5) return isLight ? "#BE123C" : "#991B1B";
  if (pct <= -2) return isLight ? "#E11D48" : "#DC2626";
  if (pct <= -0.35) return isLight ? "#FB7185" : "#7F1D1D";
  if (pct < 0.35) return isLight ? "#E2E8F0" : "#1E293B";
  if (pct < 2) return isLight ? "#34D399" : "#14532D";
  if (pct < 5) return isLight ? "#059669" : "#16A34A";
  return isLight ? "#047857" : "#15803D";
}

function fmtCompact(val: number | null | undefined): string {
  if (!val || !Number.isFinite(val)) return "—";
  if (val >= 1e12) return `$${(val / 1e12).toFixed(2)}T`;
  if (val >= 1e9) return `$${(val / 1e9).toFixed(2)}B`;
  if (val >= 1e6) return `$${(val / 1e6).toFixed(1)}M`;
  return `$${val.toLocaleString("en-US")}`;
}

export function EChartsTreemap({
  sectors,
  liveQuotes,
  onSelectSymbol,
}: {
  sectors: TreemapSector[];
  liveQuotes: Record<string, LiveRowQuote>;
  onSelectSymbol: (canonicalSymbol: string) => void;
}) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const chartRef = useRef<echarts.ECharts | null>(null);
  const onSelectRef = useRef(onSelectSymbol);
  onSelectRef.current = onSelectSymbol;
  const isLight = useIsLightTheme();
  const language = useTerminalStore((s) => s.language);

  // Build ECharts hierarchical treemap data
  const treeData = useMemo(() => {
    const pal = getChartPalette(isLight ? "light" : "dark");
    const tileBorder = isLight ? "#FFFFFF" : "#0B0E14";
    const neutralTextColor = pal.textPrimary;

    return sectors.map((sec) => {
      const sectorLabel = localizeSectorName(sec.sector, language);
      return {
        name: sectorLabel,
        isSectorNode: true,
        itemStyle: {
          color: isLight ? "#F1F5F9" : "#11161F",
          borderColor: isLight ? "#CBD5E1" : "#1E2634",
        },
        children: sec.items.map((item) => {
          const canon = item.canonical_symbol || item.ticker.replace("-USD", "USD").replace("=X", "").replace("=F", "");
          const lq = liveQuotes[canon] || liveQuotes[item.ticker];
          const price = lq?.price ?? item.price;
          const rawPct =
            lq && typeof lq.changePct === "number" && Number.isFinite(lq.changePct)
              ? lq.changePct
              : item.change_pct;
          const pct = Math.abs(rawPct) < 0.005 ? 0 : rawPct;
          const vol = lq?.volume24h ?? item.volume;
          const bg = getDiscreteTileColor(pct, isLight);
          const isNeutral = Math.abs(pct) < 0.35;

          return {
            name: item.ticker.replace("-USD", "").replace("=X", "").replace("=F", ""),
            value: Math.max(1, Number(item.weight || 10)),
            canonicalSymbol: canon,
            fullName: item.name,
            sectorName: sectorLabel,
            price,
            changePct: pct,
            volume: vol,
            marketCap: item.market_cap,
            itemStyle: {
              color: bg,
              borderColor: tileBorder,
              borderWidth: 1,
            },
            label: {
              color: isNeutral ? neutralTextColor : "#FFFFFF",
            },
          };
        }),
      };
    });
  }, [sectors, liveQuotes, isLight, language]);

  // Initialize ECharts instance once + resize observer
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const chart = echarts.init(el);
    chartRef.current = chart;

    chart.on("click", (params: unknown) => {
      const p = params as { data?: { canonicalSymbol?: string } };
      if (p.data?.canonicalSymbol) {
        onSelectRef.current(p.data.canonicalSymbol);
      }
    });

    const stopResize = observeResizeRaf(el, () => chart.resize());

    return () => {
      stopResize();
      chart.dispose();
      chartRef.current = null;
    };
  }, []);

  // In-place update synchronized with Dark <-> Light theme (zero black canvas in light mode)
  useEffect(() => {
    const chart = chartRef.current;
    if (!chart) return;

    const pal = getChartPalette(isLight ? "light" : "dark");
    const canvasGap = isLight ? "#E2E8F0" : "#0B0E14";
    const sectorHeaderBg = isLight ? "#F1F5F9" : "#11161F";

    chart.setOption(
      {
        backgroundColor: "transparent",
        animation: false,
        tooltip: {
          confine: true,
          enterable: false,
          transitionDuration: 0,
          renderMode: "html",
          backgroundColor: pal.bgPanel,
          borderColor: pal.borderStrong,
          borderWidth: 1,
          padding: [8, 10],
          extraCssText: "border-radius: 4px; box-shadow: none; pointer-events: none;",
          textStyle: {
            color: pal.textPrimary,
            fontSize: 11,
            fontFamily: pal.fontSans,
          },
          formatter: (params: unknown) => {
            const p = params as {
              name?: string;
              data?: {
                fullName?: string;
                sectorName?: string;
                price?: number | null;
                changePct?: number;
                volume?: number | null;
                canonicalSymbol?: string;
              };
            };
            const d = p.data;
            if (!d?.canonicalSymbol) {
              return `<div style="font-weight:600;color:${pal.textPrimary}">${p.name ?? ""}</div>`;
            }
            const pct = Number(d.changePct ?? 0);
            const pctColor = pct > 0 ? pal.bull : pct < 0 ? pal.bear : pal.textMuted;
            const pxStr =
              d.price !== null && d.price !== undefined
                ? `$${Number(d.price).toLocaleString("en-US", { maximumFractionDigits: d.price < 10 ? 4 : 2 })}`
                : "—";
            return `
              <div style="min-width:176px;font-variant-numeric:tabular-nums">
                <div style="display:flex;justify-content:space-between;gap:12px;align-items:baseline;margin-bottom:4px">
                  <span style="font-weight:700;font-size:12px;font-family:${pal.fontMono}">${p.name}</span>
                  <span style="font-weight:700;font-family:${pal.fontMono};color:${pctColor}">${pct >= 0 ? "+" : ""}${pct.toFixed(2)}%</span>
                </div>
                <div style="color:${pal.textMuted};font-size:10px;margin-bottom:6px">${d.fullName ?? ""} · ${d.sectorName ?? ""}</div>
                <div style="display:flex;justify-content:space-between;font-size:11px;margin-bottom:2px">
                  <span style="color:${pal.textMuted}">Цена:</span>
                  <span style="font-weight:600;font-family:${pal.fontMono}">${pxStr}</span>
                </div>
                <div style="display:flex;justify-content:space-between;font-size:11px;margin-bottom:6px">
                  <span style="color:${pal.textMuted}">Объём 24ч:</span>
                  <span style="font-weight:600;font-family:${pal.fontMono}">${fmtCompact(d.volume)}</span>
                </div>
                <div style="border-top:1px solid ${pal.borderSubtle};padding-top:4px;font-size:10px;color:${pal.blue}">
                  Клик — открыть график ${d.canonicalSymbol}
                </div>
              </div>
            `;
          },
        },
        series: [
          {
            type: "treemap",
            roam: false,
            nodeClick: false,
            breadcrumb: { show: false },
            left: 2,
            right: 2,
            top: 2,
            bottom: 2,
            label: {
              show: true,
              position: "inside",
              fontFamily: pal.fontMono,
              formatter: (params: unknown) => {
                const p = params as {
                  name?: string;
                  data?: { canonicalSymbol?: string; isSectorNode?: boolean; changePct?: number };
                };
                if (p.data?.isSectorNode || !p.data?.canonicalSymbol) {
                  return String(p.name ?? "");
                }
                const rawPct = Number(p.data?.changePct ?? 0);
                const pct = Math.abs(rawPct) < 0.005 ? 0 : rawPct;
                const sign = pct > 0 ? "+" : "";
                return `{sym|${p.name ?? ""}}\n{pct|${sign}${pct.toFixed(2)}%}`;
              },
              rich: {
                sym: {
                  fontSize: 12,
                  fontWeight: 700,
                  lineHeight: 16,
                  fontFamily: pal.fontMono,
                },
                pct: {
                  fontSize: 10,
                  fontWeight: 600,
                  lineHeight: 14,
                  fontFamily: pal.fontMono,
                },
              },
            },
            upperLabel: {
              show: true,
              height: 22,
              color: pal.textPrimary,
              backgroundColor: sectorHeaderBg,
              fontFamily: pal.fontSans,
              fontSize: 11,
              fontWeight: 700,
              padding: [2, 6],
              formatter: (params: unknown) => String((params as { name?: string })?.name ?? ""),
            },
            itemStyle: {
              borderColor: canvasGap,
              borderWidth: 2,
              gapWidth: 2,
            },
            levels: [
              {
                itemStyle: {
                  borderColor: canvasGap,
                  borderWidth: 2,
                  gapWidth: 3,
                  color: canvasGap,
                },
                upperLabel: { show: false },
              },
              {
                itemStyle: {
                  borderColor: pal.borderSubtle,
                  borderWidth: 1,
                  gapWidth: 2,
                },
                upperLabel: {
                  show: true,
                  height: 22,
                  color: pal.textPrimary,
                  backgroundColor: sectorHeaderBg,
                  fontFamily: pal.fontSans,
                  fontSize: 11,
                  fontWeight: 700,
                  padding: [2, 6],
                  formatter: (params: unknown) => String((params as { name?: string })?.name ?? ""),
                },
              },
            ],
            data: treeData,
          },
        ],
      },
      true,
    );
  }, [treeData, isLight]);

  return <div ref={containerRef} className="h-full w-full min-h-[480px] bg-transparent" />;
}
