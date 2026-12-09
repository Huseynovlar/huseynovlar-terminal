import { memo, useEffect, useMemo, useState } from "react";

import { useNavigate } from "@tanstack/react-router";
import { AlertTriangle, Newspaper } from "lucide-react";

import { useContextMenu } from "@/components/core/ContextMenu";
import { triggerNewAlert } from "@/components/core/context-menu-builders";
import { apiRequestPaged } from "@/framework/api-client";
import { canonicalMarketSymbol } from "@/framework/open-market-ws";
import { useTerminalStore } from "@/framework/terminal-store";
import { useMarketListStream } from "@/framework/use-market-list-stream";
import { stripHtmlSafe, useNewsStream } from "@/framework/use-news-stream";
import {
  loadTickerTapeConfig,
  type TickerTapeConfig,
} from "@/routes/(main)/_terminal/settings.index";

const MACRO_SYMBOLS = ["DXY", "VIX", "USOIL", "UKOIL", "XAUUSD", "XAGUSD", "USTEC", "US500"];
const CRYPTO_SYMBOLS = ["BTCUSD", "ETHUSD", "SOLUSD", "BNBUSD", "XRPUSD", "LINKUSD", "AVAXUSD", "DOGEUSD"];

// Persistent module-level cache so route transitions NEVER erase prices or reset news
const persistentQuoteCache: Record<string, { price: number | null; changePct: number | null }> = {};
let persistentPortfolioSymbols: string[] = ["XAUUSD", "USTEC", "BTCUSD", "ETHUSD", "EURUSD"];
let persistentNewsCache: Array<{ id: string; title: string; source: string; impact?: string }> = [];
let portfolioLoadedOnce = false;

