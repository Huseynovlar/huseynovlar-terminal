import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { apiRequest } from "@/framework/api-client";
import { canonicalMarketSymbol, type MarketWsFrame, marketWsHub } from "@/framework/open-market-ws";
import { formatProviderLabel } from "@/framework/use-market-stream";
import { enqueueMarketQuoteUpdate } from "@/stores/market-quotes-store";

export interface LiveRowQuote {
  price: number;
  changePct: number | null;
  high24h: number | null;
  low24h: number | null;
  volume24h: number | null;
  spreadBps: number | null;
  source: string;
  flash: "bull" | "bear" | null;
  spark: number[];
}

/**
 * Multi-symbol market live subscriber for list/screener pages.
 * - Uses shared ref-counted `marketWsHub` (zero duplicate WebSocket connections).
 * - Subscribes only to visible rows; sends `unsubscribe` when last consumer stops using a symbol.
 * - Flushes batched quote/DOM updates on every `requestAnimationFrame` (60fps, zero 160ms delay).
 * - Hydrates 24h rolling windows on mount & reconnect resync with `AbortController`.
 */
export function useMarketListStream(
  rawSymbols: string[],
  opts?: { throttleMs?: number },
): Record<string, LiveRowQuote> {
  const throttleMs = opts?.throttleMs ?? 120;
  const throttleMsRef = useRef(throttleMs);
  throttleMsRef.current = throttleMs;
  const [quotes, setQuotes] = useState<Record<string, LiveRowQuote>>({});
  const unsubMapRef = useRef<Map<string, () => void>>(new Map());
  const pendingTicksRef = useRef<Map<string, Record<string, unknown>>>(new Map());
  const pendingBooksRef = useRef<Map<string, { mid: number; spreadBps: number; src: string }>>(new Map());
  const rafRef = useRef<number | null>(null);
  const flushTimerRef = useRef<number | null>(null);
  const lastFlushAtRef = useRef<number>(0);
  const aliveRef = useRef(true);

  const symbolsKey = useMemo(() => {
    const uniq = Array.from(
      new Set(rawSymbols.map((s) => canonicalMarketSymbol(s)).filter(Boolean)),
    ).slice(0, 35);
    return uniq.join(",");
  }, [rawSymbols]);

  const targetSymbols = useMemo(
    () => (symbolsKey ? symbolsKey.split(",") : []),
    [symbolsKey],
  );

  const hydrateRollingWindows = useCallback((symsKey: string, signal?: AbortSignal) => {
    if (!symsKey || typeof window === "undefined") return;
    void apiRequest<{
      items?: Record<
        string,
        {
          price?: number;
          change_24h_pct?: number;
          high_24h?: number;
          low_24h?: number;
          sparkline_24h?: number[];
        }
      >;
    }>(`/markets/rolling-windows?symbols=${encodeURIComponent(symsKey)}`, { signal })
      .then((res) => {
        if (signal?.aborted || !aliveRef.current || !res?.items) return;
        setQuotes((prev) => {
          const next = { ...prev };
          for (const [sym, item] of Object.entries(res.items ?? {})) {
            const canon = canonicalMarketSymbol(sym);
            if (!canon || !item.price) continue;
            const existing = next[canon];
            const serverSpark =
              Array.isArray(item.sparkline_24h) && item.sparkline_24h.length > 0
                ? item.sparkline_24h
                : existing?.spark ?? [item.price];
            const parsedChange =
              item.change_24h_pct != null && Number.isFinite(Number(item.change_24h_pct))
                ? Number(item.change_24h_pct)
                : (existing?.changePct ?? null);
            next[canon] = {
              price: existing?.price && existing.price > 0 ? existing.price : item.price,
              changePct: parsedChange,
              high24h: item.high_24h ?? existing?.high24h ?? item.price,
              low24h: item.low_24h ?? existing?.low24h ?? item.price,
              volume24h: existing?.volume24h ?? null,
              spreadBps: existing?.spreadBps ?? null,
              source: existing?.source ?? "Server 24H",
              flash: existing?.flash ?? null,
              spark: serverSpark,
            };
          }
          return next;
        });
      })
      .catch(() => undefined);
  }, []);

  // Server-Owned Rolling Windows hydration (F5 Test) with AbortController on rapid symbol changes
  useEffect(() => {
    if (!symbolsKey || typeof window === "undefined") return;
    const controller = new AbortController();
    hydrateRollingWindows(symbolsKey, controller.signal);
    return () => {
      controller.abort();
    };
  }, [symbolsKey, hydrateRollingWindows]);

  const flushPending = useCallback(() => {
    rafRef.current = null;
    if (!aliveRef.current) return;
    const pendingTicks = pendingTicksRef.current;
    const pendingBooks = pendingBooksRef.current;
    if (pendingTicks.size === 0 && pendingBooks.size === 0) return;

    const ticksBatch = Array.from(pendingTicks.entries());
    const booksBatch = Array.from(pendingBooks.entries());
    pendingTicks.clear();
    pendingBooks.clear();

    setQuotes((prev) => {
      const next = { ...prev };
      for (const [sym, d] of ticksBatch) {
        const bid = Number(d.bid ?? 0);
        const ask = Number(d.ask ?? bid);
        const price = Number(d.price ?? (bid && ask ? (bid + ask) / 2 : bid || ask));
        if (!Number.isFinite(price) || !(price > 0)) continue;
        const spreadBps =
          bid > 0 && ask >= bid ? ((ask - bid) / ((ask + bid) / 2)) * 10_000 : null;
        const src = formatProviderLabel(String(d.source ?? "") || "Market WS");
        const cur = next[sym];
        const sameSource = !cur?.source || cur.source === "Server 24H" || cur.source === src;
        const prevPx = sameSource ? (cur?.price ?? price) : price;
        const serverPct = d.change_24h_pct ?? d.change_pct;
        const parsedServerPct =
          serverPct !== null && serverPct !== undefined && Number.isFinite(Number(serverPct))
            ? Number(serverPct)
            : null;
        const changePct =
          parsedServerPct !== null ? parsedServerPct : (sameSource ? (cur?.changePct ?? null) : null);
        const flash: "bull" | "bear" | null =
          sameSource && price > prevPx ? "bull" : sameSource && price < prevPx ? "bear" : null;
        const serverSpark = Array.isArray(d.sparkline_24h) ? (d.sparkline_24h as number[]) : null;
        const nextSpark = serverSpark
          ? serverSpark
          : sameSource && cur && cur.spark.length > 1
            ? [...cur.spark.slice(0, -1), price]
            : [price];
        next[sym] = {
          price,
          changePct,
          high24h:
            d.high_24h != null && Number.isFinite(Number(d.high_24h))
              ? Number(d.high_24h)
              : sameSource
                ? Math.max(cur?.high24h ?? price, price)
                : price,
          low24h:
            d.low_24h != null && Number.isFinite(Number(d.low_24h))
              ? Number(d.low_24h)
              : sameSource
                ? Math.min(cur?.low24h ?? price, price)
                : price,
          volume24h:
            d.volume_24h != null && Number.isFinite(Number(d.volume_24h))
              ? Number(d.volume_24h)
              : sameSource
                ? (cur?.volume24h ?? null)
                : null,
          spreadBps,
          source: src,
          flash,
          spark: nextSpark,
        };
      }
      for (const [sym, ob] of booksBatch) {
        const cur = next[sym];
        if (!cur) {
          next[sym] = {
            price: ob.mid,
            changePct: null,
            high24h: ob.mid,
            low24h: ob.mid,
            volume24h: null,
            spreadBps: ob.spreadBps,
            source: ob.src,
            flash: null,
            spark: [ob.mid],
          };
        } else if (cur.source === "Server 24H" || cur.source === ob.src) {
          next[sym] = { ...cur, spreadBps: ob.spreadBps };
        }
      }
      return next;
    });
  }, []);

  const scheduleFlush = useCallback(() => {
    if (rafRef.current !== null || flushTimerRef.current !== null || typeof window === "undefined") return;
    const minMs = throttleMsRef.current;
    const now = performance.now();
    const elapsed = now - lastFlushAtRef.current;
    if (minMs <= 16 || elapsed >= minMs) {
      rafRef.current = window.requestAnimationFrame(() => {
        lastFlushAtRef.current = performance.now();
        flushPending();
      });
    } else {
      flushTimerRef.current = window.setTimeout(() => {
        flushTimerRef.current = null;
        if (!aliveRef.current || rafRef.current !== null) return;
        rafRef.current = window.requestAnimationFrame(() => {
          lastFlushAtRef.current = performance.now();
          flushPending();
        });
      }, Math.max(16, minMs - elapsed));
    }
  }, [flushPending]);

  const handleFrame = useCallback(
    (frame: MarketWsFrame) => {
      if (!aliveRef.current) return;
      const d = frame.data;
      if (frame.type === "tick") {
        if (frame.source === "mt5_live") return;
        const bid = Number(d.bid ?? 0);
        const ask = Number(d.ask ?? bid);
        const price = Number(d.price ?? (bid && ask ? (bid + ask) / 2 : bid || ask));
        if (!(price > 0)) return;
        pendingTicksRef.current.set(frame.symbol, d);
        enqueueMarketQuoteUpdate(frame.symbol, {
          price,
          bid: bid > 0 ? bid : undefined,
          ask: ask > 0 ? ask : undefined,
          changePct:
            d.change_24h_pct != null
              ? Number(d.change_24h_pct)
              : d.change_pct != null
                ? Number(d.change_pct)
                : undefined,
          source: formatProviderLabel(frame.source || "Market WS"),
        });
        scheduleFlush();
      } else if (frame.type === "orderbook") {
        const bids = Array.isArray(d.bids) ? (d.bids as Array<[number, number]>) : [];
        const asks = Array.isArray(d.asks) ? (d.asks as Array<[number, number]>) : [];
        if (bids.length === 0 || asks.length === 0) return;
        const bestBid = Number(bids[0]?.[0] ?? 0);
        const bestAsk = Number(asks[0]?.[0] ?? 0);
        if (!(bestBid > 0) || !(bestAsk >= bestBid)) return;
        const mid = (bestBid + bestAsk) / 2;
        const spreadBps = ((bestAsk - bestBid) / mid) * 10_000;
        const src = formatProviderLabel(frame.source || "Market WS");
        pendingBooksRef.current.set(frame.symbol, { mid, spreadBps, src });
        scheduleFlush();
      }
    },
    [scheduleFlush],
  );

  // Track lifecycle + cleanup all subscriptions and pending rAF on unmount
  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      if (flushTimerRef.current !== null && typeof window !== "undefined") {
        window.clearTimeout(flushTimerRef.current);
        flushTimerRef.current = null;
      }
      if (rafRef.current !== null && typeof window !== "undefined") {
        window.cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
      for (const unsub of unsubMapRef.current.values()) {
        unsub();
      }
      unsubMapRef.current.clear();
      pendingTicksRef.current.clear();
      pendingBooksRef.current.clear();
    };
  }, []);

  // Diff ref-counted subscriptions whenever visible symbols change
  useEffect(() => {
    if (typeof window === "undefined") return;
    const nextSet = new Set(targetSymbols);
    const activeMap = unsubMapRef.current;

    for (const [oldSym, unsub] of activeMap.entries()) {
      if (!nextSet.has(oldSym)) {
        unsub();
        activeMap.delete(oldSym);
      }
    }
    let resyncAttached = false;
    for (const sym of nextSet) {
      if (!activeMap.has(sym)) {
        const unsub = marketWsHub.subscribeSymbol(sym, handleFrame, {
          onResync: !resyncAttached
            ? () => {
                hydrateRollingWindows(symbolsKey);
              }
            : undefined,
        });
        resyncAttached = true;
        activeMap.set(sym, unsub);
      }
    }
  }, [targetSymbols, symbolsKey, handleFrame, hydrateRollingWindows]);

  return quotes;
}
