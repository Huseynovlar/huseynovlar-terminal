import { useCallback, useEffect, useMemo, useState } from "react";

import { Archive, ArchiveRestore, Copy, ExternalLink, Fuel, Plus, ShieldCheck, Trash2, Wallet } from "lucide-react";

import {
  DataTable,
  type DataTableColumn,
  type DataTableSortState,
  DropSelect,
  KpiGridSkeleton,
  TableSkeleton,
} from "@/components/core";
import { AsyncButton } from "@/components/ui/async-button";
import { notify } from "@/components/ui/toast";
import { apiRequest } from "@/framework/api-client";
import { soundEngine } from "@/framework/sound-engine";
import { useLiveEvents } from "@/framework/use-live-socket";
import { useQuantStream } from "@/framework/use-quant-stream";
import { formatTerminalDateTime } from "@/framework/use-utc-clock";
import { formatUsd } from "@/lib/format-currency";

export interface OnchainWalletRow {
  id: string;
  label: string;
  network: string;
  address: string;
  short_address: string;
  assets_summary: string;
  usd_value: number;
  stable_usd: number;
  last_activity_utc: string;
  explorer_url: string;
  is_archived?: boolean;
}

export interface OnchainTxRow {
  id: string;
  timestamp_utc: string;
  status: string;
  tx_type: "DEPOSIT" | "WITHDRAWAL" | "SELF_TRANSFER" | string;
  wallet_label: string;
  network: string;
  asset_amount: string;
  usd_value: number;
  fee_text: string;
  tx_hash: string;
  explorer_url: string;
}

export interface OnchainWalletsResponse {
  updated_at_utc: string;
  summary: {
    total_usd: number;
    stablecoins_pct: number;
    crypto_pct: number;
    wallet_count: number;
  };
  gas_monitor: {
    btc_sat_vb: number;
    eth_gwei: number;
    trc20_trx: number;
    sol_fee: number;
  };
  wallets: OnchainWalletRow[];
  transactions: OnchainTxRow[];
}

const NETWORKS = [
  { value: "BTC", label: "Bitcoin (BTC)" },
  { value: "ETH", label: "Ethereum (ETH / ERC-20)" },
  { value: "ARB", label: "Arbitrum" },
  { value: "BASE", label: "Base" },
  { value: "POLYGON", label: "Polygon" },
  { value: "TRON", label: "TRON (TRX / USDT-TRC20)" },
  { value: "SOL", label: "Solana (SOL / SPL)" },
];

const TX_TYPE_BADGE: Record<string, { label: string; color: string }> = {
  DEPOSIT: { label: "Пополнение", color: "var(--color-profit)" },
  WITHDRAWAL: { label: "Вывод", color: "var(--color-loss)" },
  SELF_TRANSFER: { label: "Внутренний перевод", color: "var(--color-warning)" },
};

const TX_STATUS_LABEL: Record<string, string> = {
  CONFIRMED: "Подтверждена",
  PENDING: "В обработке",
  FAILED: "Ошибка",
};

function readUrlParam(key: string, fallback: string): string {
  if (typeof window === "undefined") return fallback;
  return new URLSearchParams(window.location.search).get(key) || fallback;
}

