import * as React from "react";

import { ChevronDown, ChevronRight } from "lucide-react";

import { mergeTickIntoBars, resolveIntelligenceFreshness, timeframeToMs } from "@/framework/asset-intelligence-live";
import { TerminalSkeleton } from "@/components/core";
import { MISSING_VALUE, PanelHeader } from "@/design-system";
import type { ChartBundleResponse, ChartMarketStats, Mt5ZoneLevels } from "@/components/terminal/KLineChartPro";
import type { PortfolioRobotRow } from "@/components/terminal/RobotTelemetryHud";

export interface AssetIntelligencePosition {
  id?: string;
  position_ticket?: number;
  side: string;
  volume: number;
  open_price: number;
  current_price: number;
  sl?: number | null;
  tp?: number | null;
  profit_usd: number;
}

export interface AssetIntelligenceCalendarEvent {
  id: string;
  title: string;
  currency: string;
  impact: string;
  event_time: string;
  forecast?: string | null;
  previous?: string | null;
}

export interface AssetIntelligenceMtf {
  overall: string;
  timeframes: Array<{
    timeframe: string;
    bias: string;
    rsi: number;
    adx: number;
    ema_trend: string;
    supertrend: string;
  }>;
}

export interface AssetIntelligenceSpec {
  assetClass?: string | null;
  exchange?: string | null;
  provider?: string | null;
  contractSize?: number | null;
  tickSize?: number | null;
  brokerSymbols?: string[];
}

export interface AssetIntelligencePanelProps {
  symbol: string;
  mode: "portfolio" | "market";
  loading: boolean;
  livePrice: number | null;
  /** Arrival time (epoch ms) of the last throttled live tick; null before the first tick. */
  lastTickAt?: number | null;
  /** Exchange/source timestamp of that tick (epoch ms), used to fold into the forming candle. */
  lastTickTimeMs?: number | null;
  feedHealth?: "connecting" | "live" | "reconnecting" | "stale";
  timeframe?: string | null;
  accountId?: string;
  marketStats: ChartMarketStats | null;
  bars: ChartBundleResponse["bars"] | null;
  mtfConfluence: AssetIntelligenceMtf | null;
  mt5Zones: Mt5ZoneLevels | null;
  robots: PortfolioRobotRow[];
  positions: AssetIntelligencePosition[];
  calendarEvents: AssetIntelligenceCalendarEvent[];
  spec: AssetIntelligenceSpec;
  privacyMode: boolean;
  focused: boolean;
  onToggleFocus: () => void;
  onClose: () => void;
}

type SectionKey =
  | "snapshot"
  | "volatility"
  | "technical"
  | "levels"
  | "robot"
  | "exposure"
  | "events"
  | "spec";

const COLLAPSED_STORAGE_KEY = "ht:asset-intelligence:collapsed:v1";

