import { useEffect } from "react";

import { CalendarClock, Pause, Play, Scissors, StepForward, TrendingDown, TrendingUp, X } from "lucide-react";

import { formatSignedUsd, formatUsd } from "@/lib/format-currency";

import type { PaperTradeOverlay } from "./ChartCell";

export type ReplaySpeed = 0.5 | 1 | 3 | 5 | 10;

interface BarReplayBarProps {
  symbol: string;
  playing: boolean;
  pickingStart: boolean;
  speed: ReplaySpeed;
  barIndex: number;
  rangeStartIdx: number;
  rangeEndIdx: number;
  totalBars: number;
  currentPrice: number;
  currentTs: number | null;
  fromUtcIso: string;
  toUtcIso: string;
  // Paper execution state
  balanceUsd: number;
  realizedPnlUsd: number;
  openTrade: PaperTradeOverlay | null;
  unrealizedPnlUsd: number;
  onChangeFromUtc: (iso: string) => void;
  onChangeToUtc: (iso: string) => void;
  onSeekProgress: (pct: number) => void;
  onTogglePickStart: () => void;
  onTogglePlay: () => void;
  onStepForward: () => void;
  onChangeSpeed: (s: ReplaySpeed) => void;
  onPaperBuy: () => void;
  onPaperSell: () => void;
  onPaperClose: () => void;
  onExit: () => void;
}

const SPEEDS: ReplaySpeed[] = [0.5, 1, 3, 5, 10];