export function OnchainWalletsPanel({
  onSummaryChange,
}: {
  onSummaryChange?: (totalUsd: number) => void;
}) {
  const [data, setData] = useState<OnchainWalletsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [adding, setAdding] = useState(false);
  const [label, setLabel] = useState("");
  const [network, setNetwork] = useState("BTC");
  const [address, setAddress] = useState("");
  const [sortState, setSortState] = useState<DataTableSortState>(() => ({
    field: readUrlParam("tx_sort", "timestamp_utc"),
    dir: readUrlParam("tx_dir", "desc") === "asc" ? "asc" : "desc",
  }));

  const [showArchivedWallets, setShowArchivedWallets] = useState(false);

  const loadWallets = useCallback(
    async (silent = false) => {
      if (!silent) setLoading(true);
      try {
        const qs = new URLSearchParams({ sort: sortState.field, dir: sortState.dir, include_archived: "true" });
        const res = await apiRequest<OnchainWalletsResponse>(`/institutional/wallets?${qs.toString()}`);
        setData(res);
        onSummaryChange?.(res.summary.total_usd);
      } catch (err) {
        if (!silent) notify.error("Ошибка загрузки кошельков", err instanceof Error ? err.message : String(err));
      } finally {
        if (!silent) setLoading(false);
      }
    },
    [onSummaryChange, sortState.field, sortState.dir],
  );

  const handleArchiveWallet = useCallback(
    async (id: string, isArchived: boolean) => {
      try {
        const res = await apiRequest<OnchainWalletsResponse>(`/institutional/wallets/${id}/archive`, {
          method: "PATCH",
          body: JSON.stringify({ is_archived: isArchived }),
        });
        setData(res);
        onSummaryChange?.(res.summary.total_usd);
        notify.success(isArchived ? "Кошелёк перенесён в архив" : "Кошелёк восстановлен");
      } catch (err) {
        notify.error("Ошибка архивации", err instanceof Error ? err.message : String(err));
      }
    },
    [onSummaryChange],
  );

  useEffect(() => {
    void loadWallets(false);
  }, [loadWallets]);

  // Real-time updates via /ws/account and /ws/quant (zero manual Refresh button)
  useLiveEvents(
    ["treasury_update", "entity.changed"],
    useCallback(() => {
      void loadWallets(true);
    }, [loadWallets]),
  );

  useQuantStream(
    useCallback(
      (evt) => {
        if (evt.type === "quant_signal" || evt.type === "onchain_update") {
          void loadWallets(true);
        }
      },
      [loadWallets],
    ),
  );

  async function handleAddWallet() {
    if (!label.trim() || !address.trim()) {
      notify.error("Укажите метку и публичный адрес");
      return;
    }
    setAdding(true);
    try {
      const res = await apiRequest<OnchainWalletsResponse>("/institutional/wallets", {
        method: "POST",
        body: JSON.stringify({ label: label.trim(), network, address: address.trim() }),
      });
      setData(res);
      onSummaryChange?.(res.summary.total_usd);
      setLabel("");
      setAddress("");
      soundEngine.play("entityCreated");
      notify.success("Кошелёк добавлен (Read-Only)");
    } catch (err) {
      notify.error("Ошибка добавления", err instanceof Error ? err.message : String(err));
    } finally {
      setAdding(false);
    }
  }

  const handleDeleteWallet = useCallback(
    async (id: string) => {
      try {
        const res = await apiRequest<OnchainWalletsResponse>(`/institutional/wallets/${id}`, {
          method: "DELETE",
        });
        setData(res);
        onSummaryChange?.(res.summary.total_usd);
        soundEngine.play("entityDeleted");
        notify.success("Кошелёк удалён");
      } catch (err) {
        notify.error("Ошибка удаления", err instanceof Error ? err.message : String(err));
      }
    },
    [onSummaryChange],
  );

  const walletColumns = useMemo<DataTableColumn<OnchainWalletRow>[]>(
    () => [
      {
        id: "label",
        header: "Метка",
        label: "Метка",
        sortable: true,
        render: (w) => <span className="font-sans font-semibold text-[var(--text-primary)]">{w.label}</span>,
        exportValue: (w) => w.label,
      },
      {
        id: "network",
        header: "Сеть",
        label: "Сеть",
        sortable: true,
        render: (w) => (
          <span className="rounded-[2px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-1.5 py-0.5 font-mono text-[10px] font-semibold text-[var(--color-primary)]">
            {w.network}
          </span>
        ),
        exportValue: (w) => w.network,
      },
      {
        id: "address",
        header: "Адрес",
        label: "Адрес",
        render: (w) => (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              void navigator.clipboard.writeText(w.address);
              soundEngine.play("snapshotCopy");
              notify.success("Адрес скопирован", w.short_address);
            }}
            className="inline-flex items-center gap-1 font-mono text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
          >
            {w.short_address}
            <Copy className="size-3 text-[var(--text-secondary)]" />
          </button>
        ),
        exportValue: (w) => w.address,
      },
      {
        id: "usd_value",
        header: "Баланс ($ USD)",
        label: "Баланс ($ USD)",
        numeric: true,
        align: "right",
        sortable: true,
        render: (w) => (
          <div className="flex flex-col items-end font-mono tabular-nums leading-tight">
            <span className="font-semibold text-[var(--text-primary)]">{formatUsd(w.usd_value)}</span>
            <span className="text-[9.5px] text-[var(--text-secondary)]">{w.assets_summary}</span>
          </div>
        ),
        exportValue: (w) => w.usd_value,
      },
      {
        id: "last_activity_utc",
        header: "Активность (UTC)",
        label: "Активность (UTC)",
        numeric: true,
        align: "right",
        sortable: true,
        render: (w) => (
          <span className="font-mono text-[var(--text-secondary)] tabular-nums">
            {formatTerminalDateTime(w.last_activity_utc, { timezone: undefined })}
          </span>
        ),
        exportValue: (w) => w.last_activity_utc,
      },
      {
        id: "actions",
        header: "Действия",
        label: "Действия",
        align: "right",
        render: (w) => (
          <div className="inline-flex items-center gap-2">
            <a
              href={w.explorer_url}
              target="_blank"
              rel="noopener noreferrer"
              onClick={(e) => e.stopPropagation()}
              className="text-[var(--color-primary)] hover:underline"
              title="Открыть в эксплорере"
            >
              <ExternalLink className="size-3.5" />
            </a>
            {w.is_archived ? (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  void handleArchiveWallet(w.id, false);
                }}
                className="text-[var(--color-profit)] hover:opacity-80"
                title="Восстановить из архива"
              >
                <ArchiveRestore className="size-3.5" />
              </button>
            ) : (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  void handleArchiveWallet(w.id, true);
                }}
                className="text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                title="В архив / Отключить"
              >
                <Archive className="size-3.5" />
              </button>
            )}
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                void handleDeleteWallet(w.id);
              }}
              className="text-[var(--text-secondary)] hover:text-[var(--color-loss)]"
              title="Удалить кошелёк"
            >
              <Trash2 className="size-3.5" />
            </button>
          </div>
        ),
      },
    ],
    [handleArchiveWallet, handleDeleteWallet],
  );

  const txColumns = useMemo<DataTableColumn<OnchainTxRow>[]>(
    () => [
      {
        id: "timestamp_utc",
        header: "Дата (UTC)",
        label: "Дата (UTC)",
        sortable: true,
        sortField: "timestamp_utc",
        render: (tx) => (
          <span className="font-mono text-[var(--text-secondary)] tabular-nums">
            {formatTerminalDateTime(tx.timestamp_utc, { timezone: undefined })}
          </span>
        ),
        exportValue: (tx) => tx.timestamp_utc,
      },
      {
        id: "tx_type",
        header: "Тип операции",
        label: "Тип операции",
        sortable: true,
        sortField: "tx_type",
        render: (tx) => {
          const badge = TX_TYPE_BADGE[tx.tx_type] ?? { label: tx.tx_type, color: "var(--text-secondary)" };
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
        exportValue: (tx) => TX_TYPE_BADGE[tx.tx_type]?.label ?? tx.tx_type,
      },
      {
        id: "wallet_label",
        header: "Кошелёк",
        label: "Кошелёк",
        sortable: true,
        sortField: "wallet_label",
        render: (tx) => (
          <div className="flex items-center gap-1.5 font-sans">
            <span className="font-medium text-[var(--text-primary)]">{tx.wallet_label}</span>
            <span className="rounded-[2px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-1 font-mono text-[9px] text-[var(--text-secondary)]">
              {tx.network}
            </span>
          </div>
        ),
        exportValue: (tx) => tx.wallet_label,
      },
      {
        id: "status",
        header: "Статус",
        label: "Статус",
        render: (tx) => (
          <span className="font-sans text-[10.5px] text-[var(--text-secondary)]">
            {TX_STATUS_LABEL[tx.status.toUpperCase()] ?? tx.status}
          </span>
        ),
        exportValue: (tx) => tx.status,
      },
      {
        id: "usd_value",
        header: "Сумма ($ USD)",
        label: "Сумма ($ USD)",
        numeric: true,
        align: "right",
        sortable: true,
        sortField: "usd_value",
        render: (tx) => (
          <div className="flex flex-col items-end font-mono tabular-nums leading-tight">
            <span className="font-semibold text-[var(--text-primary)]">{formatUsd(tx.usd_value)}</span>
            <span className="text-[9.5px] text-[var(--text-secondary)]">{tx.asset_amount}</span>
          </div>
        ),
        exportValue: (tx) => tx.usd_value,
      },
      {
        id: "fee_text",
        header: "Комиссия",
        label: "Комиссия",
        numeric: true,
        align: "right",
        render: (tx) => <span className="font-mono text-[var(--text-secondary)] tabular-nums">{tx.fee_text}</span>,
        exportValue: (tx) => tx.fee_text,
      },
      {
        id: "tx_hash",
        header: "Tx",
        label: "Tx",
        align: "right",
        render: (tx) => (
          <a
            href={tx.explorer_url}
            target="_blank"
            rel="noopener noreferrer"
            onClick={(e) => e.stopPropagation()}
            className="inline-flex items-center gap-1 font-mono text-[var(--color-primary)] hover:underline"
          >
            {tx.tx_hash}
            <ExternalLink className="size-3" />
          </a>
        ),
        exportValue: (tx) => tx.tx_hash,
      },
    ],
    [],
  );

  if (loading && !data) {
    return (
      <div className="space-y-2.5">
        <KpiGridSkeleton count={4} />
        <TableSkeleton rows={6} columns={6} />
      </div>
    );
  }
  if (!data) return null;

  return (
    <div className="space-y-2.5">
      {/* Net Worth & Live Gas/Fee Monitor Strip */}
      <div className="grid grid-cols-1 gap-px overflow-hidden rounded-[4px] border border-[var(--border-subtle)] bg-[var(--border-subtle)] sm:grid-cols-2 lg:grid-cols-4">
        <div className="bg-[var(--bg-surface)] p-3 font-mono tabular-nums">
          <div className="font-sans text-[10px] uppercase text-[var(--text-secondary)]">Всего на кошельках ($ USD)</div>
          <div className="text-[18px] font-semibold text-[var(--text-primary)]">
            {formatUsd(data.summary.total_usd)}
          </div>
        </div>
        <div className="bg-[var(--bg-surface)] p-3 font-mono tabular-nums">
          <div className="font-sans text-[10px] uppercase text-[var(--text-secondary)]">Стейблкоины / Крипто</div>
          <div className="text-[15px] font-semibold text-[var(--text-primary)]">
            {data.summary.stablecoins_pct.toFixed(1)}%{" "}
            <span className="text-xs font-normal text-[var(--text-secondary)]">/</span>{" "}
            {data.summary.crypto_pct.toFixed(1)}%
          </div>
        </div>
        <div className="bg-[var(--bg-surface)] p-3 sm:col-span-2">
          <div className="mb-1 flex items-center gap-1.5 text-[10px] uppercase text-[var(--text-secondary)]">
            <Fuel className="size-3 text-[var(--color-warning)]" />
            Живой Gas / Fee монитор (выгодный вывод)
          </div>
          <div className="flex flex-wrap items-center gap-3 font-mono text-xs font-semibold tabular-nums">
            <span className="text-[var(--color-warning)]">BTC: {data.gas_monitor.btc_sat_vb} sat/vB</span>
            <span className="text-[var(--color-primary)]">ETH: {data.gas_monitor.eth_gwei} Gwei</span>
            <span className="text-[var(--color-profit)]">TRC-20: ~{data.gas_monitor.trc20_trx} TRX</span>
            <span className="text-[var(--text-secondary)]">SOL: ~{data.gas_monitor.sol_fee} SOL</span>
          </div>
        </div>
      </div>

      {/* Add Read-Only Public Wallet Form */}
      <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
        <div className="mb-2 flex items-center gap-1.5 border-b border-[var(--border-subtle)] pb-1.5 text-[11px] font-semibold uppercase tracking-[0.06em] text-[var(--text-primary)]">
          <ShieldCheck className="size-3.5 text-[var(--color-profit)]" />
          Добавить Read-Only кошелёк (только публичный адрес, без приватных ключей)
        </div>
        <div className="grid grid-cols-1 gap-2 md:grid-cols-12">
          <input
            type="text"
            value={label}
            onChange={(e) => setLabel(e.target.value)}
            placeholder="Метка (напр. Мой Ledger BTC)"
            className="h-8 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 text-xs text-[var(--text-primary)] focus:border-[var(--color-primary)] focus:outline-none md:col-span-3"
          />
          <div className="md:col-span-3">
            <DropSelect
              value={network}
              onValueChange={setNetwork}
              options={NETWORKS}
              className="h-8 text-xs"
            />
          </div>
          <input
            type="text"
            value={address}
            onChange={(e) => setAddress(e.target.value)}
            placeholder="Публичный адрес (bc1q... / 0x... / T... / Sol...)"
            className="h-8 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 font-mono text-xs text-[var(--text-primary)] focus:border-[var(--color-primary)] focus:outline-none md:col-span-4"
          />
          <AsyncButton
            size="sm"
            loading={adding}
            loadingText="Проверка..."
            onClick={() => void handleAddWallet()}
            className="h-8 rounded-[4px] bg-[var(--color-primary)] text-xs font-semibold text-white md:col-span-2"
          >
            <Plus className="mr-1 size-3.5" />
            Добавить
          </AsyncButton>
        </div>
      </div>

      {/* Tracked Wallets (<DataTable />) */}
      <DataTable<OnchainWalletRow>
        tableId="treasury-onchain-wallets"
        data={data.wallets.filter((w) => (showArchivedWallets ? Boolean(w.is_archived) : !w.is_archived))}
        columns={walletColumns}
        getRowId={(w) => w.id}
        loading={loading}
        skeletonRows={4}
        emptyText={
          showArchivedWallets
            ? "Архив кошельков пуст."
            : "Нет добавленных кошельков. Добавьте публичный адрес BTC / ETH / TRON / SOL выше."
        }
        enableExport
        exportFilename="onchain_wallets"
        toolbarLeft={
          <div className="flex flex-wrap items-center gap-2">
            <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-[0.06em] text-[var(--text-primary)]">
              <Wallet className="size-3.5 text-[var(--color-primary)]" />
              Отслеживаемые кошельки ({data.wallets.filter((w) => !w.is_archived).length})
            </span>
            <div className="inline-flex h-6 items-center rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-0.5 text-[10.5px]">
              <button
                type="button"
                onClick={() => setShowArchivedWallets(false)}
                className={`h-5 rounded-[2px] px-2 font-medium transition-colors ${
                  !showArchivedWallets
                    ? "bg-[var(--color-primary)] text-white"
                    : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                }`}
              >
                Активные ({data.wallets.filter((w) => !w.is_archived).length})
              </button>
              <button
                type="button"
                onClick={() => setShowArchivedWallets(true)}
                className={`inline-flex h-5 items-center gap-1 rounded-[2px] px-2 font-medium transition-colors ${
                  showArchivedWallets
                    ? "bg-[var(--color-primary)] text-white"
                    : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                }`}
              >
                <Archive className="size-2.5" />
                <span>Архив ({data.wallets.filter((w) => Boolean(w.is_archived)).length})</span>
              </button>
            </div>
          </div>
        }
      />

      {/* On-Chain Transactions Feed (<DataTable /> with server-side sorting & URL sync) */}
      <DataTable<OnchainTxRow>
        tableId="treasury-onchain-transactions"
        data={data.transactions}
        columns={txColumns}
        getRowId={(tx) => tx.id}
        loading={loading}
        skeletonRows={6}
        emptyText="Нет недавних ончейн-транзакций по отслеживаемым адресам"
        serverSort
        sort={sortState}
        onSortChange={(next) => {
          setSortState(next);
          if (typeof window !== "undefined") {
            const u = new URL(window.location.href);
            u.searchParams.set("tx_sort", next.field);
            u.searchParams.set("tx_dir", next.dir);
            window.history.replaceState(null, "", u.toString());
          }
        }}
        enableExport
        exportFilename="onchain_transactions"
        toolbarLeft={
          <span className="text-[11px] font-semibold uppercase tracking-[0.06em] text-[var(--text-primary)]">
            Лента ончейн-переводов ({data.transactions.length})
          </span>
        }
      />
    </div>
  );
}
