import { useEffect, useRef, useState } from "react";

import {
  canonicalMarketSymbol,
  type MarketWsFrame,
  marketWsHub,
  type SharedMarketHealth,
} from "@/framework/open-market-ws";
import { extractConfirmedTradeSide } from "@/lib/dom-ticks-utils";
import { type AuthoritativeBarUpdate, normalizeChartMode } from "@/lib/market-bar-engine";

export type MarketFeedHealth = SharedMarketHealth;

export interface MarketTickEvent {
  symbol: string;
  bid: number;
  ask: number;
  last?: number | null;
  price: number;
  /** Nullable: never fabricated as 1 when broker/L1 feed omits size. */
  bid_size?: number | null;
  ask_size?: number | null;
  volume_integer?: number | null;
  volume_real?: number | null;
  flags?: number | null;
  quote_direction?: "up" | "down" | "unchanged" | null;
  /** Confirmed trade aggressor side ONLY; null for pure quote changes. */
  trade_side?: "buy" | "sell" | null;
  side?: "buy" | "sell";
  kind?: "quote" | "trade" | string;
  source: string;
  ts_ms: number;
  source_time_utc_ms?: number | null;
  seq?: number | null;
  stream_epoch?: string | null;
  is_replay?: boolean;
  quality_flags?: string[];
}

export interface MarketOrderbookEvent {
  symbol: string;
  bids: Array<[number, number | null]>;
  asks: Array<[number, number | null]>;
  depth_mode?: string;
  complete_snapshot?: boolean;
  quality_flags?: string[];
  source_time_utc_ms?: number | null;
  seq?: number | null;
  source: string;
}

export type MarketBarUpdateEvent = AuthoritativeBarUpdate;

export interface MarketLiquidationEvent {
  symbol: string;
  side: "BUY" | "SELL";
  price: number;
  qty: number;
  usd_value: number;
  source: string;
  ts_ms: number;
}

export interface UseMarketStreamOptions {
  symbol: string;
  provider?: string;
  /** Market Data Engine V2 lane priority: 'active' (default for chart/asset views) or 'background'. */
  priority?: "active" | "background";
  onTick?: (tick: MarketTickEvent) => void;
  /** Ordered pre-coalesce tick callback (receives every tick before rAF visual batching). */
  onAnalyticalTick?: (tick: MarketTickEvent) => void;
  onBarUpdate?: (bar: MarketBarUpdateEvent) => void;
  onOrderbook?: (ob: MarketOrderbookEvent) => void;
  onLiquidation?: (liq: MarketLiquidationEvent) => void;
}

export function sourceMatchesProvider(frameSource: string, selectedProvider?: string): boolean {
  const p = (selectedProvider || "").trim().toLowerCase();
  const s = (frameSource || "").trim().toLowerCase();
  if (s === "mt5_live") return false;
  if (
    !p ||
    p === "auto" ||
    p === "market ws" ||
    p === "market_ws" ||
    p === "market feed" ||
    p === "market_history" ||
    p === "unavailable"
  ) {
    return true;
  }
  if (p.startsWith("mt5") || p === "exness") {
    return s === "mt5_exness" || s.includes("exness");
  }
  if (p.startsWith("capital")) return s.includes("capital");
  if (p.startsWith("binance")) return s.includes("binance");
  if (p.startsWith("okx")) return s.includes("okx");
  if (p.startsWith("bybit")) return s.includes("bybit");
  if (p.startsWith("kraken")) return s.includes("kraken");
  if (p.startsWith("tiingo")) return s.includes("tiingo");
  if (p.startsWith("dukascopy")) return s.includes("dukascopy");
  if (p.startsWith("alpaca")) return s.includes("alpaca");
  return s.includes(p) || p.includes(s);
}

