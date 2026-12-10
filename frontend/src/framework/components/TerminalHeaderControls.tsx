import { memo, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { Clock } from "lucide-react";

import { AnimatedNumber } from "@/components/core";
import { isLiveDataFresh } from "@/design-system";
import { useTerminalStore } from "@/framework/terminal-store";
import { useLiveSocket } from "@/framework/use-live-socket";
import { formatTerminalClock } from "@/framework/use-utc-clock";
import { formatUsd } from "@/lib/format-currency";

/**
 * Compact Header status dot + Balance (fix-chunk-1 §3.1).
 * - Compact online status dot ONLY (no "Онлайн" / "В реальном времени" label).
 * - Hovering the dot shows all 6 WSS channels telemetry in a 100% opaque popover.
 * - Privacy, Sound, Language, and Theme controls live inside User DropMenu.
 */
export function TerminalHeaderControls() {
  const { status, rttMs } = useLiveSocket();
  const privacyMode = useTerminalStore((s) => s.privacyMode);
  const totalBalanceUsd = useTerminalStore((s) => s.livePortfolio?.total_balance_usd ?? null);
  const totalEquityUsd = useTerminalStore((s) => s.livePortfolio?.total_equity_usd ?? null);
  const totalFloatingPnlUsd = useTerminalStore((s) => s.livePortfolio?.total_floating_pnl_usd ?? null);
  const accountsCount = useTerminalStore((s) => s.livePortfolio?.accounts_count ?? 0);
  const marketSubscribed = useTerminalStore((s) => s.wsTelemetry.marketSubscribed);
  const marketActiveCount = useTerminalStore((s) => s.wsTelemetry.marketActiveCount);
  const newsConnected = useTerminalStore((s) => s.wsTelemetry.newsConnected);
  const wsBridgeOnline = useTerminalStore((s) => s.wsTelemetry.bridgeOnline);
  const wsBridgeTotal = useTerminalStore((s) => s.wsTelemetry.bridgeTotal);

  const dotRef = useRef<HTMLDivElement | null>(null);
  const [popoverPos, setPopoverPos] = useState<{ top: number; right: number } | null>(null);

  const openPopover = () => {
    const rect = dotRef.current?.getBoundingClientRect();
    if (!rect) return;
    setPopoverPos({
      top: rect.bottom + 8,
      right: Math.max(12, window.innerWidth - rect.right),
    });
  };
  const closePopover = () => setPopoverPos(null);

  const observedAt = useTerminalStore((s) => s.livePortfolio?.observed_at_ms ?? null);
  const receivedAt = useTerminalStore((s) => s.livePortfolio?.receivedPerfMs);
  useLayoutEffect(() => {
    if (receivedAt === undefined || document.hidden) return;
    const name = "mt5-monitor:receive-to-header-commit";
    performance.clearMeasures(name);
    performance.measure(name, { start: receivedAt, end: performance.now() });
  }, [receivedAt]);
  const portfolioFreshLive = isLiveDataFresh({
    connected: status === "live",
    lastUpdatedAt: observedAt,
    maxAgeMs: 45_000,
  });

  const wsDotColor =
    status === "live"
      ? "bg-[var(--color-status-live)]"
      : status === "connecting" || status === "reconnecting"
        ? "bg-[var(--color-status-delayed)]"
        : "bg-[var(--color-status-error)]";

  const accountLive = status === "live";
  const bridgeOnline = wsBridgeTotal > 0 ? wsBridgeOnline : accountsCount;
  const bridgeTotal = wsBridgeTotal > 0 ? wsBridgeTotal : accountsCount;

  const pnlTone =
    totalFloatingPnlUsd !== null && totalFloatingPnlUsd > 0.004
      ? "profit"
      : totalFloatingPnlUsd !== null && totalFloatingPnlUsd < -0.004
        ? "loss"
        : "default";

  const portfolioFreshnessLabel = portfolioFreshLive
    ? "LIVE"
    : status === "reconnecting" || status === "connecting"
      ? "RECONNECTING"
      : "STALE";

  return (
    <div className="flex items-center gap-2">
      {totalBalanceUsd !== null ? (
        <div
          className="hidden items-center gap-2.5 px-1 text-[12px] md:inline-flex"
          title={`Баланс, Equity и Floating P&L портфеля (${portfolioFreshnessLabel})`}
        >
          <span className="inline-flex items-baseline gap-1">
            <span className="text-[11px] text-[var(--text-secondary)]">Bal</span>
            <AnimatedNumber
              value={totalBalanceUsd}
              format={(v) => formatUsd(v, 2, privacyMode)}
              className="font-semibold text-[var(--text-primary)]"
            />
          </span>
          {totalEquityUsd !== null ? (
            <span className="hidden items-baseline gap-1 xl:inline-flex">
              <span className="text-[11px] text-[var(--text-secondary)]">Eq</span>
              <AnimatedNumber
                value={totalEquityUsd}
                format={(v) => formatUsd(v, 2, privacyMode)}
                className="font-medium text-[var(--text-primary)]"
              />
            </span>
          ) : null}
          {totalFloatingPnlUsd !== null ? (
            <span className="hidden items-baseline gap-1 lg:inline-flex">
              <span className="text-[11px] text-[var(--text-secondary)]">P&L</span>
              <span
                className="financial-number font-semibold"
                style={{
                  color:
                    pnlTone === "profit"
                      ? "var(--color-profit)"
                      : pnlTone === "loss"
                        ? "var(--color-loss)"
                        : "var(--text-secondary)",
                }}
              >
                {totalFloatingPnlUsd > 0.004 ? "+" : ""}
                {formatUsd(totalFloatingPnlUsd, 2, privacyMode)}
              </span>
            </span>
          ) : null}
        </div>
      ) : null}

      <div
        ref={dotRef}
        onMouseEnter={openPopover}
        onMouseLeave={closePopover}
        aria-label={status === "live" ? "Соединение активно" : "Переподключение"}
        className="inline-flex h-[var(--control-sm)] min-w-[var(--control-sm)] cursor-default items-center justify-center gap-1 rounded-[var(--radius-control)] border border-[var(--border-default)] bg-[var(--bg-toolbar)] px-1.5"
      >
        <span className={`inline-flex size-[var(--status-dot-size)] rounded-full ${wsDotColor}`} />
        {status === "live" && rttMs !== null ? (
          <span className="financial-number hidden text-[11px] text-[var(--text-secondary)] 2xl:inline">
            {rttMs} ms
          </span>
        ) : null}
      </div>

      {popoverPos &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            style={{ top: popoverPos.top, right: popoverPos.right, boxShadow: "var(--shadow-overlay)" }}
            className="ht-menu-enter pointer-events-none fixed z-[var(--z-tooltip)] w-60 rounded-[var(--radius-menu)] border border-[var(--border-active)] bg-[var(--bg-surface)] p-2.5 font-sans text-[11px] text-[var(--text-primary)]"
          >
            <div className="mb-1.5 flex items-center justify-between text-[10px] font-semibold uppercase tracking-[0.06em] text-[var(--text-secondary)]">
              <span>Статус потоков и мостов</span>
              {rttMs !== null ? <span className="financial-number">{rttMs} ms</span> : null}
            </div>
            <div className="space-y-1.5 text-[11px]">
              <div className="flex items-center justify-between">
                <span className="text-[var(--text-secondary)]">Поток счетов (WS)</span>
                <span
                  className="font-mono text-[10.5px]"
                  style={{
                    color: accountLive
                      ? "var(--color-status-live)"
                      : status === "reconnecting" || status === "connecting"
                        ? "var(--color-status-delayed)"
                        : "var(--color-status-error)",
                  }}
                >
                  {accountLive
                    ? portfolioFreshLive
                      ? "● LIVE"
                      : "● STALE"
                    : status === "reconnecting" || status === "connecting"
                      ? "● Переподключение"
                      : "○ Офлайн"}
                </span>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-[var(--text-secondary)]">Рыночные котировки</span>
                <span
                  className="font-mono text-[10.5px]"
                  style={{
                    color:
                      marketActiveCount > 0
                        ? "var(--color-status-live)"
                        : marketSubscribed
                          ? "var(--color-status-delayed)"
                          : "var(--text-secondary)",
                  }}
                >
                  {marketActiveCount > 0
                    ? `● ${marketActiveCount} тик.`
                    : marketSubscribed
                      ? "● Подписка"
                      : "○ Ожидание"}
                </span>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-[var(--text-secondary)]">Лента новостей</span>
                <span
                  className="font-mono text-[10.5px]"
                  style={{ color: newsConnected ? "var(--color-status-live)" : "var(--text-secondary)" }}
                >
                  {newsConnected ? "● Активен" : "○ Ожидание"}
                </span>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-[var(--text-secondary)]">Аналитика и карты</span>
                <span className="font-mono text-[10.5px] text-[var(--text-secondary)]">○ По запросу</span>
              </div>
              <div className="mt-1 flex items-center justify-between border-t border-[var(--border-subtle)] pt-1.5">
                <span className="text-[var(--text-secondary)]">MT5 Мосты (Broker Bridge)</span>
                <span
                  className="font-mono text-[10.5px]"
                  style={{ color: bridgeOnline > 0 ? "var(--color-status-live)" : "var(--text-secondary)" }}
                >
                  {bridgeOnline}/{bridgeTotal} подкл.
                </span>
              </div>
            </div>
          </div>,
          document.body,
        )}
    </div>
  );
}

