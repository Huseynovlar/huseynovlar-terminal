import { useCallback, useEffect, useState } from "react";

import { AlertTriangle, PlusCircle, ShieldAlert } from "lucide-react";

import { SegmentedTabs, TerminalSkeleton } from "@/components/core";
import { apiRequest } from "@/framework/api-client";

interface StressScenario {
  mode: "parallel" | "adverse";
  label: string;
  shock_pct: number;
  spread_mult: number;
  pnl_delta_acct: number;
  pnl_delta_usd: number;
  equity_acct: number;
  equity_usd: number;
  margin_level_pct: number | null;
  distance_to_stop_out_pct: number | null;
  buffer_acct: number;
  buffer_usd: number;
  stop_out_breached: boolean;
}

interface StressPosition {
  symbol: string;
  side: string;
  volume: number;
  open_price: number;
  current_price: number;
  contract_size: number;
  base_spread: number;
  margin_acct: number;
  margin_usd: number;
  floating_pnl_acct: number;
  floating_pnl_usd: number;
  is_simulated: boolean;
}

interface StopOutStressResponse {
  account_id: string;
  account_name: string;
  currency: string;
  currency_divisor: number;
  is_cent_account: boolean;
  leverage: number;
  stop_out_level_pct: number;
  balance_acct: number;
  balance_usd: number;
  equity_acct: number;
  equity_usd: number;
  used_margin_acct: number;
  used_margin_usd: number;
  margin_level_pct: number | null;
  distance_to_stop_out_pct: number | null;
  critical_adverse_shock_pct: number | null;
  positions: StressPosition[];
  scenarios: StressScenario[];
  adverse_scenarios: StressScenario[];
  available_accounts: Array<{
    id: string;
    name: string;
    currency: string;
    currency_divisor: number;
    leverage: number;
    is_demo: boolean;
    last_equity: number;
  }>;
}

