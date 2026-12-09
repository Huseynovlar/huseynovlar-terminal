import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { createFileRoute, Link } from "@tanstack/react-router";
import { Plus, Search, Trash2 } from "lucide-react";

import {
  ConfirmDialog,
  DataTable,
  type DataTableColumn,
  type DataTableSortState,
  DropSelect,
  EnvModeSwitcher,
  SplitViewInspector,
} from "@/components/core";
import { OnchainWalletsPanel } from "@/components/institutional/OnchainWalletsPanel";
import { StablecoinLiquidityPanel } from "@/components/research/StablecoinLiquidityPanel";
import {
  type CashflowPoint,
  TreasuryCashflowChart,
} from "@/components/treasury/TreasuryCashflowChart";
import { notify } from "@/components/ui/toast";
import { apiRequest } from "@/framework/api-client";
import { TerminalPageShell } from "@/framework/templates/TerminalPageShell";
import { type EnvMode, useTerminalStore } from "@/framework/terminal-store";
import { useLiveEvents } from "@/framework/use-live-socket";
import { formatTerminalDateTime } from "@/framework/use-utc-clock";
import { formatSignedUsd, formatUsd } from "@/lib/format-currency";

export const Route = createFileRoute("/(main)/dashboard/treasury/")({
  component: TreasuryListPage,
});

export interface TreasuryOp {
  id: string;
  account_id: string;
  account_name: string;
  broker_name?: string;
  account_login: string;
  currency: string;
  op_kind: string;
  effective_kind?: string;
  amount: number;
  amount_usd: number;
  comment: string;
  is_manual: boolean;
  notes: string;
  timestamp: string;
}

interface TreasuryReport {
  summary: {
    working_capital_usd: number;
    net_invested_usd: number;
    total_deposited_usd: number;
    deposits_count: number;
    total_withdrawn_usd: number;
    withdrawals_count: number;
    total_internal_transfers_usd: number;
    internal_transfers_count: number;
    total_vault_usd: number;
    total_rebates_usd: number;
    realized_trading_profit_usd: number;
  };
  cashflow_series: CashflowPoint[];
  operations: TreasuryOp[];
}

const KIND_BADGE: Record<string, { label: string; color: string }> = {
  DEPOSIT: { label: "Пополнение", color: "var(--color-profit)" },
  WITHDRAWAL: { label: "Вывод", color: "var(--color-loss)" },
  INTERNAL_TRANSFER: { label: "Внутренний перевод", color: "var(--color-warning)" },
  EXNESS_VAULT: { label: "Внутреннее хранилище", color: "var(--color-primary)" },
  REBATE: { label: "Рибейт", color: "var(--color-warning)" },
};

const RECLASSIFY_OPTIONS = [
  { value: "DEPOSIT", label: "Пополнение" },
  { value: "WITHDRAWAL", label: "Вывод" },
  { value: "INTERNAL_TRANSFER", label: "Внутренний перевод" },
  { value: "EXNESS_VAULT", label: "Хранилище" },
  { value: "REBATE", label: "Рибейт" },
];

function readParam(key: string, fallback = ""): string {
  if (typeof window === "undefined") return fallback;
  return new URLSearchParams(window.location.search).get(key) ?? fallback;
}

function setUrlParam(key: string, val: string) {
  if (typeof window === "undefined") return;
  const u = new URL(window.location.href);
  if (val) u.searchParams.set(key, val);
  else u.searchParams.delete(key);
  window.history.replaceState(null, "", u.toString());
}