/**
 * Smooth 1000ms read-only clock positioned next to the Profile avatar.
 */
export const HeaderUtcClock = memo(function HeaderUtcClock() {
  const timezone = useTerminalStore((s) => s.timezone);
  const timeRef = useRef<HTMLSpanElement | null>(null);
  const labelRef = useRef<HTMLSpanElement | null>(null);
  const initial = formatTerminalClock(new Date(), timezone);

  useEffect(() => {
    const update = () => {
      if (typeof document !== "undefined" && document.hidden) return;
      const { time, label } = formatTerminalClock(new Date(), timezone);
      if (timeRef.current) timeRef.current.textContent = time;
      if (labelRef.current) labelRef.current.textContent = label;
    };
    update();
    const id = window.setInterval(update, 1000);
    const onVis = () => {
      if (!document.hidden) update();
    };
    document.addEventListener("visibilitychange", onVis);
    return () => {
      window.clearInterval(id);
      document.removeEventListener("visibilitychange", onVis);
    };
  }, [timezone]);

  return (
    <div
      className="hidden h-[var(--control-sm)] items-center gap-1.5 rounded-[var(--radius-control)] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2 text-[11px] font-medium text-[var(--text-primary)] financial-number select-none sm:inline-flex"
      title={`Часовой пояс: ${timezone}`}
    >
      <Clock className="size-3 text-[var(--text-secondary)]" />
      <span ref={timeRef}>{initial.time}</span>
      <span ref={labelRef} className="text-[10px] text-[var(--text-secondary)]">{initial.label}</span>
    </div>
  );
});
