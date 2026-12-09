import { useCallback, useEffect, useState } from "react";

import { Archive, ArchiveRestore, Link2, MoreHorizontal, Plus, RefreshCw, ShieldCheck, Trash2 } from "lucide-react";

import {
  ConfirmDialog,
  DropSelect,
  TerminalModal,
  TwoFactorChallenge,
  type TwoFactorResult,
  useContextMenu,
} from "@/components/core";
import { notify } from "@/components/ui/toast";
import { apiRequest } from "@/framework/api-client";
import { useTerminalStore } from "@/framework/terminal-store";
import { useLiveEvents } from "@/framework/use-live-socket";

export interface ExternalAccountItem {
  id: string;
  name: string;
  kind: string;
  provider: string;
  portfolio_type: "REAL" | "DEMO";
  is_demo: boolean;
  currency: string;
  cash_balance_usd: number;
  market_value_usd: number;
  total_value_usd: number;
  positions_count: number;
  auto_sync_enabled: boolean;
  has_credentials: boolean;
  last_sync_at: string | null;
  last_sync_status: "idle" | "ok" | "error" | string;
  last_sync_error: string;
}

type ProviderCode = "IBKR" | "ALPACA" | "DERIBIT" | "BINANCE" | "BYBIT" | "OKX" | "MANUAL" | "PAPER";

const PROVIDER_OPTIONS: Array<{ value: ProviderCode; label: string }> = [
  { value: "IBKR", label: "Interactive Brokers (IBKR Flex Read-Only — Акции / ETF / Опционы)" },
  { value: "ALPACA", label: "Alpaca Markets (Read-Only API — Live / Paper · Акции / ETF / Опционы)" },
  { value: "DERIBIT", label: "Deribit (Read-Only API — Крипто-опционы BTC / ETH / SOL)" },
  { value: "BINANCE", label: "Binance (Spot Read-Only API)" },
  { value: "BYBIT", label: "Bybit (Unified & Options Read-Only API)" },
  { value: "OKX", label: "OKX (Spot & Options Read-Only API)" },
  { value: "MANUAL", label: "Ручной портфель (Manual + CSV)" },
  { value: "PAPER", label: "Демо-портфель (Paper + CSV)" },
];

const PROVIDER_LABELS: Record<string, string> = {
  IBKR: "IBKR Flex",
  ALPACA: "Alpaca",
  DERIBIT: "Deribit",
  BINANCE: "Binance",
  BYBIT: "Bybit",
  OKX: "OKX",
  MANUAL: "Ручной",
  PAPER: "Paper",
};

