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

export function RobotHud({ r, now }: { r: PortfolioRobotRow; now: number }) {
  const raw = (r.live_state_json || {}) as Record<string, unknown>;
  const tel = telemetryFields(raw);
  const num = (key: string) => extractTelemetryNum(raw, key);
  const str = (key: string, fallback = "—") =>
    tel[key] == null || String(tel[key]).trim() === "" ? fallback : String(tel[key]);
  const money = (raw.money_display ?? {}) as Record<string, string | null>;
  const zones = (raw.zones ?? {}) as Record<string, number | null>;
  const age = telemetryAge(raw, now);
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

  const metrics = [
    [
      "Режим и ожидание",
      [
        ["Состояние", stRu],
        ["Макротренд", str("macro_trend", str("signal_bias"))],
        ["Ожидание", str("next_entry_condition", str("wait_reason", str("day_reason")))],
        ["Алготорговля", tel.algo_enabled == null ? "—" : tel.algo_enabled ? "Включена" : "Выключена"],
        ["Рынок", tel.market_open == null ? "—" : tel.market_open ? "Открыт" : "Закрыт"],
      ],
    ],
    [
      "Сигнал и индикаторы",
      [
        ["RSI / H1 ER", `${num("rsi_m5")?.toFixed(1) ?? "—"} / ${num("er_h1")?.toFixed(2) ?? "—"}`],
        [
          "Спред / Last Lot",
          `${num("spread") == null ? "—" : `$${num("spread")!.toFixed(2)}`} / ${num("last_lot") ?? num("next_lot") ?? "—"}L`,
        ],
        ["ATR / ATR%", `${num("atr_val") ?? "—"} / ${num("atr_pct") ?? "—"}%`],
        ["VWAP Z", str("vwap_z")],
        ["SELL / MEAN / BUY", [zones.sell, zones.mean, zones.buy].map((v) => v?.toFixed(2) ?? "—").join(" / ")],
        ["BUY TRIG / SELL TRIG", [zones.buy_trig, zones.sell_trig].map((v) => v?.toFixed(2) ?? "—").join(" / ")],
      ],
    ],
    [
      "Риск и баланс",
      [
        ["Риск / Модель", `${num("risk_pct")?.toFixed(1) ?? "—"}% · ${str("risk_mode")}`],
        ["Balance / Work", `${money.balance ?? "—"} / ${money.work_balance ?? "—"}`],
        [
          "Profit Bank",
          `${money.bank_balance ?? "—"} (${tel.bank_active == null ? "—" : tel.bank_active ? "ACTIVE" : "WAIT"})`,
        ],
        ["Day PnL / DD%", `${money.day_pnl ?? "—"} / ${num("dd_pct") ?? "—"}%`],
        [
          "Серия / Открыто / Сделки",
          `${str("streak", num("consec_wins") != null && num("consec_wins")! > 0 ? "HOT" : "")} W${num("consec_wins") ?? "—"} L${num("consec_loss") ?? "—"} · ${num("open_positions") ?? "—"} pos · ${num("day_trades") ?? "—"} (${num("day_wins") ?? "—"}W)`,
        ],
      ],
    ],
  ] as const;

  return (
    <div
      key={r.id}
      className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-3 font-mono text-[11px] tabular-nums"
    >
      <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] pb-1.5">
        <span className="font-sans text-xs font-semibold text-[var(--text-primary)]">{headerParts.join(" · ")}</span>
        <span
          className="rounded-[2px] border border-[var(--border-subtle)] px-1.5 py-0.5 text-[10px] font-semibold"
          style={{ color: stale || state !== "ACTIVE" ? "var(--accent-amber)" : "var(--bull)" }}
        >
          {stRu} · {freshnessLabel(age)}
        </span>
      </div>

      <div className="grid grid-cols-1 gap-2">
        {metrics.map(([heading, rows]) => (
          <section
            key={heading}
            className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-2"
          >
            <h3 className="mb-1 font-sans text-[11px] font-medium text-[var(--text-muted)]">{heading}</h3>
            <dl className="flex flex-col gap-1">
              {rows.map(([label, value]) => (
                <div key={label} className="grid grid-cols-2 gap-2">
                  <dt className="text-[var(--text-muted)]">{label}</dt>
                  <dd
                    className="whitespace-normal break-words text-right"
                    style={{
                      color: String(value).includes("BULL")
                        ? "var(--bull)"
                        : String(value).includes("BEAR")
                          ? "var(--bear)"
                          : "var(--text-primary)",
                    }}
                  >
                    {value}
                  </dd>
                </div>
              ))}
            </dl>
          </section>
        ))}
      </div>

      <details className="mt-2 rounded-[3px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2 py-1">
        <summary className="cursor-pointer select-none font-sans text-[10.5px] text-[var(--text-muted)] hover:text-[var(--text-primary)]">
          Показать сырой JSON
        </summary>
        <pre className="mt-1.5 max-h-[240px] overflow-auto whitespace-pre-wrap text-[10px] text-[var(--text-secondary)]">
          {JSON.stringify(raw, null, 2)}
        </pre>
      </details>
    </div>
  );
}
