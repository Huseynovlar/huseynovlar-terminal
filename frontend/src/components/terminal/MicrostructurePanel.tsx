import { memo, useEffect, useMemo, useRef, useState } from "react";

import { apiRequest } from "@/framework/api-client";
import { canonicalMarketSymbol, marketWsHub } from "@/framework/open-market-ws";
import {
  formatProviderLabel,
  type MarketFeedHealth,
  type MarketLiquidationEvent,
  type MarketOrderbookEvent,
  type MarketTickEvent,
  parseTickFrame,
  sourceMatchesProvider,
} from "@/framework/use-market-stream";

interface DepthRow {
  price: number;
  qty: number;
  cum: number;
}

interface TickPoint {
  ts: number;
  bid: number;
  ask: number;
  side: "buy" | "sell";
  qty: number;
}

export interface TicksApiResponse {
  symbol: string;
  ticks?: Array<{
    ts_ms?: number;
    bid?: number;
    ask?: number;
    price?: number;
    bid_size?: number;
    side?: string;
    source?: string;
  }>;
  orderbook?: {
    bids?: Array<[number, number]>;
    asks?: Array<[number, number]>;
    source?: string;
  } | null;
  spread_usd?: number;
  spread_bps?: number;
  market_closed_session?: boolean;
}

export function formatDynamicVolume(qty: number): string {
  if (!Number.isFinite(qty) || qty <= 0) return "—";
  if (qty >= 1_000_000) return `${(qty / 1_000_000).toFixed(2)}M`;
  if (qty >= 10_000) return `${(qty / 1_000).toFixed(1)}K`;
  if (qty >= 100) return qty.toFixed(2);
  if (qty >= 1) return qty.toFixed(3);
  if (qty >= 0.01) return qty.toFixed(4);
  return qty.toFixed(5);
}

function formatSpreadUsd(usd: number): string {
  if (!Number.isFinite(usd) || usd <= 0) return "—";
  if (usd < 0.001) return `$${usd.toFixed(5)}`;
  if (usd < 0.01) return `$${usd.toFixed(4)}`;
  return `$${usd.toFixed(2)}`;
}

function formatPrice(p: number): string {
  if (!Number.isFinite(p) || p <= 0) return "—";
  if (p < 10) return p.toFixed(5);
  if (p < 100) return p.toFixed(3);
  return p.toFixed(2);
}

function formatUtcTime(ms: number): string {
  const d = new Date(ms);
  const hh = String(d.getUTCHours()).padStart(2, "0");
  const mm = String(d.getUTCMinutes()).padStart(2, "0");
  const ss = String(d.getUTCSeconds()).padStart(2, "0");
  return `${hh}:${mm}:${ss}`;
}

interface MicrostructurePanelProps {
  symbol: string;
  initialPrice?: number | null;
  latestTick?: MarketTickEvent | null;
  latestOrderbook?: MarketOrderbookEvent | null;
  liquidations: MarketLiquidationEvent[];
  feedHealth: MarketFeedHealth;
  feedProvider: string;
  feedLatencyMs: number | null;
  activeProvider?: string;
  resolvedProvider?: string;
  sourceSwitchKey?: number;
  sourceSwitching?: boolean;
  initialTicks?: TicksApiResponse | null;
  bootstrapLoading?: boolean;
}

function normalizeProviderKey(raw?: string): string {
  const s = (raw || "").trim().toLowerCase();
  if (
    !s ||
    s === "auto" ||
    s === "market ws" ||
    s === "market_ws" ||
    s === "market feed" ||
    s === "market_history" ||
    s === "unavailable" ||
    s === "history_seed" ||
    s.endsWith("_cached") ||
    s.startsWith("frankfurter") ||
    s.startsWith("finnhub") ||
    s.startsWith("fred") ||
    s.startsWith("stooq")
  ) {
    return "auto";
  }
  if (s === "exness" || s.startsWith("mt5")) return "mt5_exness";
  if (s.startsWith("binance")) return "binance";
  if (s.startsWith("okx")) return "okx";
  if (s.startsWith("bybit")) return "bybit";
  if (s.startsWith("capital")) return "capital_com";
  if (s.startsWith("tiingo")) return "tiingo";
  if (s.startsWith("alpaca")) return "alpaca";
  if (s.startsWith("kraken")) return "kraken";
  return s;
}

