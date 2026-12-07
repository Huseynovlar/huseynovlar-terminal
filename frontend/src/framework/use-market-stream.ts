import { useEffect, useRef, useState } from "react";

import { canonicalMarketSymbol, marketWsHub, type SharedMarketHealth } from "@/framework/open-market-ws";

export type MarketFeedHealth = SharedMarketHealth;

export interface MarketTickEvent {
  symbol: string;
  bid: number;
  ask: number;
  price: number;
  bid_size?: number;
  ask_size?: number;
  side?: "buy" | "sell";
  source: string;
  ts_ms: number;
}

export interface MarketOrderbookEvent {
  symbol: string;
  bids: Array<[number, number]>;
  asks: Array<[number, number]>;
  depth_mode?: string;
  source: string;
}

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
  onTick?: (tick: MarketTickEvent) => void;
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

/**
 * Multiplexed, reference-counted `/api/v1/ws/market` hook.
 * - Shares one underlying WebSocket connection via `marketWsHub`.
 * - Sends `subscribe` on first subscriber and `unsubscribe` when the last subscriber unmounts.
 * - Automatically restores active subscriptions on reconnect.
 * - Strictly filters incoming ticks/orderbooks to match the selected provider (zero source mixing).
 * - Coalesced 60fps rAF delivery for ticks/orderbooks; lossless immediate delivery for liquidations.
 */
export function useMarketStream({
  symbol,
  provider: selectedProvider,
  onTick,
  onOrderbook,
  onLiquidation,
}: UseMarketStreamOptions) {
  const canonSym = canonicalMarketSymbol(symbol);
  const [health, setHealth] = useState<MarketFeedHealth>("connecting");
  const [provider, setProvider] = useState<string>("Market WS");
  const [latencyMs, setLatencyMs] = useState<number | null>(null);

  const onTickRef = useRef(onTick);
  const onOrderbookRef = useRef(onOrderbook);
  const onLiquidationRef = useRef(onLiquidation);
  const selectedProviderRef = useRef(selectedProvider);
  onTickRef.current = onTick;
  onOrderbookRef.current = onOrderbook;
  onLiquidationRef.current = onLiquidation;
  selectedProviderRef.current = selectedProvider;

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
          const bid = Number(d.bid ?? d.price ?? 0);
          const ask = Number(d.ask ?? bid);
          if (bid > 0) {
            onTickRef.current?.({
              symbol: canonSym,
              bid,
              ask: ask >= bid ? ask : bid,
              price: Number(d.price ?? (bid + (ask >= bid ? ask : bid)) / 2),
              bid_size: Number(d.bid_size ?? 1),
              ask_size: Number(d.ask_size ?? 1),
              side: d.side === "sell" ? "sell" : "buy",
              source: frame.source || "market_ws",
              ts_ms: Number(d.ts_ms ?? Date.now()),
            });
          }
        } else if (frame.type === "orderbook") {
          const bids = Array.isArray(d.bids) ? (d.bids as Array<[number, number]>) : [];
          const asks = Array.isArray(d.asks) ? (d.asks as Array<[number, number]>) : [];
          if (bids.length > 0 || asks.length > 0) {
            onOrderbookRef.current?.({
              symbol: canonSym,
              bids,
              asks,
              depth_mode: typeof d.depth_mode === "string" ? d.depth_mode : undefined,
              source: frame.source || "market_ws",
            });
          }
        } else if (frame.type === "liquidation") {
          const price = Number(d.price ?? 0);
          const qty = Number(d.qty ?? 0);
          if (price > 0) {
            onLiquidationRef.current?.({
              symbol: canonSym,
              side: String(d.side || "BUY").toUpperCase() === "SELL" ? "SELL" : "BUY",
              price,
              qty,
              usd_value: Number(d.usd_value ?? price * qty),
              source: frame.source || "market_ws",
              ts_ms: Number(d.ts_ms ?? Date.now()),
            });
          }
        }
      },
      { provider: selectedProvider },
    );

    return () => {
      unsubSymbol();
      unsubStatus();
    };
  }, [canonSym]);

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