function fmtTapePrice(val?: number | null): string {
  if (val == null || !Number.isFinite(val) || val <= 0) return "—";
  if (val >= 1000) return `$${val.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  if (val >= 10) return `$${val.toFixed(2)}`;
  return `$${val.toFixed(4)}`;
}

/**
 * Persistent Real-Time WSS Ticker Tape (mounted in AppShell).
 * - Memoized + module-level persistent quote/news store so route transitions never wipe prices.
 * - Seamless double-track marquee (`translateX(0)` -> `translateX(-50%)`).
 * - Instant Pause on Hover (`animation-play-state: paused`) + item highlight.
 */
export const TerminalTickerTape = memo(function TerminalTickerTape() {
  const navigate = useNavigate();
  const tickerEnabled = useTerminalStore((s) => s.tickerEnabled);
  const [config, setConfig] = useState<TickerTapeConfig>(() => loadTickerTapeConfig());
  const [portfolioSymbols, setPortfolioSymbols] = useState<string[]>(() => persistentPortfolioSymbols);
  const { openMenu, contextMenuNode } = useContextMenu();
  const [hiddenTapeSyms, setHiddenTapeSyms] = useState<string[]>([]);
  const [urgentHeadline, setUrgentHeadline] = useState<{ id: string; title: string; source: string; expiresAt: number } | null>(null);
  const [paused, setPaused] = useState(false);

  // Sync live config updates from Settings (Zero-Reload)
  useEffect(() => {
    const onConfig = (e: Event) => {
      const next = (e as CustomEvent<TickerTapeConfig>).detail;
      if (next) setConfig(next);
    };
    window.addEventListener("ht:ticker-tape-config", onConfig);
    return () => window.removeEventListener("ht:ticker-tape-config", onConfig);
  }, []);

  // Load portfolio symbols once when preset === "portfolio"
  useEffect(() => {
    if (config.preset !== "portfolio" || portfolioLoadedOnce) return;
    portfolioLoadedOnce = true;
    apiRequestPaged<{ code: string }>("/assets", 1, 30)
      .then((res) => {
        const syms = res.items.map((a) => canonicalMarketSymbol(a.code)).filter(Boolean);
        if (syms.length > 0) {
          const uniq = Array.from(new Set(syms));
          persistentPortfolioSymbols = uniq;
          setPortfolioSymbols(uniq);
        }
      })
      .catch(() => {
        portfolioLoadedOnce = false;
      });
  }, [config.preset]);

  const activeSymbols = useMemo(() => {
    if (!tickerEnabled || config.mode === "news") return [];
    switch (config.preset) {
      case "macro":
        return MACRO_SYMBOLS;
      case "crypto":
        return CRYPTO_SYMBOLS;
      case "custom":
        return config.customSymbols;
      case "portfolio":
      default:
        return portfolioSymbols;
    }
  }, [tickerEnabled, config.mode, config.preset, config.customSymbols, portfolioSymbols]);

  const liveQuotes = useMarketListStream(activeSymbols);
  const [liveNews, setLiveNews] = useState<Array<{ id: string; title: string; source: string; impact?: string }>>(
    () => persistentNewsCache,
  );

  useNewsStream((item) => {
    if (!tickerEnabled || config.mode === "prices") return;
    setLiveNews((prev) => {
      const next = [item, ...prev.filter((n) => n.id !== item.id)].slice(0, 12);
      persistentNewsCache = next;
      return next;
    });
    const impact = String((item as unknown as { impact?: string }).impact ?? "").toUpperCase();
    if (config.mode === "mixed" && (impact === "HIGH" || impact === "CRITICAL")) {
      setUrgentHeadline({
        id: item.id,
        title: stripHtmlSafe(item.title),
        source: item.source || "NEWS",
        expiresAt: Date.now() + 120_000,
      });
    }
  });

  useEffect(() => {
    if (!urgentHeadline) return;
    const remaining = urgentHeadline.expiresAt - Date.now();
    if (remaining <= 0) {
      setUrgentHeadline(null);
      return;
    }
    const timer = window.setTimeout(() => setUrgentHeadline(null), remaining);
    return () => window.clearTimeout(timer);
  }, [urgentHeadline]);

  if (!tickerEnabled) return null;

  const isStatic = config.speed === "static";
  const durationSec = config.speed === "fast" ? 24 : config.speed === "medium" ? 42 : 76;

  if (config.mode === "mixed" && urgentHeadline) {
    return (
      <div
        role="button"
        tabIndex={0}
        onClick={() => void navigate({ to: "/news" as never })}
        onKeyDown={(e) => {
          if (e.key === "Enter") void navigate({ to: "/news" as never });
        }}
        className="flex h-7 w-full cursor-pointer items-center gap-2 border-b border-[var(--color-warning)] bg-[var(--bg-toolbar)] px-3 text-[11px] text-[var(--text-primary)] select-none"
      >
        <span className="inline-flex shrink-0 items-center gap-1 rounded-[2px] bg-[var(--color-warning)] px-1.5 py-0.5 font-mono text-[9.5px] font-bold uppercase text-black">
          <AlertTriangle className="size-3" />
          HIGH IMPACT
        </span>
        <span className="shrink-0 font-semibold text-[var(--color-warning)]">{urgentHeadline.source}</span>
        <span className="truncate font-medium">{urgentHeadline.title}</span>
      </div>
    );
  }

  const priceItems = activeSymbols
    .filter((sym) => !hiddenTapeSyms.includes(sym))
    .map((sym) => {
      const canon = canonicalMarketSymbol(sym);
      const q = liveQuotes[canon];
      if (q?.price != null && Number.isFinite(q.price) && q.price > 0) {
        persistentQuoteCache[canon] = {
          price: q.price,
          changePct: q.changePct ?? persistentQuoteCache[canon]?.changePct ?? null,
        };
      }
      const cached = persistentQuoteCache[canon];
      return {
        sym,
        price: q?.price ?? cached?.price ?? null,
        changePct: q?.changePct ?? cached?.changePct ?? null,
        flash: q?.flash ?? null,
      };
    });

  const newsItems = liveNews.slice(0, 10);

  const trackStyle = isStatic
    ? undefined
    : {
        animation: `ht-marquee ${durationSec}s linear infinite`,
        animationPlayState: paused ? ("paused" as const) : ("running" as const),
      };

  return (
    <div
      className="ht-ticker-wrap relative flex h-7 w-full items-center overflow-hidden border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 text-[11px] select-none"
      onMouseEnter={() => setPaused(true)}
      onMouseLeave={() => setPaused(false)}
    >
      {config.mode === "news" ? (
        newsItems.length > 0 ? (
          <div className="flex flex-1 overflow-hidden">
            <div className="ht-ticker-track flex w-max items-center" style={trackStyle}>
              {(isStatic ? [0] : [0, 1]).map((pass) => (
                <div key={pass} className="flex shrink-0 items-center gap-4 pr-4">
                  {newsItems.map((item, idx) => (
                    <button
                      key={`${pass}-${item.id}-${idx}`}
                      type="button"
                      onClick={() => void navigate({ to: "/news" as never })}
                      className="flex shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-[4px] border border-transparent px-2 py-0.5 transition-colors hover:border-[var(--color-primary)] hover:bg-[var(--bg-toolbar)] hover:text-[var(--text-primary)]"
                    >
                      <Newspaper className="size-3 text-[var(--text-secondary)]" />
                      <span className="font-semibold text-[var(--text-primary)]">{item.source}</span>
                      <span className="text-[var(--text-secondary)]">{stripHtmlSafe(item.title)}</span>
                    </button>
                  ))}
                </div>
              ))}
            </div>
          </div>
        ) : (
          <div className="px-3 font-mono text-[10px] text-[var(--text-secondary)]">Huseynovlar Terminal · Новости</div>
        )
      ) : (
        <div className="flex flex-1 overflow-hidden">
          <div className="ht-ticker-track flex w-max items-center" style={trackStyle}>
            {(isStatic ? [0] : [0, 1]).map((pass) => (
              <div key={pass} className="flex shrink-0 items-center gap-2 pr-2">
                {priceItems.map((item, idx) => {
                  const pct = item.changePct;
                  const up = pct !== null && pct >= 0;
                  return (
                    <button
                      key={`${pass}-${item.sym}-${idx}`}
                      type="button"
                      onClick={() =>
                        void navigate({
                          to: "/markets/$symbol" as never,
                          params: { symbol: item.sym } as never,
                        })
                      }
                      onContextMenu={(e) =>
                        openMenu(
                          e,
                          [
                            {
                              id: "open-chart",
                              label: `Открыть график ${item.sym}`,
                              onSelect: () =>
                                void navigate({
                                  to: "/markets/$symbol" as never,
                                  params: { symbol: item.sym } as never,
                                }),
                            },
                            {
                              id: "alert",
                              label: "Поставить алерт…",
                              onSelect: () => triggerNewAlert(item.sym, item.price ?? undefined),
                            },
                            {
                              id: "hide-sym",
                              label: `Убрать ${item.sym} из бегущей строки`,
                              separatorBefore: true,
                              onSelect: () => setHiddenTapeSyms((prev) => [...prev, item.sym]),
                            },
                            {
                              id: "cfg-tape",
                              label: "Настроить бегущую строку →",
                              onSelect: () => void navigate({ to: "/settings" as never, search: { tab: "ui_sound" } as never }),
                            },
                          ],
                          item.sym,
                        )
                      }
                      className={`flex shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-[4px] border border-transparent px-2 py-0.5 font-mono tabular-nums transition-colors hover:border-[var(--color-primary)] hover:bg-[var(--bg-toolbar)] ${
                        item.flash === "bull" ? "ht-flash-bull" : item.flash === "bear" ? "ht-flash-bear" : ""
                      }`}
                    >
                      <span className="font-semibold text-[var(--text-primary)]">{item.sym}</span>
                      <span className="text-[var(--text-secondary)]">{fmtTapePrice(item.price)}</span>
                      {item.price && pct !== null && Number.isFinite(pct) ? (
                        <span
                          className="text-[10px] font-semibold"
                          style={{
                            color:
                              pct > 0
                                ? "var(--color-profit)"
                                : pct < 0
                                  ? "var(--color-loss)"
                                  : "var(--text-secondary)",
                          }}
                        >
                          {up && pct > 0 ? "+" : ""}
                          {pct.toFixed(2)}%
                        </span>
                      ) : null}
                    </button>
                  );
                })}
              </div>
            ))}
          </div>
        </div>
      )}

      {contextMenuNode}
      <style>{`
        @keyframes ht-marquee {
          0% { transform: translate3d(0, 0, 0); }
          100% { transform: translate3d(-50%, 0, 0); }
        }
        .ht-ticker-wrap:hover .ht-ticker-track {
          animation-play-state: paused !important;
        }
      `}</style>
    </div>
  );
});
