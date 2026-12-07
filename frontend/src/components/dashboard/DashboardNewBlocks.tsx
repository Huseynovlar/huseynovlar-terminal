import { useEffect, useState } from "react";

import { useNavigate } from "@tanstack/react-router";
import { Activity, Clock, ShieldAlert, Wallet } from "lucide-react";

import { AnimatedNumber } from "@/components/core";
import { apiRequest } from "@/framework/api-client";
import { useTerminalStore } from "@/framework/terminal-store";
import { formatSignedUsd, formatUsd } from "@/lib/format-currency";

export interface HighImpactEventItem {
  id: string;
  title: string;
  currency: string;
  impact: string;
  event_time: string;
  source?: string;
}

function formatLiveCountdown(isoTime: string, nowMs: number): string {
  const target = Date.parse(isoTime);
  if (Number.isNaN(target)) return "—";
  const diffSec = Math.max(0, Math.floor((target - nowMs) / 1000));
  const h = Math.floor(diffSec / 3600);
  const m = Math.floor((diffSec % 3600) / 60);
  const s = diffSec % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

/** Block 1: High-Impact Macro Countdown Timer */
export function HighImpactTimerWidget({ events, nowMs }: { events: HighImpactEventItem[]; nowMs: number }) {
  const navigate = useNavigate();
  const seen = new Set<string>();
  const upcoming = events
    .filter((e) => Date.parse(e.event_time) >= nowMs - 60_000)
    .filter((e) => {
      const key = `${(e.currency || "USD").toUpperCase()}|${e.title.trim().toLowerCase().replace(/\s+/g, " ")}|${(e.event_time || "").slice(0, 13)}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .slice(0, 3);

  return (
    <div className="flex h-full flex-col rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-3">
      <div className="mb-2 flex items-center justify-between">
        <span className="flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-[0.06em] text-[var(--text-muted)]">
          <Clock className="size-3.5 text-[var(--accent-amber)]" />
          Ближайшие High-Impact
        </span>
        <button
          type="button"
          onClick={() => void navigate({ to: "/calendars" as never })}
          className="text-[10px] font-medium text-[var(--accent-blue)] hover:underline"
        >
          Календарь →
        </button>
      </div>

      {upcoming.length === 0 ? (
        <div className="flex flex-1 items-center justify-center text-[11px] text-[var(--text-muted)]">
          Сегодня High-Impact релизов больше нет
        </div>
      ) : (
        <div className="space-y-1.5">
          {upcoming.map((ev) => {
            const evTs = Date.parse(ev.event_time);
            const evTime = Number.isNaN(evTs)
              ? ""
              : new Date(evTs).toLocaleTimeString("ru-RU", {
                  hour: "2-digit",
                  minute: "2-digit",
                  timeZone: "UTC",
                }) + " UTC";
            return (
              <button
                key={ev.id}
                type="button"
                onClick={() => void navigate({ to: "/calendars" as never })}
                className="flex w-full items-center justify-between gap-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2 py-1.5 text-left text-[11px] transition-colors hover:border-[var(--border-strong)]"
              >
                <div className="min-w-0">
                  <div className="flex min-w-0 items-center gap-1.5">
                    <span className="shrink-0 rounded-[2px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-1 py-0.5 font-mono text-[9.5px] font-semibold text-[var(--text-primary)]">
                      {ev.currency || "USD"}
                    </span>
                    <span className="truncate font-medium text-[var(--text-primary)]">
                      {ev.title.replace(
                        new RegExp(`^${(ev.currency || "USD").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s+`, "i"),
                        "",
                      )}
                    </span>
                  </div>
                  <div className="mt-0.5 font-mono text-[9.5px] text-[var(--text-muted)] tabular-nums">
                    {evTime}
                    {ev.source ? ` · ${ev.source}` : ""}
                  </div>
                </div>
                <span className="shrink-0 font-mono text-[11px] font-semibold text-[var(--accent-amber)] tabular-nums">
                  {formatLiveCountdown(ev.event_time, nowMs)}
                </span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

/** Block 2: Total Net Worth + Daily DD Guard */
export function TotalNetWorthGuardWidget({
  mt5EquityUsd,
  todayPnlUsd,
  privacyMode,
  dailyDdLimitPct = 3.0,
}: {
  mt5EquityUsd: number;
  todayPnlUsd: number;
  privacyMode: boolean;
  dailyDdLimitPct?: number;
}) {
  const envMode = useTerminalStore((s) => s.envMode);
  const [onchainUsd, setOnchainUsd] = useState(0);
  const [externalUsd, setExternalUsd] = useState(0);

  useEffect(() => {
    apiRequest<{ total_usd?: number; summary?: { total_usd?: number } }>("/institutional/wallets")
      .then((res) => {
        const val = res?.summary?.total_usd ?? res?.total_usd;
        if (typeof val === "number" && Number.isFinite(val)) {
          setOnchainUsd(val);
        }
      })
      .catch(() => undefined);
    apiRequest<Array<{ total_value_usd?: number; market_value_usd?: number }>>(
      `/portfolio/external?env=${encodeURIComponent(envMode)}`,
    )
      .then((rows) => {
        if (Array.isArray(rows)) {
          const sum = rows.reduce((acc, r) => acc + Number(r.total_value_usd ?? r.market_value_usd ?? 0), 0);
          setExternalUsd(sum);
        }
      })
      .catch(() => undefined);
  }, [envMode]);

  const totalNetWorth = mt5EquityUsd + onchainUsd + externalUsd;
  const dayDdPct = mt5EquityUsd > 0 && todayPnlUsd < 0 ? (Math.abs(todayPnlUsd) / mt5EquityUsd) * 100 : 0;
  const ddRatio = Math.min(100, (dayDdPct / dailyDdLimitPct) * 100);

  return (
    <div className="flex h-full flex-col justify-between rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-3">
      <div>
        <div className="mb-1 flex items-center justify-between">
          <span className="flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-[0.06em] text-[var(--text-muted)]">
            <Wallet className="size-3.5 text-[var(--accent-blue)]" />
            Совокупный капитал
          </span>
          <span className="font-mono text-[10px] text-[var(--text-muted)]">USD</span>
        </div>
        <div className="font-mono text-[18px] font-bold text-[var(--text-primary)] tabular-nums">
          <AnimatedNumber value={totalNetWorth} format={(v) => formatUsd(v, 2, privacyMode)} />
        </div>
        <div className="mt-1.5 flex flex-wrap items-center justify-between gap-1 font-mono text-[10.5px] text-[var(--text-secondary)] tabular-nums">
          <span>MT5: {formatUsd(mt5EquityUsd, 2, privacyMode)}</span>
          {externalUsd > 0 ? <span>Брокеры: {formatUsd(externalUsd, 2, privacyMode)}</span> : null}
          <span>Ончейн: {formatUsd(onchainUsd, 2, privacyMode)}</span>
        </div>
      </div>

      <div className="mt-2.5 space-y-1 border-t border-[var(--border-subtle)] pt-2">
        <div className="flex items-center justify-between font-mono text-[10px] tabular-nums">
          <span className="text-[var(--text-muted)]">Daily DD Guard</span>
          <span style={{ color: dayDdPct >= dailyDdLimitPct * 0.7 ? "var(--bear)" : "var(--text-primary)" }}>
            -{dayDdPct.toFixed(2)}% / -{dailyDdLimitPct.toFixed(1)}%
          </span>
        </div>
        <div className="h-1.5 w-full overflow-hidden rounded-[2px] bg-[var(--bg-elevated)]">
          <div
            className="h-full transition-[width,background-color] duration-[280ms] ease-[var(--ease-pro)]"
            style={{
              width: `${ddRatio}%`,
              backgroundColor:
                ddRatio >= 75 ? "var(--bear)" : ddRatio >= 40 ? "var(--accent-amber)" : "var(--bull)",
            }}
          />
        </div>
        <div className="flex items-center justify-between font-mono text-[10px] tabular-nums">
          <span className="text-[var(--text-muted)]">PnL сегодня (00:00 UTC)</span>
          <span style={{ color: todayPnlUsd >= 0 ? "var(--bull)" : "var(--bear)" }}>
            <AnimatedNumber value={todayPnlUsd} format={(v) => formatSignedUsd(v, 2, privacyMode)} />
          </span>
        </div>
      </div>
    </div>
  );
}

interface HotSignalRow {
  id: string;
  label: string;
  tag: string;
  metric: string;
  positive: boolean;
  href: string;
}

/** Block 3: Hot Signals Now (|Z-Score| >= 2.0 + RVOL >= 2.5x) */
export function HotSignalsWidget({
  quotes,
}: {
  quotes: Record<string, { price: number; changePct: number }>;
}) {
  const navigate = useNavigate();
  const [arbSignals, setArbSignals] = useState<HotSignalRow[]>([]);

  useEffect(() => {
    apiRequest<{
      pairs?: Array<{
        pair?: string;
        pair_id?: string;
        asset_a?: string;
        asset_b?: string;
        sym_a?: string;
        sym_b?: string;
        z_score?: number;
      }>;
    }>("/stat-arb/screener")
      .then((res) => {
        const rows = (res?.pairs ?? [])
          .filter((p) => Math.abs(Number(p.z_score ?? 0)) >= 2.0)
          .slice(0, 3)
          .map((p, idx) => {
            const z = Number(p.z_score ?? 0);
            const a = p.asset_a || p.sym_a || "";
            const b = p.asset_b || p.sym_b || "";
            const resolvedLabel =
              (p.pair && p.pair.trim()) ||
              (a && b ? `${a} / ${b}` : "") ||
              (p.pair_id ? p.pair_id.replace(":", " / ") : `Пара #${idx + 1}`);
            return {
              id: `arb-${p.pair_id || resolvedLabel}-${idx}`,
              label: resolvedLabel,
              tag: "Z-Score",
              metric: `${z >= 0 ? "+" : ""}${z.toFixed(2)}σ`,
              positive: z < 0,
              href: "/stat-arb",
            };
          });
        setArbSignals(rows);
      })
      .catch(() => undefined);
  }, []);

  const moverSignals: HotSignalRow[] = Object.entries(quotes)
    .filter(([, q]) => q.price > 0 && Math.abs(q.changePct) >= 1.5)
    .sort((a, b) => Math.abs(b[1].changePct) - Math.abs(a[1].changePct))
    .slice(0, 4 - arbSignals.length)
    .map(([sym, q]) => ({
      id: `mv-${sym}`,
      label: sym,
      tag: "Импульс",
      metric: `${q.changePct >= 0 ? "+" : ""}${q.changePct.toFixed(2)}%`,
      positive: q.changePct >= 0,
      href: `/markets/${encodeURIComponent(sym)}`,
    }));

  const combined = [...arbSignals, ...moverSignals].slice(0, 4);

  return (
    <div className="flex h-full flex-col rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-3">
      <div className="mb-2 flex items-center justify-between">
        <span className="flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-[0.06em] text-[var(--text-muted)]">
          <Activity className="size-3.5 text-[var(--bull)]" />
          Горячие сигналы сейчас
        </span>
        <button
          type="button"
          onClick={() => void navigate({ to: "/stat-arb" as never })}
          className="text-[10px] font-medium text-[var(--accent-blue)] hover:underline"
        >
          Сканер →
        </button>
      </div>

      {combined.length === 0 ? (
        <div className="flex flex-1 items-center justify-center text-[11px] text-[var(--text-muted)]">
          Нет экстремальных сигналов (|Z| ≥ 2.0)
        </div>
      ) : (
        <div className="space-y-1.5">
          {combined.map((sig) => (
            <button
              key={sig.id}
              type="button"
              onClick={() => void navigate({ to: sig.href as never })}
              className="flex w-full items-center justify-between gap-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2 py-1.5 text-left text-[11px] transition-colors hover:border-[var(--border-strong)]"
            >
              <div className="flex items-center gap-1.5">
                <span className="rounded-[2px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-1 py-0.5 text-[9.5px] font-semibold text-[var(--text-muted)]">
                  {sig.tag}
                </span>
                <span className="font-mono font-semibold text-[var(--text-primary)]">{sig.label}</span>
              </div>
              <span
                className="font-mono text-[11px] font-semibold tabular-nums"
                style={{ color: sig.positive ? "var(--bull)" : "var(--bear)" }}
              >
                {sig.metric}
              </span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/** Block 4: Open Risk Guard */
export function OpenRiskGuardWidget({
  openPositionsCount,
  floatingPnlUsd,
  totalEquityUsd,
  privacyMode,
}: {
  openPositionsCount: number;
  floatingPnlUsd: number;
  totalEquityUsd: number;
  privacyMode: boolean;
}) {
  const riskPct = totalEquityUsd > 0 ? Math.min(100, (Math.abs(Math.min(0, floatingPnlUsd)) / totalEquityUsd) * 100) : 0;
  const estRiskSlUsd = Math.abs(Math.min(0, floatingPnlUsd));

  return (
    <div className="flex h-full flex-col justify-between rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-3">
      <div className="flex items-center justify-between">
        <span className="flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-[0.06em] text-[var(--text-muted)]">
          <ShieldAlert className="size-3.5 text-[var(--bear)]" />
          Контроль открытого риска
        </span>
        <span className="rounded-[2px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-1.5 py-0.5 font-mono text-[10px] font-semibold text-[var(--text-primary)] tabular-nums">
          Позиций: {openPositionsCount}
        </span>
      </div>

      <div className="mt-2 divide-y divide-[var(--border-subtle)] rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] font-mono text-[11px] tabular-nums">
        <div className="flex items-center justify-between px-2.5 py-1.5">
          <span className="font-sans text-[var(--text-muted)]">Плавающий PnL</span>
          <span style={{ color: floatingPnlUsd >= 0 ? "var(--bull)" : "var(--bear)" }}>
            <AnimatedNumber value={floatingPnlUsd} format={(v) => formatSignedUsd(v, 2, privacyMode)} />
          </span>
        </div>
        <div className="flex items-center justify-between px-2.5 py-1.5">
          <span className="font-sans text-[var(--text-muted)]">Текущий риск</span>
          <span className="text-[var(--text-primary)]">
            <AnimatedNumber value={estRiskSlUsd} format={(v) => formatUsd(v, 2, privacyMode)} /> ({riskPct.toFixed(2)}%)
          </span>
        </div>
        <div className="flex items-center justify-between px-2.5 py-1.5">
          <span className="font-sans text-[var(--text-muted)]">Статус риска</span>
          <span
            style={{
              color:
                riskPct >= 2.5 ? "var(--bear)" : riskPct >= 1.0 ? "var(--accent-amber)" : "var(--bull)",
            }}
          >
            {riskPct >= 2.5 ? "Высокий" : riskPct >= 1.0 ? "Умеренный" : "Норма"}
          </span>
        </div>
      </div>
    </div>
  );
}