function finiteOrNull(val: unknown): number | null {
  if (val === null || val === undefined || val === "") return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

export function parseTickFrame(canonSym: string, frame: MarketWsFrame): MarketTickEvent | null {
  const d = frame.data;
  const bid = finiteOrNull(d.bid ?? d.price);
  if (bid === null || bid <= 0) return null;
  const rawAsk = finiteOrNull(d.ask);
  const ask = rawAsk !== null && rawAsk >= bid ? rawAsk : bid;
  const last = finiteOrNull(d.last);
  const explicitPrice = finiteOrNull(d.price);
  const price = explicitPrice !== null && explicitPrice > 0 ? explicitPrice : (bid + ask) / 2;
  const bidSize = finiteOrNull(d.bid_size);
  const askSize = finiteOrNull(d.ask_size);
  const volInt = finiteOrNull(d.volume_integer ?? d.volume);
  const volReal = finiteOrNull(d.volume_real);
  const flags = finiteOrNull(d.flags);
  const tradeSide = extractConfirmedTradeSide(d);
  const quoteDir =
    d.quote_direction === "up" || d.quote_direction === "down" || d.quote_direction === "unchanged"
      ? d.quote_direction
      : null;
  const sourceTimeUtcMs = finiteOrNull(d.source_time_utc_ms ?? d.ts_ms);
  const tsMs = sourceTimeUtcMs ?? Date.now();
  const seq = frame.seq ?? finiteOrNull(d.seq);

  return {
    symbol: canonSym,
    bid,
    ask,
    last,
    price,
    bid_size: bidSize,
    ask_size: askSize,
    volume_integer: volInt,
    volume_real: volReal,
    flags,
    quote_direction: quoteDir,
    trade_side: tradeSide,
    side: tradeSide ?? (d.side === "sell" ? "sell" : d.side === "buy" ? "buy" : undefined),
    kind: typeof d.kind === "string" ? d.kind : tradeSide ? "trade" : "quote",
    source: frame.source || "market_ws",
    ts_ms: tsMs,
    source_time_utc_ms: sourceTimeUtcMs,
    seq,
    stream_epoch: frame.stream_epoch ?? (typeof d.stream_epoch === "string" ? d.stream_epoch : null),
    is_replay: Boolean(d.is_replay),
    quality_flags: Array.isArray(d.quality_flags) ? (d.quality_flags as string[]) : undefined,
  };
}

export function parseBarUpdateFrame(canonSym: string, frame: MarketWsFrame): MarketBarUpdateEvent | null {
  const d = frame.data;
  const openTimeMs = finiteOrNull(d.open_time_utc_ms ?? d.bar_open_ms);
  const open = finiteOrNull(d.open);
  const high = finiteOrNull(d.high);
  const low = finiteOrNull(d.low);
  const close = finiteOrNull(d.close);
  if (
    openTimeMs === null ||
    openTimeMs <= 0 ||
    open === null ||
    high === null ||
    low === null ||
    close === null ||
    open <= 0 ||
    high <= 0 ||
    low <= 0 ||
    close <= 0
  ) {
    return null;
  }
  const tickVol = finiteOrNull(d.tick_volume ?? d.volume) ?? 0;
  const realVol = finiteOrNull(d.real_volume);
  const revision = finiteOrNull(d.revision) ?? 0;
  return {
    symbol: canonSym,
    instrument_id: typeof d.instrument_id === "string" ? d.instrument_id : undefined,
    timeframe: String(d.timeframe || "M1").toUpperCase(),
    open_time_utc_ms: openTimeMs,
    close_time_utc_ms: finiteOrNull(d.close_time_utc_ms),
    chart_mode: normalizeChartMode(typeof d.chart_mode === "string" ? d.chart_mode : null),
    open,
    high,
    low,
    close,
    tick_volume: tickVol,
    real_volume: realVol,
    revision,
    final: Boolean(d.final),
    authoritative: Boolean(d.authoritative ?? true),
    through_seq: finiteOrNull(d.through_seq),
    quality_flags: Array.isArray(d.quality_flags) ? (d.quality_flags as string[]) : undefined,
    source: frame.source || String(d.provider_id || "market_ws"),
  };
}

/**
 * Multiplexed, reference-counted `/api/v1/ws/market` hook (Market Data Engine V2).
 * - Shares one underlying WebSocket connection via `marketWsHub`.
 * - Sends `subscribe` on first subscriber and `unsubscribe` when the last subscriber unmounts.
 * - Automatically restores active subscriptions + replay cursors on reconnect.
 * - Strictly filters incoming ticks/bars/orderbooks to match the selected provider (zero source mixing).
 * - Dual lane: visual `onTick`/`onOrderbook` coalesced at 60fps rAF; `onAnalyticalTick` & `onBarUpdate`
 *   delivered in exact arrival order BEFORE visual coalescing.
 */
export function useMarketStream({
  symbol,
  provider: selectedProvider,
  priority = "active",
  onTick,
  onAnalyticalTick,
  onBarUpdate,
  onOrderbook,
  onLiquidation,
}: UseMarketStreamOptions) {
  const canonSym = canonicalMarketSymbol(symbol);
  const [health, setHealth] = useState<MarketFeedHealth>("connecting");
  const [provider, setProvider] = useState<string>("Market WS");
  const [latencyMs, setLatencyMs] = useState<number | null>(null);

  const onTickRef = useRef(onTick);
  const onAnalyticalTickRef = useRef(onAnalyticalTick);
  const onBarUpdateRef = useRef(onBarUpdate);
  const onOrderbookRef = useRef(onOrderbook);
  const onLiquidationRef = useRef(onLiquidation);
  const selectedProviderRef = useRef(selectedProvider);
  const lastVisualTickTsRef = useRef<number>(0);
  onTickRef.current = onTick;
  onAnalyticalTickRef.current = onAnalyticalTick;
  onBarUpdateRef.current = onBarUpdate;
  onOrderbookRef.current = onOrderbook;
  onLiquidationRef.current = onLiquidation;
  selectedProviderRef.current = selectedProvider;

  const hasAnalyticalConsumers = Boolean(onAnalyticalTick || onBarUpdate);

  useEffect(() => {
    lastVisualTickTsRef.current = 0;
  }, [canonSym, selectedProvider]);

  useEffect(() => {
    if (typeof window === "undefined" || !canonSym) return;

    const unsubStatus = marketWsHub.subscribeStatus((snap) => {
      setHealth((prev) => (prev === snap.health ? prev : snap.health));
      setLatencyMs((prev) => (prev === snap.latencyMs ? prev : snap.latencyMs));
    });

    const unsubSymbol = marketWsHub.subscribeSymbol(
      canonSym,
      (frame) => {
        if (!sourceMatchesProvider(frame.source, selectedProviderRef.current)) return;
        const d = frame.data;
        if (frame.source) {
          const formatted = formatProviderLabel(frame.source);
          setProvider((prev) => (prev === formatted ? prev : formatted));
        }

        if (frame.type === "tick") {
          const parsed = parseTickFrame(canonSym, frame);
          if (parsed) {
            const ts = parsed.source_time_utc_ms ?? parsed.ts_ms;
            if (ts > 0 && lastVisualTickTsRef.current > 0 && ts < lastVisualTickTsRef.current) {
              return;
            }
            if (ts > lastVisualTickTsRef.current) {
              lastVisualTickTsRef.current = ts;
            }
            onTickRef.current?.(parsed);
          }
        } else if (frame.type === "orderbook") {
          const rawBids = Array.isArray(d.bids) ? (d.bids as Array<[unknown, unknown]>) : [];
          const rawAsks = Array.isArray(d.asks) ? (d.asks as Array<[unknown, unknown]>) : [];
          const bids: Array<[number, number | null]> = [];
          const asks: Array<[number, number | null]> = [];
          for (const lvl of rawBids) {
            const p = finiteOrNull(Array.isArray(lvl) ? lvl[0] : (lvl as { price?: unknown })?.price);
            const q = finiteOrNull(Array.isArray(lvl) ? lvl[1] : (lvl as { size?: unknown })?.size);
            if (p !== null && p > 0) bids.push([p, q]);
          }
          for (const lvl of rawAsks) {
            const p = finiteOrNull(Array.isArray(lvl) ? lvl[0] : (lvl as { price?: unknown })?.price);
            const q = finiteOrNull(Array.isArray(lvl) ? lvl[1] : (lvl as { size?: unknown })?.size);
            if (p !== null && p > 0) asks.push([p, q]);
          }
          if (bids.length > 0 || asks.length > 0) {
            onOrderbookRef.current?.({
              symbol: canonSym,
              bids,
              asks,
              depth_mode: typeof d.depth_mode === "string" ? d.depth_mode : undefined,
              complete_snapshot: typeof d.complete_snapshot === "boolean" ? d.complete_snapshot : undefined,
              quality_flags: Array.isArray(d.quality_flags) ? (d.quality_flags as string[]) : undefined,
              source_time_utc_ms: finiteOrNull(d.source_time_utc_ms),
              seq: frame.seq ?? finiteOrNull(d.seq),
              source: frame.source || "market_ws",
            });
          }
        } else if (frame.type === "liquidation") {
          const price = Number(d.price ?? 0);
          const qty = Number(d.qty ?? 0);
          if (Number.isFinite(price) && price > 0) {
            onLiquidationRef.current?.({
              symbol: canonSym,
              side: String(d.side || "BUY").toUpperCase() === "SELL" ? "SELL" : "BUY",
              price,
              qty: Number.isFinite(qty) ? qty : 0,
              usd_value: Number(d.usd_value ?? price * qty),
              source: frame.source || "market_ws",
              ts_ms: Number(d.ts_ms ?? Date.now()),
            });
          }
        }
      },
      { provider: selectedProvider, priority },
    );

    const unsubAnalytical = hasAnalyticalConsumers
      ? marketWsHub.subscribeAnalytical(
          canonSym,
          (frame) => {
            if (!sourceMatchesProvider(frame.source, selectedProviderRef.current)) return;
            if (frame.type === "tick" && onAnalyticalTickRef.current) {
              const parsed = parseTickFrame(canonSym, frame);
              if (parsed) onAnalyticalTickRef.current(parsed);
            } else if (frame.type === "bar_update" && onBarUpdateRef.current) {
              const parsedBar = parseBarUpdateFrame(canonSym, frame);
              if (parsedBar) onBarUpdateRef.current(parsedBar);
            }
          },
          { provider: selectedProvider, priority },
        )
      : undefined;

    return () => {
      unsubAnalytical?.();
      unsubSymbol();
      unsubStatus();
    };
  }, [canonSym, hasAnalyticalConsumers, priority]);

  // Update server-side provider hint without tearing down symbol subscription (prevents MT5 DOM unsubscribe race)
  useEffect(() => {
    if (typeof window === "undefined" || !canonSym) return;
    marketWsHub.updateProviderHint(canonSym, selectedProvider);
  }, [canonSym, selectedProvider]);

  return { health, provider, latencyMs };
}

export function formatProviderLabel(src: string): string {
  const s = src.toLowerCase();
  if (s.includes("mt5_exness") || s.includes("mt5_live")) return "MT5 Exness";
  if (s.includes("capital")) return "Capital.com";
  if (s.includes("dukascopy")) return "Dukascopy";
  if (s.includes("twelve")) return "Twelve Data";
  if (s.includes("itick")) return "iTick Free";
  if (s.includes("okx")) return "OKX WS";
  if (s.includes("sifting")) return "SiftingIO";
  if (s.includes("fred")) return "FRED";
  if (s.includes("binance")) return "Binance WS";
  if (s.includes("bybit")) return "Bybit WS";
  if (s.includes("kraken")) return "Kraken WS";
  if (s.includes("tiingo")) return "Tiingo FX";
  if (s.includes("alpaca")) return "Alpaca IEX";
  if (s.includes("stooq")) return "Stooq";
  if (s.includes("frankfurter")) return "Frankfurter";
  if (s.includes("market_history")) return "Market Feed";
  return src || "Market WS";
}
