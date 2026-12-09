import { useCallback, useEffect, useRef, useState } from "react";

import { Activity, Upload } from "lucide-react";

import * as echarts from "@/lib/echarts";
import { TerminalSkeleton } from "@/components/core";
import { notify } from "@/components/ui/toast";
import { apiRequest } from "@/framework/api-client";
import { usePreferencesStore } from "@/stores/preferences/preferences-provider";

interface LiquidityBucket {
  bucket_utc: string;
  session: string;
  p50_spread: number;
  p90_spread: number;
  p50_pts: number;
  p90_pts: number;
  ticks_per_min: number;
  stale_pct: number;
  independent_days: number;
  samples: number;
}

interface TpoBin {
  price_mid: number;
  price_low: number;
  price_high: number;
  time_sec: number;
  share_pct: number;
  is_poc: boolean;
}

interface ExecHorizon {
  horizon: string;
  horizon_ms: number;
  samples: number;
  buy_p50: number | null;
  buy_mean: number | null;
  buy_p50_bps: number | null;
  buy_positive_pct: number | null;
  sell_p50: number | null;
  sell_mean: number | null;
  sell_p50_bps: number | null;
  sell_positive_pct: number | null;
}

interface LiquidityProfileResponse {
  symbol: string;
  tick_count: number;
  independent_days: number;
  tick_activity_is_cfd: boolean;
  volume_disclaimer: string;
  current_spread: number | null;
  current_spread_pts: number | null;
  current_spread_percentile: number | null;
  overall_p50_spread: number | null;
  overall_p90_spread: number | null;
  overall_p50_pts?: number | null;
  overall_p90_pts?: number | null;
  overall_stale_pct: number | null;
  buckets_5m: LiquidityBucket[];
  tpo_profile: TpoBin[];
  tpo_poc: number | null;
  executable_horizons: ExecHorizon[];
  sources: Array<{ source: string; count: number }>;
}