export function MicrostructurePanel({
  symbol,
  initialPrice,
  latestTick,
  latestOrderbook,
  liquidations,
  feedHealth,
  feedProvider,
  feedLatencyMs,
  activeProvider,
  resolvedProvider,
  sourceSwitchKey = 0,
  sourceSwitching = false,
  initialTicks = null,
  bootstrapLoading = false,
}: MicrostructurePanelProps) {
  const canonSym = useMemo(() => canonicalMarketSymbol(symbol), [symbol]);
  // In Auto mode (activeProvider is undefined/"auto"), keep effectiveProvider="auto" so live WS ticks are never dropped
  const effectiveProvider = useMemo(() => normalizeProviderKey(activeProvider), [activeProvider]);
  void resolvedProvider;

  const [topTab, setTopTab] = useState<"dom" | "tape" | "liq">("dom");
  const [tickWindow, setTickWindow] = useState<10 | 50 | 100 | 250>(50);
  const [hasTicks, setHasTicks] = useState(false);
  const [loadingHydrate, setLoadingHydrate] = useState(true);
  const [marketClosedSession, setMarketClosedSession] = useState(false);

  const [rawBids, setRawBids] = useState<Array<[number, number]>>([]);
  const [rawAsks, setRawAsks] = useState<Array<[number, number]>>([]);
  const [tapeRows, setTapeRows] = useState<TickPoint[]>([]);
  const [serverSpread, setServerSpread] = useState<{ usd: number; bps: number }>({ usd: 0, bps: 0 });

  const ticksRef = useRef<TickPoint[]>([]);
  const tickWindowRef = useRef<number>(tickWindow);
  tickWindowRef.current = tickWindow;
  const hasL2Ref = useRef(false);
  const lastL2AtRef = useRef(0);
  const lastProcessedTickRef = useRef<MarketTickEvent | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const dirtyRef = useRef(true);
  const scheduleDrawRef = useRef<(() => void) | null>(null);
  const lastUiSyncRef = useRef(0);
  const hydrateReqIdRef = useRef(0);
  const initialTicksRef = useRef<TicksApiResponse | null>(initialTicks);
  initialTicksRef.current = initialTicks;
  const lastHydratedKeyRef = useRef<string>("");

  void feedHealth;
  void feedProvider;
  void feedLatencyMs;

  // Hydrate initial ticks & orderbook strictly from the selected data source
  useEffect(() => {
    if (bootstrapLoading && sourceSwitchKey === 0) {
      setLoadingHydrate(true);
      return;
    }

    const hydrateKey = `${canonSym}:${effectiveProvider}:${sourceSwitchKey}`;
    if (lastHydratedKeyRef.current === hydrateKey && ticksRef.current.length > 0) {
      setLoadingHydrate(false);
      return;
    }

    const controller = new AbortController();
    let active = true;
    const reqId = ++hydrateReqIdRef.current;

    setLoadingHydrate(true);
    setMarketClosedSession(false);
    setRawBids([]);
    setRawAsks([]);
    setTapeRows([]);
    setHasTicks(false);
    setServerSpread({ usd: 0, bps: 0 });
    ticksRef.current = [];
    hasL2Ref.current = false;
    lastL2AtRef.current = 0;
    lastUiSyncRef.current = 0;
    lastProcessedTickRef.current = null;
    dirtyRef.current = true;
      scheduleDrawRef.current?.();

    const normProvider = effectiveProvider;
    const isAuto = !normProvider || normProvider === "auto";
    const wantsMt5 = isAuto || normProvider === "mt5_exness";

    const applyHydrateResponse = (res: TicksApiResponse) => {
      if (!active || reqId !== hydrateReqIdRef.current) return;
      const list = Array.isArray(res.ticks) ? res.ticks : [];
      const hydrated: TickPoint[] = [];
      for (const item of list) {
        const isHistoryFallback = item.source === "history_seed" || item.source === "mt5_history";
        if (item.source && !isHistoryFallback && !sourceMatchesProvider(item.source, normProvider)) continue;
        const bid = Number(item.bid ?? item.price ?? 0);
        const ask = Number(item.ask ?? bid);
        if (!(bid > 0)) continue;
        hydrated.push({
          ts: Number(item.ts_ms ?? Date.now()),
          bid,
          ask: ask >= bid ? ask : bid,
          side: item.side === "sell" ? "sell" : "buy",
          qty: Number(item.bid_size ?? 1),
        });
      }
      const hadLiveTicksBeforeHydrate = ticksRef.current.length > 0;
      if (hydrated.length > 0) {
        // Merge hydrated history with any live WS ticks that arrived while hydrating
        const liveArr = ticksRef.current;
        if (liveArr.length === 0) {
          ticksRef.current = hydrated.slice(-250);
        } else {
          const earliestLiveTs = liveArr[0]?.ts ?? Infinity;
          const older = hydrated.filter((pt) => pt.ts < earliestLiveTs);
          ticksRef.current = [...older, ...liveArr].slice(-250);
        }
        setTapeRows([...ticksRef.current].reverse().slice(0, 30));
        setHasTicks(true);
        dirtyRef.current = true;
      scheduleDrawRef.current?.();
      }
      setMarketClosedSession(Boolean(res.market_closed_session) && !hadLiveTicksBeforeHydrate);
      const lastPt = hydrated[hydrated.length - 1];
      const obSource = res.orderbook?.source;
      const obAllowed = !obSource || sourceMatchesProvider(obSource, normProvider);
      const obBids = obAllowed ? (res.orderbook?.bids ?? []) : [];
      const obAsks = obAllowed ? (res.orderbook?.asks ?? []) : [];
      const obDepthMode = String((res.orderbook as { depth_mode?: string } | null | undefined)?.depth_mode ?? "").toUpperCase();
      const isRealL2 = obDepthMode === "L2" || (obDepthMode !== "L1" && (obBids.length > 1 || obAsks.length > 1));
      if (isRealL2 && (obBids.length > 0 || obAsks.length > 0)) {
        hasL2Ref.current = true;
        lastL2AtRef.current = performance.now();
        setRawBids(obBids.slice(0, 10));
        setRawAsks(obAsks.slice(0, 10));
      } else if (!hadLiveTicksBeforeHydrate && (lastPt || obBids.length > 0 || obAsks.length > 0)) {
        const refBid = Number(obBids[0]?.[0] ?? lastPt?.bid ?? 0);
        const refAsk = Number(obAsks[0]?.[0] ?? lastPt?.ask ?? refBid);
        const refQty = Math.max(0.01, Number(obBids[0]?.[1] ?? lastPt?.qty ?? 1));
        if (refBid > 0) {
          const effAsk = refAsk >= refBid ? refAsk : refBid;
          const step = refBid < 10 ? 0.00005 : refBid > 1000 ? 0.1 : 0.01;
          const synBids: Array<[number, number]> = [];
          const synAsks: Array<[number, number]> = [];
          for (let i = 0; i < 6; i += 1) {
            synBids.push([refBid - i * step, Math.max(0.01, refQty * (1 + i * 0.35))]);
            synAsks.push([effAsk + i * step, Math.max(0.01, refQty * (1 + i * 0.35))]);
          }
          setRawBids(synBids);
          setRawAsks(synAsks);
        }
      }
      if (typeof res.spread_usd === "number" && typeof res.spread_bps === "number") {
        setServerSpread({ usd: res.spread_usd, bps: res.spread_bps });
      }
      lastHydratedKeyRef.current = hydrateKey;
    };

    if (sourceSwitchKey === 0 && initialTicksRef.current) {
      applyHydrateResponse(initialTicksRef.current);
      setLoadingHydrate(false);
      return () => {
        active = false;
        controller.abort();
      };
    }

    const qs = new URLSearchParams({
      limit: "250",
      market_only: wantsMt5 ? "false" : "true",
      provider: isAuto ? "auto" : normProvider,
    });

    apiRequest<TicksApiResponse>(`/charts/ticks/${encodeURIComponent(canonSym)}?${qs.toString()}`, {
      signal: controller.signal,
    })
      .then((res) => applyHydrateResponse(res))
      .catch(() => {})
      .finally(() => {
        if (active && reqId === hydrateReqIdRef.current) setLoadingHydrate(false);
      });

    return () => {
      active = false;
      controller.abort();
    };
  }, [canonSym, effectiveProvider, sourceSwitchKey, bootstrapLoading]);

  // Seed 1 tick if completely empty, hydration finished, and chart has initialPrice from the new source
  useEffect(() => {
    if (sourceSwitching || loadingHydrate) return;
    if (initialPrice && initialPrice > 0 && ticksRef.current.length === 0) {
      const sp = initialPrice < 10 ? 0.0001 : initialPrice > 1000 ? 0.12 : 0.02;
      const pt: TickPoint = {
        ts: Date.now(),
        bid: initialPrice - sp / 2,
        ask: initialPrice + sp / 2,
        side: "buy",
        qty: 1,
      };
      ticksRef.current = [pt];
      setTapeRows([pt]);
      setHasTicks(true);
      dirtyRef.current = true;
      scheduleDrawRef.current?.();
    }
  }, [initialPrice, sourceSwitching, loadingHydrate]);

  const topTabRef = useRef(topTab);
  topTabRef.current = topTab;
  const hasTicksRef = useRef(hasTicks);
  hasTicksRef.current = hasTicks;
  const marketClosedRef = useRef(marketClosedSession);
  marketClosedRef.current = marketClosedSession;

  const ingestLiveTick = useRef((tk: MarketTickEvent) => {
    void tk;
  });
  ingestLiveTick.current = (tk: MarketTickEvent) => {
    const pt: TickPoint = {
      ts: tk.ts_ms,
      bid: tk.bid,
      ask: tk.ask >= tk.bid ? tk.ask : tk.bid,
      side: tk.side ?? "buy",
      qty: tk.bid_size ?? 1,
    };
    const arr = ticksRef.current;
    arr.push(pt);
    if (arr.length > 250) arr.shift();
    dirtyRef.current = true;
      scheduleDrawRef.current?.();
    if (!hasTicksRef.current) {
      hasTicksRef.current = true;
      setHasTicks(true);
    }
    if (marketClosedRef.current) {
      marketClosedRef.current = false;
      setMarketClosedSession(false);
    }

    const now = performance.now();
    if (lastUiSyncRef.current === 0 || now - lastUiSyncRef.current >= 100) {
      lastUiSyncRef.current = now;
      if (topTabRef.current === "tape") {
        setTapeRows([...arr].reverse().slice(0, 30));
      }
      const l2Fresh = hasL2Ref.current && now - lastL2AtRef.current < 5000;
      if (!l2Fresh) {
        const step = pt.bid < 10 ? 0.00005 : pt.bid > 1000 ? 0.1 : 0.01;
        const synBids: Array<[number, number]> = [];
        const synAsks: Array<[number, number]> = [];
        for (let i = 0; i < 6; i += 1) {
          synBids.push([pt.bid - i * step, Math.max(0.01, (pt.qty || 1) * (1 + i * 0.35))]);
          synAsks.push([pt.ask + i * step, Math.max(0.01, (pt.qty || 1) * (1 + i * 0.35))]);
        }
        setRawBids(synBids);
        setRawAsks(synAsks);
      }
    }
  };

  const ingestLiveOrderbook = useRef((ob: MarketOrderbookEvent) => {
    void ob;
  });
  ingestLiveOrderbook.current = (ob: MarketOrderbookEvent) => {
    const depthMode = String(ob.depth_mode ?? "").toUpperCase();
    const isRealL2 =
      depthMode === "L2" ||
      (depthMode !== "L1" && (ob.bids.length > 1 || ob.asks.length > 1));
    if (isRealL2) {
      hasL2Ref.current = true;
      lastL2AtRef.current = performance.now();
      if (ob.bids.length > 0) {
        setRawBids(ob.bids.slice(0, 10).map(([p, q]) => [p, q ?? 0]));
      }
      if (ob.asks.length > 0) {
        setRawAsks(ob.asks.slice(0, 10).map(([p, q]) => [p, q ?? 0]));
      }
    } else if (!hasL2Ref.current || performance.now() - lastL2AtRef.current >= 5000) {
      const refBid = Number(ob.bids[0]?.[0] ?? 0);
      const refAsk = Number(ob.asks[0]?.[0] ?? refBid);
      const rawBidQty = ob.bids[0]?.[1];
      const rawAskQty = ob.asks[0]?.[1];
      if (refBid > 0) {
        const effAsk = refAsk >= refBid ? refAsk : refBid;
        setRawBids([[refBid, typeof rawBidQty === "number" && Number.isFinite(rawBidQty) ? rawBidQty : 0]]);
        setRawAsks([[effAsk, typeof rawAskQty === "number" && Number.isFinite(rawAskQty) ? rawAskQty : 0]]);
      }
    }
    void formatProviderLabel;
  };

  // Direct zero-rerender subscription to marketWsHub (60 FPS canvas ticks + 60 FPS rAF-coalesced L2 DOM)
  useEffect(() => {
    const cleanSym = canonicalMarketSymbol(symbol);
    if (!cleanSym) return;
    const providerOpt = effectiveProvider && effectiveProvider !== "auto" ? effectiveProvider : undefined;

    // Lossless analytical lane for tick canvas (pushes straight into ticksRef, 0 React re-renders)
    const unsubTicks = marketWsHub.subscribeAnalytical(
      cleanSym,
      (frame) => {
        if (frame.type !== "tick") return;
        if (!sourceMatchesProvider(frame.source, effectiveProvider)) return;
        const parsed = parseTickFrame(cleanSym, frame);
        if (parsed) {
          ingestLiveTick.current(parsed);
        }
      },
      { provider: providerOpt, priority: "active" },
    );

    // 60-120 FPS rAF-coalesced visual lane for L2 orderbook
    const unsubOb = marketWsHub.subscribeSymbol(
      cleanSym,
      (frame) => {
        if (frame.type !== "orderbook") return;
        if (!sourceMatchesProvider(frame.source, effectiveProvider)) return;
        const d = frame.data;
        const rawBidsIn = Array.isArray(d.bids) ? (d.bids as Array<[unknown, unknown]>) : [];
        const rawAsksIn = Array.isArray(d.asks) ? (d.asks as Array<[unknown, unknown]>) : [];
        const bids: Array<[number, number | null]> = [];
        const asks: Array<[number, number | null]> = [];
        for (const lvl of rawBidsIn) {
          const p = Number(Array.isArray(lvl) ? lvl[0] : (lvl as { price?: unknown })?.price);
          const qRaw = Array.isArray(lvl) ? lvl[1] : (lvl as { size?: unknown })?.size;
          const q = qRaw === null || qRaw === undefined ? null : Number(qRaw);
          if (Number.isFinite(p) && p > 0) bids.push([p, q !== null && Number.isFinite(q) ? q : null]);
        }
        for (const lvl of rawAsksIn) {
          const p = Number(Array.isArray(lvl) ? lvl[0] : (lvl as { price?: unknown })?.price);
          const qRaw = Array.isArray(lvl) ? lvl[1] : (lvl as { size?: unknown })?.size;
          const q = qRaw === null || qRaw === undefined ? null : Number(qRaw);
          if (Number.isFinite(p) && p > 0) asks.push([p, q !== null && Number.isFinite(q) ? q : null]);
        }
        if (bids.length > 0 || asks.length > 0) {
          ingestLiveOrderbook.current({
            symbol: cleanSym,
            bids,
            asks,
            depth_mode: typeof d.depth_mode === "string" ? d.depth_mode : undefined,
            complete_snapshot: typeof d.complete_snapshot === "boolean" ? d.complete_snapshot : undefined,
            quality_flags: Array.isArray(d.quality_flags) ? (d.quality_flags as string[]) : undefined,
            source: frame.source || "market_ws",
          });
        }
      },
      { provider: providerOpt },
    );

    return () => {
      unsubTicks();
      unsubOb();
    };
  }, [symbol, effectiveProvider]);

  // Legacy prop fallback if a caller still injects `latestTick` directly
  useEffect(() => {
    if (!latestTick || !sourceMatchesProvider(latestTick.source, effectiveProvider)) return;
    if (lastProcessedTickRef.current === latestTick) return;
    lastProcessedTickRef.current = latestTick;
    ingestLiveTick.current(latestTick);
  }, [latestTick, effectiveProvider]);

  // Mark canvas dirty when tickWindow changes
  useEffect(() => {
    tickWindowRef.current = tickWindow;
    dirtyRef.current = true;
      scheduleDrawRef.current?.();
  }, [tickWindow]);

  // Refresh tape immediately when switching to Tape tab
  useEffect(() => {
    if (topTab === "tape" && ticksRef.current.length > 0) {
      setTapeRows([...ticksRef.current].reverse().slice(0, 30));
    }
  }, [topTab]);

  // Legacy prop fallback if a caller still injects `latestOrderbook` directly
  useEffect(() => {
    if (!latestOrderbook || !sourceMatchesProvider(latestOrderbook.source, effectiveProvider)) return;
    ingestLiveOrderbook.current(latestOrderbook);
  }, [latestOrderbook, effectiveProvider]);

  // Hardware-accelerated on-demand requestAnimationFrame Canvas Tick Chart (zero idle rAF spin, zero layout reflow)
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const parent = canvas.parentElement;
    if (!parent) return;

    let rafId: number | null = null;

    const scheduleDraw = () => {
      if (typeof document !== "undefined" && document.hidden) return;
      if (rafId !== null) return;
      rafId = window.requestAnimationFrame(draw);
    };
    scheduleDrawRef.current = scheduleDraw;

    // Cache dimensions via ResizeObserver (never call getBoundingClientRect inside rAF)
    const sizeRef = { w: Math.max(120, Math.floor(parent.clientWidth || 240)), h: Math.max(70, Math.floor(parent.clientHeight || 110)) };
    const ro = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (!entry) return;
      const nextW = Math.max(120, Math.floor(entry.contentRect.width));
      const nextH = Math.max(70, Math.floor(entry.contentRect.height));
      if (nextW !== sizeRef.w || nextH !== sizeRef.h) {
        sizeRef.w = nextW;
        sizeRef.h = nextH;
        dirtyRef.current = true;
        scheduleDraw();
      }
    });
    ro.observe(parent);

    // Cache theme CSS variables via MutationObserver (never call getComputedStyle inside rAF)
    const readPalette = () => {
      const cs = getComputedStyle(document.documentElement);
      return {
        bull: cs.getPropertyValue("--color-profit").trim() || "#00D488",
        bear: cs.getPropertyValue("--color-loss").trim() || "#FF4757",
        borderCol: cs.getPropertyValue("--border-subtle").trim() || "#1E2634",
        textMuted: cs.getPropertyValue("--text-secondary").trim() || "#848E9C",
      };
    };
    let palette = readPalette();
    const mo = new MutationObserver(() => {
      palette = readPalette();
      dirtyRef.current = true;
      scheduleDraw();
    });
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ["class", "data-theme", "style"] });

    const draw = () => {
      rafId = null;
      if (!dirtyRef.current) return;
      dirtyRef.current = false;

      const W = sizeRef.w;
      const H = sizeRef.h;
      const dpr = Math.min(window.devicePixelRatio || 1, 2);

      if (canvas.width !== Math.floor(W * dpr) || canvas.height !== Math.floor(H * dpr)) {
        canvas.width = Math.floor(W * dpr);
        canvas.height = Math.floor(H * dpr);
      }

      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      ctx.save();
      ctx.scale(dpr, dpr);
      ctx.clearRect(0, 0, W, H);

      const all = ticksRef.current;
      const win = tickWindowRef.current;
      const visible = all.length > win ? all.slice(-win) : all;
      if (visible.length === 0) {
        ctx.restore();
        return;
      }

      const { bull, bear, borderCol, textMuted } = palette;
      const monoFam = '"IBM Plex Mono", monospace';
      const fontFam = monoFam;

      const PAD_R = 62;
      const PAD_T = 10;
      const PAD_B = 18;
      const plotW = W - PAD_R;
      const plotH = Math.max(30, H - PAD_T - PAD_B);

      let minP = Infinity;
      let maxP = -Infinity;
      for (let i = 0; i < visible.length; i += 1) {
        const p = visible[i]!;
        if (p.bid < minP) minP = p.bid;
        if (p.ask > maxP) maxP = p.ask;
      }
      const span = Math.max(maxP - minP, minP * 0.00015 || 0.0001);
      const lo = minP - span * 0.14;
      const hi = maxP + span * 0.14;

      const toY = (v: number) => PAD_T + plotH - ((v - lo) / (hi - lo)) * plotH;
      const denom = Math.max(1, visible.length - 1);
      const toX = (i: number) => (visible.length === 1 ? plotW : (i / denom) * plotW);

      // Dashed horizontal grid + 6 numeric Y-axis price labels (IBM Plex Mono)
      ctx.strokeStyle = borderCol;
      ctx.lineWidth = 1;
      ctx.setLineDash([2, 3]);
      ctx.font = `9.5px ${monoFam}`;
      ctx.textAlign = "left";
      ctx.textBaseline = "middle";
      const decimals = hi >= 1000 ? 2 : hi >= 10 ? 2 : 4;
      const yRatios = [0.06, 0.23, 0.41, 0.59, 0.77, 0.94];
      for (const r of yRatios) {
        const y = Math.round(PAD_T + plotH * r) + 0.5;
        ctx.beginPath();
        ctx.moveTo(0, y);
        ctx.lineTo(plotW, y);
        ctx.stroke();
        const priceAtY = hi - (hi - lo) * r;
        ctx.fillStyle = textMuted;
        ctx.fillText(priceAtY.toFixed(decimals), plotW + 4, y);
      }

      // X-axis HH:MM:SS time labels (5-6 evenly spaced ticks) + vertical grid in IBM Plex Mono
      const fmtTime = (ms: number) => {
        const d = new Date(ms);
        return `${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")}:${String(d.getUTCSeconds()).padStart(2, "0")}`;
      };
      const tickCount = Math.min(6, Math.max(2, Math.floor(plotW / 54)));
      const xIndices: number[] = [];
      if (visible.length <= tickCount) {
        for (let i = 0; i < visible.length; i += 1) xIndices.push(i);
      } else {
        for (let s = 0; s < tickCount; s += 1) {
          const idx = Math.round((s / (tickCount - 1)) * (visible.length - 1));
          if (xIndices[xIndices.length - 1] !== idx) xIndices.push(idx);
        }
      }
      ctx.font = `9px ${monoFam}`;
      ctx.textBaseline = "bottom";
      for (const idx of xIndices) {
        const pt = visible[idx]!;
        const x = toX(idx);
        if (idx > 0 && idx < visible.length - 1) {
          ctx.beginPath();
          ctx.moveTo(Math.round(x) + 0.5, PAD_T);
          ctx.lineTo(Math.round(x) + 0.5, PAD_T + plotH);
          ctx.stroke();
        }
        ctx.fillStyle = textMuted;
        ctx.textAlign = idx === 0 ? "left" : idx === visible.length - 1 ? "right" : "center";
        ctx.fillText(fmtTime(pt.ts), Math.max(2, Math.min(plotW - 2, x)), H - 2);
      }
      ctx.setLineDash([]);

      // Ask line (red)
      ctx.strokeStyle = bear;
      ctx.lineWidth = 1.4;
      ctx.beginPath();
      for (let i = 0; i < visible.length; i += 1) {
        const x = toX(i);
        const y = toY(visible[i]!.ask);
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.stroke();

      // Bid line (green)
      ctx.strokeStyle = bull;
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      for (let i = 0; i < visible.length; i += 1) {
        const x = toX(i);
        const y = toY(visible[i]!.bid);
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.stroke();

      // Live pulsing endpoint dots
      const last = visible[visible.length - 1]!;
      const lastX = toX(visible.length - 1);
      const lastAskY = toY(last.ask);
      const lastBidY = toY(last.bid);

      ctx.fillStyle = bear;
      ctx.beginPath();
      ctx.arc(lastX, lastAskY, 2.5, 0, Math.PI * 2);
      ctx.fill();

      ctx.fillStyle = bull;
      ctx.beginPath();
      ctx.arc(lastX, lastBidY, 2.5, 0, Math.PI * 2);
      ctx.fill();

      // Right-axis Ask & Bid price badges (non-overlapping)
      const tagW = PAD_R - 4;
      const tagH = 14;
      let askTagY = Math.max(2, Math.min(H - tagH * 2 - 4, lastAskY - tagH / 2));
      let bidTagY = Math.max(askTagY + tagH + 2, Math.min(H - tagH - 2, lastBidY - tagH / 2));
      if (bidTagY - askTagY < tagH + 2) {
        askTagY = Math.max(2, bidTagY - tagH - 2);
      }

      ctx.font = `600 9px ${fontFam}`;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";

      ctx.fillStyle = bear;
      ctx.fillRect(plotW + 2, askTagY, tagW, tagH);
      ctx.fillStyle = "#FFFFFF";
      ctx.fillText(formatPrice(last.ask), plotW + 2 + tagW / 2, askTagY + tagH / 2 + 0.5);

      ctx.fillStyle = bull;
      ctx.fillRect(plotW + 2, bidTagY, tagW, tagH);
      ctx.fillStyle = "#FFFFFF";
      ctx.fillText(formatPrice(last.bid), plotW + 2 + tagW / 2, bidTagY + tagH / 2 + 0.5);

      ctx.restore();
    };

    const onVisibilityChange = () => {
      if (!document.hidden && dirtyRef.current) {
        scheduleDraw();
      }
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    scheduleDraw();

    return () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
      scheduleDrawRef.current = null;
      ro.disconnect();
      mo.disconnect();
      if (rafId !== null) window.cancelAnimationFrame(rafId);
    };
  }, []);

  useEffect(() => {
    dirtyRef.current = true;
    scheduleDrawRef.current?.();
  }, [hasTicks, sourceSwitching, loadingHydrate]);

  // Symmetric top-10 Asks & top-10 Bids around the spread so DOM fills height cleanly when dock is collapsed
  const { asksWithCum, bidsWithCum, maxCum, spreadUsd, spreadBps } = useMemo(() => {
    const sortedAsks = [...rawAsks].sort((a, b) => a[0] - b[0]).slice(0, 10);
    const sortedBids = [...rawBids].sort((a, b) => b[0] - a[0]).slice(0, 10);

    let aCum = 0;
    const asksRows: DepthRow[] = sortedAsks.map(([p, q]) => {
      aCum += q;
      return { price: p, qty: q, cum: aCum };
    });

    let bCum = 0;
    const bidsRows: DepthRow[] = sortedBids.map(([p, q]) => {
      bCum += q;
      return { price: p, qty: q, cum: bCum };
    });

    const maxC = Math.max(aCum, bCum, 0.0001);
    let spUsd = serverSpread.usd;
    let spBps = serverSpread.bps;
    if (sortedAsks.length > 0 && sortedBids.length > 0) {
      const bestAsk = sortedAsks[0]![0];
      const bestBid = sortedBids[0]![0];
      if (bestBid > 0 && bestAsk >= bestBid) {
        spUsd = bestAsk - bestBid;
        spBps = (spUsd / ((bestAsk + bestBid) / 2)) * 10_000;
      }
    }
    return {
      asksWithCum: asksRows.reverse(),
      bidsWithCum: bidsRows,
      maxCum: maxC,
      spreadUsd: spUsd,
      spreadBps: spBps,
    };
  }, [rawAsks, rawBids, serverSpread]);

  return (
    <div className="flex h-full min-h-0 flex-col bg-[var(--bg-surface)] font-sans">
      {/* TOP HALF (58%): SYMMETRIC DOM / TAPE / LIQUIDATIONS */}
      <div className="flex min-h-0 flex-[58] flex-col border-b border-[var(--border-subtle)]">
        <div className="flex h-8 shrink-0 items-center border-b border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2">
          <div className="flex h-full min-w-0 items-center gap-3 overflow-x-auto">
            {(
              [
                { id: "dom", label: "Стакан (DOM)" },
                { id: "tape", label: "Лента" },
                { id: "liq", label: "Ликвидации" },
              ] as const
            ).map((tab) => (
              <button
                key={tab.id}
                type="button"
                onClick={() => setTopTab(tab.id)}
                className={`flex h-full shrink-0 items-center whitespace-nowrap border-b-2 text-[11px] font-medium transition-colors duration-[var(--motion-micro)] ease-[var(--ease-standard)] ${
                  topTab === tab.id
                    ? "border-[var(--color-primary)] text-[var(--text-primary)]"
                    : "border-transparent text-[var(--text-secondary)] hover:text-[var(--text-secondary)]"
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>
        </div>

        {topTab === "dom" ? (
          <OrderbookDomView
            asksWithCum={asksWithCum}
            bidsWithCum={bidsWithCum}
            maxCum={maxCum}
            spreadUsd={spreadUsd}
            spreadBps={spreadBps}
            sourceSwitching={sourceSwitching}
          />
        ) : (
          <div className="pro-scroll min-h-0 flex-1 overflow-y-auto px-2 py-1 text-[11px] tabular-nums">
            {topTab === "tape" ? (
              <div>
                <div className="sticky top-0 grid grid-cols-3 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] pb-1 text-[10px] text-[var(--text-secondary)]">
                  <span className="text-left">Время</span>
                  <span className="text-right">Цена</span>
                  <span className="text-right">Объём</span>
                </div>
                {loadingHydrate && tapeRows.length === 0 ? (
                  <div className="space-y-1 py-1">
                    {Array.from({ length: 8 }).map((_, i) => (
                      <div key={`tape-sk-${i}`} className="grid h-6 grid-cols-3 items-center gap-2">
                        <div className="h-2.5 w-14 rounded-[2px] bg-[var(--bg-toolbar)] ht-shimmer-bar" />
                        <div className="ml-auto h-2.5 w-14 rounded-[2px] bg-[var(--bg-toolbar)] ht-shimmer-bar" />
                        <div className="ml-auto h-2.5 w-10 rounded-[2px] bg-[var(--bg-toolbar)] ht-shimmer-bar" />
                      </div>
                    ))}
                  </div>
                ) : tapeRows.length === 0 ? (
                  <div className="py-6 text-center text-[10px] text-[var(--text-secondary)]">Нет тиков в потоке</div>
                ) : (
                  tapeRows.map((t, idx) => (
                    <div
                      key={`${t.ts}-${idx}`}
                      className="grid h-6 grid-cols-3 items-center border-b border-[var(--border-subtle)]/40 transition-colors duration-[var(--motion-fast)] ease-[var(--ease-standard)] hover:bg-[var(--bg-toolbar)]"
                    >
                      <span className="text-left text-[var(--text-secondary)]">{formatUtcTime(t.ts)}</span>
                      <span className={`text-right ${t.side === "buy" ? "text-[var(--color-profit)]" : "text-[var(--color-loss)]"}`}>
                        {formatPrice(t.side === "buy" ? t.ask : t.bid)}
                      </span>
                      <span className="text-right text-[var(--text-primary)]">{formatDynamicVolume(t.qty)}</span>
                    </div>
                  ))
                )}
              </div>
            ) : (
              <div>
                <div className="sticky top-0 grid grid-cols-3 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] pb-1 text-[10px] text-[var(--text-secondary)]">
                  <span className="text-left">Сторона</span>
                  <span className="text-right">Цена</span>
                  <span className="text-right">Объём USD</span>
                </div>
                {liquidations.length === 0 ? (
                  <div className="py-6 text-center text-[10px] text-[var(--text-secondary)]">
                    Нет крупных ликвидаций по {canonSym}
                  </div>
                ) : (
                  liquidations.map((liq, idx) => (
                    <div
                      key={`${liq.ts_ms}-${idx}`}
                      className="grid h-6 grid-cols-3 items-center border-b border-[var(--border-subtle)]/40 transition-colors duration-[var(--motion-fast)] ease-[var(--ease-standard)] hover:bg-[var(--bg-toolbar)]"
                    >
                      <span className={liq.side === "BUY" ? "text-[var(--color-profit)]" : "text-[var(--color-loss)]"}>
                        {liq.side === "BUY" ? "SHORT LIQ" : "LONG LIQ"}
                      </span>
                      <span className="text-right text-[var(--text-primary)]">{formatPrice(liq.price)}</span>
                      <span className="text-right text-[var(--color-warning)]">${formatDynamicVolume(liq.usd_value)}</span>
                    </div>
                  ))
                )}
              </div>
            )}
          </div>
        )}
      </div>

      {/* BOTTOM HALF (42%): SMOOTH 60-FPS CANVAS TICK CHART (10 | 50 | 100 | 250) */}
      <div className="flex min-h-0 flex-[42] flex-col bg-[var(--bg-surface)]">
        <div className="flex h-8 shrink-0 items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2">
          <div className="flex min-w-0 items-center gap-1.5 whitespace-nowrap">
            <span className="text-[11px] font-medium text-[var(--text-primary)]">Тиковый график</span>
            <span className="text-[10px] font-semibold text-[var(--color-profit)]">Bid</span>
            <span className="text-[10px] font-semibold text-[var(--color-loss)]">Ask</span>
            {marketClosedSession && hasTicks ? (
              <span className="truncate rounded-[2px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1 py-0.5 text-[9px] text-[var(--text-secondary)]">
                Рынок закрыт · последняя сессия
              </span>
            ) : null}
          </div>
          <div className="flex shrink-0 items-center gap-0.5 tabular-nums">
            {([10, 50, 100, 250] as const).map((w) => (
              <button
                key={w}
                type="button"
                onClick={() => {
                  tickWindowRef.current = w;
                  dirtyRef.current = true;
                  setTickWindow(w);
                }}
                className={`h-5 rounded-[2px] px-1.5 text-[10px] font-semibold transition-colors duration-[var(--motion-micro)] ease-[var(--ease-standard)] ${
                  tickWindow === w
                    ? "border border-[var(--border-active)] bg-[var(--bg-surface)] text-[var(--color-primary)]"
                    : "text-[var(--text-secondary)] hover:text-[var(--text-secondary)]"
                }`}
              >
                {w}
              </button>
            ))}
          </div>
        </div>

        <div className="relative min-h-0 flex-1 overflow-hidden p-1">
          <canvas ref={canvasRef} className="block h-full w-full select-none" />
          {sourceSwitching || (loadingHydrate && !hasTicks) || !hasTicks ? (
            <div className="absolute inset-0 flex h-full w-full items-center gap-2 bg-[var(--bg-surface)] px-2 py-3">
              <div className="flex h-full flex-1 flex-col justify-between">
                <div className="h-px w-full bg-[var(--border-subtle)]/60" />
                <div className="h-6 w-full rounded-[2px] bg-[var(--bg-toolbar)] ht-shimmer-bar" />
                <div className="h-px w-full bg-[var(--border-subtle)]/60" />
                <div className="h-4 w-3/4 rounded-[2px] bg-[var(--bg-toolbar)] ht-shimmer-bar" />
                <div className="h-px w-full bg-[var(--border-subtle)]/60" />
              </div>
              <div className="flex h-full w-12 shrink-0 flex-col justify-center gap-2">
                <div className="h-3.5 w-full rounded-[2px] bg-[var(--bg-toolbar)] ht-shimmer-bar" />
                <div className="h-3.5 w-full rounded-[2px] bg-[var(--bg-toolbar)] ht-shimmer-bar" />
              </div>
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}

const OrderbookDomView = memo(function OrderbookDomView({
  asksWithCum,
  bidsWithCum,
  maxCum,
  spreadUsd,
  spreadBps,
  sourceSwitching,
}: {
  asksWithCum: DepthRow[];
  bidsWithCum: DepthRow[];
  maxCum: number;
  spreadUsd: number;
  spreadBps: number;
  sourceSwitching: boolean;
}) {
  return (
    /* Dense institutional DOM: fixed slot keys (zero mount/unmount thrash) + GPU scaleX depth bars */
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden px-2 py-1 font-mono text-[11px] tabular-nums">
      <div className="grid shrink-0 grid-cols-3 border-b border-[var(--border-subtle)] pb-1 text-[10px] font-sans text-[var(--text-secondary)]">
        <span className="pl-1 text-left">Цена</span>
        <span className="text-right">Объём</span>
        <span className="pr-1 text-right">Сумм.</span>
      </div>

      {/* ASKS (Dense rows directly below header, lowest ask closest to Spread) */}
      <div className="pro-scroll flex min-h-0 flex-1 flex-col justify-start gap-px overflow-y-auto pt-0.5">
        {sourceSwitching || asksWithCum.length === 0 ? (
          Array.from({ length: 6 }).map((_, i) => (
            <div key={`ask-sk-${i}`} className="grid h-[19px] shrink-0 grid-cols-3 items-center gap-2 px-1">
              <div className="h-2.5 w-14 rounded-[2px] bg-[var(--bg-toolbar)] ht-shimmer-bar" />
              <div className="ml-auto h-2.5 w-10 rounded-[2px] bg-[var(--bg-toolbar)] ht-shimmer-bar" />
              <div className="ml-auto h-2.5 w-12 rounded-[2px] bg-[var(--bg-toolbar)] ht-shimmer-bar" />
            </div>
          ))
        ) : (
          asksWithCum.map((row, idx) => {
            const ratio = Math.min(1, row.cum / maxCum);
            return (
              <div
                key={`a-slot-${idx}`}
                className="relative grid h-[19px] shrink-0 grid-cols-3 items-center overflow-hidden rounded-[2px] px-1.5 hover:bg-[var(--bg-toolbar)]"
              >
                <div
                  className="pointer-events-none absolute inset-0 origin-left bg-[var(--bg-flash-down)] opacity-70"
                  style={{ transform: `scaleX(${ratio})` }}
                />
                <span className="relative z-10 text-left text-[var(--color-loss)]">{formatPrice(row.price)}</span>
                <span className="relative z-10 text-right text-[var(--text-primary)]">{formatDynamicVolume(row.qty)}</span>
                <span className="relative z-10 text-right text-[var(--text-secondary)]">{formatDynamicVolume(row.cum)}</span>
              </div>
            );
          })
        )}
      </div>

      {/* SPREAD DIVIDER */}
      <div className="my-1 flex shrink-0 items-center justify-between whitespace-nowrap border-y border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-1.5 py-0.5 text-[10px]">
        <span className="font-sans text-[var(--text-secondary)]">Спред</span>
        <span className="font-semibold text-[var(--text-primary)]">
          {formatSpreadUsd(spreadUsd)}{" "}
          <span className="font-normal text-[var(--text-secondary)]">
            · {spreadBps > 0 ? `${spreadBps.toFixed(1)} bps` : "0.0 bps"}
          </span>
        </span>
      </div>

      {/* BIDS (Dense rows directly below Spread) */}
      <div className="pro-scroll flex min-h-0 flex-1 flex-col justify-start gap-px overflow-y-auto pb-0.5">
        {sourceSwitching || bidsWithCum.length === 0 ? (
          Array.from({ length: 6 }).map((_, i) => (
            <div key={`bid-sk-${i}`} className="grid h-[19px] shrink-0 grid-cols-3 items-center gap-2 px-1">
              <div className="h-2.5 w-14 rounded-[2px] bg-[var(--bg-toolbar)] ht-shimmer-bar" />
              <div className="ml-auto h-2.5 w-10 rounded-[2px] bg-[var(--bg-toolbar)] ht-shimmer-bar" />
              <div className="ml-auto h-2.5 w-12 rounded-[2px] bg-[var(--bg-toolbar)] ht-shimmer-bar" />
            </div>
          ))
        ) : (
          bidsWithCum.map((row, idx) => {
            const ratio = Math.min(1, row.cum / maxCum);
            return (
              <div
                key={`b-slot-${idx}`}
                className="relative grid h-[19px] shrink-0 grid-cols-3 items-center overflow-hidden rounded-[2px] px-1.5 hover:bg-[var(--bg-toolbar)]"
              >
                <div
                  className="pointer-events-none absolute inset-0 origin-left bg-[var(--bg-flash-up)] opacity-70"
                  style={{ transform: `scaleX(${ratio})` }}
                />
                <span className="relative z-10 text-left text-[var(--color-profit)]">{formatPrice(row.price)}</span>
                <span className="relative z-10 text-right text-[var(--text-primary)]">{formatDynamicVolume(row.qty)}</span>
                <span className="relative z-10 text-right text-[var(--text-secondary)]">{formatDynamicVolume(row.cum)}</span>
              </div>
            );
          })
        )}
      </div>
    </div>
  );
});
