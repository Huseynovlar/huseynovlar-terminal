import { useEffect, useMemo, useRef, useState } from "react";

import { Activity, BookOpen, Layers } from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { apiRequest } from "@/framework/api-client";
import { canonicalMarketSymbol, marketWsHub } from "@/framework/open-market-ws";
import { useLiveEvents } from "@/framework/use-live-socket";
import {
  extractConfirmedTradeSide,
  formatDomSize,
  formatSessionAgeRu,
  parseDepthLevel,
  resolveQuoteDirection,
  type TruthfulDepthLevel,
  type TruthfulTickPoint,
} from "@/lib/dom-ticks-utils";

interface TicksHistoryResponse {
  symbol: string;
  ticks?: Array<{
    ts_ms?: number;
    source_time_utc_ms?: number | null;
    bid?: number;
    ask?: number;
    last?: number | null;
    price?: number;
    volume_real?: number | null;
    flags?: number | null;
    side?: string;
    trade_side?: string | null;
    quote_direction?: string | null;
    kind?: string;
    source?: string;
  }>;
  orderbook?: {
    bids?: Array<[number, number | null]>;
    asks?: Array<[number, number | null]>;
    depth_mode?: string;
    source?: string;
  } | null;
}

function sourceDisplayName(src: string): string {
  if (src === "mt5_exness") return "MT5 Exness (WSS)";
  if (src === "tiingo_fx") return "Tiingo FX WS";
  if (src === "mt5_live") return "MT5 Bridge";
  if (src === "binance_vision" || src === "binance") return "Binance WS";
  if (src === "alpaca_iex") return "Alpaca IEX WS";
  if (src === "finnhub") return "Finnhub WS";
  return src || "Market WS";
}

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

function formatMt5Date(ms: number): string {
  const d = new Date(ms);
  return `${d.getUTCFullYear()}.${pad2(d.getUTCMonth() + 1)}.${pad2(d.getUTCDate())}`;
}

function formatMt5TimeShort(ms: number): string {
  const d = new Date(ms);
  return `${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}`;
}

function formatMt5TimeSec(ms: number): string {
  const d = new Date(ms);
  return `${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}:${pad2(d.getUTCSeconds())}`;
}

/**
 * Real-time Order Book (DOM) + Unified Bid/Ask Tick Chart (Market Data Engine V2 — WP4):
 * - Unknown DOM liquidity sizes render truthfully as "—" / N/A (never fabricated 0.01 or 1.00).
 * - Strictly separates confirmed trades (`trade_side` from broker flags) from quote changes
 *   (`quote_direction`). Never fabricates aggressor side from mid-price movement.
 * - Uses real broker tick history (never fabricates synthetic ticks from `initialPrice`/OHLC)
 *   and displays elapsed session age when the market is closed/stale.
 */