export function ExecutableLiquidityPanel({ symbol }: { symbol: string }) {
  const themeMode = usePreferencesStore((s) => s.resolvedThemeMode);
  const isLight = themeMode === "light";
  const [data, setData] = useState<LiquidityProfileResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [uploading, setUploading] = useState(false);
  const chartRef = useRef<HTMLDivElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const loadProfile = useCallback(async () => {
    if (!symbol) return;
    setLoading(true);
    try {
      const res = await apiRequest<LiquidityProfileResponse>(
        `/quant-lab/liquidity-profile/${encodeURIComponent(symbol)}`,
      );
      setData(res);
    } catch {
      setData(null);
    } finally {
      setLoading(false);
    }
  }, [symbol]);

  useEffect(() => {
    void loadProfile();
  }, [loadProfile]);

  useEffect(() => {
    const el = chartRef.current;
    if (!el || !data || data.buckets_5m.length === 0) return;

    const chart = echarts.init(el);
    const axisColor = isLight ? "#475569" : "#8995A8";
    const gridColor = isLight ? "#E2E8F0" : "#1E2634";
    const tooltipBg = isLight ? "#FFFFFF" : "#11161F";
    const tooltipBorder = isLight ? "#CBD5E1" : "#2C3649";
    const tooltipText = isLight ? "#0F172A" : "#E5ECF6";

    const xLabels = data.buckets_5m.map((b) => b.bucket_utc);
    const p50Series = data.buckets_5m.map((b) => b.p50_pts);
    const p90Series = data.buckets_5m.map((b) => b.p90_pts);

    chart.setOption({
      backgroundColor: "transparent",
      animation: false,
      grid: { left: 46, right: 16, top: 24, bottom: 26 },
      tooltip: {
        trigger: "axis",
        backgroundColor: tooltipBg,
        borderColor: tooltipBorder,
        borderWidth: 1,
        textStyle: { color: tooltipText, fontSize: 11, fontFamily: "IBM Plex Mono, monospace" },
        formatter: (params: Array<{ dataIndex?: number }>) => {
          const idx = params[0]?.dataIndex ?? 0;
          const b = data.buckets_5m[idx];
          if (!b) return "";
          return [
            `<b>${b.bucket_utc} UTC</b> · ${b.session}`,
            `p50 спред: <b>${b.p50_pts.toFixed(1)} pts</b> (${b.p50_spread})`,
            `p90 спред: <b>${b.p90_pts.toFixed(1)} pts</b> (${b.p90_spread})`,
            `Тики/мин (CFD): ${b.ticks_per_min} · Устаревших: ${b.stale_pct}%`,
            `Независимых дней: ${b.independent_days} (тиков: ${b.samples})`,
          ].join("<br/>");
        },
      },
      legend: {
        top: 0,
        right: 8,
        textStyle: { color: axisColor, fontSize: 11 },
        data: ["p50 спред (pts)", "p90 спред (pts)"],
      },
      xAxis: {
        type: "category",
        data: xLabels,
        axisLine: { lineStyle: { color: gridColor } },
        axisLabel: { color: axisColor, fontSize: 10, fontFamily: "IBM Plex Mono, monospace" },
      },
      yAxis: {
        type: "value",
        name: "pts",
        nameTextStyle: { color: axisColor, fontSize: 10 },
        splitLine: { lineStyle: { color: gridColor } },
        axisLabel: { color: axisColor, fontSize: 10, fontFamily: "IBM Plex Mono, monospace" },
      },
      series: [
        {
          name: "p50 спред (pts)",
          type: "line",
          data: p50Series,
          smooth: false,
          showSymbol: false,
          lineStyle: { color: "#2563EB", width: 1.75 },
        },
        {
          name: "p90 спред (pts)",
          type: "line",
          data: p90Series,
          smooth: false,
          showSymbol: false,
          lineStyle: { color: "#D97706", width: 1.5, type: "dashed" },
        },
      ],
    });

    const onResize = () => chart.resize();
    window.addEventListener("resize", onResize);
    return () => {
      window.removeEventListener("resize", onResize);
      try {
        chart.dispose();
      } catch {
        // ignore unmount race
      }
    };
  }, [data, isLight]);

  const handleZipUpload = async (file: File | undefined) => {
    if (!file) return;
    setUploading(true);
    try {
      const formData = new FormData();
      formData.append("file", file);
      const res = await fetch(`/api/v1/quant-lab/liquidity-profile/${encodeURIComponent(symbol)}/upload-exness-zip`, {
        method: "POST",
        credentials: "include",
        body: formData,
      });
      if (!res.ok) {
        const errBody = await res.json().catch(() => ({}));
        throw new Error(errBody.detail || `HTTP ${res.status}`);
      }
      const json = (await res.json()) as { imported_ticks: number; total_stored_ticks: number };
      notify.success(
        "Архив тиков Exness загружен",
        `Импортировано ${json.imported_ticks.toLocaleString("ru-RU")} тиков (всего: ${json.total_stored_ticks.toLocaleString("ru-RU")})`,
      );
      void loadProfile();
    } catch (err) {
      notify.error("Ошибка загрузки архива тиков", err instanceof Error ? err.message : "Проверьте формат ZIP/CSV");
    } finally {
      setUploading(false);
      if (fileInputRef.current) fileInputRef.current.value = "";
    }
  };

  if (loading && !data) {
    return (
      <div className="space-y-2 p-2">
        <TerminalSkeleton className="h-14 w-full" />
        <TerminalSkeleton className="h-44 w-full" />
      </div>
    );
  }

  return (
    <div className="space-y-2 p-1.5 text-[12px]">
      {/* Header & KPI bar */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5">
        <div className="flex flex-wrap items-center gap-3 font-mono tabular-nums">
          <span className="inline-flex items-center gap-1.5 font-sans font-semibold text-[var(--text-primary)]">
            <Activity className="size-3.5 text-[var(--color-primary)]" />
            Исполнимая ликвидность ({symbol})
          </span>
          <span className="text-[11.5px] text-[var(--text-secondary)]">
            Текущий спред:{" "}
            <strong className="text-[var(--text-primary)]">
              {data?.current_spread_pts !== null && data?.current_spread_pts !== undefined
                ? `${data.current_spread_pts.toFixed(1)} pts`
                : "—"}
            </strong>
            {data?.current_spread_percentile !== null && data?.current_spread_percentile !== undefined ? (
              <span
                className="ml-1.5 rounded-[2px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-1.5 py-px text-[10.5px]"
                style={{
                  color:
                    data.current_spread_percentile >= 80
                      ? "var(--color-loss)"
                      : data.current_spread_percentile <= 35
                        ? "var(--color-profit)"
                        : "var(--color-warning)",
                }}
              >
                p{data.current_spread_percentile.toFixed(0)}
              </span>
            ) : null}
          </span>
          <span className="text-[11.5px] text-[var(--text-secondary)]">
            Независимых дней:{" "}
            <strong className="text-[var(--text-primary)]">{data?.independent_days ?? 0}</strong>
          </span>
          <span className="text-[11.5px] text-[var(--text-secondary)]">
            Тиков:{" "}
            <strong className="text-[var(--text-primary)]">
              {(data?.tick_count ?? 0).toLocaleString("ru-RU")}
            </strong>
          </span>
          <span className="text-[11.5px] text-[var(--text-secondary)]">
            Устаревших (&gt;5с): {data?.overall_stale_pct ?? 0}%
          </span>
        </div>

        <div className="flex items-center gap-2">
          <input
            ref={fileInputRef}
            type="file"
            accept=".zip,.csv"
            className="hidden"
            onChange={(e) => void handleZipUpload(e.target.files?.[0])}
          />
          <button
            type="button"
            disabled={uploading}
            onClick={() => fileInputRef.current?.click()}
            className="ht-btn ht-pressable"
          >
            <Upload className="size-3.5" />
            {uploading ? "Импорт…" : "Импорт Exness ZIP/CSV"}
          </button>
        </div>
      </div>

      {!data || data.tick_count === 0 ? (
        <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-6 text-center text-[12px] text-[var(--text-secondary)]">
          Нет накопленных Bid/Ask тиков для {symbol}. Дождитесь тиков от mt5-market-feeder или загрузите бесплатный ZIP Exness Bid/Ask.
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-2 xl:grid-cols-12">
          {/* 5-min DST Spread Chart */}
          <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2 xl:col-span-6">
            <div className="mb-1 flex items-center justify-between text-[11px]">
              <span className="font-semibold uppercase tracking-wider text-[var(--text-secondary)]">
                5-мин профиль спреда (London / NY с учётом DST)
              </span>
              <span className="font-mono text-[10.5px] text-[var(--text-secondary)]">
                p50: {data.overall_p50_pts ?? "—"} · p90: {data.overall_p90_pts ?? "—"} pts
              </span>
            </div>
            <div ref={chartRef} className="h-[190px] w-full" />
            <div className="mt-1 text-[10.5px] text-[var(--text-secondary)]">{data.volume_disclaimer}</div>
          </div>

          {/* Executable Horizons 5s / 1m / 5m */}
          <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2 xl:col-span-4">
            <div className="mb-1.5 text-[11px] font-semibold uppercase tracking-wider text-[var(--text-secondary)]">
              Исполнимый результат (реальные Bid/Ask тики)
            </div>
            <table className="w-full text-[11.5px]">
              <thead>
                <tr className="border-b border-[var(--border-subtle)] text-[10px] uppercase text-[var(--text-secondary)]">
                  <th className="py-1 text-left">Горизонт</th>
                  <th className="py-1 text-right">BUY p50 (bps)</th>
                  <th className="py-1 text-right">SELL p50 (bps)</th>
                  <th className="py-1 text-right">Выборка</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border-subtle)] font-mono tabular-nums">
                {data.executable_horizons.map((h) => (
                  <tr key={h.horizon}>
                    <td className="py-1.5 font-semibold text-[var(--text-primary)]">{h.horizon}</td>
                    <td
                      className="py-1.5 text-right"
                      style={{
                        color:
                          h.buy_p50_bps === null
                            ? "var(--text-secondary)"
                            : h.buy_p50_bps >= 0
                              ? "var(--color-profit)"
                              : "var(--color-loss)",
                      }}
                    >
                      {h.buy_p50_bps !== null ? `${h.buy_p50_bps >= 0 ? "+" : ""}${h.buy_p50_bps.toFixed(2)}` : "—"}
                    </td>
                    <td
                      className="py-1.5 text-right"
                      style={{
                        color:
                          h.sell_p50_bps === null
                            ? "var(--text-secondary)"
                            : h.sell_p50_bps >= 0
                              ? "var(--color-profit)"
                              : "var(--color-loss)",
                      }}
                    >
                      {h.sell_p50_bps !== null ? `${h.sell_p50_bps >= 0 ? "+" : ""}${h.sell_p50_bps.toFixed(2)}` : "—"}
                    </td>
                    <td className="py-1.5 text-right text-[var(--text-secondary)]">{h.samples}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <div className="mt-2 text-[10.5px] text-[var(--text-secondary)]">
              BUY = Bid(t+h) − Ask(t) · SELL = Bid(t) − Ask(t+h)
            </div>
          </div>

          {/* Compact TPO mid-price profile */}
          <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2 xl:col-span-2">
            <div className="mb-1 flex items-center justify-between text-[11px]">
              <span className="font-semibold uppercase tracking-wider text-[var(--text-secondary)]">TPO Mid</span>
              <span className="font-mono text-[10.5px] text-[var(--color-warning)] tabular-nums">
                POC {data.tpo_poc ?? "—"}
              </span>
            </div>
            <div className="pro-scroll max-h-[195px] space-y-0.5 overflow-y-auto font-mono text-[10px] tabular-nums">
              {[...data.tpo_profile]
                .reverse()
                .slice(0, 16)
                .map((bin, idx) => (
                  <div key={idx} className="flex items-center gap-1.5">
                    <span className="w-14 shrink-0 text-right text-[var(--text-secondary)]">
                      {bin.price_mid.toFixed(2)}
                    </span>
                    <div className="h-2.5 flex-1 overflow-hidden rounded-[2px] bg-[var(--bg-toolbar)]">
                      <div
                        className="h-full"
                        style={{
                          width: `${Math.min(100, Math.max(2, bin.share_pct * 3))}%`,
                          backgroundColor: bin.is_poc ? "var(--color-warning)" : "var(--color-primary)",
                        }}
                      />
                    </div>
                  </div>
                ))}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
