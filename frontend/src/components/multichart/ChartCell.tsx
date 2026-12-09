import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";

import { type Chart, dispose, init, type KLineData } from "klinecharts";
import { BellPlus, Layers, Lock, Maximize2, Minimize2, Unlock, X } from "lucide-react";

import { ChartSkeleton, DropSelect } from "@/components/core";
import { notify } from "@/components/ui/toast";
import { apiRequest } from "@/framework/api-client";
import { marketWsHub } from "@/framework/open-market-ws";
import { soundEngine } from "@/framework/sound-engine";
import { getKLineChartThemeStyles, getResolvedThemeMode } from "@/lib/chart-theme";
import { observeResizeRaf } from "@/lib/motion";
import { usePreferencesStore } from "@/stores/preferences/preferences-provider";

export type ChartTimeframe = "M1" | "M5" | "M15" | "H1" | "H4" | "D1";

export interface ChartCellConfig {
  id: string;
  symbol: string;
  timeframe: ChartTimeframe;
  indicators: string[];
  showMt5Zones: boolean;
}

export interface LiveQuoteSnapshot {
  price?: number | null;
  changePct?: number | null;
  source?: string | null;
}

export interface PaperTradeOverlay {
  side: "BUY" | "SELL";
  entryPrice: number;
  slPrice: number;
  tpPrice: number;
}

export interface CrosshairSyncEvent {
  sourceId: string;
  timestamp: number;
}

export interface ZoomSyncEvent {
  sourceId: string;
  barSpace: number;
  timestamp?: number;
}

const TIMEFRAMES: ChartTimeframe[] = ["M1", "M5", "M15", "H1", "H4", "D1"];
const TF_SECONDS: Record<ChartTimeframe, number> = {
  M1: 60,
  M5: 300,
  M15: 900,
  H1: 3600,
  H4: 14400,
  D1: 86400,
};

export const MULTICHART_TICKERS = [
  "XAUUSD",
  "XAGUSD",
  "USTEC",
  "US500",
  "US30",
  "DXY",
  "BTCUSD",
  "ETHUSD",
  "SOLUSD",
  "BNBUSD",
  "EURUSD",
  "GBPUSD",
  "USDJPY",
  "USOIL",
];

function getPrecision(sym: string): number {
  const s = sym.toUpperCase();
  if (s.endsWith("JPY")) return 3;
  if (["EURUSD", "GBPUSD", "AUDUSD", "NZDUSD", "USDCAD", "USDCHF"].includes(s)) return 5;
  return 2;
}

interface RawBar {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume?: number;
}

interface Mt5ZonePoint {
  fair_px?: number | null;
  buy_zone?: number | null;
  sell_zone?: number | null;
}

interface ChartCellProps {
  cell: ChartCellConfig;
  isActive: boolean;
  isMaximized: boolean;
  canClose: boolean;
  liveQuote?: LiveQuoteSnapshot;
  // Sync props
  syncCrosshair: boolean;
  syncZoom: boolean;
  crosshairEvent: CrosshairSyncEvent | null;
  zoomEvent: ZoomSyncEvent | null;
  onBroadcastCrosshair: (ev: CrosshairSyncEvent) => void;
  onBroadcastZoom: (ev: ZoomSyncEvent) => void;
  // Replay props
  replayActive: boolean;
  replayPickingStart: boolean;
  replayStartTs: number | null;
  replayCursorTs: number | null;
  paperTrade: PaperTradeOverlay | null;
  onReplayBarsReady?: (cellId: string, bars: KLineData[]) => void;
  onReplayPickStart?: (timestamp: number) => void;
  // Actions
  onSelect: () => void;
  onChangeSymbol: (symbol: string) => void;
  onChangeTimeframe: (tf: ChartTimeframe) => void;
  onToggleIndicator: (ind: string) => void;
  onToggleMt5Zones: () => void;
  onToggleMaximize: () => void;
  onClose: () => void;
}

