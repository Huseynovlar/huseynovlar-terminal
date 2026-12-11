import { useCallback, useEffect, useRef, useState } from "react";

import { DropSelect, KpiGridSkeleton, SplitViewInspector, TableSkeleton } from "@/components/core";
import { apiRequest } from "@/framework/api-client";
import { historyChanged, useLiveEvents } from "@/framework/use-live-socket";
import { formatAccountLabel } from "@/lib/account-label";

interface ExecutionMetrics {
  deals_count: number;
  avg_slippage_pts: number;
  slippage_entry_pts: number;
  slippage_exit_pts: number;
  slippage_sl_pts: number;
  slippage_tp_pts: number;
  slippage_usd: number;
  positive_slippage_count: number;
  negative_slippage_count: number;
  avg_entry_spread_pts: number;
  avg_entry_spread_usd: number;
  exec_latency_median_ms: number;
  exec_latency_p95_ms: number;
  bridge_ping_median_ms: number;
  bridge_ping_p95_ms: number;
  requote_reject_pct: number;
}

interface ExecutionQualityResponse {
  days: number;
  summary: ExecutionMetrics;
  by_broker: Array<ExecutionMetrics & { broker_id: string; broker_name: string; broker_color: string; accounts_count: number }>;
  by_account: Array<ExecutionMetrics & { account_id: string; account_login: string; account_name: string; broker_name: string }>;
  by_symbol: Array<ExecutionMetrics & { symbol: string }>;
  by_robot: Array<ExecutionMetrics & { robot: string }>;
  by_session: Array<ExecutionMetrics & { session: string }>;
}

interface BrokerItem {
  id: string;
  name: string;
}

interface ExecutionQualityPanelProps {
  brokerId?: string;
  accountId?: string;
}

type SliceTab = "broker" | "account" | "symbol" | "robot" | "session";

