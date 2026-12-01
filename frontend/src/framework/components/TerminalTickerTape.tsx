import { useEffect, useMemo, useState } from "react";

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

function fmtTapePrice(val?: number | null): string {
  if (val == null || !Number.isFinite(val) || val <= 0) return "—";
  if (val >= 1000) return `$${val.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  if (val >= 10) return `$${val.toFixed(2)}`;
  return `$${val.toFixed(4)}`;
}

/**
 * Real-Time WSS Ticker Tape (fix-chunk-1 §4).
 * - Driven strictly by `/ws/market` + `/ws/news` (zero REST polling).
 * - Configurable in Settings -> Интерфейс и звук (mode, asset preset/custom list, speed).
 * - Mandatory Pause on Hover + 2-minute urgent HIGH IMPACT news interrupt in `mixed` mode.
 */
export function TerminalTickerTape() {
  const navigate = useNavigate();
  const tickerEnabled = useTerminalStore((s) => s.tickerEnabled);
  const [config, setConfig] = useState<TickerTapeConfig>(() => loadTickerTapeConfig());
  const [portfolioSymbols, setPortfolioSymbols] = useState<string[]>(["XAUUSD", "USTEC", "BTCUSD", "ETHUSD", "EURUSD"]);
  const { openMenu, contextMenuNode } = useContextMenu();
  const [hiddenTapeSyms, setHiddenTapeSyms] = useState<string[]>([]);
  const [urgentHeadline, setUrgentHeadline] = useState<{ id: string; title: string; source: string; expiresAt: number } | null>(null);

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
    if (config.preset !== "portfolio") return;
    apiRequestPaged<{ code: string }>("/assets", 1, 30)
      .then((res) => {
        const syms = res.items.map((a) => canonicalMarketSymbol(a.code)).filter(Boolean);
        if (syms.length > 0) setPortfolioSymbols(Array.from(new Set(syms)));
      })
      .catch(() => undefined);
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
  const [liveNews, setLiveNews] = useState<Array<{ id: string; title: string; source: string; impact?: string }>>([]);

  useNewsStream((item) => {
    if (!tickerEnabled || config.mode === "prices") return;
    setLiveNews((prev) => [item, ...prev.filter((n) => n.id !== item.id)].slice(0, 12));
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
  // Duration tuned for ~28 px/s (slow), ~50 px/s (medium), ~85 px/s (fast)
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
        className="flex h-7 w-full cursor-pointer items-center gap-2 border-b border-[var(--accent-amber)] bg-[var(--bg-elevated)] px-3 text-[11px] text-[var(--text-primary)] select-none"
      >
        <span className="inline-flex shrink-0 items-center gap-1 rounded-[2px] bg-[var(--accent-amber)] px-1.5 py-0.5 font-mono text-[9.5px] font-bold uppercase text-black">
          <AlertTriangle className="size-3" />
          HIGH IMPACT
        </span>
        <span className="shrink-0 font-semibold text-[var(--accent-amber)]">{urgentHeadline.source}</span>
        <span className="truncate font-medium">{urgentHeadline.title}</span>
      </div>
    );
  }

  const priceItems = activeSymbols.map((sym) => {
    const canon = canonicalMarketSymbol(sym);
    const q = liveQuotes[canon];
    return {
      sym,
      price: q?.price ?? null,
      changePct: q?.changePct ?? 0,
      flash: q?.flash ?? null,
    };
  });

  const newsItems = liveNews.slice(0, 10);

  return (
    <div className="relative flex h-7 w-full items-center overflow-hidden border-b border-[var(--border-subtle)] bg-[var(--bg-panel)] text-[11px] select-none">
      {config.mode === "news" ? (
        newsItems.length > 0 ? (
          <div className="group flex flex-1 overflow-hidden">
            <div
              className="flex w-max items-center gap-6 px-4 group-hover:[animation-play-state:paused]"
              style={isStatic ? undefined : { animation: `ht-marquee ${durationSec}s linear infinite` }}
            >
              {(isStatic ? newsItems : [...newsItems, ...newsItems]).map((item, idx) => (
                <button
                  key={`${item.id}-${idx}`}
                  type="button"
                  onClick={() => void navigate({ to: "/news" as never })}
                  className="flex shrink-0 items-center gap-1.5 whitespace-nowrap hover:text-[var(--accent-blue)]"
                >
                  <Newspaper className="size-3 text-[var(--text-muted)]" />
                  <span className="font-semibold text-[var(--text-primary)]">{item.source}</span>
                  <span className="text-[var(--text-secondary)]">{stripHtmlSafe(item.title)}</span>
                </button>
              ))}
            </div>
          </div>
        ) : (
          <div className="px-3 font-mono text-[10px] text-[var(--text-muted)]">Huseynovlar Terminal · Новости</div>
        )
      ) : (
        <div className="group flex flex-1 overflow-hidden">
          <div
            className="flex w-max items-center gap-5 px-3 group-hover:[animation-play-state:paused]"
            style={isStatic ? undefined : { animation: `ht-marquee ${durationSec}s linear infinite` }}
          >
            {(isStatic ? priceItems : [...priceItems, ...priceItems])
              .filter((it) => !hiddenTapeSyms.includes(it.sym))
              .map((item, idx) => {
              const up = item.changePct >= 0;
              return (
                <button
                  key={`${item.sym}-${idx}`}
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
                  className={`flex shrink-0 items-center gap-1.5 whitespace-nowrap font-mono tabular-nums transition-colors hover:text-[var(--accent-blue)] ${
                    item.flash === "bull" ? "ht-flash-bull" : item.flash === "bear" ? "ht-flash-bear" : ""
                  }`}
                >
                  <span className="font-semibold text-[var(--text-primary)]">{item.sym}</span>
                  <span className="text-[var(--text-secondary)]">{fmtTapePrice(item.price)}</span>
                  {item.price ? (
                    <span
                      className="text-[10px] font-semibold"
                      style={{ color: up ? "var(--bull)" : "var(--bear)" }}
                    >
                      {up ? "+" : ""}
                      {item.changePct.toFixed(2)}%
                    </span>
                  ) : null}
                </button>
              );
            })}
          </div>
        </div>
      )}

      {contextMenuNode}
      <style>{`
        @keyframes ht-marquee {
          0% { transform: translateX(0%); }
          100% { transform: translateX(-50%); }
        }
      `}</style>
    </div>
  );
}
