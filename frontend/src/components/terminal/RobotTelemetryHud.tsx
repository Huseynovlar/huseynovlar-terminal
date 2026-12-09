import { memo, useEffect, useState } from "react";

import {
  extractTelemetryNum,
  formatCleanTimeframe,
  formatCleanVersion,
  freshnessLabel,
  isStaleEaAge,
  telemetryAge,
  telemetryFields,
} from "./robot-telemetry";

export interface PortfolioRobotRow {
  id: string;
  account_id: string;
  account_name?: string;
  account_login?: string;
  account_currency?: string;
  name: string;
  program_name?: string;
  version?: string;
  timeframe?: string;
  magic_number: number;
  symbol: string;
  live_status?: string;
  live_state_json?: Record<string, unknown>;
  seq?: number;
  updated_at_utc?: string;
  last_execution_ms?: number;
  last_heartbeat_at?: string | null;
  is_active: boolean;
}

export const RobotHud = memo(function RobotHud({ r, now }: { r: PortfolioRobotRow; now?: number }) {
  const [localNow, setLocalNow] = useState(() => now ?? Date.now());
  useEffect(() => {
    if (now !== undefined) return;
    const id = window.setInterval(() => setLocalNow(Date.now()), 5000);
    return () => window.clearInterval(id);
  }, [now]);
  const effNow = now ?? localNow;
  const raw = (r.live_state_json || {}) as Record<string, unknown>;
  const tel = telemetryFields(raw);
  const num = (key: string) => extractTelemetryNum(raw, key);
  const str = (key: string, fallback = "—") =>
    tel[key] == null || String(tel[key]).trim() === "" ? fallback : String(tel[key]);
  const money = (raw.money_display ?? {}) as Record<string, string | null>;
  const zones = (raw.zones ?? {}) as Record<string, number | null>;
  const age = telemetryAge(raw, effNow);
  const stale = isStaleEaAge(age);
  const state = str("state", str("regime", r.live_status ?? "—"));
  const stRu = state.includes("OFF_SESSION")
    ? `Вне сессии (${state})`
    : state.includes("PAUSED")
      ? `Остановлен (${state})`
      : state;

  const eaTitle = str("ea_name", r.program_name || r.name || `EA #${r.magic_number}`);
  const cleanVer = formatCleanVersion(tel.version ?? r.version);
  const cleanSym = String(raw.broker_symbol ?? r.symbol ?? "").trim();
  const cleanTf = formatCleanTimeframe(tel.timeframe ?? r.timeframe);
  const symTfPart = [cleanSym, cleanTf].filter(Boolean).join(" ");
  const headerParts = [
    [eaTitle, cleanVer].filter(Boolean).join(" "),
    symTfPart,
    `Magic #${r.magic_number}`,
    r.account_login ? `#${r.account_login}` : "",
  ].filter(Boolean);

  const waitText = str("next_entry_condition", str("wait_reason", str("day_reason")));
  const macroTrend = str("macro_trend", str("signal_bias"));
  const streakText = `${str("streak", num("consec_wins") != null && num("consec_wins")! > 0 ? "HOT" : "")} W${num("consec_wins") ?? "—"} L${num("consec_loss") ?? "—"} · ${num("open_positions") ?? "—"} pos · ${num("day_trades") ?? "—"} (${num("day_wins") ?? "—"}W)`.trim();

  const trendColor = (val: string) =>
    val.includes("BULL") ? "var(--color-profit)" : val.includes("BEAR") ? "var(--color-loss)" : "var(--text-primary)";

  return (
    <div
      key={r.id}
      className="w-full min-w-0 divide-y divide-[var(--border-subtle)] overflow-x-hidden bg-[var(--bg-surface)] font-mono text-[11px] tabular-nums"
    >
      {/* Status strip */}
      <div className="flex flex-col gap-1 px-3 py-2.5">
        <div className="truncate font-sans text-[11.5px] font-semibold text-[var(--text-primary)]" title={headerParts.join(" · ")}>
          {headerParts.join(" · ")}
        </div>
        <div className="flex items-center justify-between gap-2">
          <span
            className="truncate text-[10.5px] font-semibold"
            style={{ color: stale || state !== "ACTIVE" ? "var(--color-warning)" : "var(--color-profit)" }}
          >
            {stRu}
          </span>
          <span className="shrink-0 rounded-[2px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-1.5 py-0.5 text-[10px] text-[var(--text-secondary)]">
            {freshnessLabel(age)}
          </span>
        </div>
      </div>

      {/* Section 1: Режим и ожидание */}
      <section className="space-y-1.5 px-3 py-2.5">
        <h3 className="font-sans text-[10px] font-semibold uppercase tracking-wide text-[var(--text-secondary)]">
          Режим и ожидание
        </h3>
        <div className="flex items-baseline justify-between gap-2 min-w-0">
          <span className="font-sans text-[var(--text-secondary)]">Макротренд</span>
          <span className="font-semibold" style={{ color: trendColor(macroTrend) }}>
            {macroTrend}
          </span>
        </div>
        <div className="flex items-baseline justify-between gap-2 min-w-0">
          <span className="font-sans text-[var(--text-secondary)]">Алготорговля</span>
          <span className="text-[var(--text-primary)]">
            {tel.algo_enabled == null ? "—" : tel.algo_enabled ? "Включена" : "Выключена"}
          </span>
        </div>
        <div className="flex items-baseline justify-between gap-2 min-w-0">
          <span className="font-sans text-[var(--text-secondary)]">Рынок</span>
          <span className="text-[var(--text-primary)]">
            {tel.market_open == null ? "—" : tel.market_open ? "Открыт" : "Закрыт"}
          </span>
        </div>
        <div className="pt-0.5">
          <div className="font-sans text-[10px] text-[var(--text-secondary)]">Ожидание</div>
          <div className="mt-0.5 break-words text-[11px] leading-snug text-[var(--text-primary)]">{waitText}</div>
        </div>
      </section>

      {/* Section 2: Сигнал и индикаторы */}
      <section className="space-y-1.5 px-3 py-2.5">
        <h3 className="font-sans text-[10px] font-semibold uppercase tracking-wide text-[var(--text-secondary)]">
          Сигнал и индикаторы
        </h3>
        <div className="flex items-baseline justify-between gap-2 min-w-0">
          <span className="font-sans text-[var(--text-secondary)]">RSI / H1 ER</span>
          <span className="text-[var(--text-primary)]">
            {num("rsi_m5")?.toFixed(1) ?? "—"} / {num("er_h1")?.toFixed(2) ?? "—"}
          </span>
        </div>
        <div className="flex items-baseline justify-between gap-2 min-w-0">
          <span className="font-sans text-[var(--text-secondary)]">Спред / Last Lot</span>
          <span className="text-[var(--text-primary)]">
            {num("spread") == null ? "—" : `$${num("spread")!.toFixed(2)}`} / {num("last_lot") ?? num("next_lot") ?? "—"}L
          </span>
        </div>
        <div className="flex items-baseline justify-between gap-2 min-w-0">
          <span className="font-sans text-[var(--text-secondary)]">ATR / ATR%</span>
          <span className="text-[var(--text-primary)]">
            {num("atr_val") ?? "—"} / {num("atr_pct") ?? "—"}%
          </span>
        </div>
        <div className="flex items-baseline justify-between gap-2 min-w-0">
          <span className="font-sans text-[var(--text-secondary)]">VWAP Z</span>
          <span className="text-[var(--text-primary)]">{str("vwap_z")}</span>
        </div>

        {/* 3-column mini-grid for SELL | MEAN | BUY */}
        <div className="grid grid-cols-3 gap-1.5 pt-1">
          <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-1.5 py-1">
            <div className="font-sans text-[9.5px] uppercase text-[var(--color-loss)]">SELL</div>
            <div className="mt-0.5 truncate text-[10.5px] font-semibold text-[var(--text-primary)]">
              {zones.sell?.toFixed(2) ?? "—"}
            </div>
          </div>
          <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-1.5 py-1">
            <div className="font-sans text-[9.5px] uppercase text-[var(--text-secondary)]">MEAN</div>
            <div className="mt-0.5 truncate text-[10.5px] font-semibold text-[var(--text-primary)]">
              {zones.mean?.toFixed(2) ?? "—"}
            </div>
          </div>
          <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-1.5 py-1">
            <div className="font-sans text-[9.5px] uppercase text-[var(--color-profit)]">BUY</div>
            <div className="mt-0.5 truncate text-[10.5px] font-semibold text-[var(--text-primary)]">
              {zones.buy?.toFixed(2) ?? "—"}
            </div>
          </div>
        </div>

        {/* 2-column mini-grid for BUY TRIG | SELL TRIG */}
        <div className="grid grid-cols-2 gap-1.5">
          <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-2 py-1">
            <div className="font-sans text-[9.5px] uppercase text-[var(--text-secondary)]">BUY TRIG</div>
            <div className="mt-0.5 truncate text-[10.5px] font-semibold text-[var(--color-profit)]">
              {zones.buy_trig?.toFixed(2) ?? "—"}
            </div>
          </div>
          <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-2 py-1">
            <div className="font-sans text-[9.5px] uppercase text-[var(--text-secondary)]">SELL TRIG</div>
            <div className="mt-0.5 truncate text-[10.5px] font-semibold text-[var(--color-loss)]">
              {zones.sell_trig?.toFixed(2) ?? "—"}
            </div>
          </div>
        </div>
      </section>

      {/* Section 3: Риск и баланс */}
      <section className="space-y-1.5 px-3 py-2.5">
        <h3 className="font-sans text-[10px] font-semibold uppercase tracking-wide text-[var(--text-secondary)]">
          Риск и баланс
        </h3>
        <div className="flex items-baseline justify-between gap-2 min-w-0">
          <span className="font-sans text-[var(--text-secondary)]">Риск / Модель</span>
          <span className="truncate text-[var(--text-primary)]">
            {num("risk_pct")?.toFixed(1) ?? "—"}% · {str("risk_mode")}
          </span>
        </div>
        <div className="grid grid-cols-2 gap-1.5">
          <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-2 py-1">
            <div className="font-sans text-[9.5px] uppercase text-[var(--text-secondary)]">Balance</div>
            <div className="mt-0.5 truncate text-[10.5px] font-semibold text-[var(--text-primary)]">
              {money.balance ?? "—"}
            </div>
          </div>
          <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-2 py-1">
            <div className="font-sans text-[9.5px] uppercase text-[var(--text-secondary)]">Work</div>
            <div className="mt-0.5 truncate text-[10.5px] font-semibold text-[var(--text-primary)]">
              {money.work_balance ?? "—"}
            </div>
          </div>
        </div>
        <div className="flex items-baseline justify-between gap-2 min-w-0">
          <span className="font-sans text-[var(--text-secondary)]">Profit Bank</span>
          <span className="truncate text-[var(--text-primary)]">
            {money.bank_balance ?? "—"} ({tel.bank_active == null ? "—" : tel.bank_active ? "ACTIVE" : "WAIT"})
          </span>
        </div>
        <div className="flex items-baseline justify-between gap-2 min-w-0">
          <span className="font-sans text-[var(--text-secondary)]">Day PnL / DD%</span>
          <span className="truncate text-[var(--text-primary)]">
            {money.day_pnl ?? "—"} / {num("dd_pct") ?? "—"}%
          </span>
        </div>
        <div className="pt-0.5">
          <div className="font-sans text-[10px] text-[var(--text-secondary)]">Серия / Открыто / Сделки</div>
          <div className="mt-0.5 break-words text-[10.5px] text-[var(--text-primary)]">{streakText}</div>
        </div>
      </section>
    </div>
  );
});
