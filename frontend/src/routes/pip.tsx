import { useEffect, useRef, useState } from "react";

import { createFileRoute } from "@tanstack/react-router";
import { ArrowUpRight, Lock, Pin, X } from "lucide-react";

import { AnimatedNumber } from "@/components/core";
import { apiRequest } from "@/framework/api-client";
import { canonicalMarketSymbol } from "@/framework/open-market-ws";
import { useTerminalStore } from "@/framework/terminal-store";
import { formatUsd } from "@/lib/format-currency";
import { desktopTransportCoordinator } from "@/services/desktopTransportCoordinator";
import {
  focusMainWindow,
  isTauriDesktop,
  listenTauriEvent,
  setPipWindowVisible,
  type TraySyncState,
} from "@/services/tauriBridge";
import { usePreferencesStore } from "@/stores/preferences/preferences-provider";

export const Route = createFileRoute("/pip")({
  component: PipMiniWindowPage,
});

interface PipSummary {
  symbol: string;
  price: number;
  changePct: number;
  openPositions: number;
  floatingPnl: number;
  equityUsd: number;
  flash: "bull" | "bear" | null;
}

function formatPipPrice(symbol: string, px: number): string {
  if (!px || !Number.isFinite(px)) return "—";
  if (px >= 1000) return px.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  if (px >= 10) return px.toFixed(2);
  if (symbol.includes("JPY")) return px.toFixed(3);
  return px.toFixed(4);
}