function fmtUsd(v: number): string {
  const sign = v > 0 ? "+" : v < 0 ? "-" : "";
  return `${sign}$${Math.abs(v).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export function ExecutionQualityPanel({ brokerId, accountId }: ExecutionQualityPanelProps) {
  const [days, setDays] = useState("30");
  const [selectedBroker, setSelectedBroker] = useState(brokerId ?? "");
  const [session, setSession] = useState("");
  const [slice, setSlice] = useState<SliceTab>("broker");
  const [brokers, setBrokers] = useState<BrokerItem[]>([]);
  const [data, setData] = useState<ExecutionQualityResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const refresh = useRef<{ timer?: number; request?: AbortController }>({});
  const [selectedRow, setSelectedRow] = useState<{ label: string; sub?: string; color?: string; m: ExecutionMetrics } | null>(null);

  useEffect(() => {
    if (brokerId !== undefined) setSelectedBroker(brokerId);
  }, [brokerId]);

  useEffect(() => {
    void apiRequest<BrokerItem[]>("/brokers")
      .then((res) => setBrokers(Array.isArray(res) ? res : []))
      .catch(() => {});
  }, []);

  const load = useCallback(async (silent = false) => {
    refresh.current.request?.abort();
    const request = new AbortController();
    refresh.current.request = request;
    if (!silent) setLoading(true);
    try {
      const qs = new URLSearchParams({ days });
      if (selectedBroker) qs.set("broker", selectedBroker);
      if (accountId) qs.set("account_id", accountId);
      if (session) qs.set("session", session);
      const res = await apiRequest<ExecutionQualityResponse>(
        `/analytics/execution-quality?${qs.toString()}`, { signal: request.signal },
      );
      if (!request.signal.aborted) setData(res);
    } catch {
      if (!request.signal.aborted && !silent) setData(null);
    } finally {
      if (!request.signal.aborted) setLoading(false);
      if (refresh.current.request === request) refresh.current.request = undefined;
    }
  }, [days, selectedBroker, accountId, session]);

  useEffect(() => {
    const pending = refresh.current;
    void load();
    return () => {
      window.clearTimeout(pending.timer);
      pending.timer = undefined;
      pending.request?.abort();
    };
  }, [load]);

  useLiveEvents(["trade_event", "ledger.updated", "welcome", "entity.changed"], (event) => {
    if (event.type === "entity.changed" && !historyChanged(event, accountId)) return;
    const changedAccount = event.data?.account_id;
    if (accountId && accountId !== "ALL" && typeof changedAccount === "string" && changedAccount !== accountId) return;
    if (refresh.current.timer !== undefined) return;
    refresh.current.timer = window.setTimeout(() => {
      refresh.current.timer = undefined;
      void load(true);
    }, 450);
  });

  const s = data?.summary;

  const sliceTabs: Array<{ id: SliceTab; label: string }> = [
    { id: "broker", label: "Брокеры (бок-о-бок)" },
    { id: "account", label: "По счетам" },
    { id: "symbol", label: "По символам" },
    { id: "robot", label: "По роботам (Magic)" },
    { id: "session", label: "Торговые сессии" },
  ];

  const rows: Array<{ label: string; sub?: string; color?: string; m: ExecutionMetrics }> = !data
    ? []
    : slice === "broker"
      ? data.by_broker.map((b) => ({ label: b.broker_name, sub: `${b.accounts_count} сч.`, color: b.broker_color, m: b }))
      : slice === "account"
        ? data.by_account.map((a) => ({
            label: formatAccountLabel({
              name: a.account_name,
              mt5_login: a.account_login,
              broker_name: a.broker_name || "MT5",
            }),
            sub: a.account_login ? `#${a.account_login}` : undefined,
            m: a,
          }))
        : slice === "symbol"
          ? data.by_symbol.map((x) => ({ label: x.symbol, m: x }))
          : slice === "robot"
            ? data.by_robot.map((x) => ({ label: x.robot, m: x }))
            : data.by_session.map((x) => ({ label: x.session, m: x }));

  return (
    <div className="flex flex-col gap-2">
      {/* Filter Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2">
        <div className="flex flex-wrap items-center gap-1.5">
          {sliceTabs.map((t) => (
            <button
              key={t.id}
              type="button"
              onClick={() => setSlice(t.id)}
              className={`h-[var(--control-sm)] rounded-[4px] px-2.5 text-[11px] font-medium transition-colors duration-[var(--motion-micro)] ease-[var(--ease-standard)] ${
                slice === t.id
                  ? "bg-[var(--color-primary)] text-white"
                  : "border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              }`}
            >
              {t.label}
            </button>
          ))}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <div className="w-[155px]">
            <DropSelect
              className="h-[var(--control-sm)] text-xs"
              value={selectedBroker}
              onValueChange={setSelectedBroker}
              placeholder="Все брокеры"
              options={[
                { value: "", label: "Все брокеры" },
                ...brokers.map((b) => ({ value: b.id, label: b.name })),
              ]}
            />
          </div>
          <div className="w-[140px]">
            <DropSelect
              className="h-[var(--control-sm)] text-xs"
              value={session}
              onValueChange={setSession}
              placeholder="Все сессии"
              options={[
                { value: "", label: "Все сессии" },
                { value: "Азия", label: "Азия" },
                { value: "Лондон", label: "Лондон" },
                { value: "Нью-Йорк", label: "Нью-Йорк" },
                { value: "Ролловер", label: "Ролловер" },
              ]}
            />
          </div>
          <div className="w-[105px]">
            <DropSelect
              className="h-[var(--control-sm)] text-xs"
              value={days}
              onValueChange={setDays}
              options={[
                { value: "7", label: "7 дней" },
                { value: "30", label: "30 дней" },
                { value: "90", label: "90 дней" },
                { value: "365", label: "1 год" },
              ]}
            />
          </div>
        </div>
      </div>

      {/* KPI Strip */}
      {loading && !s ? (
        <KpiGridSkeleton count={5} />
      ) : s ? (
        <div className="grid grid-cols-2 gap-1 md:grid-cols-5">
          <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5">
            <div className="text-[10px] font-medium uppercase tracking-wider text-[var(--text-secondary)]">
              Проскальзывание (Slippage)
            </div>
            <div className="mt-1 flex items-baseline justify-between font-mono tabular-nums">
              <span className={`text-sm font-semibold ${s.slippage_usd < 0 ? "text-[var(--color-loss)]" : "text-[var(--color-profit)]"}`}>
                {fmtUsd(s.slippage_usd)}
              </span>
              <span className="text-[11px] text-[var(--text-secondary)]">{s.avg_slippage_pts.toFixed(2)} пт</span>
            </div>
            <div className="mt-0.5 font-mono text-[10px] text-[var(--text-secondary)] tabular-nums">
              +{s.positive_slippage_count} / -{s.negative_slippage_count} · Вх {s.slippage_entry_pts} / Вых {s.slippage_exit_pts}
            </div>
          </div>

          <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5">
            <div className="text-[10px] font-medium uppercase tracking-wider text-[var(--text-secondary)]">
              Спред при входе
            </div>
            <div className="mt-1 flex items-baseline justify-between font-mono tabular-nums">
              <span className="text-sm font-semibold text-[var(--text-primary)]">{s.avg_entry_spread_pts.toFixed(1)} пт</span>
              <span className="text-[11px] text-[var(--text-secondary)]">${s.avg_entry_spread_usd.toFixed(2)}</span>
            </div>
            <div className="mt-0.5 font-mono text-[10px] text-[var(--text-secondary)] tabular-nums">
              SL {s.slippage_sl_pts} пт · TP {s.slippage_tp_pts} пт
            </div>
          </div>

          <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5">
            <div className="text-[10px] font-medium uppercase tracking-wider text-[var(--text-secondary)]">
              Задержка исполнения
            </div>
            <div className="mt-1 flex items-baseline justify-between font-mono tabular-nums">
              <span className="text-sm font-semibold text-[var(--text-primary)]">{s.exec_latency_median_ms} ms</span>
              <span className="text-[11px] text-[var(--color-warning)]">p95: {s.exec_latency_p95_ms} ms</span>
            </div>
            <div className="mt-0.5 text-[10px] text-[var(--text-secondary)]">Медиана / 95-й перцентиль</div>
          </div>

          <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5">
            <div className="text-[10px] font-medium uppercase tracking-wider text-[var(--text-secondary)]">
              Пинг моста MT5
            </div>
            <div className="mt-1 flex items-baseline justify-between font-mono tabular-nums">
              <span className="text-sm font-semibold text-[var(--text-primary)]">{s.bridge_ping_median_ms} ms</span>
              <span className="text-[11px] text-[var(--text-secondary)]">p95: {s.bridge_ping_p95_ms} ms</span>
            </div>
            <div className="mt-0.5 text-[10px] text-[var(--text-secondary)]">Телеметрия WSS-шлюза</div>
          </div>

          <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5">
            <div className="text-[10px] font-medium uppercase tracking-wider text-[var(--text-secondary)]">
              Реквоты / Отклонения
            </div>
            <div className="mt-1 flex items-baseline justify-between font-mono tabular-nums">
              <span className={`text-sm font-semibold ${s.requote_reject_pct > 2 ? "text-[var(--color-loss)]" : "text-[var(--color-profit)]"}`}>
                {s.requote_reject_pct.toFixed(2)}%
              </span>
              <span className="text-[11px] text-[var(--text-secondary)]">{s.deals_count} сд.</span>
            </div>
            <div className="mt-0.5 text-[10px] text-[var(--text-secondary)]">За последние {days} дн.</div>
          </div>
        </div>
      ) : null}

      {/* Breakdown Table + Closable Drill-Down SplitViewInspector */}
      <div className="flex flex-col gap-3 lg:flex-row">
        <div className="min-w-0 flex-1 overflow-x-auto rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
          {loading && !data ? (
            <div className="p-2">
              <TableSkeleton rows={5} columns={8} borderless showFilterBar={false} />
            </div>
          ) : (
            <table className="w-full border-collapse text-xs">
              <thead className="sticky top-0 bg-[var(--bg-toolbar)] text-[10px] uppercase tracking-wider text-[var(--text-secondary)]">
                <tr className="border-b border-[var(--border-subtle)]">
                  <th className="px-3 py-2 text-left font-semibold">Разрез</th>
                  <th className="px-2.5 py-2 text-right font-semibold">Сделки</th>
                  <th className="px-2.5 py-2 text-right font-semibold">Slippage (пт)</th>
                  <th className="px-2.5 py-2 text-right font-semibold">Slippage ($)</th>
                  <th className="px-2.5 py-2 text-right font-semibold">Спред (пт / $)</th>
                  <th className="px-2.5 py-2 text-right font-semibold">Latency (Med/p95)</th>
                  <th className="px-2.5 py-2 text-right font-semibold">Bridge Ping</th>
                  <th className="px-2.5 py-2 text-right font-semibold">Реквоты %</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border-subtle)] font-mono tabular-nums">
                {rows.length === 0 ? (
                  <tr>
                    <td colSpan={8} className="px-3 py-6 text-center font-sans text-xs text-[var(--text-secondary)]">
                      Нет данных по исполнению за выбранный период
                    </td>
                  </tr>
                ) : (
                  rows.map((r) => (
                    <tr
                      key={r.label}
                      onClick={() => setSelectedRow(r)}
                      className={`cursor-pointer transition-colors hover:bg-[var(--bg-toolbar)] ${
                        selectedRow?.label === r.label ? "bg-[var(--bg-toolbar)]/80" : ""
                      }`}
                    >
                      <td className="px-3 py-2 text-left font-sans font-medium text-[var(--text-primary)]">
                        <div className="flex items-center gap-2">
                          {r.color ? (
                            <span className="inline-block size-2 shrink-0 rounded-[2px]" style={{ backgroundColor: r.color }} />
                          ) : null}
                          <span>{r.label}</span>
                          {r.sub ? <span className="text-[11px] text-[var(--text-secondary)]">{r.sub}</span> : null}
                        </div>
                      </td>
                      <td className="px-2.5 py-2 text-right text-[var(--text-secondary)]">{r.m.deals_count}</td>
                      <td className={`px-2.5 py-2 text-right ${r.m.avg_slippage_pts < 0 ? "text-[var(--color-loss)]" : "text-[var(--color-profit)]"}`}>
                        {r.m.avg_slippage_pts.toFixed(2)}
                      </td>
                      <td className={`px-2.5 py-2 text-right font-medium ${r.m.slippage_usd < 0 ? "text-[var(--color-loss)]" : "text-[var(--color-profit)]"}`}>
                        {fmtUsd(r.m.slippage_usd)}
                      </td>
                      <td className="px-2.5 py-2 text-right text-[var(--text-primary)]">
                        {r.m.avg_entry_spread_pts.toFixed(1)} / ${r.m.avg_entry_spread_usd.toFixed(2)}
                      </td>
                      <td className="px-2.5 py-2 text-right text-[var(--text-primary)]">
                        {r.m.exec_latency_median_ms} / {r.m.exec_latency_p95_ms} ms
                      </td>
                      <td className="px-2.5 py-2 text-right text-[var(--text-secondary)]">
                        {r.m.bridge_ping_median_ms} / {r.m.bridge_ping_p95_ms} ms
                      </td>
                      <td className={`px-2.5 py-2 text-right ${r.m.requote_reject_pct > 2 ? "text-[var(--color-loss)]" : "text-[var(--text-secondary)]"}`}>
                        {r.m.requote_reject_pct.toFixed(2)}%
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          )}
        </div>

        <SplitViewInspector
          open={Boolean(selectedRow)}
          onClose={() => setSelectedRow(null)}
          title={selectedRow?.label ?? ""}
          subtitle={selectedRow ? `${selectedRow.sub ? `${selectedRow.sub} · ` : ""}Качество исполнения (${days} дн.)` : undefined}
          assetSymbol={slice === "symbol" && selectedRow ? selectedRow.label : undefined}
        >
          {selectedRow ? (
            <div className="space-y-3 text-[12px]">
              <div className="grid grid-cols-2 gap-1.5 font-mono tabular-nums">
                <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2">
                  <div className="font-sans text-[10px] text-[var(--text-secondary)]">Сделок</div>
                  <div className="text-[13px] font-semibold text-[var(--text-primary)]">{selectedRow.m.deals_count}</div>
                </div>
                <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2">
                  <div className="font-sans text-[10px] text-[var(--text-secondary)]">Slippage ($)</div>
                  <div
                    className="text-[13px] font-semibold"
                    style={{ color: selectedRow.m.slippage_usd < 0 ? "var(--color-loss)" : "var(--color-profit)" }}
                  >
                    {fmtUsd(selectedRow.m.slippage_usd)}
                  </div>
                </div>
                <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2">
                  <div className="font-sans text-[10px] text-[var(--text-secondary)]">Entry / Exit (пт)</div>
                  <div className="text-[12px] font-semibold text-[var(--text-primary)]">
                    {selectedRow.m.slippage_entry_pts.toFixed(2)} / {selectedRow.m.slippage_exit_pts.toFixed(2)}
                  </div>
                </div>
                <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2">
                  <div className="font-sans text-[10px] text-[var(--text-secondary)]">SL / TP Slippage (пт)</div>
                  <div className="text-[12px] font-semibold text-[var(--text-primary)]">
                    {selectedRow.m.slippage_sl_pts.toFixed(2)} / {selectedRow.m.slippage_tp_pts.toFixed(2)}
                  </div>
                </div>
                <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2">
                  <div className="font-sans text-[10px] text-[var(--text-secondary)]">Полож. / Отриц. проскальз.</div>
                  <div className="text-[12px] font-semibold text-[var(--text-primary)]">
                    <span className="text-[var(--color-profit)]">+{selectedRow.m.positive_slippage_count}</span>
                    {" / "}
                    <span className="text-[var(--color-loss)]">-{selectedRow.m.negative_slippage_count}</span>
                  </div>
                </div>
                <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2">
                  <div className="font-sans text-[10px] text-[var(--text-secondary)]">Latency Med / p95</div>
                  <div className="text-[12px] font-semibold text-[var(--text-primary)]">
                    {selectedRow.m.exec_latency_median_ms} / {selectedRow.m.exec_latency_p95_ms} ms
                  </div>
                </div>
                <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2">
                  <div className="font-sans text-[10px] text-[var(--text-secondary)]">Bridge Ping Med / p95</div>
                  <div className="text-[12px] font-semibold text-[var(--text-secondary)]">
                    {selectedRow.m.bridge_ping_median_ms} / {selectedRow.m.bridge_ping_p95_ms} ms
                  </div>
                </div>
                <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2">
                  <div className="font-sans text-[10px] text-[var(--text-secondary)]">Реквоты / Отказы</div>
                  <div
                    className="text-[12px] font-semibold"
                    style={{ color: selectedRow.m.requote_reject_pct > 2 ? "var(--color-loss)" : "var(--color-profit)" }}
                  >
                    {selectedRow.m.requote_reject_pct.toFixed(2)}%
                  </div>
                </div>
              </div>
            </div>
          ) : null}
        </SplitViewInspector>
      </div>
    </div>
  );
}
