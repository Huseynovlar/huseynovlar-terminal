import { useEffect, useState } from "react";

import { createFileRoute } from "@tanstack/react-router";
import { Pin, X } from "lucide-react";

import { apiRequest } from "@/framework/api-client";
import { listenTauriEvent, setPipWindowVisible } from "@/services/tauriBridge";

export const Route = createFileRoute("/pip")({
  component: PipMiniWindowPage,
});

interface PipSummary {
  symbol: string;
  price: number;
  changePct: number;
  openPositions: number;
  floatingPnl: number;
}

function PipMiniWindowPage() {
  const initialSymbol =
    typeof window !== "undefined"
      ? new URLSearchParams(window.location.search).get("symbol")?.toUpperCase() || "XAUUSD"
      : "XAUUSD";

  const [data, setData] = useState<PipSummary>({
    symbol: initialSymbol,
    price: 0,
    changePct: 0,
    openPositions: 0,
    floatingPnl: 0,
  });

  useEffect(() => {
    let active = true;
    const loadSnapshot = async () => {
      try {
        const res = await apiRequest<{
          open_positions_count?: number;
          floating_pnl_usd?: number;
        }>("/accounts/summary");
        if (!active) return;
        setData((prev) => ({
          ...prev,
          openPositions: Number(res.open_positions_count ?? prev.openPositions),
          floatingPnl: Number(res.floating_pnl_usd ?? prev.floatingPnl),
        }));
      } catch {
        // silent in PiP
      }
    };
    void loadSnapshot();

    let unlistenWs: (() => void) | undefined;
    let unlistenTicker: (() => void) | undefined;

    void listenTauriEvent<{ channel: string; payload: Record<string, unknown> }>(
      "desktop:shared-ws-frame",
      (evt) => {
        if (!evt?.payload) return;
        const p = evt.payload;
        if (evt.channel === "market" && String(p.symbol ?? "").toUpperCase() === data.symbol) {
          setData((prev) => ({
            ...prev,
            price: Number(p.price ?? p.last ?? prev.price),
            changePct: Number(p.change_pct ?? prev.changePct),
          }));
        }
        if (evt.channel === "account" && typeof p.floating_pnl_usd === "number") {
          setData((prev) => ({
            ...prev,
            floatingPnl: Number(p.floating_pnl_usd),
            openPositions: Number(p.open_positions_count ?? prev.openPositions),
          }));
        }
      },
    ).then((u) => {
      unlistenWs = u;
    });

    void listenTauriEvent<{ symbol: string }>("desktop:ticker-group-sync", (evt) => {
      if (evt?.symbol) {
        setData((prev) => ({ ...prev, symbol: evt.symbol.toUpperCase() }));
      }
    }).then((u) => {
      unlistenTicker = u;
    });

    return () => {
      active = false;
      unlistenWs?.();
      unlistenTicker?.();
    };
  }, [data.symbol]);

  const pnlPositive = data.floatingPnl >= 0;
  const chgPositive = data.changePct >= 0;

  return (
    <div className="flex h-dvh w-full flex-col justify-between bg-[var(--bg-panel)] text-[var(--text-primary)] select-none">
      <div
        data-tauri-drag-region
        className="flex h-8 shrink-0 items-center justify-between border-b border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5"
      >
        <div className="flex items-center gap-1.5 font-mono text-[11px] font-semibold">
          <Pin className="size-3 text-[var(--accent-blue)]" />
          <span>{data.symbol}</span>
        </div>
        <button
          type="button"
          onClick={() => void setPipWindowVisible(false)}
          className="rounded-[2px] p-0.5 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
          title="Закрыть PiP"
        >
          <X className="size-3.5" />
        </button>
      </div>

      <div className="flex flex-1 flex-col justify-center gap-2 px-3 py-2">
        <div className="flex items-baseline justify-between">
          <span className="font-mono text-[22px] font-semibold tabular-nums">
            {data.price > 0 ? data.price.toFixed(2) : "—"}
          </span>
          <span
            className={`font-mono text-[12px] font-semibold tabular-nums ${
              chgPositive ? "text-[var(--bull)]" : "text-[var(--bear)]"
            }`}
          >
            {chgPositive ? "+" : ""}
            {data.changePct.toFixed(2)}%
          </span>
        </div>

        <div className="grid grid-cols-2 gap-2 border-t border-[var(--border-subtle)] pt-2">
          <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2 py-1.5">
            <div className="text-[10px] text-[var(--text-muted)]">Позиции</div>
            <div className="font-mono text-[13px] font-semibold tabular-nums">{data.openPositions}</div>
          </div>
          <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2 py-1.5">
            <div className="text-[10px] text-[var(--text-muted)]">Открытый PnL</div>
            <div
              className={`font-mono text-[13px] font-semibold tabular-nums ${
                pnlPositive ? "text-[var(--bull)]" : "text-[var(--bear)]"
              }`}
            >
              {pnlPositive ? "+" : ""}${data.floatingPnl.toFixed(2)}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