export function BarReplayBar({
  symbol,
  playing,
  pickingStart,
  speed,
  barIndex,
  rangeStartIdx,
  rangeEndIdx,
  totalBars,
  currentPrice,
  currentTs,
  fromUtcIso,
  toUtcIso,
  balanceUsd,
  realizedPnlUsd,
  openTrade,
  unrealizedPnlUsd,
  onChangeFromUtc,
  onChangeToUtc,
  onSeekProgress,
  onTogglePickStart,
  onTogglePlay,
  onStepForward,
  onChangeSpeed,
  onPaperBuy,
  onPaperSell,
  onPaperClose,
  onExit,
}: BarReplayBarProps) {
  // Replay hotkeys: Space (Play/Pause), ArrowRight (+1 bar)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)) {
        return;
      }
      if (e.code === "Space") {
        e.preventDefault();
        onTogglePlay();
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        onStepForward();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onTogglePlay, onStepForward]);

  const totalEquity = balanceUsd + unrealizedPnlUsd;
  const totalPnl = realizedPnlUsd + unrealizedPnlUsd;
  const span = Math.max(1, rangeEndIdx - rangeStartIdx);
  const progressPct = Math.max(0, Math.min(100, ((barIndex - 1 - rangeStartIdx) / span) * 100));

  return (
    <div className="fixed bottom-3 left-1/2 z-[9000] flex w-[min(1120px,96vw)] -translate-x-1/2 flex-col gap-2 rounded-[4px] border border-[var(--border-active)] bg-[var(--bg-surface)] px-3 py-2 text-[11px] text-[var(--text-primary)]">
      {/* Row 1: Explicit From -> To UTC range + Progress bar */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] pb-1.5">
        <div className="flex flex-wrap items-center gap-2">
          <span className="rounded-[2px] border border-[var(--color-warning)]/50 bg-[var(--color-warning)]/15 px-1.5 py-0.5 font-mono text-[10px] font-bold text-[var(--color-warning)]">
            BAR REPLAY
          </span>
          <span className="font-mono font-semibold text-[var(--text-primary)]">{symbol}</span>

          <div className="flex flex-wrap items-center gap-1.5 font-mono text-[10px]">
            <CalendarClock className="size-3.5 text-[var(--text-secondary)]" />
            <label className="flex items-center gap-1 text-[var(--text-secondary)]">
              <span>От UTC:</span>
              <input
                type="datetime-local"
                value={fromUtcIso}
                onChange={(e) => onChangeFromUtc(e.target.value)}
                className="h-6 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 font-mono text-[10px] text-[var(--text-primary)] tabular-nums focus:border-[var(--color-primary)] focus:outline-none"
              />
            </label>
            <span className="text-[var(--text-secondary)]">→</span>
            <label className="flex items-center gap-1 text-[var(--text-secondary)]">
              <span>До UTC:</span>
              <input
                type="datetime-local"
                value={toUtcIso}
                onChange={(e) => onChangeToUtc(e.target.value)}
                className="h-6 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 font-mono text-[10px] text-[var(--text-primary)] tabular-nums focus:border-[var(--color-primary)] focus:outline-none"
              />
            </label>
          </div>
        </div>

        <div className="flex items-center gap-2 font-mono text-[10.5px] tabular-nums">
          <span className="text-[var(--text-secondary)]">Текущий бар:</span>
          <strong className="text-[var(--text-primary)]">
            {currentTs ? `${new Date(currentTs).toISOString().slice(0, 16).replace("T", " ")} UTC` : "—"}
          </strong>
          <span className="text-[var(--text-secondary)]">
            ({barIndex}/{totalBars})
          </span>
        </div>
      </div>

      {/* Progress Bar across selected range */}
      <div className="flex items-center gap-2">
        <div
          role="slider"
          tabIndex={0}
          aria-label="Прогресс воспроизведения Bar Replay"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(progressPct)}
          onClick={(e) => {
            const rect = e.currentTarget.getBoundingClientRect();
            const pct = ((e.clientX - rect.left) / Math.max(1, rect.width)) * 100;
            onSeekProgress(Math.max(0, Math.min(100, pct)));
          }}
          className="relative h-2 flex-1 cursor-pointer overflow-hidden rounded-[2px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)]"
        >
          <div
            className="h-full bg-[var(--color-primary)] transition-[width] duration-[var(--motion-micro)]"
            style={{ width: `${progressPct}%` }}
          />
        </div>
        <span className="w-10 text-right font-mono text-[10px] tabular-nums text-[var(--text-secondary)]">
          {progressPct.toFixed(0)}%
        </span>
      </div>

      {/* Row 2: Transport + Speed + Paper Buy/Sell/Close in $ + Exit */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        {/* Transport Controls */}
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={onTogglePickStart}
            title="Выбрать точку старта кликом по свече (вертикальная линия)"
            className={`flex h-[var(--control-sm)] items-center gap-1 rounded-[4px] border px-2 font-medium transition-colors ${
              pickingStart
                ? "border-[var(--color-warning)] bg-[var(--color-warning)]/15 text-[var(--color-warning)]"
                : "border-[var(--border-subtle)] bg-[var(--bg-toolbar)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
            }`}
          >
            <Scissors className="size-3" />
            <span>Клик по свече</span>
          </button>

          <button
            type="button"
            onClick={onTogglePlay}
            title="Play / Pause (Space)"
            className="flex h-[var(--control-sm)] items-center gap-1 rounded-[4px] bg-[var(--color-primary)] px-2.5 font-semibold text-white hover:opacity-90"
          >
            {playing ? <Pause className="size-3.5" /> : <Play className="size-3.5" />}
            <span>{playing ? "Пауза" : "Пуск"}</span>
          </button>

          <button
            type="button"
            onClick={onStepForward}
            title="Шаг вперёд +1 свеча (→)"
            className="flex h-[var(--control-sm)] items-center gap-1 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2 font-mono text-[10.5px] font-semibold text-[var(--text-primary)] hover:border-[var(--border-active)]"
          >
            <StepForward className="size-3" />
            Шаг +1
          </button>

          <div className="flex rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-0.5">
            {SPEEDS.map((s) => (
              <button
                key={s}
                type="button"
                onClick={() => onChangeSpeed(s)}
                className={`rounded-[2px] px-1.5 py-0.5 font-mono text-[10px] font-semibold ${
                  speed === s
                    ? "bg-[var(--color-primary)] text-white"
                    : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                }`}
              >
                {s}x
              </button>
            ))}
          </div>
        </div>

        {/* Paper Execution + Balance in $ */}
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={onPaperBuy}
            disabled={Boolean(openTrade) || currentPrice <= 0}
            className="flex h-[var(--control-sm)] items-center gap-1 rounded-[4px] bg-[var(--color-profit)] px-2.5 font-mono text-[10.5px] font-bold text-white disabled:opacity-40"
          >
            <TrendingUp className="size-3" />
            BUY
          </button>
          <button
            type="button"
            onClick={onPaperSell}
            disabled={Boolean(openTrade) || currentPrice <= 0}
            className="flex h-[var(--control-sm)] items-center gap-1 rounded-[4px] bg-[var(--color-loss)] px-2.5 font-mono text-[10.5px] font-bold text-white disabled:opacity-40"
          >
            <TrendingDown className="size-3" />
            SELL
          </button>
          {openTrade && (
            <button
              type="button"
              onClick={onPaperClose}
              className="h-[var(--control-sm)] rounded-[4px] border border-[var(--color-warning)] bg-[var(--color-warning)]/15 px-2 font-mono text-[10.5px] font-semibold text-[var(--color-warning)] tabular-nums"
            >
              CLOSE ({formatSignedUsd(unrealizedPnlUsd)})
            </button>
          )}

          <div className="ml-1 flex items-center gap-2.5 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2 py-1 font-mono text-[10.5px] tabular-nums">
            <span className="text-[var(--text-secondary)]">
              Баланс: <strong className="text-[var(--text-primary)]">{formatUsd(totalEquity)}</strong>
            </span>
            <span style={{ color: totalPnl >= 0 ? "var(--color-profit)" : "var(--color-loss)" }}>
              PnL: <strong>{formatSignedUsd(totalPnl)}</strong>
            </span>
          </div>

          <button
            type="button"
            onClick={onExit}
            title="Выход из Bar Replay (возврат к /ws/market)"
            className="flex h-[var(--control-sm)] items-center gap-1 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2 text-[10.5px] font-medium text-[var(--text-secondary)] hover:border-[var(--color-loss)] hover:text-[var(--color-loss)]"
          >
            <X className="size-3" />
            Выход
          </button>
        </div>
      </div>
    </div>
  );
}