export const ChartCell = memo(function ChartCell({
  cell,
  isActive,
  isMaximized,
  canClose,
  liveQuote,
  syncCrosshair,
  syncZoom,
  crosshairEvent,
  zoomEvent,
  onBroadcastCrosshair,
  onBroadcastZoom,
  replayActive,
  replayPickingStart,
  replayStartTs,
  replayCursorTs,
  paperTrade,
  onReplayBarsReady,
  onReplayPickStart,
  onSelect,
  onChangeSymbol,
  onChangeTimeframe,
  onToggleIndicator,
  onToggleMt5Zones,
  onToggleMaximize,
  onClose,
}: ChartCellProps) {
  const resolvedTheme = usePreferencesStore((s) => s.resolvedThemeMode);
  const [domTheme, setDomTheme] = useState<"dark" | "light">(() => getResolvedThemeMode());

  useEffect(() => {
    const sync = () => setDomTheme(getResolvedThemeMode());
    sync();
    const obs = new MutationObserver(sync);
    obs.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "class"] });
    return () => obs.disconnect();
  }, [resolvedTheme]);

  const effectiveTheme: "dark" | "light" = resolvedTheme === "light" || domTheme === "light" ? "light" : "dark";

  const containerRef = useRef<HTMLDivElement | null>(null);
  const chartRef = useRef<Chart | null>(null);
  const fullBarsRef = useRef<KLineData[]>([]);
  const activeBarsRef = useRef<KLineData[]>([]);
  const lastBarRef = useRef<KLineData | null>(null);
  const barCallbackRef = useRef<((data: KLineData) => void) | null>(null);
  const rafRef = useRef<number | null>(null);
  const lastZoneAlertRef = useRef<number>(0);

  const [loading, setLoading] = useState(true);
  const [historyStatus, setHistoryStatus] = useState<"loading" | "ready" | "empty" | "error">("loading");
  const [autoFollow, setAutoFollow] = useState(true);
  const [zones, setZones] = useState<Mt5ZonePoint | null>(null);
  const [syncCrossTs, setSyncCrossTs] = useState<number | null>(null);

  const tickerOptions = useMemo(
    () => MULTICHART_TICKERS.map((s) => ({ value: s, label: s })),
    [],
  );

  const tfToPeriod = useCallback((tf: ChartTimeframe) => {
    switch (tf) {
      case "M1":
        return { span: 1, type: "minute" as const };
      case "M5":
        return { span: 5, type: "minute" as const };
      case "M15":
        return { span: 15, type: "minute" as const };
      case "H1":
        return { span: 1, type: "hour" as const };
      case "H4":
        return { span: 4, type: "hour" as const };
      case "D1":
        return { span: 1, type: "day" as const };
    }
  }, []);

  // Initialize KLineChart v10 instance once with DataLoader
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const chart = init(el, {
      styles: getKLineChartThemeStyles(effectiveTheme),
    });
    chart?.setTimezone("UTC");
    chart?.setOffsetRightDistance(52);
    chart?.setDataLoader({
      getBars: ({ callback }) => {
        callback(activeBarsRef.current, false);
      },
      subscribeBar: ({ callback }) => {
        barCallbackRef.current = callback;
      },
      unsubscribeBar: () => {
        barCallbackRef.current = null;
      },
    });
    chartRef.current = chart;

    const stopResize = observeResizeRaf(el, () => {
      chartRef.current?.resize();
    });

    return () => {
      stopResize();
      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
      barCallbackRef.current = null;
      dispose(el);
      chartRef.current = null;
    };
  }, []);

  // Instant Dark <-> Light Theme sync
  useEffect(() => {
    chartRef.current?.setStyles(getKLineChartThemeStyles(effectiveTheme));
  }, [effectiveTheme]);

  // Fetch market-only history (strictly bypassing MT5 Bridge for market candles)
  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setHistoryStatus("loading");
    apiRequest<{
      bars?: RawBar[];
      source?: string;
      mt5_zones_series?: Mt5ZonePoint[];
    }>(`/charts/${encodeURIComponent(cell.symbol)}?timeframe=${cell.timeframe}&limit=400&market_only=true`)
      .then((res) => {
        if (cancelled) return;
        const bars: KLineData[] = (res.bars || [])
          .filter((b) => Number.isFinite(b.time) && Number.isFinite(b.close))
          .map((b) => ({
            timestamp: b.time > 1e12 ? b.time : b.time * 1000,
            open: b.open,
            high: b.high,
            low: b.low,
            close: b.close,
            volume: b.volume ?? 0,
          }))
          .sort((a, b) => a.timestamp - b.timestamp);

        fullBarsRef.current = bars;
        activeBarsRef.current = bars;
        lastBarRef.current = bars.length ? { ...bars[bars.length - 1] } : null;
        setHistoryStatus(bars.length > 0 ? "ready" : "empty");

        const zSeries = res.mt5_zones_series || [];
        setZones(zSeries.length ? zSeries[zSeries.length - 1] : null);

        const chart = chartRef.current;
        if (chart) {
          chart.setSymbol({
            ticker: cell.symbol,
            pricePrecision: getPrecision(cell.symbol),
            volumePrecision: 2,
          });
          chart.setPeriod(tfToPeriod(cell.timeframe));
          chart.resetData();
          if (autoFollow && bars.length > 0) {
            chart.scrollToRealTime(120);
          }
        }
        onReplayBarsReady?.(cell.id, bars);
      })
      .catch(() => {
        if (!cancelled) {
          fullBarsRef.current = [];
          activeBarsRef.current = [];
          lastBarRef.current = null;
          setHistoryStatus("error");
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [cell.symbol, cell.timeframe, cell.id, tfToPeriod]);

  // Indicators sync (all OFF by default)
  useEffect(() => {
    const chart = chartRef.current;
    if (!chart) return;
    const managed = ["EMA", "BOLL", "VOL", "RSI"];
    for (const name of managed) {
      const want = cell.indicators.includes(name);
      const isMain = name === "EMA" || name === "BOLL";
      chart.removeIndicator({ name });
      if (want) {
        chart.createIndicator(isMain ? { name, paneId: "candle_pane" } : name, isMain);
      }
    }
  }, [cell.indicators]);

  // MT5 Zones, Replay Start Line, & Replay Paper Trade overlays
  useEffect(() => {
    const chart = chartRef.current;
    if (!chart) return;
    chart.removeOverlay({ groupId: "mt5_zones" });
    chart.removeOverlay({ groupId: "replay_trade" });
    chart.removeOverlay({ groupId: "replay_start" });

    if (cell.showMt5Zones && zones) {
      const addLine = (val: number | null | undefined, color: string, label: string) => {
        if (!val || !Number.isFinite(val)) return;
        chart.createOverlay({
          name: "priceLine",
          groupId: "mt5_zones",
          lock: true,
          points: [{ value: val }],
          extendData: label,
          styles: {
            line: { color, size: 1, style: "dashed" },
            text: { color: "#FFFFFF", backgroundColor: color, size: 10 },
          },
        });
      };
      addLine(zones.fair_px, "#D97706", "MT5 FAIR");
      addLine(zones.buy_zone, "#059669", "MT5 BUY ZONE");
      addLine(zones.sell_zone, "#E11D48", "MT5 SELL ZONE");
    }

    if (replayActive && replayStartTs && isActive) {
      chart.createOverlay({
        name: "verticalStraightLine",
        groupId: "replay_start",
        lock: true,
        points: [{ timestamp: replayStartTs }],
        styles: {
          line: { color: "#D97706", size: 1.5, style: "dashed" },
        },
      });
    }

    if (replayActive && paperTrade && isActive) {
      const addTradeLine = (val: number, color: string, label: string) => {
        if (!Number.isFinite(val) || val <= 0) return;
        chart.createOverlay({
          name: "priceLine",
          groupId: "replay_trade",
          lock: true,
          points: [{ value: val }],
          extendData: label,
          styles: {
            line: { color, size: 1.5, style: "solid" },
            text: { color: "#FFFFFF", backgroundColor: color, size: 10 },
          },
        });
      };
      addTradeLine(paperTrade.entryPrice, "#2563EB", `REPLAY ${paperTrade.side}`);
      addTradeLine(paperTrade.slPrice, "#E11D48", "SL");
      addTradeLine(paperTrade.tpPrice, "#059669", "TP");
    }
  }, [cell.showMt5Zones, zones, replayActive, replayStartTs, paperTrade, isActive]);

  // Bar Replay slicing
  useEffect(() => {
    const chart = chartRef.current;
    if (!chart || fullBarsRef.current.length === 0) return;
    if (replayActive && replayCursorTs !== null) {
      const sliced = fullBarsRef.current.filter((b) => b.timestamp <= replayCursorTs);
      if (sliced.length > 0) {
        activeBarsRef.current = sliced;
        chart.resetData();
        if (autoFollow) chart.scrollToRealTime(0);
      }
    } else if (!replayActive) {
      activeBarsRef.current = fullBarsRef.current;
      chart.resetData();
      if (autoFollow) chart.scrollToRealTime(120);
    }
  }, [replayActive, replayCursorTs, autoFollow]);

  // Automatically promote visible Multichart cell symbol into Active Hot Lane (5-15ms cadence)
  useEffect(() => {
    if (replayActive || !cell.symbol) return;
    const unsub = marketWsHub.subscribeSymbol(cell.symbol, () => {}, { priority: "active" });
    return () => {
      unsub();
    };
  }, [cell.symbol, replayActive]);

  // Live /ws/market multiplexer tick update (ACTIVE priority, zero extra React re-render per tick, disabled during Replay)
  useEffect(() => {
    if (replayActive) return;
    const px = liveQuote?.price;
    if (!px || !Number.isFinite(px) || px <= 0) return;

    // MT5 Zone enter audio alert
    if (cell.showMt5Zones && zones) {
      const now = Date.now();
      const nearZone =
        (zones.buy_zone && Math.abs(px - zones.buy_zone) / px < 0.0005) ||
        (zones.sell_zone && Math.abs(px - zones.sell_zone) / px < 0.0005);
      if (nearZone && now - lastZoneAlertRef.current > 30_000) {
        lastZoneAlertRef.current = now;
        soundEngine.play("mt5ZoneEnter");
      }
    }

    if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
    rafRef.current = requestAnimationFrame(() => {
      const cb = barCallbackRef.current;
      const last = lastBarRef.current;
      if (!cb || !last) return;

      const bucketMs = TF_SECONDS[cell.timeframe] * 1000;
      const nowBucket = Math.floor(Date.now() / bucketMs) * bucketMs;
      let openedNewBar = false;

      if (nowBucket > last.timestamp) {
        openedNewBar = true;
        const nextBar: KLineData = {
          timestamp: nowBucket,
          open: px,
          high: px,
          low: px,
          close: px,
          volume: 0,
        };
        lastBarRef.current = nextBar;
        cb(nextBar);
      } else {
        const updated: KLineData = {
          ...last,
          high: Math.max(last.high, px),
          low: Math.min(last.low, px),
          close: px,
        };
        lastBarRef.current = updated;
        cb(updated);
      }

      if (autoFollow && openedNewBar) {
        chartRef.current?.scrollToRealTime(0);
      }
    });
  }, [liveQuote?.price, cell.timeframe, cell.showMt5Zones, zones, replayActive, autoFollow]);

  const isApplyingSyncRef = useRef(false);
  const syncUnlockTimerRef = useRef<number | null>(null);
  const lastBroadcastZoomRef = useRef<number>(0);

  useEffect(() => {
    return () => {
      if (syncUnlockTimerRef.current !== null) {
        window.clearTimeout(syncUnlockTimerRef.current);
      }
    };
  }, []);

  // Subscribe to Crosshair & Zoom events for Multi-Chart Sync (with strict re-entrancy guard)
  useEffect(() => {
    const chart = chartRef.current;
    if (!chart) return;

    const onCrosshair = (data: unknown) => {
      if (isApplyingSyncRef.current) return;
      const payload = data as { kLineData?: KLineData } | null;
      const ts = payload?.kLineData?.timestamp;
      if (!ts) return;
      if (syncCrosshair) {
        onBroadcastCrosshair({ sourceId: cell.id, timestamp: ts });
      }
    };

    const onZoom = () => {
      if (!syncZoom || isApplyingSyncRef.current) return;
      const now = performance.now();
      if (now - lastBroadcastZoomRef.current < 48) return;
      lastBroadcastZoomRef.current = now;
      const barSpace = chart.getBarSpace();
      const range = chart.getVisibleRange();
      const dataList = chart.getDataList();
      const rightBar = dataList[Math.min(dataList.length - 1, Math.max(0, range.to - 1))];
      onBroadcastZoom({
        sourceId: cell.id,
        barSpace: typeof barSpace === "number" ? barSpace : barSpace.bar,
        timestamp: rightBar?.timestamp,
      });
    };

    chart.subscribeAction("onCrosshairChange", onCrosshair);
    if (syncZoom) {
      chart.subscribeAction("onZoom", onZoom);
      chart.subscribeAction("onScroll", onZoom);
    }
    return () => {
      chart.unsubscribeAction("onCrosshairChange", onCrosshair);
      chart.unsubscribeAction("onZoom", onZoom);
      chart.unsubscribeAction("onScroll", onZoom);
    };
  }, [cell.id, syncCrosshair, syncZoom, onBroadcastCrosshair, onBroadcastZoom]);

  // Apply incoming Crosshair Sync from sibling cells
  useEffect(() => {
    if (!syncCrosshair || !crosshairEvent || crosshairEvent.sourceId === cell.id) {
      setSyncCrossTs(null);
      return;
    }
    setSyncCrossTs(crosshairEvent.timestamp);
  }, [syncCrosshair, crosshairEvent, cell.id]);

  // Apply incoming Zoom/Scroll Sync from sibling cells with hard re-entrancy lock
  useEffect(() => {
    const chart = chartRef.current;
    if (!chart || !syncZoom || !zoomEvent || zoomEvent.sourceId === cell.id) return;
    isApplyingSyncRef.current = true;
    try {
      const curSpaceObj = chart.getBarSpace();
      const curSpace = typeof curSpaceObj === "number" ? curSpaceObj : curSpaceObj.bar;
      if (Number.isFinite(zoomEvent.barSpace) && Math.abs(curSpace - zoomEvent.barSpace) > 0.25) {
        chart.setBarSpace(zoomEvent.barSpace);
      }
      if (zoomEvent.timestamp) {
        chart.scrollToTimestamp(zoomEvent.timestamp, 0);
      }
    } finally {
      if (syncUnlockTimerRef.current !== null) {
        window.clearTimeout(syncUnlockTimerRef.current);
      }
      syncUnlockTimerRef.current = window.setTimeout(() => {
        syncUnlockTimerRef.current = null;
        isApplyingSyncRef.current = false;
      }, 120);
    }
  }, [syncZoom, zoomEvent, cell.id]);

  // Click handler for Replay "Клик по свече"
  const handleChartClick = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      onSelect();
      if (!replayActive || !replayPickingStart) return;
      const chart = chartRef.current;
      const el = containerRef.current;
      if (!chart || !el) return;
      const rect = el.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const converted = chart.convertFromPixel([{ x, y: e.clientY - rect.top }], { paneId: "candle_pane" });
      const pt = Array.isArray(converted) ? converted[0] : converted;
      if (pt && typeof pt.timestamp === "number" && pt.timestamp > 0) {
        onReplayPickStart?.(pt.timestamp);
        soundEngine.play("levelClick");
      }
    },
    [onSelect, replayActive, replayPickingStart, onReplayPickStart],
  );

  const handleQuickAlert = async (e: React.MouseEvent) => {
    e.stopPropagation();
    const px = liveQuote?.price ?? lastBarRef.current?.close;
    if (!px) return;
    try {
      await apiRequest("/pro/alerts", {
        method: "POST",
        body: JSON.stringify({
          alert_type: "price_cross",
          symbol: cell.symbol,
          condition: "above",
          threshold: Number(px.toFixed(getPrecision(cell.symbol))),
          channel_sound: true,
          channel_telegram: true,
          channel_os: true,
        }),
      });
      soundEngine.play("priceAlert");
      notify.success("Быстрый алерт создан", `${cell.symbol} ≥ $${px.toFixed(getPrecision(cell.symbol))}`);
    } catch (err) {
      notify.error("Ошибка", err instanceof Error ? err.message : String(err));
    }
  };

  const displayPrice = liveQuote?.price ?? lastBarRef.current?.close ?? null;
  const displayPct = liveQuote?.changePct ?? null;

  return (
    <div
      onMouseDown={onSelect}
      className={`flex min-h-0 min-w-0 flex-col overflow-hidden rounded-[4px] border bg-[var(--bg-surface)] ${
        isActive ? "border-[var(--color-primary)]" : "border-[var(--border-subtle)]"
      }`}
    >
      {/* Unified 32px Cell Chart Toolbar (24px controls, Inter 11px/10px, v1.4) */}
      <div
        data-ds-chart-toolbar="true"
        className="flex h-8 shrink-0 items-center justify-between gap-1 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 text-[11px]"
      >
        <div className="flex min-w-0 items-center gap-1">
          <div className="w-[96px] shrink-0">
            <DropSelect
              size="xs"
              value={cell.symbol}
              onValueChange={onChangeSymbol}
              options={tickerOptions}
              searchable
              className="h-[var(--control-xs)] text-[11px] font-semibold"
            />
          </div>

          <div className="flex items-center gap-0.5">
            {TIMEFRAMES.map((tf) => (
              <button
                key={tf}
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onChangeTimeframe(tf);
                }}
                className={`h-[var(--control-xs)] rounded-[var(--radius-control)] border-0 px-1.5 text-[10px] transition-colors duration-[var(--motion-micro)] ${
                  cell.timeframe === tf
                    ? "bg-[var(--color-primary)] font-semibold text-[var(--text-on-primary)]"
                    : "bg-transparent font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                }`}
              >
                {tf}
              </button>
            ))}
          </div>

          <div className="financial-number hidden items-center gap-1.5 pl-1 text-[11px] lg:flex">
            <span className="font-semibold text-[var(--text-primary)]">
              {displayPrice !== null ? `$${displayPrice.toFixed(getPrecision(cell.symbol))}` : "—"}
            </span>
            {displayPct !== null && (
              <span style={{ color: displayPct >= 0 ? "var(--color-profit)" : "var(--color-loss)" }}>
                {displayPct >= 0 ? "+" : ""}
                {displayPct.toFixed(2)}%
              </span>
            )}
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-0.5">
          {/* Individual Indicator Toggles */}
          <div className="hidden items-center gap-0.5 xl:flex">
            {(["EMA", "BOLL", "VOL", "RSI"] as const).map((ind) => {
              const on = cell.indicators.includes(ind);
              return (
                <button
                  key={ind}
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    onToggleIndicator(ind);
                  }}
                  className={`h-[var(--control-xs)] rounded-[var(--radius-control)] border-0 px-1.5 text-[10px] transition-colors duration-[var(--motion-micro)] ${
                    on
                      ? "bg-[var(--bg-selected)] font-semibold text-[var(--color-primary)]"
                      : "bg-transparent font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  {ind}
                </button>
              );
            })}
          </div>

          {/* Smart Auto-Follow Toggle */}
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              setAutoFollow((v) => {
                const next = !v;
                if (next) chartRef.current?.scrollToRealTime(120);
                return next;
              });
            }}
            title={autoFollow ? "Smart Auto-Follow: Вкл" : "Smart Auto-Follow: Выкл"}
            className={`flex h-[var(--control-xs)] items-center gap-0.5 rounded-[var(--radius-control)] border-0 px-1.5 text-[10px] transition-colors duration-[var(--motion-micro)] ${
              autoFollow
                ? "bg-[var(--bg-flash-up)] font-semibold text-[var(--color-profit)]"
                : "bg-transparent font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            }`}
          >
            {autoFollow ? <Lock className="size-2.5" /> : <Unlock className="size-2.5" />}
            <span className="hidden 2xl:inline">Auto</span>
          </button>

          {/* MT5 Zones Toggle */}
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onToggleMt5Zones();
            }}
            title="Наложить Зоны MT5 (Fair / Buy / Sell)"
            className={`flex h-[var(--control-xs)] items-center gap-0.5 rounded-[var(--radius-control)] border-0 px-1.5 text-[10px] transition-colors duration-[var(--motion-micro)] ${
              cell.showMt5Zones
                ? "bg-[var(--color-warning)]/12 font-semibold text-[var(--color-warning)]"
                : "border-transparent text-[var(--text-secondary)] hover:bg-[var(--bg-surface)] hover:text-[var(--text-primary)]"
            }`}
          >
            <Layers className="size-2.5" />
            <span className="hidden sm:inline">MT5</span>
          </button>

          {/* Quick Alert */}
          <button
            type="button"
            onClick={(e) => void handleQuickAlert(e)}
            title="Быстрый ценовой алерт"
            className="rounded-[2px] p-0.5 text-[var(--text-secondary)] hover:bg-[var(--bg-surface)] hover:text-[var(--color-warning)]"
          >
            <BellPlus className="size-3" />
          </button>

          {/* Maximize / Restore */}
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onToggleMaximize();
            }}
            title={isMaximized ? "Свернуть в сетку" : "Развернуть на весь экран"}
            className="rounded-[2px] p-0.5 text-[var(--text-secondary)] hover:bg-[var(--bg-surface)] hover:text-[var(--text-primary)]"
          >
            {isMaximized ? <Minimize2 className="size-3" /> : <Maximize2 className="size-3" />}
          </button>

          {canClose && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onClose();
              }}
              title="Закрыть окно"
              className="rounded-[2px] p-0.5 text-[var(--text-secondary)] hover:bg-[var(--bg-surface)] hover:text-[var(--color-loss)]"
            >
              <X className="size-3" />
            </button>
          )}
        </div>
      </div>

      {/* KLineChart Canvas Area */}
      <div
        className={`relative min-h-0 flex-1 bg-[var(--bg-surface)] ${replayActive && replayPickingStart ? "cursor-crosshair" : ""}`}
        onClick={handleChartClick}
      >
        <div ref={containerRef} className="h-full w-full" />
        {loading && (
          <div className="pointer-events-none absolute inset-0 z-10 flex flex-col bg-[var(--bg-surface)] p-1.5">
            <ChartSkeleton height="100%" className="border-0" />
            <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
              <span className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 font-mono text-[11px] text-[var(--text-secondary)]">
                Загружаем свечи…
              </span>
            </div>
          </div>
        )}
        {!loading && (historyStatus === "empty" || historyStatus === "error") && (
          <div className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-1 bg-[var(--bg-surface)] px-4 text-center">
            <span className="font-mono text-[12px] font-semibold text-[var(--text-primary)]">
              {historyStatus === "error" ? "Источник истории недоступен" : "Нет баров за период"}
            </span>
            <span className="font-mono text-[11px] text-[var(--text-secondary)]">
              {cell.symbol} · {cell.timeframe}
            </span>
          </div>
        )}
        {syncCrossTs && (
          <div className="pointer-events-none absolute top-1.5 right-14 rounded-[2px] border border-[var(--color-primary)]/40 bg-[var(--bg-toolbar)] px-1.5 py-0.5 font-mono text-[9.5px] text-[var(--color-primary)] tabular-nums">
            SYNC {new Date(syncCrossTs).toISOString().slice(5, 16).replace("T", " ")} UTC
          </div>
        )}
        {replayActive && replayPickingStart && (
          <div className="pointer-events-none absolute top-2 left-1/2 -translate-x-1/2 rounded-[4px] border border-[var(--color-warning)] bg-[var(--bg-surface)] px-2.5 py-1 font-mono text-[10.5px] font-semibold text-[var(--color-warning)]">
            Кликните на свечу, чтобы поставить стартовую линию Bar Replay
          </div>
        )}
      </div>
    </div>
  );
});