export function OrderBookAndTicks({
  symbol,
  initialPrice,
}: {
  symbol: string;
  initialPrice?: number | null;
}) {
  const [bids, setBids] = useState<TruthfulDepthLevel[]>([]);
  const [asks, setAsks] = useState<TruthfulDepthLevel[]>([]);
  const [depthMode, setDepthMode] = useState<"L2" | "L1" | "UNKNOWN">("UNKNOWN");
  const [ticks, setTicks] = useState<TruthfulTickPoint[]>([]);
  const [quoteUpCount, setQuoteUpCount] = useState(0);
  const [quoteDownCount, setQuoteDownCount] = useState(0);
  const [confirmedBuyCount, setConfirmedBuyCount] = useState(0);
  const [confirmedSellCount, setConfirmedSellCount] = useState(0);
  const [feedLabel, setFeedLabel] = useState<string>("Market WS");
  const [feedLive, setFeedLive] = useState(false);

  const canonSym = useMemo(() => canonicalMarketSymbol(symbol), [symbol]);
  const ticksRef = useRef<TruthfulTickPoint[]>([]);
  const hasL2Ref = useRef(false);
  const bidLadderRef = useRef<Map<string, TruthfulDepthLevel>>(new Map());
  const askLadderRef = useRef<Map<string, TruthfulDepthLevel>>(new Map());
  const latestBidsRef = useRef<TruthfulDepthLevel[] | null>(null);
  const latestAsksRef = useRef<TruthfulDepthLevel[] | null>(null);
  const latestDepthModeRef = useRef<"L2" | "L1" | "UNKNOWN" | null>(null);
  const pendingQuoteUpRef = useRef(0);
  const pendingQuoteDownRef = useRef(0);
  const pendingConfirmedBuyRef = useRef(0);
  const pendingConfirmedSellRef = useRef(0);
  const pendingLabelRef = useRef<string | null>(null);
  const dirtyTicksRef = useRef(false);
  const dirtyDomRef = useRef(false);
  const dirtyFeedLiveRef = useRef(false);
  const rafIdRef = useRef<number | null>(null);

  const flushVisualState = () => {
    rafIdRef.current = null;
    if (typeof document !== "undefined" && document.hidden) return;
    if (dirtyTicksRef.current) {
      dirtyTicksRef.current = false;
      setTicks([...ticksRef.current]);
    }
    if (dirtyDomRef.current) {
      dirtyDomRef.current = false;
      if (latestBidsRef.current) {
        setBids(latestBidsRef.current);
        latestBidsRef.current = null;
      }
      if (latestAsksRef.current) {
        setAsks(latestAsksRef.current);
        latestAsksRef.current = null;
      }
      if (latestDepthModeRef.current) {
        setDepthMode(latestDepthModeRef.current);
        latestDepthModeRef.current = null;
      }
    }
    if (pendingQuoteUpRef.current > 0) {
      const d = pendingQuoteUpRef.current;
      pendingQuoteUpRef.current = 0;
      setQuoteUpCount((c) => c + d);
    }
    if (pendingQuoteDownRef.current > 0) {
      const d = pendingQuoteDownRef.current;
      pendingQuoteDownRef.current = 0;
      setQuoteDownCount((c) => c + d);
    }
    if (pendingConfirmedBuyRef.current > 0) {
      const d = pendingConfirmedBuyRef.current;
      pendingConfirmedBuyRef.current = 0;
      setConfirmedBuyCount((c) => c + d);
    }
    if (pendingConfirmedSellRef.current > 0) {
      const d = pendingConfirmedSellRef.current;
      pendingConfirmedSellRef.current = 0;
      setConfirmedSellCount((c) => c + d);
    }
    if (pendingLabelRef.current !== null) {
      const lbl = pendingLabelRef.current;
      pendingLabelRef.current = null;
      setFeedLabel((prev) => (prev === lbl ? prev : lbl));
    }
    if (dirtyFeedLiveRef.current) {
      dirtyFeedLiveRef.current = false;
      setFeedLive(true);
    }
  };

  const scheduleVisualFlush = () => {
    if (typeof window === "undefined") return;
    if (typeof document !== "undefined" && document.hidden) return;
    if (rafIdRef.current !== null) return;
    rafIdRef.current = window.requestAnimationFrame(flushVisualState);
  };

  const ingestIncomingMarketPayload = (evtType: string, d: Record<string, unknown>, explicitSource?: string) => {
    const evtSym = canonicalMarketSymbol(String(d.symbol ?? d.asset_code ?? ""));
    if (!evtSym || evtSym !== canonSym) return;

    const src = String(explicitSource ?? d.source ?? "");
    if (src === "mt5_live") return;
    if (src) pendingLabelRef.current = sourceDisplayName(src);
    dirtyFeedLiveRef.current = true;

    if (evtType === "orderbook") {
      const rawBids = Array.isArray(d.bids) ? d.bids : [];
      const rawAsks = Array.isArray(d.asks) ? d.asks : [];
      const parsedBids = rawBids
        .map((lvl) => parseDepthLevel(lvl as [unknown, unknown]))
        .filter((x): x is TruthfulDepthLevel => x !== null);
      const parsedAsks = rawAsks
        .map((lvl) => parseDepthLevel(lvl as [unknown, unknown]))
        .filter((x): x is TruthfulDepthLevel => x !== null);

      const rawMode = String(d.depth_mode ?? "").toUpperCase();
      const isRealL2 = rawMode === "L2" || (rawMode !== "L1" && (parsedBids.length > 1 || parsedAsks.length > 1));
      if (isRealL2) {
        hasL2Ref.current = true;
        latestDepthModeRef.current = "L2";
        if (parsedBids.length > 0) latestBidsRef.current = parsedBids.slice(0, 10);
        if (parsedAsks.length > 0) latestAsksRef.current = parsedAsks.slice(0, 10);
        dirtyDomRef.current = true;
        scheduleVisualFlush();
        return;
      }

      if (!hasL2Ref.current) {
        latestDepthModeRef.current = "L1";
        const topBidLvl = parsedBids[0] ?? (Number(d.best_bid) > 0 ? { price: Number(d.best_bid), qty: null } : null);
        const topAskLvl = parsedAsks[0] ?? (Number(d.best_ask) > 0 ? { price: Number(d.best_ask), qty: null } : null);
        if (topBidLvl && topBidLvl.price > 0) {
          const effAskPrice = topAskLvl && topAskLvl.price >= topBidLvl.price ? topAskLvl.price : topBidLvl.price;
          const dec = topBidLvl.price < 10 ? 5 : 2;
          for (const [k, v] of bidLadderRef.current.entries()) {
            if (v.price > effAskPrice) bidLadderRef.current.delete(k);
          }
          for (const [k, v] of askLadderRef.current.entries()) {
            if (v.price < topBidLvl.price) askLadderRef.current.delete(k);
          }
          bidLadderRef.current.set(topBidLvl.price.toFixed(dec), topBidLvl);
          askLadderRef.current.set(effAskPrice.toFixed(dec), {
            price: effAskPrice,
            qty: topAskLvl ? topAskLvl.qty : null,
          });
          const sortedBids = Array.from(bidLadderRef.current.values())
            .sort((a, b) => b.price - a.price)
            .slice(0, 8);
          const sortedAsks = Array.from(askLadderRef.current.values())
            .sort((a, b) => a.price - b.price)
            .slice(0, 8);
          bidLadderRef.current = new Map(sortedBids.map((x) => [x.price.toFixed(dec), x]));
          askLadderRef.current = new Map(sortedAsks.map((x) => [x.price.toFixed(dec), x]));
          latestBidsRef.current = sortedBids;
          latestAsksRef.current = sortedAsks;
          dirtyDomRef.current = true;
          scheduleVisualFlush();
        }
      }
      return;
    }

    if (evtType !== "tick") return;

    const rawBid = Number(d.bid ?? d.price ?? 0);
    const rawAsk = Number(d.ask ?? (rawBid > 0 ? rawBid : 0));
    if (!Number.isFinite(rawBid) || rawBid <= 0) return;

    const bid = rawBid;
    const effAsk = Number.isFinite(rawAsk) && rawAsk >= bid ? rawAsk : bid;
    const lastVal =
      d.last !== null && d.last !== undefined && Number.isFinite(Number(d.last)) && Number(d.last) > 0
        ? Number(d.last)
        : null;
    const volReal =
      d.volume_real !== null && d.volume_real !== undefined && Number.isFinite(Number(d.volume_real))
        ? Number(d.volume_real)
        : null;

    // Never fabricate liquidity sizes from missing/null tick fields
    const bidSz =
      d.bid_size !== null && d.bid_size !== undefined && Number.isFinite(Number(d.bid_size))
        ? Number(d.bid_size)
        : null;
    const askSz =
      d.ask_size !== null && d.ask_size !== undefined && Number.isFinite(Number(d.ask_size))
        ? Number(d.ask_size)
        : null;

    const rawTs = Number(d.source_time_utc_ms ?? d.ts_ms ?? 0);
    const ts = Number.isFinite(rawTs) && rawTs > 0 ? rawTs : Date.now();

    const prevLast = ticksRef.current[ticksRef.current.length - 1];
    const mid = (bid + effAsk) / 2;
    const prevMid = prevLast ? (prevLast.bid + prevLast.ask) / 2 : null;
    const tradeSide = extractConfirmedTradeSide(d);
    const quoteDirection = resolveQuoteDirection(d, prevMid, mid);
    const kind: "trade" | "quote" = tradeSide !== null || d.kind === "trade" ? "trade" : "quote";

    const next: TruthfulTickPoint = {
      ts,
      bid,
      ask: effAsk,
      last: lastVal,
      kind,
      tradeSide,
      quoteDirection,
      volumeReal: volReal,
      source: src || "market_ws",
    };
    ticksRef.current = [...ticksRef.current.slice(-139), next];
    dirtyTicksRef.current = true;

    if (!hasL2Ref.current) {
      latestDepthModeRef.current = "L1";
      const dec = bid < 10 ? 5 : 2;
      for (const [k, v] of bidLadderRef.current.entries()) {
        if (v.price > effAsk) bidLadderRef.current.delete(k);
      }
      for (const [k, v] of askLadderRef.current.entries()) {
        if (v.price < bid) askLadderRef.current.delete(k);
      }
      bidLadderRef.current.set(bid.toFixed(dec), { price: bid, qty: bidSz });
      askLadderRef.current.set(effAsk.toFixed(dec), { price: effAsk, qty: askSz });

      const sortedBids = Array.from(bidLadderRef.current.values())
        .sort((a, b) => b.price - a.price)
        .slice(0, 8);
      const sortedAsks = Array.from(askLadderRef.current.values())
        .sort((a, b) => a.price - b.price)
        .slice(0, 8);

      bidLadderRef.current = new Map(sortedBids.map((x) => [x.price.toFixed(dec), x]));
      askLadderRef.current = new Map(sortedAsks.map((x) => [x.price.toFixed(dec), x]));
      latestBidsRef.current = sortedBids;
      latestAsksRef.current = sortedAsks;
      dirtyDomRef.current = true;
    }

    if (tradeSide === "buy") pendingConfirmedBuyRef.current += 1;
    else if (tradeSide === "sell") pendingConfirmedSellRef.current += 1;
    if (quoteDirection === "up") pendingQuoteUpRef.current += 1;
    else if (quoteDirection === "down") pendingQuoteDownRef.current += 1;
    scheduleVisualFlush();
  };

  // Pause visual repaints while tab is hidden and immediately resync on visibility restore
  useEffect(() => {
    if (typeof document === "undefined") return;
    const onVisibilityChange = () => {
      if (
        !document.hidden &&
        (dirtyTicksRef.current ||
          dirtyDomRef.current ||
          pendingQuoteUpRef.current > 0 ||
          pendingQuoteDownRef.current > 0 ||
          pendingConfirmedBuyRef.current > 0 ||
          pendingConfirmedSellRef.current > 0)
      ) {
        scheduleVisualFlush();
      }
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
      if (rafIdRef.current !== null) {
        window.cancelAnimationFrame(rafIdRef.current);
        rafIdRef.current = null;
      }
    };
  }, []);

  // 1. Reset & hydrate real broker ticks from GET /charts/ticks/{symbol} (never fabricate synthetic seeds)
  useEffect(() => {
    const controller = new AbortController();
    setBids([]);
    setAsks([]);
    setDepthMode("UNKNOWN");
    setTicks([]);
    setQuoteUpCount(0);
    setQuoteDownCount(0);
    setConfirmedBuyCount(0);
    setConfirmedSellCount(0);
    setFeedLive(false);
    setFeedLabel("Market WS");
    ticksRef.current = [];
    hasL2Ref.current = false;
    bidLadderRef.current.clear();
    askLadderRef.current.clear();
    latestBidsRef.current = null;
    latestAsksRef.current = null;
    latestDepthModeRef.current = null;
    pendingQuoteUpRef.current = 0;
    pendingQuoteDownRef.current = 0;
    pendingConfirmedBuyRef.current = 0;
    pendingConfirmedSellRef.current = 0;
    pendingLabelRef.current = null;
    dirtyTicksRef.current = false;
    dirtyDomRef.current = false;
    dirtyFeedLiveRef.current = false;

    apiRequest<TicksHistoryResponse>(`/charts/ticks/${encodeURIComponent(canonSym)}?limit=140`, {
      signal: controller.signal,
    })
      .then((res) => {
        if (controller.signal.aborted) return;
        const rawList = Array.isArray(res.ticks) ? res.ticks : [];
        const hydrated: TruthfulTickPoint[] = [];
        let qUp = 0;
        let qDown = 0;
        let tBuy = 0;
        let tSell = 0;
        let lastSrc = "";
        let prevMid: number | null = null;

        for (const item of rawList) {
          if (item.source === "history_seed") continue;
          const bid = Number(item.bid ?? item.price ?? 0);
          const ask = Number(item.ask ?? bid);
          if (!Number.isFinite(bid) || bid <= 0) continue;
          const effAsk = Number.isFinite(ask) && ask >= bid ? ask : bid;
          const mid = (bid + effAsk) / 2;
          const rawRec = item as unknown as Record<string, unknown>;
          const tradeSide = extractConfirmedTradeSide(rawRec);
          const quoteDirection = resolveQuoteDirection(rawRec, prevMid, mid);
          prevMid = mid;

          if (tradeSide === "buy") tBuy += 1;
          else if (tradeSide === "sell") tSell += 1;
          if (quoteDirection === "up") qUp += 1;
          else if (quoteDirection === "down") qDown += 1;

          if (item.source) lastSrc = item.source;
          const rawTs = Number(item.source_time_utc_ms ?? item.ts_ms ?? 0);
          if (!Number.isFinite(rawTs) || rawTs <= 0) continue;

          hydrated.push({
            ts: rawTs,
            bid,
            ask: effAsk,
            last:
              item.last !== null && item.last !== undefined && Number.isFinite(Number(item.last))
                ? Number(item.last)
                : null,
            kind: tradeSide !== null || item.kind === "trade" ? "trade" : "quote",
            tradeSide,
            quoteDirection,
            volumeReal:
              item.volume_real !== null &&
              item.volume_real !== undefined &&
              Number.isFinite(Number(item.volume_real))
                ? Number(item.volume_real)
                : null,
            source: item.source || "market_ws",
          });
        }

        if (hydrated.length > 0 && ticksRef.current.length === 0) {
          ticksRef.current = hydrated;
          setTicks(hydrated);
          setQuoteUpCount(qUp);
          setQuoteDownCount(qDown);
          setConfirmedBuyCount(tBuy);
          setConfirmedSellCount(tSell);
          if (lastSrc) {
            setFeedLabel(sourceDisplayName(lastSrc));
            setFeedLive(true);
          }
          // Populate initial observed L1 ladder WITHOUT fabricating sizes (qty: null)
          const dec = hydrated[hydrated.length - 1]!.bid < 10 ? 5 : 2;
          for (const pt of hydrated.slice(-24)) {
            bidLadderRef.current.set(pt.bid.toFixed(dec), { price: pt.bid, qty: null });
            askLadderRef.current.set(pt.ask.toFixed(dec), { price: pt.ask, qty: null });
          }
          setBids(
            Array.from(bidLadderRef.current.values())
              .sort((a, b) => b.price - a.price)
              .slice(0, 8),
          );
          setAsks(
            Array.from(askLadderRef.current.values())
              .sort((a, b) => a.price - b.price)
              .slice(0, 8),
          );
          setDepthMode("L1");
        }

        if (res.orderbook?.bids?.length || res.orderbook?.asks?.length) {
          const obDepthMode = String(res.orderbook.depth_mode ?? "").toUpperCase();
          const obBids = (res.orderbook.bids ?? [])
            .map((lvl) => parseDepthLevel(lvl))
            .filter((x): x is TruthfulDepthLevel => x !== null);
          const obAsks = (res.orderbook.asks ?? [])
            .map((lvl) => parseDepthLevel(lvl))
            .filter((x): x is TruthfulDepthLevel => x !== null);
          const isRealL2 = obDepthMode === "L2" || (obDepthMode !== "L1" && (obBids.length > 1 || obAsks.length > 1));
          if (isRealL2) {
            hasL2Ref.current = true;
            setDepthMode("L2");
            setBids(obBids.slice(0, 10));
            setAsks(obAsks.slice(0, 10));
          } else if (!hasL2Ref.current) {
            setDepthMode("L1");
            const topBid = obBids[0];
            const topAsk = obAsks[0];
            const refPx = topBid?.price || topAsk?.price || 0;
            if (refPx > 0) {
              const dec = refPx < 10 ? 5 : 2;
              if (topBid) bidLadderRef.current.set(topBid.price.toFixed(dec), topBid);
              if (topAsk) askLadderRef.current.set(topAsk.price.toFixed(dec), topAsk);
              setBids(
                Array.from(bidLadderRef.current.values())
                  .sort((a, b) => b.price - a.price)
                  .slice(0, 8),
              );
              setAsks(
                Array.from(askLadderRef.current.values())
                  .sort((a, b) => a.price - b.price)
                  .slice(0, 8),
              );
            }
          }
        }
      })
      .catch(() => {});

    return () => {
      controller.abort();
    };
  }, [canonSym]);

  // 2. Subscribe to ordered pre-coalesce analytical lane on /ws/market (with ACTIVE priority promotion)
  useEffect(() => {
    if (typeof window === "undefined" || !canonSym) return;
    const unsub = marketWsHub.subscribeAnalytical(
      canonSym,
      (frame) => {
        if (frame.type === "tick" || frame.type === "orderbook") {
          ingestIncomingMarketPayload(frame.type, frame.data, frame.source);
        }
      },
      { priority: "active" },
    );
    return () => {
      unsub();
    };
  }, [canonSym]);

  // Also accept relayed orderbook/tick frames from legacy /ws/live if present
  useLiveEvents(["tick", "orderbook"], (evt) => {
    const d = (evt.data ?? {}) as Record<string, unknown>;
    ingestIncomingMarketPayload(evt.type, d);
  });

  const { hasKnownLiquidity, maxQty, bidSum, askSum, spread, spreadBps } = useMemo(() => {
    const knownQtys = [...bids, ...asks]
      .map((l) => l.qty)
      .filter((q): q is number => q !== null && Number.isFinite(q) && q > 0);
    const hasLiq = knownQtys.length > 0;
    const mQty = hasLiq ? Math.max(...knownQtys) : 0;
    const bSum = bids.reduce((acc, l) => acc + (l.qty ?? 0), 0);
    const aSum = asks.reduce((acc, l) => acc + (l.qty ?? 0), 0);
    const bestBid = bids[0]?.price ?? ticks[ticks.length - 1]?.bid ?? 0;
    const bestAsk = asks[0]?.price ?? ticks[ticks.length - 1]?.ask ?? 0;
    const sp = bestBid > 0 && bestAsk > 0 ? Math.max(0, bestAsk - bestBid) : 0;
    const bps = bestBid > 0 && sp > 0 ? (sp / bestBid) * 10000 : 0;
    return { hasKnownLiquidity: hasLiq, maxQty: mQty, bidSum: bSum, askSum: aSum, spread: sp, spreadBps: bps };
  }, [bids, asks, ticks]);

  const buyPressurePct =
    hasKnownLiquidity && bidSum + askSum > 0 ? Math.round((bidSum / (bidSum + askSum)) * 100) : null;
  const latestTickTs = ticks.length > 0 ? ticks[ticks.length - 1]!.ts : null;
  const sessionAgeLabel = useMemo(() => {
    if (!latestTickTs) return null;
    const ageMs = Date.now() - latestTickTs;
    if (ageMs < 120_000) return null;
    return formatSessionAgeRu(latestTickTs);
  }, [latestTickTs]);

  const refPrice = ticks[ticks.length - 1]?.bid ?? bids[0]?.price ?? initialPrice ?? 0;
  const decimals = refPrice > 0 && refPrice < 10 ? 5 : 3;
  const domDecimals = refPrice > 0 && refPrice < 10 ? 5 : 2;

  const mt5TickSvg = useMemo(() => {
    if (ticks.length === 0) return null;
    const pts = ticks.length === 1 ? [ticks[0]!, ticks[0]!] : ticks;
    const allPrices = pts.flatMap((t) => [t.bid, t.ask]);
    let minP = Math.min(...allPrices);
    let maxP = Math.max(...allPrices);
    if (maxP - minP < 1e-6) {
      const pad = Math.max(minP * 0.0003, 0.15);
      minP -= pad;
      maxP += pad;
    } else {
      const pad = (maxP - minP) * 0.09;
      minP -= pad;
      maxP += pad;
    }
    const span = Math.max(maxP - minP, 1e-6);

    const w = 580;
    const h = 236;
    const padLeft = 8;
    const padTop = 10;
    const padBottom = 22;
    const axisRightW = 68;
    const plotRight = w - axisRightW;
    const plotW = plotRight - padLeft;
    const plotH = h - padTop - padBottom;
    const traceWidth = plotW * 0.94;

    const mapX = (i: number) => padLeft + (i / Math.max(1, pts.length - 1)) * traceWidth;
    const mapY = (p: number) => padTop + ((maxP - p) / span) * plotH;

    const bidPoints = pts.map((t, i) => `${mapX(i).toFixed(1)},${mapY(t.bid).toFixed(1)}`).join(" ");
    const askPoints = pts.map((t, i) => `${mapX(i).toFixed(1)},${mapY(t.ask).toFixed(1)}`).join(" ");

    const last = pts[pts.length - 1]!;
    const lastX = mapX(pts.length - 1);
    const lastAskY = mapY(last.ask);
    const lastBidY = mapY(last.bid);

    let askBadgeY = lastAskY;
    let bidBadgeY = lastBidY;
    if (Math.abs(bidBadgeY - askBadgeY) < 15) {
      const midY = (askBadgeY + bidBadgeY) / 2;
      askBadgeY = midY - 8;
      bidBadgeY = midY + 8;
    }

    const yTicks = Array.from({ length: 7 }, (_, idx) => {
      const ratio = idx / 6;
      const y = padTop + ratio * plotH;
      const price = maxP - ratio * span;
      return { y, price };
    });

    const xTicks = Array.from({ length: 6 }, (_, idx) => {
      const ratio = idx / 5;
      const x = padLeft + ratio * plotW;
      const ptIdx = Math.min(pts.length - 1, Math.round(ratio * (pts.length - 1)));
      const ts = pts[ptIdx]!.ts;
      const label =
        idx === 0
          ? formatMt5Date(ts)
          : idx === 5
            ? formatMt5TimeSec(last.ts)
            : formatMt5TimeShort(ts);
      return { x, label };
    });

    return {
      w,
      h,
      padLeft,
      padTop,
      plotRight,
      plotBottom: padTop + plotH,
      bidPoints,
      askPoints,
      last,
      lastX,
      lastAskY,
      lastBidY,
      askBadgeY,
      bidBadgeY,
      yTicks,
      xTicks,
    };
  }, [ticks]);

  return (
    <div className="grid grid-cols-1 gap-2 lg:grid-cols-2">
      {/* Live Order Book (DOM) */}
      <Card className="rounded-[4px] border-[var(--border-subtle)] bg-[var(--bg-surface)] shadow-none">
        <CardHeader className="flex flex-row items-center justify-between gap-2 px-3 py-2">
          <CardTitle className="flex items-center gap-1.5 text-xs font-semibold text-[var(--text-primary)]">
            <Layers className="size-3.5 text-[var(--color-primary)]" />
            Стакан котировок ({depthMode === "L2" ? "L2 DOM" : "L1 OTC"}) — {symbol.toUpperCase()}
          </CardTitle>
          <Badge
            variant="outline"
            className={`inline-flex items-center gap-1.5 rounded-[2px] font-mono text-[10px] ${
              feedLive ? "border-[var(--color-profit)] text-[var(--color-profit)]" : "border-[var(--border-subtle)] text-[var(--text-secondary)]"
            }`}
          >
            <span className={`size-1.5 rounded-full ${feedLive ? "bg-[var(--color-profit)]" : "bg-[var(--text-secondary)]"}`} />
            {feedLabel}
          </Badge>
        </CardHeader>
        <CardContent className="space-y-2 px-3 pb-3">
          {bids.length === 0 && asks.length === 0 ? (
            <div className="rounded-[4px] border border-dashed border-[var(--border-subtle)] p-5 text-center text-xs text-[var(--text-secondary)]">
              <BookOpen className="mx-auto mb-1.5 size-4 opacity-70" />
              Ожидание котировок <span className="font-mono font-semibold">{symbol.toUpperCase()}</span>
            </div>
          ) : (
            <>
              <div className="space-y-1">
                <div className="flex justify-between font-mono text-[10px] text-[var(--text-secondary)] tabular-nums">
                  <span className="text-[var(--color-profit)]">
                    Bid {buyPressurePct !== null ? `${buyPressurePct}%` : "N/A"}
                  </span>
                  <span>
                    Спред: {spread.toFixed(domDecimals)} ({spreadBps.toFixed(1)} bps)
                  </span>
                  <span className="text-[var(--color-loss)]">
                    Ask {buyPressurePct !== null ? `${100 - buyPressurePct}%` : "N/A"}
                  </span>
                </div>
                {buyPressurePct !== null ? (
                  <div className="flex h-1.5 w-full overflow-hidden rounded-[2px] bg-[var(--bg-flash-down)]">
                    <div className="bg-[var(--color-profit)] transition-[width] duration-[var(--motion-fast)]" style={{ width: `${buyPressurePct}%` }} />
                  </div>
                ) : (
                  <div className="rounded-[2px] bg-[var(--bg-toolbar)] px-2 py-0.5 text-center font-mono text-[10px] text-[var(--text-secondary)]">
                    Объём заявок недоступен у брокера (N/A · L1 OTC)
                  </div>
                )}
              </div>

              <div className="grid grid-cols-2 gap-2 font-mono text-[11px] tabular-nums">
                <div className="space-y-0.5">
                  <div className="flex justify-between text-[10px] text-[var(--text-secondary)]">
                    <span>Объём</span>
                    <span className="text-[var(--color-profit)]">Bid</span>
                  </div>
                  {bids.map((lvl, idx) => (
                    <div key={`b-${idx}`} className="relative flex justify-between overflow-hidden rounded-[2px] px-1.5 py-0.5">
                      {lvl.qty !== null && maxQty > 0 ? (
                        <div
                          className="pointer-events-none absolute inset-y-0 right-0 bg-[var(--bg-flash-up)]"
                          style={{ width: `${Math.min(100, (lvl.qty / maxQty) * 100)}%` }}
                        />
                      ) : null}
                      <span className="relative text-[var(--text-secondary)]">{formatDomSize(lvl.qty)}</span>
                      <span className="relative font-semibold text-[var(--color-profit)]">{lvl.price.toFixed(domDecimals)}</span>
                    </div>
                  ))}
                </div>

                <div className="space-y-0.5">
                  <div className="flex justify-between text-[10px] text-[var(--text-secondary)]">
                    <span className="text-[var(--color-loss)]">Ask</span>
                    <span>Объём</span>
                  </div>
                  {asks.map((lvl, idx) => (
                    <div key={`a-${idx}`} className="relative flex justify-between overflow-hidden rounded-[2px] px-1.5 py-0.5">
                      {lvl.qty !== null && maxQty > 0 ? (
                        <div
                          className="pointer-events-none absolute inset-y-0 left-0 bg-[var(--bg-flash-down)]"
                          style={{ width: `${Math.min(100, (lvl.qty / maxQty) * 100)}%` }}
                        />
                      ) : null}
                      <span className="relative font-semibold text-[var(--color-loss)]">{lvl.price.toFixed(domDecimals)}</span>
                      <span className="relative text-[var(--text-secondary)]">{formatDomSize(lvl.qty)}</span>
                    </div>
                  ))}
                </div>
              </div>
            </>
          )}
        </CardContent>
      </Card>

      {/* Unified Bid/Ask Tick Chart */}
      <Card className="rounded-[4px] border-[var(--border-subtle)] bg-[var(--bg-surface)] shadow-none">
        <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 px-3 py-2">
          <CardTitle className="flex items-center gap-1.5 text-xs font-semibold text-[var(--text-primary)]">
            <Activity className="size-3.5 text-[var(--color-profit)]" />
            Тиковый поток — Ask / Bid
          </CardTitle>
          <div className="flex items-center gap-1.5 font-mono text-[11px] font-semibold tabular-nums">
            {sessionAgeLabel ? (
              <span className="rounded-[2px] border border-[var(--color-warning)] px-1.5 py-0.5 text-[10px] text-[var(--color-warning)]">
                Закрыт · {sessionAgeLabel}
              </span>
            ) : null}
            {mt5TickSvg ? (
              <>
                <span className="rounded-[2px] bg-[var(--bg-flash-up)] px-1.5 py-0.5 text-[var(--color-profit)]">
                  BID {mt5TickSvg.last.bid.toFixed(decimals)}
                </span>
                <span className="rounded-[2px] bg-[var(--bg-flash-down)] px-1.5 py-0.5 text-[var(--color-loss)]">
                  ASK {mt5TickSvg.last.ask.toFixed(decimals)}
                </span>
              </>
            ) : (
              <span className="text-[10px] text-[var(--text-secondary)]">Нет тиков</span>
            )}
          </div>
        </CardHeader>
        <CardContent className="space-y-1.5 px-3 pb-3">
          {mt5TickSvg ? (
            <>
              <div className="overflow-hidden rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
                <svg viewBox={`0 0 ${mt5TickSvg.w} ${mt5TickSvg.h}`} className="h-56 w-full select-none">
                  <rect
                    x={mt5TickSvg.padLeft}
                    y={mt5TickSvg.padTop}
                    width={mt5TickSvg.plotRight - mt5TickSvg.padLeft}
                    height={mt5TickSvg.plotBottom - mt5TickSvg.padTop}
                    fill="var(--bg-surface)"
                    stroke="var(--border-subtle)"
                    strokeWidth="1"
                  />

                  {mt5TickSvg.xTicks.map((xt, idx) => (
                    <g key={`xg-${idx}`}>
                      {idx > 0 && idx < mt5TickSvg.xTicks.length - 1 ? (
                        <line
                          x1={xt.x}
                          y1={mt5TickSvg.padTop}
                          x2={xt.x}
                          y2={mt5TickSvg.plotBottom}
                          stroke="var(--border-subtle)"
                          strokeDasharray="3 3"
                        />
                      ) : null}
                      <text
                        x={idx === 0 ? xt.x : idx === mt5TickSvg.xTicks.length - 1 ? xt.x - 4 : xt.x}
                        y={mt5TickSvg.h - 6}
                        textAnchor={idx === 0 ? "start" : idx === mt5TickSvg.xTicks.length - 1 ? "end" : "middle"}
                        fill="var(--text-secondary)"
                        fontSize="9.5"
                        fontFamily="IBM Plex Mono, ui-monospace, SFMono-Regular, Menlo, monospace"
                      >
                        {xt.label}
                      </text>
                    </g>
                  ))}

                  {mt5TickSvg.yTicks.map((yt, idx) => (
                    <g key={`yg-${idx}`}>
                      <line
                        x1={mt5TickSvg.padLeft}
                        y1={yt.y}
                        x2={mt5TickSvg.plotRight}
                        y2={yt.y}
                        stroke="var(--border-subtle)"
                        strokeDasharray="3 3"
                      />
                      <text
                        x={mt5TickSvg.plotRight + 5}
                        y={yt.y + 3}
                        fill="var(--text-secondary)"
                        fontSize="9.5"
                        fontFamily="IBM Plex Mono, ui-monospace, SFMono-Regular, Menlo, monospace"
                      >
                        {yt.price.toFixed(decimals)}
                      </text>
                    </g>
                  ))}

                  <polyline
                    fill="none"
                    stroke="var(--color-loss)"
                    strokeWidth="1.45"
                    strokeLinejoin="miter"
                    points={mt5TickSvg.askPoints}
                  />

                  <polyline
                    fill="none"
                    stroke="var(--color-profit)"
                    strokeWidth="1.45"
                    strokeLinejoin="miter"
                    points={mt5TickSvg.bidPoints}
                  />

                  <line
                    x1={mt5TickSvg.lastX}
                    y1={mt5TickSvg.lastAskY}
                    x2={mt5TickSvg.plotRight}
                    y2={mt5TickSvg.lastAskY}
                    stroke="var(--color-loss)"
                    strokeWidth="1.2"
                  />
                  <line
                    x1={mt5TickSvg.lastX}
                    y1={mt5TickSvg.lastBidY}
                    x2={mt5TickSvg.plotRight}
                    y2={mt5TickSvg.lastBidY}
                    stroke="var(--color-profit)"
                    strokeWidth="1.2"
                  />

                  <g transform={`translate(${mt5TickSvg.plotRight + 1}, ${mt5TickSvg.askBadgeY - 7.5})`}>
                    <rect width={64} height={15} rx={2} fill="var(--color-loss)" />
                    <text
                      x={32}
                      y={10.5}
                      textAnchor="middle"
                      fill="#ffffff"
                      fontSize="9.5"
                      fontWeight="700"
                      fontFamily="IBM Plex Mono, ui-monospace, SFMono-Regular, Menlo, monospace"
                    >
                      {mt5TickSvg.last.ask.toFixed(decimals)}
                    </text>
                  </g>

                  <g transform={`translate(${mt5TickSvg.plotRight + 1}, ${mt5TickSvg.bidBadgeY - 7.5})`}>
                    <rect width={64} height={15} rx={2} fill="var(--color-profit)" />
                    <text
                      x={32}
                      y={10.5}
                      textAnchor="middle"
                      fill="#ffffff"
                      fontSize="9.5"
                      fontWeight="700"
                      fontFamily="IBM Plex Mono, ui-monospace, SFMono-Regular, Menlo, monospace"
                    >
                      {mt5TickSvg.last.bid.toFixed(decimals)}
                    </text>
                  </g>
                </svg>
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2 font-mono text-[10px] text-[var(--text-secondary)] tabular-nums">
                <span>
                  Котировки: <span className="text-[var(--color-profit)]">↑{quoteUpCount}</span> /{" "}
                  <span className="text-[var(--color-loss)]">↓{quoteDownCount}</span>
                </span>
                <span>Окно: {ticks.length} тиков</span>
                <span>
                  {confirmedBuyCount + confirmedSellCount > 0 ? (
                    <>
                      Сделки: <span className="text-[var(--color-profit)]">Buy {confirmedBuyCount}</span> /{" "}
                      <span className="text-[var(--color-loss)]">Sell {confirmedSellCount}</span>
                    </>
                  ) : (
                    "Сделки: N/A (поток котировок)"
                  )}
                </span>
              </div>
            </>
          ) : (
            <div className="flex h-56 flex-col items-center justify-center rounded-[4px] border border-dashed border-[var(--border-subtle)] p-4 text-center text-xs text-[var(--text-secondary)]">
              <Activity className="mb-1.5 size-4 opacity-70" />
              Ожидание реальных тиков от брокера…
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