function PipMiniWindowPage() {
  const initialSymbol =
    typeof window !== "undefined"
      ? canonicalMarketSymbol(new URLSearchParams(window.location.search).get("symbol") || "XAUUSD") || "XAUUSD"
      : "XAUUSD";

  const privacyMode = useTerminalStore((s) => s.privacyMode);
  const screenLocked = useTerminalStore((s) => s.screenLocked);
  const setPreference = usePreferencesStore((s) => s.setPreference);

  const [symbol, setSymbol] = useState<string>(initialSymbol);
  const [connected, setConnected] = useState<boolean>(true);
  const [data, setData] = useState<PipSummary>({
    symbol: initialSymbol,
    price: 0,
    changePct: 0,
    openPositions: 0,
    floatingPnl: 0,
    equityUsd: 0,
    flash: null,
  });

  const symbolRef = useRef(symbol);
  symbolRef.current = symbol;
  const flashTimerRef = useRef<number | null>(null);

  // Sync symbol subscription via DesktopTransportCoordinator (zero duplicate WebSockets)
  useEffect(() => {
    const canon = canonicalMarketSymbol(symbol) || "XAUUSD";
    setData((prev) => (prev.symbol === canon ? prev : { ...prev, symbol: canon, price: 0, changePct: 0, flash: null }));

    if (!isTauriDesktop()) return;
    let active = true;

    void desktopTransportCoordinator.init().then(() => {
      if (!active) return;
      desktopTransportCoordinator.requestMarketSymbol(canon, true);
      desktopTransportCoordinator.requestSnapshot([canon]);
    });

    return () => {
      active = false;
      desktopTransportCoordinator.requestMarketSymbol(canon, false);
    };
  }, [symbol]);

  // Persistent listeners for relayed market frames, lossless MT5 account events, snapshots, symbol sync & theme
  useEffect(() => {
    let active = true;
    const unlisteners: Array<() => void> = [];

    const triggerFlash = (dir: "bull" | "bear" | null) => {
      if (!dir || !desktopTransportCoordinator.isWindowVisible()) return;
      if (flashTimerRef.current !== null) window.clearTimeout(flashTimerRef.current);
      flashTimerRef.current = window.setTimeout(() => {
        flashTimerRef.current = null;
        if (active) setData((prev) => (prev.flash ? { ...prev, flash: null } : prev));
      }, 220);
    };

    const hydrateFallbackSummary = async () => {
      try {
        const res = await apiRequest<{
          open_positions_count?: number;
          floating_pnl_usd?: number;
          total_equity_usd?: number;
        }>("/accounts/summary");
        if (!active) return;
        setData((prev) => ({
          ...prev,
          openPositions: Number(res.open_positions_count ?? prev.openPositions),
          floatingPnl: Number(res.floating_pnl_usd ?? prev.floatingPnl),
          equityUsd: Number(res.total_equity_usd ?? prev.equityUsd),
        }));
      } catch {
        // silent in PiP
      }
    };

    void hydrateFallbackSummary();

    const unsubSnap = desktopTransportCoordinator.onRelayedSnapshot((snap) => {
      if (!active || !snap) return;
      if (typeof snap.connected === "boolean") setConnected(snap.connected);
      const curSym = symbolRef.current;
      const q = snap.quotes?.[curSym];
      const lp = snap.livePortfolio;
      setData((prev) => ({
        ...prev,
        price: q && q.price > 0 ? q.price : prev.price,
        changePct:
          q && typeof q.changePct === "number" && Number.isFinite(q.changePct)
            ? q.changePct
            : prev.changePct,
        openPositions: lp ? Number(lp.open_positions_count ?? prev.openPositions) : prev.openPositions,
        floatingPnl: lp ? Number(lp.total_floating_pnl_usd ?? prev.floatingPnl) : prev.floatingPnl,
        equityUsd: lp ? Number(lp.total_equity_usd ?? prev.equityUsd) : prev.equityUsd,
      }));
    });
    unlisteners.push(unsubSnap);

    const unsubMarket = desktopTransportCoordinator.onRelayedMarketFrame((frame) => {
      if (!active || frame.type !== "tick") return;
      if (frame.source === "mt5_live") return;
      const frameSym = canonicalMarketSymbol(frame.symbol);
      if (frameSym !== symbolRef.current) return;
      const d = frame.data;
      const bid = Number(d.bid ?? 0);
      const ask = Number(d.ask ?? bid);
      const nextPrice = Number(d.price ?? (bid && ask ? (bid + ask) / 2 : bid || ask));
      if (!(nextPrice > 0)) return;
      const serverPct = d.change_24h_pct ?? d.change_pct;
      setData((prev) => {
        const flash: "bull" | "bear" | null =
          prev.price > 0 && nextPrice > prev.price
            ? "bull"
            : prev.price > 0 && nextPrice < prev.price
              ? "bear"
              : null;
        if (flash) triggerFlash(flash);
        return {
          ...prev,
          price: nextPrice,
          changePct: serverPct != null ? Number(serverPct) : prev.changePct,
          flash,
        };
      });
    });
    unlisteners.push(unsubMarket);

    // Lossless real-time MT5 portfolio & trade updates relayed by DesktopTransportCoordinator
    const unsubLive = desktopTransportCoordinator.onRelayedLiveEvent((raw) => {
      if (!active || !raw) return;
      const p = (raw.portfolio ?? (raw.data as Record<string, unknown> | undefined)?.portfolio) as
        | Record<string, unknown>
        | undefined;
      if (p && typeof p === "object") {
        setData((prev) => ({
          ...prev,
          openPositions:
            p.open_positions_count != null ? Number(p.open_positions_count) : prev.openPositions,
          floatingPnl:
            p.total_floating_pnl_usd != null
              ? Number(p.total_floating_pnl_usd)
              : p.floating_pnl_usd != null
                ? Number(p.floating_pnl_usd)
                : prev.floatingPnl,
          equityUsd: p.total_equity_usd != null ? Number(p.total_equity_usd) : prev.equityUsd,
        }));
      }
    });
    unlisteners.push(unsubLive);

    const unsubStatus = desktopTransportCoordinator.onTransportStatus((st) => {
      if (active) setConnected(st.connected);
    });
    unlisteners.push(unsubStatus);

    const unsubVis = desktopTransportCoordinator.onVisibilityChange((vis) => {
      if (active && vis) {
        desktopTransportCoordinator.requestSnapshot([symbolRef.current]);
      }
    });
    unlisteners.push(unsubVis);

    if (isTauriDesktop()) {
      void (async () => {
        unlisteners.push(
          await listenTauriEvent<{ symbol?: string }>("desktop:pip-symbol", (evt) => {
            if (!active || !evt?.symbol) return;
            const next = canonicalMarketSymbol(evt.symbol);
            if (next) setSymbol(next);
          }),
        );
        unlisteners.push(
          await listenTauriEvent<{ symbol?: string }>("desktop:ticker-group-sync", (evt) => {
            if (!active || !evt?.symbol) return;
            const next = canonicalMarketSymbol(evt.symbol);
            if (next) setSymbol(next);
          }),
        );
        unlisteners.push(
          await listenTauriEvent<TraySyncState>("tray:state-sync", (st) => {
            if (!active || !st) return;
            if (st.theme_mode === "light" || st.theme_mode === "dark" || st.theme_mode === "system") {
              setPreference("theme_mode", st.theme_mode);
            }
          }),
        );
      })();
    }

    return () => {
      active = false;
      if (flashTimerRef.current !== null) window.clearTimeout(flashTimerRef.current);
      for (const u of unlisteners) u();
    };
  }, [setPreference]);

  const openSymbolInMain = () => {
    const targetRoute = `/asset/${encodeURIComponent(data.symbol)}`;
    const invoke = (
      window as unknown as {
        __TAURI_INTERNALS__?: { invoke?: <T>(c: string, a?: Record<string, unknown>) => Promise<T> };
      }
    ).__TAURI_INTERNALS__?.invoke;
    if (invoke) {
      void focusMainWindow();
      void invoke("plugin:event|emit", {
        event: "desktop:menu-nav",
        payload: { route: targetRoute },
      }).catch(() => {});
    } else {
      window.open(targetRoute, "_blank", "noopener");
    }
  };

  if (screenLocked) {
    return (
      <div className="ht-window-reveal flex h-dvh w-full items-center justify-center border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 text-[var(--text-primary)] select-none">
        <div className="flex items-center gap-2 text-[11px] font-medium text-[var(--text-secondary)]">
          <Lock className="size-3.5 text-[var(--color-primary)]" />
          <span>Терминал заблокирован</span>
        </div>
      </div>
    );
  }

  const pnlPositive = data.floatingPnl >= 0;
  const chgPositive = data.changePct >= 0;

  return (
    <div className="ht-window-reveal flex h-dvh w-full flex-col justify-between overflow-hidden rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-primary)] select-none">
      <div
        data-tauri-drag-region
        className="flex h-8 shrink-0 cursor-grab items-center justify-between border-b border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2.5"
      >
        <div data-tauri-drag-region className="flex min-w-0 items-center gap-1.5 font-mono text-[11px] font-semibold">
          <Pin className="size-3 shrink-0 text-[var(--color-primary)] pointer-events-none" />
          <span className="truncate pointer-events-none">{data.symbol}</span>
          <span
            className={`size-1.5 shrink-0 rounded-full ${connected ? "bg-[var(--color-profit)]" : "bg-[var(--color-warning)]"}`}
            title={connected ? "Поток активен" : "Синхронизация"}
          />
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            onClick={openSymbolInMain}
            className="ht-pressable inline-flex size-5 items-center justify-center rounded-[2px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:border-[var(--color-primary)] hover:text-[var(--text-primary)]"
            title="Открыть график в терминале"
          >
            <ArrowUpRight className="size-3" />
          </button>
          <button
            type="button"
            onClick={() => void setPipWindowVisible(false)}
            className="ht-pressable inline-flex size-5 items-center justify-center rounded-[2px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:border-[var(--color-loss)] hover:text-[var(--color-loss)]"
            title="Скрыть PiP"
          >
            <X className="size-3" />
          </button>
        </div>
      </div>

      <div className="flex flex-1 flex-col justify-between gap-2 p-2.5">
        <div
          className={`flex items-baseline justify-between rounded-[var(--radius-control)] border border-[var(--border-subtle)] px-2.5 py-1.5 transition-colors duration-[var(--motion-fast)] ${
            data.flash === "bull"
              ? "ht-flash-bull border-[var(--color-profit)]/50 bg-[var(--color-profit-bg)]"
              : data.flash === "bear"
                ? "ht-flash-bear border-[var(--color-loss)]/50 bg-[var(--color-loss-bg)]"
                : "bg-[var(--bg-workspace)]"
          }`}
        >
          <span className="font-mono text-[20px] font-semibold leading-none tracking-tight tabular-nums transition-colors duration-[var(--motion-micro)]">
            {formatPipPrice(data.symbol, data.price)}
          </span>
          <span
            className={`font-mono text-[11.5px] font-semibold tabular-nums transition-colors duration-[var(--motion-micro)] ${
              chgPositive ? "text-[var(--color-profit)]" : "text-[var(--color-loss)]"
            }`}
          >
            {chgPositive ? "+" : ""}
            {data.changePct.toFixed(2)}%
          </span>
        </div>

        <div className="grid grid-cols-3 gap-1.5">
          <div className="ht-list-item-enter rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-2 py-1.5 transition-colors duration-[var(--motion-fast)]">
            <div className="text-[9.5px] text-[var(--text-secondary)]">Позиции</div>
            <div className="font-mono text-[12px] font-semibold text-[var(--color-primary)] tabular-nums">
              {data.openPositions}
            </div>
          </div>
          <div
            style={{ animationDelay: "35ms" }}
            className="ht-list-item-enter rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-2 py-1.5 transition-colors duration-[var(--motion-fast)]"
          >
            <div className="text-[9.5px] text-[var(--text-secondary)]">Плавающий</div>
            <div
              className={`font-mono text-[12px] font-semibold tabular-nums transition-colors duration-[var(--motion-fast)] ${
                pnlPositive ? "text-[var(--color-profit)]" : "text-[var(--color-loss)]"
              }`}
            >
              {privacyMode ? (
                "••••"
              ) : (
                <AnimatedNumber
                  value={data.floatingPnl}
                  format={(v) => `${v >= 0 ? "+" : ""}${formatUsd(v)}`}
                />
              )}
            </div>
          </div>
          <div
            style={{ animationDelay: "70ms" }}
            className="ht-list-item-enter rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-2 py-1.5 transition-colors duration-[var(--motion-fast)]"
          >
            <div className="text-[9.5px] text-[var(--text-secondary)]">Эквити</div>
            <div className="font-mono text-[12px] font-semibold text-[var(--text-primary)] tabular-nums">
              {privacyMode ? (
                "••••"
              ) : data.equityUsd > 0 ? (
                <AnimatedNumber value={data.equityUsd} format={(v) => formatUsd(v)} />
              ) : (
                "—"
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
