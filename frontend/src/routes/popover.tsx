import { useEffect, useState } from "react";

import { createFileRoute } from "@tanstack/react-router";
import { Lock, Power, RefreshCw, Sun, Volume2, VolumeX } from "lucide-react";

import { AppLogo } from "@/components/app-logo";
import { apiRequest } from "@/framework/api-client";
import { listenTauriEvent, syncTrayState, type TraySyncState } from "@/services/tauriBridge";

export const Route = createFileRoute("/popover")({
  component: MenuBarPopoverPage,
});

interface PopoverSnapshot {
  balance: number;
  pnlToday: number;
  dailyDdPct: number;
  bridgeOnline: boolean;
  watchlist: Array<{ symbol: string; price: string; changePct: number }>;
}

function MenuBarPopoverPage() {
  const [snap, setSnap] = useState<PopoverSnapshot>({
    balance: 0,
    pnlToday: 0,
    dailyDdPct: 0,
    bridgeOnline: true,
    watchlist: [
      { symbol: "XAUUSD", price: "—", changePct: 0 },
      { symbol: "BTCUSD", price: "—", changePct: 0 },
      { symbol: "EURUSD", price: "—", changePct: 0 },
    ],
  });

  const [trayState, setTrayState] = useState<TraySyncState>({
    keep_awake: false,
    sound_enabled: true,
    privacy_mode: false,
    theme_mode: "system",
    env_mode: "real",
    pip_open: false,
  });

  useEffect(() => {
    let active = true;
    void apiRequest<{
      total_balance_usd?: number;
      pnl_today_usd?: number;
      daily_dd_pct?: number;
      bridge_connected?: boolean;
    }>("/accounts/summary")
      .then((res) => {
        if (!active) return;
        setSnap((prev) => ({
          ...prev,
          balance: Number(res.total_balance_usd ?? prev.balance),
          pnlToday: Number(res.pnl_today_usd ?? prev.pnlToday),
          dailyDdPct: Number(res.daily_dd_pct ?? prev.dailyDdPct),
          bridgeOnline: res.bridge_connected ?? prev.bridgeOnline,
        }));
      })
      .catch(() => {});

    let unlistenTray: (() => void) | undefined;
    void listenTauriEvent<TraySyncState>("tray:state-sync", (st) => {
      if (st) setTrayState(st);
    }).then((u) => {
      unlistenTray = u;
    });

    return () => {
      active = false;
      unlistenTray?.();
    };
  }, []);

  const updateTray = (patch: Partial<TraySyncState>) => {
    const next = { ...trayState, ...patch };
    setTrayState(next);
    void syncTrayState(next);
  };

  const invokeMenuAction = (cmd: string) => {
    const invoke = (
      window as unknown as {
        __TAURI_INTERNALS__?: { invoke?: <T>(c: string, a?: Record<string, unknown>) => Promise<T> };
      }
    ).__TAURI_INTERNALS__?.invoke;
    if (!invoke) return;
    if (cmd === "show") {
      void invoke("plugin:window|show", { label: "main" }).catch(() => {});
      void invoke("plugin:window|set_focus", { label: "main" }).catch(() => {});
    } else if (cmd === "lock") {
      void invoke("plugin:event|emit", { event: "desktop:menu-action", payload: { action: "lock_screen" } }).catch(
        () => {},
      );
    } else if (cmd === "updates") {
      void invoke("plugin:event|emit", { event: "desktop:menu-action", payload: { action: "check_updates" } }).catch(
        () => {},
      );
    }
  };

  const pnlPos = snap.pnlToday >= 0;

  return (
    <div className="flex h-dvh w-full flex-col justify-between bg-[var(--bg-panel)] p-3 text-[var(--text-primary)] select-none">
      <div className="space-y-2.5">
        <div
          data-tauri-drag-region
          className="flex items-center justify-between border-b border-[var(--border-subtle)] pb-2"
        >
          <div className="flex items-center gap-2">
            <AppLogo className="size-5" />
            <span className="text-[12px] font-semibold">Huseynovlar Terminal</span>
          </div>
          <span
            className={`inline-flex items-center gap-1 font-mono text-[10px] font-semibold ${
              snap.bridgeOnline ? "text-[var(--bull)]" : "text-[var(--bear)]"
            }`}
          >
            <span className={`size-1.5 rounded-full ${snap.bridgeOnline ? "bg-[var(--bull)]" : "bg-[var(--bear)]"}`} />
            MT5 Bridge
          </span>
        </div>

        <div className="grid grid-cols-3 gap-1.5">
          <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-2">
            <div className="text-[9.5px] text-[var(--text-muted)]">Баланс</div>
            <div className="font-mono text-[12px] font-semibold tabular-nums">
              {trayState.privacy_mode ? "••••" : `$${snap.balance.toLocaleString("en-US", { maximumFractionDigits: 0 })}`}
            </div>
          </div>
          <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-2">
            <div className="text-[9.5px] text-[var(--text-muted)]">PnL сегодня</div>
            <div
              className={`font-mono text-[12px] font-semibold tabular-nums ${
                pnlPos ? "text-[var(--bull)]" : "text-[var(--bear)]"
              }`}
            >
              {trayState.privacy_mode ? "••••" : `${pnlPos ? "+" : ""}$${snap.pnlToday.toFixed(2)}`}
            </div>
          </div>
          <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-2">
            <div className="text-[9.5px] text-[var(--text-muted)]">Daily DD</div>
            <div className="font-mono text-[12px] font-semibold text-[var(--accent-amber)] tabular-nums">
              {snap.dailyDdPct.toFixed(2)}%
            </div>
          </div>
        </div>

        <div className="divide-y divide-[var(--border-subtle)] rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)]">
          {snap.watchlist.map((w) => (
            <div key={w.symbol} className="flex items-center justify-between px-2.5 py-1.5 font-mono text-[11px]">
              <span className="font-semibold text-[var(--text-primary)]">{w.symbol}</span>
              <span className="tabular-nums text-[var(--text-secondary)]">{w.price}</span>
              <span className={`tabular-nums ${w.changePct >= 0 ? "text-[var(--bull)]" : "text-[var(--bear)]"}`}>
                {w.changePct >= 0 ? "+" : ""}
                {w.changePct.toFixed(2)}%
              </span>
            </div>
          ))}
        </div>
      </div>

      <div className="space-y-1.5 border-t border-[var(--border-subtle)] pt-2">
        <div className="grid grid-cols-2 gap-1.5">
          <button
            type="button"
            onClick={() => updateTray({ keep_awake: !trayState.keep_awake })}
            className={`ht-pressable inline-flex h-7 items-center justify-center gap-1.5 rounded-[4px] border text-[11px] font-medium ${
              trayState.keep_awake
                ? "border-[var(--accent-amber)] bg-[var(--bg-elevated)] text-[var(--accent-amber)]"
                : "border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[var(--text-secondary)]"
            }`}
          >
            <Sun className="size-3.5" />
            <span>Не гасить</span>
          </button>
          <button
            type="button"
            onClick={() => updateTray({ sound_enabled: !trayState.sound_enabled })}
            className="ht-pressable inline-flex h-7 items-center justify-center gap-1.5 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[11px] font-medium text-[var(--text-secondary)]"
          >
            {trayState.sound_enabled ? <Volume2 className="size-3.5 text-[var(--bull)]" /> : <VolumeX className="size-3.5 text-[var(--bear)]" />}
            <span>{trayState.sound_enabled ? "Звук Вкл" : "Mute"}</span>
          </button>
        </div>
        <div className="grid grid-cols-3 gap-1.5">
          <button
            type="button"
            onClick={() => invokeMenuAction("show")}
            className="ht-pressable h-7 rounded-[4px] border border-[var(--accent-blue)] bg-[var(--accent-blue)] text-[11px] font-medium text-white"
          >
            Открыть
          </button>
          <button
            type="button"
            onClick={() => invokeMenuAction("lock")}
            className="ht-pressable inline-flex h-7 items-center justify-center gap-1 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[11px] text-[var(--text-primary)]"
          >
            <Lock className="size-3" />
            <span>Блок</span>
          </button>
          <button
            type="button"
            onClick={() => invokeMenuAction("updates")}
            className="ht-pressable inline-flex h-7 items-center justify-center gap-1 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[11px] text-[var(--text-primary)]"
            title="Проверить обновления"
          >
            <RefreshCw className="size-3" />
            <Power className="size-3 text-[var(--bear)]" />
          </button>
        </div>
      </div>
    </div>
  );
}