function fmtUsd(v: number): string {
  const sign = v < 0 ? "-" : "";
  return `${sign}$${Math.abs(v).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export function StopOutStressPanel({ initialAccountId }: { initialAccountId?: string }) {
  const [accountId, setAccountId] = useState<string>(initialAccountId ?? "");
  const [stopOutPct, setStopOutPct] = useState<"0" | "20" | "50">("0");
  const [spreadFilter, setSpreadFilter] = useState<"1" | "2" | "3">("2");
  const [simSymbol, setSimSymbol] = useState("XAUUSD");
  const [simSide, setSimSide] = useState<"BUY" | "SELL">("BUY");
  const [simLots, setSimLots] = useState("0");
  const [data, setData] = useState<StopOutStressResponse | null>(null);
  const [loading, setLoading] = useState(true);

  const runStress = useCallback(async () => {
    setLoading(true);
    try {
      const lotsNum = Math.max(0, Number(simLots) || 0);
      const res = await apiRequest<StopOutStressResponse>("/quant-lab/stop-out-stress", {
        method: "POST",
        body: JSON.stringify({
          account_id: accountId || undefined,
          stop_out_level_pct: Number(stopOutPct),
          planned_order:
            lotsNum > 0
              ? {
                  symbol: simSymbol.trim().toUpperCase() || "XAUUSD",
                  side: simSide,
                  lots: lotsNum,
                }
              : null,
        }),
      });
      setData(res);
      if (!accountId && res.account_id) {
        setAccountId(res.account_id);
      }
    } catch {
      setData(null);
    } finally {
      setLoading(false);
    }
  }, [accountId, stopOutPct, simSymbol, simSide, simLots]);

  useEffect(() => {
    void runStress();
  }, [runStress]);

  if (loading && !data) {
    return (
      <div className="space-y-2">
        <TerminalSkeleton className="h-16 w-full" />
        <TerminalSkeleton className="h-64 w-full" />
      </div>
    );
  }

  if (!data) {
    return (
      <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-6 text-center text-[12px] text-[var(--text-secondary)]">
        Нет доступных торговых счетов MT5 для стресс-теста Stop Out.
      </div>
    );
  }

  const spMultNum = Number(spreadFilter);
  const parallelRows = data.scenarios.filter((s) => s.spread_mult === spMultNum);
  const adverseRows = data.adverse_scenarios.filter((s) => s.spread_mult === spMultNum);

  return (
    <div className="space-y-2">
      {/* Header & Account / Stop Out Selector */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2">
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex items-center gap-1.5 text-[12px] font-semibold text-[var(--text-primary)]">
            <ShieldAlert className="size-3.5 text-[var(--color-warning)]" />
            Граница Stop Out всего счёта
          </div>
          <span className="rounded-[2px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-1.5 py-0.5 font-mono text-[10.5px] text-[var(--text-secondary)]">
            {data.currency} {data.is_cent_account ? "(100:1 USC)" : "(1:1 USD)"} · 1:{data.leverage}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {data.available_accounts.length > 0 ? (
            <div className="flex flex-wrap items-center gap-1">
              {data.available_accounts.slice(0, 6).map((acc) => (
                <button
                  key={acc.id}
                  type="button"
                  onClick={() => setAccountId(acc.id)}
                  className={`inline-flex h-8 items-center rounded-[4px] border px-3 font-mono text-[12px] font-medium transition-colors ${
                    acc.id === data.account_id
                      ? "border-[var(--color-primary)] bg-[var(--color-primary)] text-white"
                      : "border-[var(--border-subtle)] bg-[var(--bg-toolbar)] text-[var(--text-secondary)] hover:border-[var(--border-active)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  {acc.name} ({acc.currency})
                </button>
              ))}
            </div>
          ) : null}

          <SegmentedTabs
            value={stopOutPct}
            onChange={(v) => setStopOutPct(v)}
            items={[
              { id: "0", label: "SO 0%" },
              { id: "20", label: "SO 20%" },
              { id: "50", label: "SO 50%" },
            ]}
            aria-label="Порог Stop Out брокера"
          />
        </div>
      </div>

      {/* KPI Strip */}
      <div className="grid grid-cols-2 gap-px overflow-hidden rounded-[4px] border border-[var(--border-subtle)] bg-[var(--border-subtle)] sm:grid-cols-4">
        <div className="bg-[var(--bg-surface)] px-3 py-2">
          <div className="text-[10px] font-medium uppercase tracking-wider text-[var(--text-secondary)]">
            Эквити счёта
          </div>
          <div className="mt-0.5 font-mono text-[16px] font-semibold text-[var(--text-primary)] tabular-nums">
            {fmtUsd(data.equity_usd)}
          </div>
          {data.is_cent_account ? (
            <div className="font-mono text-[10.5px] text-[var(--text-secondary)] tabular-nums">
              ¢{data.equity_acct.toLocaleString("en-US", { maximumFractionDigits: 0 })} USC
            </div>
          ) : null}
        </div>
        <div className="bg-[var(--bg-surface)] px-3 py-2">
          <div className="text-[10px] font-medium uppercase tracking-wider text-[var(--text-secondary)]">
            Использовано маржи
          </div>
          <div className="mt-0.5 font-mono text-[16px] font-semibold text-[var(--text-primary)] tabular-nums">
            {fmtUsd(data.used_margin_usd)}
          </div>
          <div className="font-mono text-[10.5px] text-[var(--text-secondary)] tabular-nums">
            Позиций в книге: {data.positions.length}
          </div>
        </div>
        <div className="bg-[var(--bg-surface)] px-3 py-2">
          <div className="text-[10px] font-medium uppercase tracking-wider text-[var(--text-secondary)]">
            Текущий Margin Level
          </div>
          <div
            className="mt-0.5 font-mono text-[16px] font-semibold tabular-nums"
            style={{
              color:
                data.margin_level_pct === null
                  ? "var(--text-primary)"
                  : data.margin_level_pct <= data.stop_out_level_pct + 50
                    ? "var(--color-loss)"
                    : "var(--color-profit)",
            }}
          >
            {data.margin_level_pct !== null ? `${data.margin_level_pct.toFixed(1)}%` : "∞ (нет позиций)"}
          </div>
          <div className="font-mono text-[10.5px] text-[var(--text-secondary)] tabular-nums">
            Порог Stop Out: {data.stop_out_level_pct}%
          </div>
        </div>
        <div className="bg-[var(--bg-surface)] px-3 py-2">
          <div className="text-[10px] font-medium uppercase tracking-wider text-[var(--text-secondary)]">
            Критический шок против всех
          </div>
          <div
            className="mt-0.5 font-mono text-[16px] font-semibold tabular-nums"
            style={{
              color:
                data.critical_adverse_shock_pct !== null && data.critical_adverse_shock_pct < 3
                  ? "var(--color-loss)"
                  : "var(--color-warning)",
            }}
          >
            {data.critical_adverse_shock_pct !== null ? `-${data.critical_adverse_shock_pct.toFixed(2)}%` : "—"}
          </div>
          <div className="text-[10.5px] text-[var(--text-secondary)]">Движение всех позиций против вас до SO</div>
        </div>
      </div>

      {/* Planned Order Simulator ("Что будет, если добавить ещё X лотов") */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2">
        <div className="flex items-center gap-1.5 text-[12px] font-medium text-[var(--text-primary)]">
          <PlusCircle className="size-3.5 text-[var(--color-primary)]" />
          Симулятор новой заявки (read-only):
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex items-center gap-1">
            {["XAUUSD", "USOIL", "USTEC"].map((s) => (
              <button
                key={s}
                type="button"
                onClick={() => setSimSymbol(s)}
                className={`inline-flex h-8 items-center rounded-[4px] border px-2.5 font-mono text-[12px] font-medium transition-colors ${
                  simSymbol === s
                    ? "border-[var(--color-primary)] bg-[var(--color-primary)] text-white"
                    : "border-[var(--border-subtle)] bg-[var(--bg-toolbar)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                }`}
              >
                {s}
              </button>
            ))}
          </div>
          <SegmentedTabs
            value={simSide}
            onChange={(v) => setSimSide(v)}
            items={[
              { id: "BUY", label: "BUY" },
              { id: "SELL", label: "SELL" },
            ]}
            aria-label="Сторона симуляции"
          />
          <label className="flex items-center gap-1.5 text-[12px] text-[var(--text-secondary)]">
            Лоты:
            <input
              type="number"
              min="0"
              step="0.01"
              value={simLots}
              onChange={(e) => setSimLots(e.target.value)}
              className="h-8 w-20 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 font-mono text-[12px] text-[var(--text-primary)] tabular-nums outline-none focus:border-[var(--color-primary)]"
            />
          </label>
          <SegmentedTabs
            value={spreadFilter}
            onChange={(v) => setSpreadFilter(v)}
            items={[
              { id: "1", label: "1× спред" },
              { id: "2", label: "2× спред" },
              { id: "3", label: "3× спред" },
            ]}
            aria-label="Расширение спреда"
          />
        </div>
      </div>

      {/* Stress Matrix: Adverse Worst-Case + Parallel Price Shocks */}
      <div className="grid grid-cols-1 gap-2 xl:grid-cols-12">
        <div className="overflow-hidden rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] xl:col-span-7">
          <div className="border-b border-[var(--border-subtle)] px-3 py-2 text-[11px] font-semibold uppercase tracking-wider text-[var(--text-secondary)]">
            Матрица совместного шока (Цена ±1..5% · Спред {spreadFilter}×)
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-[12px]">
              <thead>
                <tr className="border-b border-[var(--border-subtle)] bg-[var(--bg-toolbar)] text-[10.5px] font-semibold uppercase tracking-wider text-[var(--text-secondary)]">
                  <th className="px-3 py-1.5 text-left">Сценарий шока</th>
                  <th className="px-3 py-1.5 text-right">Δ PnL ($)</th>
                  <th className="px-3 py-1.5 text-right">Эквити ($)</th>
                  <th className="px-3 py-1.5 text-right">Margin Level</th>
                  <th className="px-3 py-1.5 text-right">Запас до SO</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border-subtle)]">
                {[...adverseRows, ...parallelRows].map((sc) => (
                  <tr
                    key={`${sc.mode}-${sc.shock_pct}-${sc.spread_mult}`}
                    className={sc.stop_out_breached ? "bg-[var(--bg-flash-down)]" : "hover:bg-[var(--bg-toolbar)]/50"}
                  >
                    <td className="px-3 py-1.5 font-mono font-medium text-[var(--text-primary)]">
                      {sc.stop_out_breached ? (
                        <span className="inline-flex items-center gap-1 text-[var(--color-loss)]">
                          <AlertTriangle className="size-3.5 shrink-0" />
                          {sc.label}
                        </span>
                      ) : (
                        sc.label
                      )}
                    </td>
                    <td
                      className="px-3 py-1.5 text-right font-mono tabular-nums"
                      style={{ color: sc.pnl_delta_usd >= 0 ? "var(--color-profit)" : "var(--color-loss)" }}
                    >
                      {sc.pnl_delta_usd >= 0 ? "+" : ""}
                      {fmtUsd(sc.pnl_delta_usd)}
                    </td>
                    <td className="px-3 py-1.5 text-right font-mono font-semibold text-[var(--text-primary)] tabular-nums">
                      {fmtUsd(sc.equity_usd)}
                    </td>
                    <td
                      className="px-3 py-1.5 text-right font-mono font-semibold tabular-nums"
                      style={{
                        color: sc.stop_out_breached
                          ? "var(--color-loss)"
                          : sc.margin_level_pct !== null && sc.margin_level_pct < 150
                            ? "var(--color-warning)"
                            : "var(--color-profit)",
                      }}
                    >
                      {sc.margin_level_pct !== null ? `${sc.margin_level_pct.toFixed(1)}%` : "∞"}
                    </td>
                    <td className="px-3 py-1.5 text-right font-mono tabular-nums">
                      {sc.stop_out_breached ? (
                        <span className="rounded-[2px] border border-[var(--color-loss)]/50 bg-[var(--color-loss)]/15 px-1.5 py-0.5 text-[10.5px] font-semibold text-[var(--color-loss)]">
                          STOP OUT
                        </span>
                      ) : (
                        <span className="text-[var(--text-secondary)]">{fmtUsd(sc.buffer_usd)}</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>

        {/* Open Positions Book included in stress test */}
        <div className="overflow-hidden rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] xl:col-span-5">
          <div className="border-b border-[var(--border-subtle)] px-3 py-2 text-[11px] font-semibold uppercase tracking-wider text-[var(--text-secondary)]">
            Книга позиций в расчёте ({data.positions.length})
          </div>
          {data.positions.length === 0 ? (
            <div className="p-6 text-center text-[12px] text-[var(--text-secondary)]">
              Нет открытых позиций на счёте. Введите лоты выше в симуляторе, чтобы оценить запас маржи до Stop Out.
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-[12px]">
                <thead>
                  <tr className="border-b border-[var(--border-subtle)] bg-[var(--bg-toolbar)] text-[10.5px] font-semibold uppercase tracking-wider text-[var(--text-secondary)]">
                    <th className="px-2.5 py-1.5 text-left">Символ</th>
                    <th className="px-2.5 py-1.5 text-left">Сторона</th>
                    <th className="px-2.5 py-1.5 text-right">Лоты</th>
                    <th className="px-2.5 py-1.5 text-right">Маржа ($)</th>
                    <th className="px-2.5 py-1.5 text-right">PnL ($)</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border-subtle)]">
                  {data.positions.map((pos, idx) => (
                    <tr key={`${pos.symbol}-${idx}`}>
                      <td className="px-2.5 py-1.5 font-mono font-semibold text-[var(--text-primary)]">
                        {pos.symbol}
                        {pos.is_simulated ? (
                          <span className="ml-1 rounded-[2px] border border-[var(--color-primary)]/40 bg-[var(--color-primary)]/10 px-1 py-px text-[9.5px] text-[var(--color-primary)]">
                            SIM
                          </span>
                        ) : null}
                      </td>
                      <td
                        className="px-2.5 py-1.5 font-mono font-semibold"
                        style={{ color: pos.side === "BUY" ? "var(--color-profit)" : "var(--color-loss)" }}
                      >
                        {pos.side}
                      </td>
                      <td className="px-2.5 py-1.5 text-right font-mono tabular-nums">
                        {pos.volume.toFixed(2)}
                      </td>
                      <td className="px-2.5 py-1.5 text-right font-mono tabular-nums text-[var(--text-secondary)]">
                        {fmtUsd(pos.margin_usd)}
                      </td>
                      <td
                        className="px-2.5 py-1.5 text-right font-mono font-semibold tabular-nums"
                        style={{ color: pos.floating_pnl_usd >= 0 ? "var(--color-profit)" : "var(--color-loss)" }}
                      >
                        {fmtUsd(pos.floating_pnl_usd)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