function loadCollapsedState(): Partial<Record<SectionKey, boolean>> {
  if (typeof window === "undefined") return {};
  try {
    const raw = window.localStorage.getItem(COLLAPSED_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function fmtPrice(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value) || value <= 0) return MISSING_VALUE;
  if (value < 10) return value.toFixed(5);
  if (value < 100) return value.toFixed(3);
  return value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function fmtSignedPct(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return MISSING_VALUE;
  return `${value >= 0 ? "+" : ""}${value.toFixed(2)}%`;
}

function fmtSignedUsd(value: number | null | undefined, privacy: boolean): string {
  if (privacy) return "••••";
  if (value === null || value === undefined || !Number.isFinite(value)) return MISSING_VALUE;
  const abs = Math.abs(value).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return `${value >= 0 ? "+" : "-"}$${abs}`;
}

function inferTradingSession(assetClass: string | null | undefined, symbol: string): string {
  const cls = (assetClass || "").toLowerCase();
  const sym = symbol.toUpperCase();
  if (cls.includes("crypto") || sym.endsWith("USDT") || sym.startsWith("BTC") || sym.startsWith("ETH") || sym.startsWith("SOL")) {
    return "24/7 (Crypto)";
  }
  if (cls.includes("fx") || cls.includes("forex") || cls.includes("metal") || cls.includes("commod") || sym.startsWith("XAU") || sym.startsWith("XAG")) {
    return "24/5 (FX / Metals)";
  }
  if (cls.includes("stock") || cls.includes("equit") || cls.includes("etf") || cls.includes("index")) {
    return "RTH 13:30–20:00 UTC";
  }
  return MISSING_VALUE;
}

function computeBarDerivedMetrics(bars: ChartBundleResponse["bars"] | null) {
  if (!bars || bars.length === 0) {
    return {
      open: null as number | null,
      high: null as number | null,
      low: null as number | null,
      prevClose: null as number | null,
      atr14: null as number | null,
      vwap: null as number | null,
    };
  }
  const latest = bars[bars.length - 1]!;
  const latestDay = new Date(latest.time).toISOString().slice(0, 10);
  const dayBars = bars.filter((b) => new Date(b.time).toISOString().slice(0, 10) === latestDay);
  const scope = dayBars.length > 0 ? dayBars : bars.slice(-24);

  const open = scope[0]?.open ?? null;
  let high = -Infinity;
  let low = Infinity;
  let pvSum = 0;
  let volSum = 0;
  for (const b of scope) {
    if (Number.isFinite(b.high) && b.high > high) high = b.high;
    if (Number.isFinite(b.low) && b.low < low) low = b.low;
    const vol = Number(b.real_volume ?? b.volume ?? b.tick_volume ?? 0);
    if (Number.isFinite(vol) && vol > 0) {
      const typical = (b.high + b.low + b.close) / 3;
      pvSum += typical * vol;
      volSum += vol;
    }
  }

  let prevClose: number | null = null;
  if (dayBars.length > 0 && dayBars.length < bars.length) {
    const prevIdx = bars.length - dayBars.length - 1;
    if (prevIdx >= 0 && Number.isFinite(bars[prevIdx]!.close)) {
      prevClose = bars[prevIdx]!.close;
    }
  } else if (bars.length >= 2 && Number.isFinite(bars[bars.length - 2]!.close)) {
    prevClose = bars[bars.length - 2]!.close;
  }

  let atr14: number | null = null;
  if (bars.length >= 15) {
    let trSum = 0;
    const start = bars.length - 14;
    for (let i = start; i < bars.length; i++) {
      const cur = bars[i]!;
      const prev = bars[i - 1]!;
      const tr = Math.max(
        cur.high - cur.low,
        Math.abs(cur.high - prev.close),
        Math.abs(cur.low - prev.close),
      );
      trSum += tr;
    }
    atr14 = trSum / 14;
  }

  return {
    open: open && Number.isFinite(open) ? open : null,
    high: Number.isFinite(high) ? high : null,
    low: Number.isFinite(low) ? low : null,
    prevClose,
    atr14: atr14 !== null && Number.isFinite(atr14) && atr14 > 0 ? atr14 : null,
    vwap: volSum > 0 && Number.isFinite(pvSum / volSum) ? pvSum / volSum : null,
  };
}

function formatAgeShort(isoOrMs: string | number | null | undefined): string {
  if (!isoOrMs) return MISSING_VALUE;
  const ts = typeof isoOrMs === "number" ? isoOrMs : Date.parse(isoOrMs);
  if (!Number.isFinite(ts)) return MISSING_VALUE;
  const sec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (sec < 60) return `${sec}с назад`;
  if (sec < 3600) return `${Math.floor(sec / 60)}м назад`;
  return `${Math.floor(sec / 3600)}ч назад`;
}

function extractRobotCondition(r: PortfolioRobotRow): string | null {
  const st = r.live_state_json;
  if (!st || typeof st !== "object") return null;
  const candidates = [
    st.entry_condition,
    st.signal_reason,
    st.regime,
    st.mode,
    st.state,
    st.status_text,
    (st.telemetry as Record<string, unknown> | undefined)?.regime,
    (st.telemetry as Record<string, unknown> | undefined)?.signal,
  ];
  for (const c of candidates) {
    if (typeof c === "string" && c.trim().length > 0) return c.trim();
  }
  return null;
}

function filterRelevantEvents(events: AssetIntelligenceCalendarEvent[], symbol: string): AssetIntelligenceCalendarEvent[] {
  if (events.length === 0) return [];
  const sym = symbol.toUpperCase();
  const currencies = new Set<string>();
  if (sym.includes("USD") || sym.startsWith("XAU") || sym.startsWith("XAG") || sym.startsWith("US") || sym.startsWith("BTC") || sym.startsWith("ETH")) {
    currencies.add("USD");
  }
  for (const c of ["EUR", "GBP", "JPY", "CHF", "AUD", "CAD", "NZD"]) {
    if (sym.includes(c)) currencies.add(c);
  }
  const now = Date.now();
  const upcoming = events
    .filter((ev) => {
      const ts = Date.parse(ev.event_time);
      return Number.isFinite(ts) && ts >= now - 30 * 60_000;
    })
    .sort((a, b) => Date.parse(a.event_time) - Date.parse(b.event_time));

  const matched = upcoming.filter(
    (ev) =>
      (currencies.size > 0 && currencies.has((ev.currency || "").toUpperCase())) ||
      (ev.impact || "").toUpperCase() === "HIGH",
  );
  return (matched.length > 0 ? matched : upcoming).slice(0, 4);
}

function InfoRow({
  label,
  value,
  tone,
}: {
  label: string;
  value: React.ReactNode;
  tone?: "profit" | "loss" | "warning" | "primary" | "default";
}) {
  const toneClass =
    tone === "profit"
      ? "text-[var(--color-profit)]"
      : tone === "loss"
        ? "text-[var(--color-loss)]"
        : tone === "warning"
          ? "text-[var(--color-warning)]"
          : tone === "primary"
            ? "text-[var(--color-primary)]"
            : "text-[var(--text-primary)]";
  return (
    <div className="flex items-center justify-between gap-2 py-[3px] text-[12px] leading-[1.35]">
      <span className="truncate text-[11px] text-[var(--text-secondary)]">{label}</span>
      <span className={`financial-number shrink-0 font-medium ${toneClass}`}>{value}</span>
    </div>
  );
}

function CollapsibleSection({
  id,
  title,
  meta,
  collapsed,
  onToggle,
  children,
}: {
  id: SectionKey;
  title: string;
  meta?: React.ReactNode;
  collapsed: boolean;
  onToggle: (id: SectionKey) => void;
  children: React.ReactNode;
}) {
  return (
    <section data-intelligence-section={id} className="border-b border-[var(--border-subtle)] last:border-b-0">
      <button
        type="button"
        onClick={() => onToggle(id)}
        aria-expanded={!collapsed}
        className="flex h-[var(--control-sm)] w-full items-center justify-between gap-1.5 px-2.5 text-left transition-colors duration-[var(--motion-micro)] hover:bg-[var(--bg-hover)]"
      >
        <span className="flex min-w-0 items-center gap-1">
          {collapsed ? (
            <ChevronRight className="size-3 shrink-0 text-[var(--text-secondary)]" />
          ) : (
            <ChevronDown className="size-3 shrink-0 text-[var(--text-secondary)]" />
          )}
          <span className="truncate text-[11px] font-semibold uppercase tracking-[0.04em] text-[var(--text-primary)]">
            {title}
          </span>
        </span>
        {meta ? <span className="shrink-0 text-[10px] font-medium text-[var(--text-secondary)]">{meta}</span> : null}
      </button>
      {!collapsed ? <div className="px-2.5 pb-2 pt-0.5">{children}</div> : null}
    </section>
  );
}

function AssetIntelligenceSkeleton() {
  return (
    <div data-intelligence-skeleton="true" className="divide-y divide-[var(--border-subtle)]">
      {[4, 3, 5, 4].map((rows, idx) => (
        <div key={idx} className="space-y-1.5 px-2.5 py-2">
          <TerminalSkeleton className="h-3.5 w-28" />
          {Array.from({ length: rows }).map((_, rIdx) => (
            <div key={rIdx} className="flex items-center justify-between gap-2">
              <TerminalSkeleton className="h-3 w-20" />
              <TerminalSkeleton className="h-3 w-16" />
            </div>
          ))}
        </div>
      ))}
    </div>
  );
}

/**
 * Compact institutional left-pane Asset Intelligence panel (MD v1.4).
 * Replaces duplicate Watchlist on Asset Terminal with real-data analytical blocks
 * for the currently inspected instrument.
 */
function AssetIntelligencePanelImpl({
  symbol,
  mode,
  loading,
  livePrice,
  lastTickAt = null,
  lastTickTimeMs = null,
  feedHealth = "connecting",
  timeframe = null,
  marketStats,
  bars: rawBars,
  mtfConfluence,
  mt5Zones,
  robots,
  positions,
  calendarEvents,
  spec,
  privacyMode,
  focused,
  onToggleFocus,
  onClose,
}: AssetIntelligencePanelProps) {
  const [collapsed, setCollapsed] = React.useState<Partial<Record<SectionKey, boolean>>>(loadCollapsedState);

  const toggleSection = React.useCallback((id: SectionKey) => {
    setCollapsed((prev) => {
      const next = { ...prev, [id]: !prev[id] };
      try {
        window.localStorage.setItem(COLLAPSED_STORAGE_KEY, JSON.stringify(next));
      } catch {
        // ignore storage errors
      }
      return next;
    });
  }, []);

  // Fold the live tick into the forming candle so ATR / VWAP / range update without REST polling.
  const bars = React.useMemo(
    () => mergeTickIntoBars(rawBars, livePrice, lastTickTimeMs, timeframeToMs(timeframe)) as ChartBundleResponse["bars"] | null,
    [rawBars, livePrice, lastTickTimeMs, timeframe],
  );
  // Age the LIVE badge on a quiet stream (no ticks => no props change): 5s clock, only while a tick exists.
  const [nowMs, setNowMs] = React.useState(() => Date.now());
  React.useEffect(() => {
    if (lastTickAt === null) return;
    const id = window.setInterval(() => setNowMs(Date.now()), 5_000);
    return () => window.clearInterval(id);
  }, [lastTickAt]);
  const freshness = resolveIntelligenceFreshness({
    nowMs: Math.max(nowMs, lastTickAt ?? 0),
    feedHealth,
    lastTickAt,
    hasValue: livePrice !== null || Boolean(rawBars && rawBars.length > 0),
  });
  const derived = React.useMemo(() => computeBarDerivedMetrics(bars), [bars]);

  const refPrice = livePrice ?? marketStats?.price ?? (bars && bars.length > 0 ? bars[bars.length - 1]!.close : null);
  const dayHigh = marketStats?.high_24h && marketStats.high_24h > 0 ? marketStats.high_24h : derived.high;
  const dayLow = marketStats?.low_24h && marketStats.low_24h > 0 ? marketStats.low_24h : derived.low;
  const dayRange = dayHigh !== null && dayLow !== null && dayHigh >= dayLow ? dayHigh - dayLow : null;
  const dayRangePct = dayRange !== null && dayLow && dayLow > 0 ? (dayRange / dayLow) * 100 : null;
  const changePct =
    marketStats && Number.isFinite(marketStats.change_pct)
      ? marketStats.change_pct
      : refPrice && derived.prevClose && derived.prevClose > 0
        ? ((refPrice - derived.prevClose) / derived.prevClose) * 100
        : null;

  const atrPct = derived.atr14 !== null && refPrice && refPrice > 0 ? (derived.atr14 / refPrice) * 100 : null;
  const pivotLevel =
    dayHigh !== null && dayLow !== null && refPrice !== null ? (dayHigh + dayLow + refPrice) / 3 : null;

  const primaryTf = React.useMemo(() => {
    if (!mtfConfluence?.timeframes.length) return null;
    return (
      mtfConfluence.timeframes.find((tf) => tf.timeframe === "H1") ??
      mtfConfluence.timeframes.find((tf) => tf.timeframe === "M15") ??
      mtfConfluence.timeframes[0] ??
      null
    );
  }, [mtfConfluence]);

  const orderedMtf = React.useMemo(() => {
    const order = ["M5", "M15", "H1", "H4", "D1"];
    if (!mtfConfluence?.timeframes.length) return [];
    return [...mtfConfluence.timeframes].sort((a, b) => {
      const ia = order.indexOf(a.timeframe.toUpperCase());
      const ib = order.indexOf(b.timeframe.toUpperCase());
      return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
    });
  }, [mtfConfluence]);

  const exposure = React.useMemo(() => {
    let totalLots = 0;
    let longLots = 0;
    let shortLots = 0;
    let floatingPnl = 0;
    let slProtected = 0;
    for (const p of positions) {
      const vol = Number(p.volume) || 0;
      totalLots += vol;
      if ((p.side || "").toUpperCase() === "BUY" || (p.side || "").toUpperCase() === "LONG") longLots += vol;
      else shortLots += vol;
      floatingPnl += Number(p.profit_usd) || 0;
      if (p.sl && p.sl > 0) slProtected += 1;
    }
    return { count: positions.length, totalLots, longLots, shortLots, floatingPnl, slProtected };
  }, [positions]);

  const upcomingEvents = React.useMemo(
    () => filterRelevantEvents(calendarEvents, symbol),
    [calendarEvents, symbol],
  );

  const hasEaLevels = Boolean(
    mt5Zones && (mt5Zones.sellZone || mt5Zones.fair || mt5Zones.mean || mt5Zones.buyZone || mt5Zones.sellTrig || mt5Zones.buyTrig),
  );
  const hasAnyData = Boolean(marketStats || (bars && bars.length > 0) || mtfConfluence || robots.length > 0 || positions.length > 0);
  const showPortfolioBlocks = mode === "portfolio" || robots.length > 0 || positions.length > 0;
  const sessionLabel = inferTradingSession(spec.assetClass, symbol);
  const primaryRobot = robots[0] ?? null;

  return (
    <div
      data-asset-intelligence-panel="true"
      className="flex h-full min-h-0 flex-1 flex-col bg-[var(--bg-surface)] text-[var(--text-primary)]"
    >
      <PanelHeader
        title="Asset Intelligence"
        meta={`${spec.assetClass || symbol} · ${freshness}`}
        focused={focused}
        onToggleFocus={onToggleFocus}
        onClose={onClose}
      />

      <div className="scroll-owner pro-scroll min-h-0 flex-1 overflow-y-auto">
        {loading && !hasAnyData ? (
          <AssetIntelligenceSkeleton />
        ) : (
          <>
            {/* 1. Market Snapshot */}
            <CollapsibleSection
              id="snapshot"
              title="Market Snapshot"
              meta={changePct !== null ? fmtSignedPct(changePct) : undefined}
              collapsed={Boolean(collapsed.snapshot)}
              onToggle={toggleSection}
            >
              <InfoRow label="Открытие" value={fmtPrice(derived.open)} />
              <InfoRow label="Максимум" value={fmtPrice(dayHigh)} />
              <InfoRow label="Минимум" value={fmtPrice(dayLow)} />
              <InfoRow label="Пред. закрытие" value={fmtPrice(derived.prevClose)} />
              <InfoRow
                label="Изменение"
                value={fmtSignedPct(changePct)}
                tone={changePct === null ? "default" : changePct >= 0 ? "profit" : "loss"}
              />
              <InfoRow
                label="Диапазон"
                value={
                  dayRange !== null
                    ? `${fmtPrice(dayRange)}${dayRangePct !== null ? ` (${dayRangePct.toFixed(2)}%)` : ""}`
                    : MISSING_VALUE
                }
              />
            </CollapsibleSection>

            {/* 2. Volatility */}
            {(derived.atr14 !== null || (marketStats && marketStats.spread_bps > 0) || dayRangePct !== null) ? (
              <CollapsibleSection
                id="volatility"
                title="Волатильность"
                meta={atrPct !== null ? `${atrPct.toFixed(2)}%` : undefined}
                collapsed={Boolean(collapsed.volatility)}
                onToggle={toggleSection}
              >
                <InfoRow
                  label="ATR (14)"
                  value={
                    derived.atr14 !== null
                      ? `${fmtPrice(derived.atr14)}${atrPct !== null ? ` · ${atrPct.toFixed(2)}%` : ""}`
                      : MISSING_VALUE
                  }
                />
                <InfoRow
                  label="Диапазон 24ч"
                  value={dayRangePct !== null ? `${dayRangePct.toFixed(2)}%` : MISSING_VALUE}
                />
                {marketStats && marketStats.spread_bps > 0 ? (
                  <InfoRow label="Спред" value={`${marketStats.spread_bps.toFixed(1)} bps`} />
                ) : null}
              </CollapsibleSection>
            ) : null}

            {/* 3. Technical Analysis */}
            {(mtfConfluence && mtfConfluence.timeframes.length > 0) || derived.vwap !== null ? (
              <CollapsibleSection
                id="technical"
                title="Технический анализ"
                meta={mtfConfluence?.overall || undefined}
                collapsed={Boolean(collapsed.technical)}
                onToggle={toggleSection}
              >
                {primaryTf ? (
                  <>
                    <InfoRow
                      label={`RSI (${primaryTf.timeframe})`}
                      value={Number.isFinite(primaryTf.rsi) ? primaryTf.rsi.toFixed(1) : MISSING_VALUE}
                      tone={primaryTf.rsi >= 70 ? "loss" : primaryTf.rsi <= 30 ? "profit" : "default"}
                    />
                    <InfoRow
                      label={`ADX (${primaryTf.timeframe})`}
                      value={Number.isFinite(primaryTf.adx) ? primaryTf.adx.toFixed(1) : MISSING_VALUE}
                    />
                    <InfoRow
                      label="EMA тренд"
                      value={primaryTf.ema_trend || MISSING_VALUE}
                      tone={
                        primaryTf.ema_trend?.toUpperCase().includes("BULL")
                          ? "profit"
                          : primaryTf.ema_trend?.toUpperCase().includes("BEAR")
                            ? "loss"
                            : "default"
                      }
                    />
                  </>
                ) : null}
                {derived.vwap !== null ? <InfoRow label="VWAP (сессия)" value={fmtPrice(derived.vwap)} /> : null}

                {orderedMtf.length > 0 ? (
                  <div className="mt-1.5 grid grid-cols-5 gap-1">
                    {orderedMtf.slice(0, 5).map((tf) => {
                      const b = (tf.bias || "").toUpperCase();
                      const isBull = b === "BULL";
                      const isBear = b === "BEAR";
                      return (
                        <div
                          key={tf.timeframe}
                          title={`${tf.timeframe}: ${tf.bias} · RSI ${tf.rsi.toFixed(1)} · ADX ${tf.adx.toFixed(1)}`}
                          className="flex flex-col items-center rounded-[var(--radius-control)] bg-[var(--bg-toolbar)] py-1 text-[10px] leading-tight"
                        >
                          <span className="font-medium text-[var(--text-secondary)]">{tf.timeframe}</span>
                          <span
                            className={`font-semibold ${
                              isBull
                                ? "text-[var(--color-profit)]"
                                : isBear
                                  ? "text-[var(--color-loss)]"
                                  : "text-[var(--text-secondary)]"
                            }`}
                          >
                            {isBull ? "▲" : isBear ? "▼" : "•"}
                          </span>
                        </div>
                      );
                    })}
                  </div>
                ) : null}
              </CollapsibleSection>
            ) : null}

            {/* 4. Key Levels */}
            {hasEaLevels || pivotLevel !== null ? (
              <CollapsibleSection
                id="levels"
                title="Ключевые уровни"
                meta={hasEaLevels ? "EA + S/R" : "S/R"}
                collapsed={Boolean(collapsed.levels)}
                onToggle={toggleSection}
              >
                {mt5Zones?.sellZone ? <InfoRow label="EA Sell Zone" value={fmtPrice(mt5Zones.sellZone)} tone="loss" /> : null}
                {mt5Zones?.sellTrig ? <InfoRow label="EA Sell Trig" value={fmtPrice(mt5Zones.sellTrig)} tone="loss" /> : null}
                {mt5Zones?.fair ? <InfoRow label="EA Fair" value={fmtPrice(mt5Zones.fair)} tone="primary" /> : null}
                {mt5Zones?.mean ? <InfoRow label="EA Mean" value={fmtPrice(mt5Zones.mean)} /> : null}
                {mt5Zones?.buyTrig ? <InfoRow label="EA Buy Trig" value={fmtPrice(mt5Zones.buyTrig)} tone="profit" /> : null}
                {mt5Zones?.buyZone ? <InfoRow label="EA Buy Zone" value={fmtPrice(mt5Zones.buyZone)} tone="profit" /> : null}
                {dayHigh !== null ? <InfoRow label="Сопротивление (24ч)" value={fmtPrice(dayHigh)} /> : null}
                {pivotLevel !== null ? <InfoRow label="Pivot (HLC/3)" value={fmtPrice(pivotLevel)} /> : null}
                {dayLow !== null ? <InfoRow label="Поддержка (24ч)" value={fmtPrice(dayLow)} /> : null}
              </CollapsibleSection>
            ) : null}

            {/* 5. Trading Robot (portfolio / active robots only) */}
            {showPortfolioBlocks ? (
              <CollapsibleSection
                id="robot"
                title="Торговый робот"
                meta={robots.length > 0 ? `${robots.length}` : "0"}
                collapsed={Boolean(collapsed.robot)}
                onToggle={toggleSection}
              >
                {primaryRobot ? (
                  <>
                    <InfoRow label="Советник" value={primaryRobot.name || `EA #${primaryRobot.magic_number}`} />
                    <InfoRow
                      label="Статус"
                      value={primaryRobot.live_status || MISSING_VALUE}
                      tone={
                        primaryRobot.live_status === "RUNNING"
                          ? "profit"
                          : primaryRobot.live_status === "PAUSED"
                            ? "warning"
                            : "loss"
                      }
                    />
                    <InfoRow
                      label="Режим / TF"
                      value={primaryRobot.timeframe ? `${primaryRobot.symbol || symbol} · ${primaryRobot.timeframe}` : MISSING_VALUE}
                    />
                    {extractRobotCondition(primaryRobot) ? (
                      <InfoRow label="Условия" value={extractRobotCondition(primaryRobot)} />
                    ) : null}
                    <InfoRow
                      label="Обновление"
                      value={formatAgeShort(primaryRobot.last_heartbeat_at)}
                    />
                  </>
                ) : (
                  <div className="py-1 text-[11px] text-[var(--text-secondary)]">Роботы не привязаны</div>
                )}
              </CollapsibleSection>
            ) : null}

            {/* 6. Exposure (portfolio / active positions only) */}
            {showPortfolioBlocks ? (
              <CollapsibleSection
                id="exposure"
                title="Экспозиция"
                meta={`${exposure.count} поз.`}
                collapsed={Boolean(collapsed.exposure)}
                onToggle={toggleSection}
              >
                <InfoRow label="Позиции" value={`${exposure.count}`} />
                <InfoRow
                  label="Объём"
                  value={exposure.totalLots > 0 ? `${exposure.totalLots.toFixed(2)} лот` : "0.00 лот"}
                />
                <InfoRow
                  label="Floating P&L"
                  value={fmtSignedUsd(exposure.floatingPnl, privacyMode)}
                  tone={exposure.floatingPnl > 0 ? "profit" : exposure.floatingPnl < 0 ? "loss" : "default"}
                />
                {exposure.count > 0 ? (
                  <>
                    <InfoRow
                      label="Long / Short"
                      value={`${exposure.longLots.toFixed(2)} / ${exposure.shortLots.toFixed(2)}`}
                    />
                    <InfoRow label="Защита SL" value={`${exposure.slProtected} / ${exposure.count}`} />
                  </>
                ) : null}
              </CollapsibleSection>
            ) : null}

            {/* 7. Upcoming Significant Economic Events */}
            <CollapsibleSection
              id="events"
              title="Ближайшие события"
              meta={upcomingEvents.length > 0 ? `${upcomingEvents.length}` : undefined}
              collapsed={Boolean(collapsed.events)}
              onToggle={toggleSection}
            >
              {upcomingEvents.length === 0 ? (
                <div className="py-1 text-[11px] text-[var(--text-secondary)]">Нет значимых событий</div>
              ) : (
                <div className="space-y-1.5">
                  {upcomingEvents.map((ev) => {
                    const isHigh = (ev.impact || "").toUpperCase() === "HIGH";
                    const timeStr = new Date(ev.event_time).toLocaleTimeString("ru-RU", {
                      hour: "2-digit",
                      minute: "2-digit",
                      timeZone: "UTC",
                    });
                    return (
                      <div key={ev.id} className="flex flex-col gap-0.5 py-0.5">
                        <div className="flex items-center justify-between gap-1.5 text-[11px]">
                          <span className="flex items-center gap-1 font-medium text-[var(--text-secondary)]">
                            <span
                              className={`inline-block size-1.5 rounded-full ${
                                isHigh ? "bg-[var(--color-loss)]" : "bg-[var(--color-warning)]"
                              }`}
                            />
                            <span className="financial-number">{timeStr} UTC</span>
                            <span>{ev.currency}</span>
                          </span>
                          {ev.forecast ? (
                            <span className="financial-number text-[10px] text-[var(--text-secondary)]">
                              F: {ev.forecast}
                            </span>
                          ) : null}
                        </div>
                        <div className="truncate text-[11.5px] text-[var(--text-primary)]" title={ev.title}>
                          {ev.title}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </CollapsibleSection>

            {/* 8. Instrument Specification */}
            <CollapsibleSection
              id="spec"
              title="Спецификация"
              collapsed={Boolean(collapsed.spec)}
              onToggle={toggleSection}
            >
              <InfoRow label="Класс" value={spec.assetClass || MISSING_VALUE} />
              <InfoRow label="Контракт" value={spec.contractSize ? String(spec.contractSize) : MISSING_VALUE} />
              <InfoRow label="Tick Size" value={spec.tickSize ? String(spec.tickSize) : MISSING_VALUE} />
              <InfoRow label="Сессия" value={sessionLabel} />
              <InfoRow label="Источник" value={spec.provider || marketStats?.provider || MISSING_VALUE} />
              {spec.exchange ? <InfoRow label="Площадка" value={spec.exchange} /> : null}
            </CollapsibleSection>
          </>
        )}
      </div>
    </div>
  );
}

/** Memoized: re-renders only when data props change (1 Hz live tick at most), not on parent layout updates. */
export const AssetIntelligencePanel = React.memo(AssetIntelligencePanelImpl);