function fmtUsd(v: number): string {
  return `$${Number(v || 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export function ExternalBrokerAccountsSection() {
  const envMode = useTerminalStore((s) => s.envMode);
  const { openMenu, contextMenuNode } = useContextMenu();

  const [items, setItems] = useState<Array<ExternalAccountItem & { is_archived?: boolean }>>([]);
  const [showArchived, setShowArchived] = useState(false);
  const [loading, setLoading] = useState(true);
  const [syncingId, setSyncingId] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<ExternalAccountItem | null>(null);

  // Connect Modal
  const [connectOpen, setConnectOpen] = useState(false);
  const [provider, setProvider] = useState<ProviderCode>("IBKR");
  const [name, setName] = useState("");
  const [portfolioType, setPortfolioType] = useState<"REAL" | "DEMO">("REAL");
  const [apiKey, setApiKey] = useState("");
  const [apiSecret, setApiSecret] = useState("");
  const [apiExtra, setApiExtra] = useState("");
  const [initialCash, setInitialCash] = useState("0");
  const [notes, setNotes] = useState("");

  // 2FA step-up for Read-Only API keys
  const [twoFaOpen, setTwoFaOpen] = useState(false);
  const [twoFaBusy, setTwoFaBusy] = useState(false);
  const [twoFaError, setTwoFaError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await apiRequest<Array<ExternalAccountItem & { is_archived?: boolean }>>(
        `/portfolio/external?env=${encodeURIComponent(envMode)}&include_archived=true`,
      );
      setItems(Array.isArray(res) ? res : []);
    } catch {
      setItems([]);
    } finally {
      setLoading(false);
    }
  }, [envMode]);

  const handleArchive = async (item: ExternalAccountItem, isArchived: boolean) => {
    try {
      await apiRequest(`/portfolio/external/${item.id}/archive`, {
        method: "PATCH",
        body: JSON.stringify({ is_archived: isArchived }),
      });
      notify.success(isArchived ? "Внешний счёт перенесён в архив" : "Внешний счёт восстановлен");
      await load();
    } catch (e) {
      notify.error("Ошибка архивации", e instanceof Error ? e.message : String(e));
    }
  };

  useEffect(() => {
    void load();
  }, [load]);

  useLiveEvents("entity.changed", (evt) => {
    const ent = String((evt.data as Record<string, unknown>)?.entity ?? "");
    if (ent === "external_portfolio") {
      void load();
    }
  });

  const isApiConnector = ["IBKR", "ALPACA", "DERIBIT", "BINANCE", "BYBIT", "OKX"].includes(provider);

  const resetForm = () => {
    setProvider("IBKR");
    setName("");
    setPortfolioType(envMode === "demo" ? "DEMO" : "REAL");
    setApiKey("");
    setApiSecret("");
    setApiExtra("");
    setInitialCash("0");
    setNotes("");
    setTwoFaError(null);
  };

  const submitConnection = async (twoFa?: TwoFactorResult) => {
    setTwoFaBusy(true);
    setTwoFaError(null);
    try {
      const res = await apiRequest<ExternalAccountItem & { sync_result?: { status?: string; positions_synced?: number; error?: string } }>(
        "/portfolio/external/connect",
        {
          method: "POST",
          body: JSON.stringify({
            name: name.trim(),
            provider,
            portfolio_type: provider === "PAPER" ? "DEMO" : portfolioType,
            currency: "USD",
            api_key: apiKey.trim(),
            api_secret: apiSecret.trim(),
            api_extra: apiExtra.trim(),
            initial_cash_usd: Number(initialCash) || 0,
            auto_sync_enabled: isApiConnector,
            notes: notes.trim(),
            totp_code: twoFa?.method === "totp" ? twoFa.code : undefined,
            biometric_signature: twoFa?.method === "biometric" ? twoFa.biometricSignature : undefined,
          }),
        },
      );
      setTwoFaOpen(false);
      setConnectOpen(false);
      resetForm();
      await load();
      if (res.sync_result?.status === "error") {
        notify.warning(
          "Счёт подключён, но первичная синхронизация вернула ошибку",
          res.sync_result.error || "Проверьте Read-Only ключи",
        );
      } else if (isApiConnector) {
        notify.success(
          `Внешний счёт ${res.name} подключён`,
          `Синхронизировано позиций: ${res.sync_result?.positions_synced ?? res.positions_count}`,
        );
      } else {
        notify.success(`Портфель ${res.name} создан`);
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : "Ошибка подключения внешнего счёта";
      if (twoFaOpen) setTwoFaError(msg);
      else notify.error("Ошибка", msg);
    } finally {
      setTwoFaBusy(false);
    }
  };

  const handleConnectClick = () => {
    if (!name.trim() || name.trim().length < 2) {
      notify.error("Укажите название счёта (минимум 2 символа)");
      return;
    }
    if (isApiConnector) {
      if (!apiKey.trim()) {
        notify.error(provider === "IBKR" ? "Укажите IBKR Flex Token" : "Укажите Read-Only API Key");
        return;
      }
      if (provider === "IBKR" && !apiExtra.trim()) {
        notify.error("Укажите IBKR Flex Query ID");
        return;
      }
      if (provider !== "IBKR" && !apiSecret.trim()) {
        notify.error("Укажите Read-Only API Secret");
        return;
      }
      if (provider === "OKX" && !apiExtra.trim()) {
        notify.error("Укажите OKX Passphrase");
        return;
      }
      setTwoFaError(null);
      setTwoFaOpen(true);
    } else {
      void submitConnection();
    }
  };

  const handleSyncNow = async (item: ExternalAccountItem) => {
    setSyncingId(item.id);
    try {
      const res = await apiRequest<ExternalAccountItem & { sync_result?: { status?: string; positions_synced?: number; error?: string } }>(
        `/portfolio/external/${item.id}/sync`,
        { method: "POST" },
      );
      await load();
      if (res.sync_result?.status === "error") {
        notify.error("Ошибка синхронизации", res.sync_result.error || "Проверьте ключи");
      } else {
        notify.success(
          `Синхронизировано: ${item.name}`,
          `Позиций: ${res.sync_result?.positions_synced ?? res.positions_count}`,
        );
      }
    } catch (e) {
      notify.error("Ошибка синхронизации", e instanceof Error ? e.message : String(e));
    } finally {
      setSyncingId(null);
    }
  };

  const handleDelete = async () => {
    if (!deleteTarget) return;
    try {
      await apiRequest(`/portfolio/external/${deleteTarget.id}`, { method: "DELETE" });
      notify.success(`Удалён внешний счёт: ${deleteTarget.name}`);
      setDeleteTarget(null);
      await load();
    } catch (e) {
      notify.error("Ошибка удаления", e instanceof Error ? e.message : String(e));
    }
  };

  const activeItems = items.filter((it) => !it.is_archived);
  const archivedItems = items.filter((it) => Boolean(it.is_archived));
  const visibleItems = showArchived ? archivedItems : activeItems;
  const totalExtUsd = activeItems.reduce((s, it) => s + (it.total_value_usd || it.market_value_usd || 0), 0);

  return (
    <div className="overflow-hidden rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-3 py-2">
        <div className="flex flex-wrap items-center gap-2">
          <Link2 className="size-3.5 text-[var(--color-primary)]" />
          <span className="text-xs font-semibold text-[var(--text-primary)]">
            Внешние брокерские и крипто-счета (Read-Only API Auto-Sync)
          </span>
          <span className="rounded-[2px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-secondary)] tabular-nums">
            {activeItems.length} · Итого: {fmtUsd(totalExtUsd)}
          </span>
          <div className="inline-flex h-6 items-center rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-0.5 text-[10.5px]">
            <button
              type="button"
              onClick={() => setShowArchived(false)}
              className={`h-5 rounded-[2px] px-2 font-medium transition-colors ${
                !showArchived ? "bg-[var(--color-primary)] text-white" : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              }`}
            >
              Активные ({activeItems.length})
            </button>
            <button
              type="button"
              onClick={() => setShowArchived(true)}
              className={`inline-flex h-5 items-center gap-1 rounded-[2px] px-2 font-medium transition-colors ${
                showArchived ? "bg-[var(--color-primary)] text-white" : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              }`}
            >
              <Archive className="size-2.5" />
              <span>Архив ({archivedItems.length})</span>
            </button>
          </div>
        </div>
        <button
          type="button"
          onClick={() => {
            resetForm();
            setConnectOpen(true);
          }}
          className="inline-flex h-[var(--control-sm)] items-center gap-1.5 rounded-[var(--radius-control)] border border-[var(--color-primary)] bg-[var(--color-primary)] px-2.5 text-[12px] font-medium text-[var(--text-on-primary)] transition-colors duration-[var(--motion-micro)] hover:bg-[var(--color-primary-hover)]"
        >
          <Plus className="size-3.5" />
          Подключить внешний счёт
        </button>
      </div>

      {!loading && visibleItems.length === 0 ? (
        <div className="px-3 py-5 text-center text-xs text-[var(--text-secondary)]">
          {showArchived
            ? "Архив внешних счетов пуст."
            : "Нет подключённых внешних счетов (IBKR Flex, Alpaca, Binance, Bybit, OKX). Нажмите «Подключить внешний счёт» — позиции автоматически появятся в «Моём портфеле», «Диверсификации (Look-Through)» и «Дивидендах»."}
        </div>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-xs">
            <thead className="bg-[var(--bg-surface)] text-[10px] uppercase tracking-wider text-[var(--text-secondary)]">
              <tr className="border-b border-[var(--border-subtle)]">
                <th className="px-3 py-1.5 text-left">Счёт</th>
                <th className="px-2.5 py-1.5 text-left">Коннектор</th>
                <th className="px-2.5 py-1.5 text-left">Среда</th>
                <th className="px-2.5 py-1.5 text-left">Статус синхронизации</th>
                <th className="px-2.5 py-1.5 text-right">Позиции</th>
                <th className="px-2.5 py-1.5 text-right">Кэш ($)</th>
                <th className="px-2.5 py-1.5 text-right">Стоимость активов ($)</th>
                <th className="px-2.5 py-1.5 text-right">Итого ($)</th>
                <th className="px-2.5 py-1.5 text-right">Действия</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--border-subtle)]">
              {visibleItems.map((it) => {
                const canSync = ["IBKR", "ALPACA", "DERIBIT", "BINANCE", "BYBIT", "OKX"].includes(it.provider) && it.has_credentials;
                const statusBadge = !canSync
                  ? { label: "Ручной / CSV", cls: "border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] text-[var(--text-secondary)]" }
                  : it.last_sync_status === "ok"
                    ? { label: "Синхронизирован (1ч)", cls: "border border-[var(--color-profit)]/40 bg-[var(--bg-flash-up)] text-[var(--color-profit)]" }
                    : it.last_sync_status === "error"
                      ? { label: "Ошибка API", cls: "border border-[var(--color-loss)]/40 bg-[var(--bg-flash-down)] text-[var(--color-loss)]" }
                      : { label: "Ожидание", cls: "border border-[var(--color-warning)]/40 bg-amber-500/15 text-[var(--color-warning)]" };
                return (
                  <tr key={it.id} className="hover:bg-[var(--bg-toolbar)]">
                    <td className="px-3 py-2 font-medium text-[var(--text-primary)]">{it.name}</td>
                    <td className="px-2.5 py-2 font-mono text-[11px] text-[var(--color-primary)]">
                      {PROVIDER_LABELS[it.provider] ?? it.provider}
                    </td>
                    <td className="px-2.5 py-2">
                      <span
                        className={`rounded-[2px] px-1.5 py-0.5 font-mono text-[10px] font-semibold ${
                          it.is_demo
                            ? "border border-[var(--color-warning)]/40 bg-amber-500/15 text-[var(--color-warning)]"
                            : !canSync
                              ? "border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] text-[var(--text-primary)]"
                              : "border border-[var(--color-profit)]/40 bg-[var(--bg-flash-up)] text-[var(--color-profit)]"
                        }`}
                      >
                        {it.is_demo
                          ? !canSync
                            ? "Демо · ручной ввод"
                            : "DEMO"
                          : !canSync
                            ? "Реальный · ручной ввод"
                            : "Реальный"}
                      </span>
                    </td>
                    <td className="px-2.5 py-2">
                      <div className="flex flex-col gap-0.5">
                        <span className={`inline-flex w-fit rounded-[2px] px-1.5 py-0.5 text-[10px] font-semibold ${statusBadge.cls}`}>
                          {statusBadge.label}
                        </span>
                        {it.last_sync_at ? (
                          <span className="font-mono text-[9.5px] text-[var(--text-secondary)] tabular-nums">
                            {!canSync ? "Данные от " : ""}
                            {it.last_sync_at.slice(0, 16).replace("T", " ")} UTC
                          </span>
                        ) : !canSync ? (
                          <span className="font-mono text-[9.5px] text-[var(--text-secondary)]">Без автосинхронизации</span>
                        ) : null}
                        {it.last_sync_status === "error" && it.last_sync_error ? (
                          <span className="max-w-[220px] truncate text-[9.5px] text-[var(--color-loss)]" title={it.last_sync_error}>
                            {it.last_sync_error}
                          </span>
                        ) : null}
                      </div>
                    </td>
                    <td className="px-2.5 py-2 text-right font-mono tabular-nums text-[var(--text-secondary)]">
                      {it.positions_count}
                    </td>
                    <td className="px-2.5 py-2 text-right font-mono tabular-nums text-[var(--text-secondary)]">
                      {fmtUsd(it.cash_balance_usd)}
                    </td>
                    <td className="px-2.5 py-2 text-right font-mono tabular-nums text-[var(--text-primary)]">
                      {fmtUsd(it.market_value_usd)}
                    </td>
                    <td className="px-2.5 py-2 text-right font-mono font-semibold tabular-nums text-[var(--text-primary)]">
                      {fmtUsd(it.total_value_usd || it.market_value_usd)}
                    </td>
                    <td className="px-2.5 py-2 text-right">
                      <div className="inline-flex items-center gap-1">
                        {canSync ? (
                          <button
                            type="button"
                            disabled={syncingId === it.id}
                            onClick={() => void handleSyncNow(it)}
                            className="inline-flex h-6 items-center gap-1 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 text-[10.5px] font-medium text-[var(--color-primary)] hover:border-[var(--color-primary)] disabled:opacity-50"
                          >
                            <RefreshCw className={`size-3 ${syncingId === it.id ? "animate-spin" : ""}`} />
                            Синхр.
                          </button>
                        ) : null}
                        <button
                          type="button"
                          title={`Действия: ${it.name}`}
                          aria-label={`Действия для ${it.name}`}
                          onClick={(e) =>
                            openMenu(
                              e,
                              [
                                it.is_archived
                                  ? {
                                      id: "restore",
                                      label: "Восстановить из архива",
                                      icon: <ArchiveRestore className="size-3.5" />,
                                      onSelect: () => void handleArchive(it, false),
                                    }
                                  : {
                                      id: "archive",
                                      label: "В архив / Отключить",
                                      icon: <Archive className="size-3.5" />,
                                      onSelect: () => void handleArchive(it, true),
                                    },
                                {
                                  id: "delete",
                                  label: "Удалить счёт",
                                  icon: <Trash2 className="size-3.5" />,
                                  danger: true,
                                  separatorBefore: true,
                                  onSelect: () => setDeleteTarget(it),
                                },
                              ],
                              it.name,
                            )
                          }
                          className="inline-flex size-6 items-center justify-center rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:border-[var(--border-active)] hover:text-[var(--text-primary)]"
                        >
                          <MoreHorizontal className="size-3.5" />
                        </button>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {contextMenuNode}

      {/* Connect External Account Modal */}
      <TerminalModal
        open={connectOpen}
        onClose={() => setConnectOpen(false)}
        title="Подключить внешний счёт (Read-Only API)"
        subtitle="Ключи шифруются через VAULT_MASTER_KEY (AES-256-GCM), защищены 2FA и фиксируются в Audit Log"
        size="md"
        footer={
          <>
            <button
              type="button"
              onClick={() => setConnectOpen(false)}
              className="h-8 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 text-xs text-[var(--text-secondary)]"
            >
              Отмена
            </button>
            <button
              type="button"
              onClick={handleConnectClick}
              disabled={twoFaBusy}
              className="inline-flex h-8 items-center gap-1.5 rounded-[4px] bg-[var(--color-primary)] px-3 text-xs font-medium text-white disabled:opacity-50"
            >
              <ShieldCheck className="size-3.5" />
              {isApiConnector ? "Подтвердить через 2FA и синхронизировать" : "Создать портфель"}
            </button>
          </>
        }
      >
        <div className="space-y-3 text-xs">
          <div>
            <label className="mb-1 block text-[11px] font-medium text-[var(--text-secondary)]">
              Брокер / Биржа / Коннектор
            </label>
            <DropSelect
              value={provider}
              onValueChange={(v) => setProvider(v as ProviderCode)}
              options={PROVIDER_OPTIONS}
            />
          </div>

          <div className="grid grid-cols-2 gap-2">
            <div>
              <label className="mb-1 block text-[11px] font-medium text-[var(--text-secondary)]">Название счёта</label>
              <input
                type="text"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder={provider === "IBKR" ? "IBKR Main USD" : provider === "ALPACA" ? "Alpaca US Equities" : "Binance Spot"}
                className="h-8 w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 text-xs text-[var(--text-primary)]"
              />
            </div>
            <div>
              <label className="mb-1 block text-[11px] font-medium text-[var(--text-secondary)]">Режим (LIVE / DEMO)</label>
              <DropSelect
                value={provider === "PAPER" ? "DEMO" : portfolioType}
                onValueChange={(v) => setPortfolioType(v as "REAL" | "DEMO")}
                options={[
                  { value: "REAL", label: "Реальный (LIVE)" },
                  { value: "DEMO", label: "Демо / Paper (DEMO)" },
                ]}
              />
            </div>
          </div>

          {provider === "IBKR" ? (
            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="mb-1 block text-[11px] font-medium text-[var(--text-secondary)]">
                  IBKR Flex Token (Read-Only)
                </label>
                <input
                  type="password"
                  value={apiKey}
                  onChange={(e) => setApiKey(e.target.value)}
                  placeholder="Вставьте Flex Token..."
                  className="h-8 w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 font-mono text-xs text-[var(--text-primary)]"
                />
              </div>
              <div>
                <label className="mb-1 block text-[11px] font-medium text-[var(--text-secondary)]">Flex Query ID</label>
                <input
                  type="text"
                  value={apiExtra}
                  onChange={(e) => setApiExtra(e.target.value)}
                  placeholder="Напр. 918273"
                  className="h-8 w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 font-mono text-xs text-[var(--text-primary)]"
                />
              </div>
            </div>
          ) : isApiConnector ? (
            <div className="space-y-2">
              <div>
                <label className="mb-1 block text-[11px] font-medium text-[var(--text-secondary)]">
                  Read-Only API Key
                </label>
                <input
                  type="password"
                  value={apiKey}
                  onChange={(e) => setApiKey(e.target.value)}
                  placeholder="Только ключ с правами Read-Only (без торговли и вывода)"
                  className="h-8 w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 font-mono text-xs text-[var(--text-primary)]"
                />
              </div>
              <div>
                <label className="mb-1 block text-[11px] font-medium text-[var(--text-secondary)]">
                  Read-Only API Secret
                </label>
                <input
                  type="password"
                  value={apiSecret}
                  onChange={(e) => setApiSecret(e.target.value)}
                  placeholder="API Secret..."
                  className="h-8 w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 font-mono text-xs text-[var(--text-primary)]"
                />
              </div>
              {provider === "OKX" ? (
                <div>
                  <label className="mb-1 block text-[11px] font-medium text-[var(--text-secondary)]">
                    OKX Passphrase
                  </label>
                  <input
                    type="password"
                    value={apiExtra}
                    onChange={(e) => setApiExtra(e.target.value)}
                    placeholder="Passphrase..."
                    className="h-8 w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 font-mono text-xs text-[var(--text-primary)]"
                  />
                </div>
              ) : null}
            </div>
          ) : (
            <div>
              <label className="mb-1 block text-[11px] font-medium text-[var(--text-secondary)]">
                Начальный кэш ($ USD)
              </label>
              <input
                type="number"
                min="0"
                step="0.01"
                value={initialCash}
                onChange={(e) => setInitialCash(e.target.value)}
                className="h-8 w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 font-mono text-xs text-[var(--text-primary)]"
              />
            </div>
          )}

          <div>
            <label className="mb-1 block text-[11px] font-medium text-[var(--text-secondary)]">Заметка</label>
            <input
              type="text"
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              placeholder="Опциональный комментарий..."
              className="h-8 w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 text-xs text-[var(--text-primary)]"
            />
          </div>

          {isApiConnector ? (
            <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2 text-[11px] text-[var(--text-secondary)]">
              Используйте строго <b>Read-Only</b> API-ключи (без прав торговли и вывода средств). После подключения
              терминал будет автоматически синхронизировать позиции, баланс и дивиденды каждый час и отображать их в
              Total Net Worth, /portfolio, /diversification и /dividends.
            </div>
          ) : null}
        </div>
      </TerminalModal>

      <TwoFactorChallenge
        open={twoFaOpen}
        onClose={() => setTwoFaOpen(false)}
        onVerify={(res: TwoFactorResult) => void submitConnection(res)}
        title="Подтверждение подключения внешнего API (2FA)"
        description={`Шифрование и сохранение Read-Only ключей ${PROVIDER_LABELS[provider] ?? provider} в защищённом хранилище БД.`}
        loading={twoFaBusy}
        error={twoFaError}
      />

      <ConfirmDialog
        open={Boolean(deleteTarget)}
        onClose={() => setDeleteTarget(null)}
        title="Удалить внешний счёт?"
        description={`Счёт «${deleteTarget?.name ?? ""}» и его синхронизированные позиции будут удалены из терминала.`}
        confirmLabel="Удалить"
        destructive
        onConfirm={() => void handleDelete()}
      />
    </div>
  );
}