function TreasuryListPage() {
  const privacyMode = useTerminalStore((s) => s.privacyMode);
  const storeEnv = useTerminalStore((s) => s.envMode);

  const [activeTab, setActiveTab] = useState<"mt5" | "wallets" | "stablecoin_liquidity">(() => {
    const t = readParam("tab");
    if (t === "wallets") return "wallets";
    if (t === "stablecoin_liquidity") return "stablecoin_liquidity";
    return "mt5";
  });
  const [env, setEnv] = useState<EnvMode>(() => {
    const raw = readParam("env");
    if (raw === "live" || raw === "demo" || raw === "all") return raw;
    return storeEnv;
  });
  const [onchainUsd, setOnchainUsd] = useState<number>(0);
  const [report, setReport] = useState<TreasuryReport | null>(null);
  const [brokers, setBrokers] = useState<Array<{ id: string; name: string }>>([]);
  const [brokerFilter, setBrokerFilter] = useState(() => readParam("broker"));
  const [accounts, setAccounts] = useState<Array<{ id: string; name: string; broker_name?: string; display_label?: string }>>([]);
  const [accountFilter, setAccountFilter] = useState(() => readParam("account"));
  const [kindFilter, setKindFilter] = useState<
    "ALL" | "DEPOSIT" | "WITHDRAWAL" | "INTERNAL_TRANSFER" | "REBATE"
  >("ALL");
  const [search, setSearch] = useState("");
  const [sortState, setSortState] = useState<DataTableSortState>(() => ({
    field: readParam("sort", "timestamp"),
    dir: readParam("dir", "desc") === "asc" ? "asc" : "desc",
  }));
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<TreasuryOp | null>(null);
  const [selectedOp, setSelectedOp] = useState<TreasuryOp | null>(null);

  useEffect(() => {
    setEnv(storeEnv);
  }, [storeEnv]);

  useEffect(() => {
    apiRequest<Array<{ id: string; name: string }>>("/brokers")
      .then((rows) => setBrokers(Array.isArray(rows) ? rows : []))
      .catch(() => {});
    apiRequest<{ summary?: { total_usd?: number } }>("/institutional/wallets")
      .then((res) => setOnchainUsd(Number(res?.summary?.total_usd ?? 0)))
      .catch(() => {});
  }, []);

  useEffect(() => {
    apiRequest<Array<{ id: string; name: string; display_label?: string }>>(`/accounts?env=${encodeURIComponent(env)}`)
      .then((rows) => setAccounts(Array.isArray(rows) ? rows : []))
      .catch(() => {});
  }, [env]);

  const reportReqIdRef = useRef(0);
  const loadReport = useCallback(
    async (silent = false) => {
      const reqId = ++reportReqIdRef.current;
      if (!silent) setLoading(true);
      try {
        const params = new URLSearchParams({
          env,
          sort: sortState.field,
          dir: sortState.dir,
        });
        if (brokerFilter) params.set("broker", brokerFilter);
        if (accountFilter) params.set("account_id", accountFilter);
        const res = await apiRequest<TreasuryReport>(`/analytics/treasury?${params.toString()}`);
        if (reqId !== reportReqIdRef.current) return;
        setReport(res);
      } catch (err) {
        if (reqId !== reportReqIdRef.current) return;
        if (!silent) notify.error("Ошибка загрузки казны", err instanceof Error ? err.message : String(err));
      } finally {
        if (reqId === reportReqIdRef.current && !silent) setLoading(false);
      }
    },
    [env, brokerFilter, accountFilter, sortState.field, sortState.dir],
  );

  useEffect(() => {
    void loadReport(false);
  }, [loadReport]);

  // Zero REST polling — silent updates on /ws/account
  const liveRefreshTimerRef = useRef<number | null>(null);
  useEffect(() => {
    return () => {
      if (liveRefreshTimerRef.current !== null) {
        window.clearTimeout(liveRefreshTimerRef.current);
      }
    };
  }, []);
  useLiveEvents(
    ["treasury_update", "trade_event"],
    useCallback(() => {
      if (liveRefreshTimerRef.current !== null) return;
      liveRefreshTimerRef.current = window.setTimeout(() => {
        liveRefreshTimerRef.current = null;
        void loadReport(true);
      }, 450);
    }, [loadReport]),
  );

  const filteredOps = useMemo(() => {
    const ops = report?.operations ?? [];
    const ql = search.trim().toLowerCase();
    return ops.filter((o) => {
      const kind = o.effective_kind || o.op_kind;
      if (kindFilter !== "ALL" && kind !== kindFilter) return false;
      if (
        ql &&
        !o.account_name.toLowerCase().includes(ql) &&
        !o.comment.toLowerCase().includes(ql) &&
        !o.notes.toLowerCase().includes(ql) &&
        !kind.toLowerCase().includes(ql)
      ) {
        return false;
      }
      return true;
    });
  }, [report?.operations, kindFilter, search]);

  const handleReclassify = useCallback(
    async (op: TreasuryOp, nextKind: string) => {
      setBusyId(op.id);
      try {
        const updated = await apiRequest<{ id?: string; op_kind?: string }>(
          `/treasury/operations/${encodeURIComponent(op.id)}`,
          {
            method: "PATCH",
            body: JSON.stringify({ op_kind: nextKind }),
          },
        );
        const effKind = updated?.op_kind || nextKind;
        const newId = updated?.id || op.id;
        setReport((prev) =>
          prev
            ? {
                ...prev,
                operations: prev.operations.map((row) =>
                  row.id === op.id
                    ? { ...row, id: newId, op_kind: effKind, effective_kind: effKind }
                    : row,
                ),
              }
            : prev,
        );
        const label = KIND_BADGE[effKind]?.label ?? effKind;
        notify.success("Категория обновлена", `${op.account_name} → ${label}`);
        await loadReport(true);
      } catch (err) {
        notify.error("Ошибка переклассификации", err instanceof Error ? err.message : String(err));
      } finally {
        setBusyId(null);
      }
    },
    [loadReport],
  );

  async function handleDelete() {
    if (!deleteTarget) return;
    setBusyId(deleteTarget.id);
    try {
      await apiRequest(`/treasury/operations/${encodeURIComponent(deleteTarget.id)}`, {
        method: "DELETE",
      });
      notify.success("Операция удалена");
      setDeleteTarget(null);
      await loadReport(true);
    } catch (err) {
      notify.error("Ошибка удаления", err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  }

  const mask = useCallback((v: string) => (privacyMode ? "$••••" : v), [privacyMode]);

  const opColumns = useMemo<DataTableColumn<TreasuryOp>[]>(
    () => [
      {
        id: "id",
        header: "ID",
        label: "ID",
        defaultWidth: 88,
        sortable: true,
        sortField: "id",
        render: (op) => (
          <span className="font-mono text-[11px] text-[var(--text-secondary)] tabular-nums">
            {String(op.id).slice(0, 8)}
          </span>
        ),
        exportValue: (op) => op.id,
      },
      {
        id: "timestamp",
        header: "Дата (UTC)",
        label: "Дата (UTC)",
        sortable: true,
        sortField: "timestamp",
        render: (op) => (
          <span className="font-mono text-[var(--text-secondary)] tabular-nums">
            {formatTerminalDateTime(op.timestamp)}
          </span>
        ),
        exportValue: (op) => op.timestamp,
      },
      {
        id: "effective_kind",
        header: "Тип",
        label: "Тип",
        sortable: true,
        sortField: "effective_kind",
        render: (op) => {
          const eff = op.effective_kind || op.op_kind;
          const badge = KIND_BADGE[eff] ?? { label: eff, color: "var(--text-secondary)" };
          return (
            <span
              className="rounded-[2px] px-1.5 py-0.5 font-sans text-[10px] font-semibold"
              style={{
                backgroundColor: `color-mix(in srgb, ${badge.color} 15%, transparent)`,
                color: badge.color,
              }}
            >
              {badge.label}
            </span>
          );
        },
        exportValue: (op) => KIND_BADGE[op.effective_kind || op.op_kind]?.label ?? op.op_kind,
      },
      {
        id: "account_name",
        header: "Счёт (Брокер)",
        label: "Счёт (Брокер)",
        sortable: true,
        sortField: "account_name",
        render: (op) => {
          const brokerLabel = op.broker_name || accounts.find((a) => a.id === op.account_id)?.broker_name || "";
          const fullLabel = brokerLabel && !op.account_name.includes(`(${brokerLabel})`)
            ? `${op.account_name} (${brokerLabel})`
            : op.account_name;
          return (
            <div className="flex flex-col leading-tight">
              <span className="font-sans font-medium text-[var(--text-primary)]">{fullLabel}</span>
              <span className="font-mono text-[9.5px] text-[var(--text-secondary)]">#{op.account_login}</span>
            </div>
          );
        },
        exportValue: (op) => `${op.account_name} (#${op.account_login})`,
      },
      {
        id: "amount_usd",
        header: "Сумма ($ USD)",
        label: "Сумма ($ USD)",
        numeric: true,
        align: "right",
        sortable: true,
        sortField: "amount_usd",
        render: (op) => {
          const eff = op.effective_kind || op.op_kind;
          const col =
            eff === "INTERNAL_TRANSFER"
              ? "var(--text-secondary)"
              : op.amount_usd >= 0
                ? "var(--color-profit)"
                : "var(--color-loss)";
          return (
            <div className="flex flex-col items-end font-mono tabular-nums leading-tight">
              <span className="font-semibold" style={{ color: col }}>
                {mask(formatSignedUsd(op.amount_usd))}
              </span>
              <span className="text-[9.5px] text-[var(--text-secondary)]">
                {op.amount >= 0 ? "+" : ""}
                {op.amount.toLocaleString("en-US", { maximumFractionDigits: 2 })} {op.currency}
              </span>
            </div>
          );
        },
        exportValue: (op) => op.amount_usd,
      },
      {
        id: "comment",
        header: "Комментарий MT5",
        label: "Комментарий MT5",
        render: (op) => (
          <span className="max-w-[240px] truncate font-mono text-[10.5px] text-[var(--text-secondary)]">
            {op.comment || op.notes || "—"}
          </span>
        ),
        exportValue: (op) => op.comment || op.notes || "",
      },
      {
        id: "reclassify",
        header: "Классификация",
        label: "Классификация",
        align: "right",
        render: (op) => {
          const eff = op.effective_kind || op.op_kind;
          return (
            <div className="inline-flex items-center justify-end gap-1.5" onClick={(e) => e.stopPropagation()}>
              <div className="w-36">
                <DropSelect
                  value={eff}
                  disabled={busyId === op.id}
                  onValueChange={(v) => void handleReclassify(op, v)}
                  options={RECLASSIFY_OPTIONS}
                  className="h-6 text-[10.5px]"
                />
              </div>
              {op.is_manual && (
                <button
                  type="button"
                  onClick={() => setDeleteTarget(op)}
                  title="Удалить ручную операцию"
                  className="rounded-[2px] p-1 text-[var(--text-secondary)] hover:text-[var(--color-loss)]"
                >
                  <Trash2 className="size-3.5" />
                </button>
              )}
            </div>
          );
        },
      },
    ],
    [busyId, handleReclassify, mask],
  );

  const sum = report?.summary;
  const mt5CapitalUsd = sum ? sum.working_capital_usd : 0;
  const totalNetWorthUsd = mt5CapitalUsd + onchainUsd;

  return (
    <TerminalPageShell
      title="Казна и переводы"
      actions={
        <div className="flex flex-wrap items-center gap-2">
          <EnvModeSwitcher value={env} onChange={setEnv} />
          <div className="inline-flex rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-0.5 text-[11px]">
            <button
              type="button"
              onClick={() => {
                setActiveTab("mt5");
                setUrlParam("tab", "");
              }}
              className={`rounded-[2px] px-2.5 py-1 font-semibold ${
                activeTab === "mt5" ? "bg-[var(--color-primary)] text-white" : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              }`}
            >
              Казна и брокерские переводы
            </button>
            <button
              type="button"
              onClick={() => {
                setActiveTab("wallets");
                setUrlParam("tab", "wallets");
              }}
              className={`rounded-[2px] px-2.5 py-1 font-semibold ${
                activeTab === "wallets" ? "bg-[var(--color-primary)] text-white" : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              }`}
            >
              Ончейн-переводы / Кошельки
            </button>
            <button
              type="button"
              onClick={() => {
                setActiveTab("stablecoin_liquidity");
                setUrlParam("tab", "stablecoin_liquidity");
              }}
              className={`rounded-[2px] px-2.5 py-1 font-semibold ${
                activeTab === "stablecoin_liquidity"
                  ? "bg-[var(--color-primary)] text-white"
                  : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              }`}
            >
              Ликвидность стейблкоинов
            </button>
          </div>
          {activeTab === "mt5" ? (
            <Link
              to="/dashboard/treasury/new"
              className="inline-flex h-8 items-center rounded-[4px] bg-[var(--color-primary)] px-3 text-xs font-medium text-white hover:opacity-90"
            >
              <Plus className="mr-1.5 size-3.5" />
              Добавить операцию
            </Link>
          ) : null}
        </div>
      }
    >
      {/* Unified Total Net Worth Bar (MT5 + On-Chain Wallets) */}
      <div className="mb-2.5 grid grid-cols-1 gap-px overflow-hidden rounded-[4px] border border-[var(--border-subtle)] bg-[var(--border-subtle)] sm:grid-cols-3">
        <div className="bg-[var(--bg-surface)] px-3 py-2 font-mono tabular-nums">
          <div className="font-sans text-[10px] font-medium uppercase tracking-[0.06em] text-[var(--text-secondary)]">
            Совокупный капитал (Total Net Worth)
          </div>
          <div className="text-[18px] font-bold text-[var(--text-primary)]">
            {mask(formatUsd(totalNetWorthUsd))}
          </div>
        </div>
        <div className="bg-[var(--bg-surface)] px-3 py-2 font-mono tabular-nums">
          <div className="font-sans text-[10px] font-medium uppercase tracking-[0.06em] text-[var(--text-secondary)]">
            Брокерский капитал (USC ÷ 100)
          </div>
          <div className="text-[15px] font-semibold text-[var(--color-primary)]">
            {mask(formatUsd(mt5CapitalUsd))}
          </div>
        </div>
        <div className="bg-[var(--bg-surface)] px-3 py-2 font-mono tabular-nums">
          <div className="font-sans text-[10px] font-medium uppercase tracking-[0.06em] text-[var(--text-secondary)]">
            Ончейн-кошельки (BTC / EVM / TRON / SOL)
          </div>
          <div className="text-[15px] font-semibold text-[var(--color-profit)]">
            {mask(formatUsd(onchainUsd))}
          </div>
        </div>
      </div>

      {activeTab === "wallets" ? (
        <OnchainWalletsPanel onSummaryChange={setOnchainUsd} />
      ) : activeTab === "stablecoin_liquidity" ? (
        <StablecoinLiquidityPanel />
      ) : (
        <div className="space-y-2.5">
          {/* 4 Top KPI Cards */}
          {sum && (
            <div className="grid grid-cols-1 gap-px overflow-hidden rounded-[4px] border border-[var(--border-subtle)] bg-[var(--border-subtle)] sm:grid-cols-2 lg:grid-cols-4">
              <div className="flex h-[60px] flex-col justify-center bg-[var(--bg-surface)] px-3">
                <span className="text-[10px] font-medium uppercase tracking-[0.06em] text-[var(--text-secondary)]">
                  Чистый ввод капитала ($)
                </span>
                <div className="flex items-baseline justify-between font-mono tabular-nums">
                  <span className="text-[15px] font-semibold text-[var(--text-primary)]">
                    {mask(formatSignedUsd(sum.net_invested_usd))}
                  </span>
                  <span className="font-sans text-[10px] text-[var(--text-secondary)]">
                    Пополнения − Выводы
                  </span>
                </div>
              </div>

              <div className="flex h-[60px] flex-col justify-center bg-[var(--bg-surface)] px-3">
                <span className="text-[10px] font-medium uppercase tracking-[0.06em] text-[var(--text-secondary)]">
                  Внешние пополнения ($)
                </span>
                <div className="flex items-baseline justify-between font-mono tabular-nums">
                  {Math.abs(sum.total_deposited_usd) < 0.005 ? (
                    <span className="text-[15px] font-semibold text-[var(--text-primary)]">
                      {mask(formatUsd(0))}
                    </span>
                  ) : (
                    <span className="text-[15px] font-semibold text-[var(--color-profit)]">
                      +{mask(formatUsd(Math.abs(sum.total_deposited_usd)))}
                    </span>
                  )}
                  <span className="font-sans text-[10px] text-[var(--text-secondary)]">
                    {sum.deposits_count} оп.
                  </span>
                </div>
              </div>

              <div className="flex h-[60px] flex-col justify-center bg-[var(--bg-surface)] px-3">
                <span className="text-[10px] font-medium uppercase tracking-[0.06em] text-[var(--text-secondary)]">
                  Внешние выводы ($)
                </span>
                <div className="flex items-baseline justify-between font-mono tabular-nums">
                  {Math.abs(sum.total_withdrawn_usd) < 0.005 ? (
                    <span className="text-[15px] font-semibold text-[var(--text-primary)]">
                      {mask(formatUsd(0))}
                    </span>
                  ) : (
                    <span className="text-[15px] font-semibold text-[var(--color-loss)]">
                      -{mask(formatUsd(Math.abs(sum.total_withdrawn_usd)))}
                    </span>
                  )}
                  <span className="font-sans text-[10px] text-[var(--text-secondary)]">
                    {sum.withdrawals_count} оп.
                  </span>
                </div>
              </div>

              <div className="flex h-[60px] flex-col justify-center bg-[var(--bg-surface)] px-3">
                <div className="flex items-center justify-between">
                  <span className="text-[10px] font-medium uppercase tracking-[0.06em] text-[var(--text-secondary)]">
                    Внутренние переводы
                  </span>
                  <span className="rounded-[2px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-1 text-[9px] text-[var(--text-secondary)]">
                    Исключены из PnL
                  </span>
                </div>
                <div className="flex items-baseline justify-between font-mono tabular-nums">
                  <span className="text-[15px] font-semibold text-[var(--text-secondary)]">
                    {mask(formatUsd(sum.total_internal_transfers_usd))}
                  </span>
                  <span className="font-sans text-[10px] text-[var(--text-secondary)]">
                    {sum.internal_transfers_count} перев.
                  </span>
                </div>
              </div>
            </div>
          )}

          {/* ECharts v6 Cashflow Chart */}
          <TreasuryCashflowChart series={report?.cashflow_series ?? []} />

          {/* Unified <DataTable /> + Right Split-View for Treasury Operations */}
          <div className={`grid grid-cols-1 gap-2.5 ${selectedOp ? "lg:grid-cols-12" : ""}`}>
            <div className={selectedOp ? "lg:col-span-8" : ""}>
              <DataTable<TreasuryOp>
                tableId="treasury-operations"
                data={filteredOps}
                columns={opColumns}
                getRowId={(op) => op.id}
                loading={loading}
                skeletonRows={8}
                emptyText="Нет операций по выбранному фильтру"
                onRowClick={(op) => setSelectedOp((prev) => (prev?.id === op.id ? null : op))}
                serverSort
                sort={sortState}
                onSortChange={(next) => {
                  setSortState(next);
                  setUrlParam("sort", next.field);
                  setUrlParam("dir", next.dir);
                }}
                enableExport
                exportFilename="treasury_operations"
                toolbarLeft={
                  <div className="flex flex-wrap items-center gap-1.5">
                    <div className="flex items-center rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-0.5 text-[11px]">
                      {(
                        [
                          { id: "ALL", label: "Все" },
                          { id: "DEPOSIT", label: "Пополнение" },
                          { id: "WITHDRAWAL", label: "Вывод" },
                          { id: "INTERNAL_TRANSFER", label: "Внутренний перевод" },
                          { id: "REBATE", label: "Рибейт" },
                        ] as const
                      ).map((tab) => (
                        <button
                          key={tab.id}
                          type="button"
                          onClick={() => setKindFilter(tab.id)}
                          className={`rounded-[2px] px-2 py-0.5 font-medium transition-colors ${
                            kindFilter === tab.id
                              ? "bg-[var(--bg-surface)] text-[var(--text-primary)]"
                              : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                          }`}
                        >
                          {tab.label}
                        </button>
                      ))}
                    </div>

                    <div className="w-36">
                      <DropSelect
                        className="h-[var(--control-sm)] text-xs"
                        value={brokerFilter}
                        onValueChange={(v) => {
                          setBrokerFilter(v);
                          setUrlParam("broker", v);
                        }}
                        placeholder="Все брокеры"
                        options={[{ value: "", label: "Все брокеры" }, ...brokers.map((b) => ({ value: b.id, label: b.name }))]}
                      />
                    </div>

                    <div className="w-44">
                      <DropSelect
                        className="h-[var(--control-sm)] text-xs"
                        value={accountFilter}
                        onValueChange={(v) => {
                          setAccountFilter(v);
                          setUrlParam("account", v);
                        }}
                        placeholder="Все счета"
                        searchable
                        options={[
                          { value: "", label: "Все счета" },
                          ...accounts.map((a) => ({
                            value: a.id,
                            label:
                              a.display_label ||
                              (a.broker_name && !a.name.includes(`(${a.broker_name})`)
                                ? `${a.name} (${a.broker_name})`
                                : a.name),
                          })),
                        ]}
                      />
                    </div>
                  </div>
                }
                toolbarRight={
                  <div className="relative w-48">
                    <Search className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-[var(--text-secondary)]" />
                    <input
                      type="text"
                      value={search}
                      onChange={(e) => setSearch(e.target.value)}
                      placeholder="Поиск по комментарию..."
                      className="h-[var(--control-sm)] w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] pr-2 pl-7 text-[11px] text-[var(--text-primary)] placeholder:text-[var(--text-secondary)] focus:border-[var(--color-primary)] focus:outline-none"
                    />
                  </div>
                }
              />
            </div>

            {selectedOp ? (
              <SplitViewInspector
                open={Boolean(selectedOp)}
                onClose={() => setSelectedOp(null)}
                title="Детали казначейской операции"
                badge={KIND_BADGE[selectedOp.effective_kind || selectedOp.op_kind]?.label ?? selectedOp.op_kind}
                className="w-full lg:col-span-4 lg:w-full"
              >
                <div className="space-y-1.5 font-mono text-[11.5px] tabular-nums">
                  <div className="flex justify-between gap-2">
                    <span className="font-sans text-[var(--text-secondary)]">Дата (UTC)</span>
                    <span className="text-[var(--text-primary)]">
                      {formatTerminalDateTime(selectedOp.timestamp)}
                    </span>
                  </div>
                  <div className="flex justify-between gap-2">
                    <span className="font-sans text-[var(--text-secondary)]">Тип</span>
                    <span className="font-sans font-semibold text-[var(--text-primary)]">
                      {KIND_BADGE[selectedOp.effective_kind || selectedOp.op_kind]?.label ?? selectedOp.op_kind}
                    </span>
                  </div>
                  <div className="flex justify-between gap-2">
                    <span className="font-sans text-[var(--text-secondary)]">Счёт (Брокер)</span>
                    <span className="font-sans text-right text-[var(--text-primary)]">
                      {(() => {
                        const br =
                          selectedOp.broker_name ||
                          accounts.find((a) => a.id === selectedOp.account_id)?.broker_name ||
                          "";
                        return br && !selectedOp.account_name.includes(`(${br})`)
                          ? `${selectedOp.account_name} (${br})`
                          : selectedOp.account_name;
                      })()}
                    </span>
                  </div>
                  <div className="flex justify-between gap-2">
                    <span className="font-sans text-[var(--text-secondary)]">Логин MT5</span>
                    <span className="text-[var(--text-secondary)]">#{selectedOp.account_login}</span>
                  </div>
                  <div className="flex justify-between gap-2">
                    <span className="font-sans text-[var(--text-secondary)]">Сумма ($ USD)</span>
                    <span
                      className="font-semibold"
                      style={{ color: selectedOp.amount_usd >= 0 ? "var(--color-profit)" : "var(--color-loss)" }}
                    >
                      {mask(formatSignedUsd(selectedOp.amount_usd))}
                    </span>
                  </div>
                  <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2">
                    <div className="mb-0.5 font-sans text-[10px] uppercase text-[var(--text-secondary)]">Комментарий</div>
                    <div className="break-words font-sans text-[11.5px] text-[var(--text-primary)]">
                      {selectedOp.comment || "—"}
                    </div>
                  </div>
                </div>
              </SplitViewInspector>
            ) : null}
          </div>
        </div>
      )}

      <ConfirmDialog
        open={Boolean(deleteTarget)}
        onClose={() => setDeleteTarget(null)}
        title="Удалить операцию?"
        description={
          deleteTarget
            ? `Операция ${formatSignedUsd(deleteTarget.amount_usd)} (${deleteTarget.account_name}) будет удалена из журнала казны.`
            : ""
        }
        confirmLabel="Удалить"
        destructive
        onConfirm={() => void handleDelete()}
      />
    </TerminalPageShell>
  );
}
