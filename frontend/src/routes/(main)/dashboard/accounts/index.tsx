import { useCallback, useEffect, useMemo, useState } from "react";

import { createFileRoute } from "@tanstack/react-router";
import {
  Activity,
  Archive,
  ArchiveRestore,
  Building2,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Download,
  KeyRound,
  MoreHorizontal,
  Pencil,
  Plus,
  RefreshCw,
  ShieldCheck,
  Trash2,
  X,
} from "lucide-react";

import { AccountBalanceLedger } from "@/components/terminal/BalanceLedger";
import { MonitorConnectionInspector, MonitorRegistrationForm } from "./-components/MonitorConnections";
import { accountDirectoryColumns } from "./-components/monitor-columns";
import { type DirectoryAccount, matchesDirectory, mergeDirectory, type MonitorCatalog, type MonitorConnection, monitoringFinancials } from "./-components/monitor-directory";
import { useMonitorDirectory } from "./-components/use-monitor-directory";
import { LedgerSyncPanel } from "./-components/LedgerSyncPanel";
import { ExternalBrokerAccountsSection } from "@/components/accounts/ExternalBrokerAccountsSection";
import { ExecutionQualityPanel } from "@/components/analytics/ExecutionQualityPanel";
import { StopOutStressPanel } from "@/components/analytics/StopOutStressPanel";
import { TradeExecutionInspector, type RoundTripTrade } from "@/components/terminal/TradeExecutionInspector";
import {
  ConfirmDialog,
  DataTable,
  DropSelect,
  EnvModeSwitcher,
  KpiGridSkeleton,
  PageHeader,
  TableSkeleton,
  TerminalModal,
  TwoFactorChallenge,
  type TwoFactorResult,
  useContextMenu,
} from "@/components/core";
import { notify } from "@/components/ui/toast";
import { MISSING_VALUE, PageTabs, SegmentedControl } from "@/design-system";
import { apiRequest, apiRequestRaw } from "@/framework/api-client";
import { useI18n } from "@/framework/i18n";
import { formatAccountWithBroker } from "@/lib/account-label";
import { useTerminalStore } from "@/framework/terminal-store";
import { historyChanged, useLiveEvents } from "@/framework/use-live-socket";
import { exportFile } from "@/lib/export-file";
import { localizeRobotStatus } from "@/lib/status-labels";

interface BrokerRow {
  id: string;
  name: string;
  short_tag: string;
  color: string;
  logo_url?: string;
  notes: string;
  accounts_count: number;
}

interface AccountRow {
  ledger_enabled?: boolean;
  id: string;
  profile_id: string;
  broker_id: string;
  broker_name: string;
  broker_tag: string;
  broker_color: string;
  display_label: string;
  name: string;
  platform: string;
  mt5_login: string;
  mt5_server: string;
  account_type: string;
  currency: string;
  leverage: number;
  is_demo: boolean;
  is_active: boolean;
  api_key_prefix: string;
  has_encrypted_key?: boolean;
  algo_trading_enabled: boolean;
  terminal_connected: boolean;
  is_online?: boolean;
  last_ping_ms: number | null;
  last_seen_at: string | null;
  last_heartbeat_at?: string | null;
  heartbeat_age_sec?: number | null;
  balance_updated_at?: string | null;
  has_balance?: boolean;
  last_balance_usd: number;
  last_equity_usd: number;
  last_floating_pnl_usd: number;
  margin_usd: number;
  free_margin_usd: number;
  last_margin_level: number;
  open_positions_count: number;
  open_volume_lots: number;
  robots_count?: number;
  is_archived?: boolean;
}

export type TradingAccountItem = AccountRow;

interface AccountDetailResponse extends AccountRow {
  deals_count: number;
  symbol_breakdown: Array<{
    symbol: string;
    open_positions: number;
    open_lots: number;
    floating_pnl_usd: number;
    realized_pnl_usd: number;
    robots: string[];
  }>;
  open_positions: Array<{
    position_ticket: number;
    magic_number: number | null;
    symbol: string;
    side: string;
    volume: number;
    open_price: number;
    current_price: number;
    sl: number;
    tp: number;
    swap_usd: number;
    mae_usd: number;
    mfe_usd: number;
    profit_usd: number;
    open_time: number;
    comment: string;
  }>;
  closed_deals: Array<{
    id: string;
    mt5_deal_ticket: number;
    symbol: string;
    magic_number: number | null;
    side: string;
    volume: number;
    price: number;
    commission_usd: number;
    swap_usd: number;
    net_profit_usd: number;
    comment: string;
    time_msc: number;
  }>;
  robots: Array<{
    id: string;
    name: string;
    magic_number: number;
    symbol: string;
    timeframe: string;
    live_status: string;
    is_online: boolean;
    last_execution_ms: number;
  }>;
}

export const Route = createFileRoute("/(main)/dashboard/accounts/")({
  component: AccountsAndBrokersPage,
});

function fmtUsd(v: number): string {
  const num = Number(v || 0);
  const sign = num < 0 ? "-" : "";
  return `${sign}$${Math.abs(num).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function fmtSignedUsd(v: number): string {
  const n = Number(v || 0);
  const sign = n > 0 ? "+" : n < 0 ? "-" : "";
  return `${sign}$${Math.abs(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function readUrlParam(key: string): string {
  if (typeof window === "undefined") return "";
  return new URLSearchParams(window.location.search).get(key) ?? "";
}

function syncUrlParam(key: string, value: string): void {
  if (typeof window === "undefined") return;
  const u = new URL(window.location.href);
  if (value) u.searchParams.set(key, value);
  else u.searchParams.delete(key);
  window.history.replaceState(null, "", u.toString());
}

function AccountsAndBrokersPage() {
  const { openMenu, contextMenuNode } = useContextMenu();
  const [pageTab, setPageTab] = useState<"accounts" | "execution" | "stop_out">(() => {
    const t = readUrlParam("tab");
    if (t === "execution") return "execution";
    if (t === "stop_out") return "stop_out";
    return "accounts";
  });
  const [brokerFilter, setBrokerFilter] = useState(() => readUrlParam("broker"));
  const [search, setSearch] = useState(() => readUrlParam("q"));

  const [brokers, setBrokers] = useState<BrokerRow[]>([]);
  const [accounts, setAccounts] = useState<AccountRow[]>([]);
  const [loading, setLoading] = useState(true);

  // Selected account inline detail panel (same page, no navigation)
  const [selectedKey, setSelectedId] = useState<string | null>(null);
  const { t } = useI18n();
  const copy = t.monitorDirectory;
  const isAdmin = useTerminalStore((state) => state.cachedUser?.role === "ADMIN");
  const { connections, monitorNow, monitoringFailed, addConnection, refreshMonitoring } = useMonitorDirectory(pageTab === "accounts");
  const selectedMonitor = connections.find(({ id, account_id }) => id === selectedKey || (selectedKey && account_id === selectedKey));
  const selectedAccount = accounts.find(({ id }) => id === (selectedMonitor?.account_id ?? selectedKey));
  const selectedIsMonitoringOnly = selectedMonitor ? !selectedMonitor.bridge_available : selectedAccount?.api_key_prefix === "monitor-only";
  const selectedId = selectedIsMonitoringOnly ? null : selectedAccount?.id ?? null;
  const [detail, setDetail] = useState<AccountDetailResponse | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailTab, setDetailTab] = useState<"open" | "closed" | "robots">("open");

  // Brokers CRUD modal
  const [brokersModalOpen, setBrokersModalOpen] = useState(false);
  const [editingBroker, setEditingBroker] = useState<BrokerRow | null>(null);
  const [brokerForm, setBrokerForm] = useState({ name: "", short_tag: "", color: "#3B82F6", notes: "" });
  const [savingBroker, setSavingBroker] = useState(false);
  const [deleteBrokerTarget, setDeleteBrokerTarget] = useState<BrokerRow | null>(null);

  // Account create/edit modal
  const [accountModalOpen, setAccountModalOpen] = useState(false);
  const [editingAccount, setEditingAccount] = useState<AccountRow | null>(null);
  const [accForm, setAccForm] = useState({
    profile_id: "",
    name: "",
    mt5_login: "",
    mt5_server: "",
    account_type: "PRO",
    currency: "USD",
    leverage: "2000",
    is_demo: false,
  });
  const [savingAccount, setSavingAccount] = useState(false);
  const [deleteAccTarget, setDeleteAccTarget] = useState<AccountRow | null>(null);

  // 2FA protected key actions (Reveal / Download .set / Rotate)
  const [twoFaAction, setTwoFaAction] = useState<{
    kind: "reveal" | "download_set" | "rotate";
    account: AccountRow;
  } | null>(null);
  const [twoFaBusy, setTwoFaBusy] = useState(false);
  const [twoFaError, setTwoFaError] = useState<string | null>(null);

  // Revealed Bridge Key modal (60s auto-close)
  const [revealedKey, setRevealedKey] = useState<{
    account_id: string;
    mt5_login: string;
    api_key: string;
    ws_url?: string;
    secondsLeft: number;
  } | null>(null);
  const [copiedKey, setCopiedKey] = useState(false);

  const loadBrokers = useCallback(async () => {
    try {
      const res = await apiRequest<BrokerRow[]>("/brokers");
      setBrokers(Array.isArray(res) ? res : []);
    } catch {
      setBrokers([]);
    }
  }, []);

  const ledgerPrivacy = useTerminalStore((s) => s.privacyMode);
  const envMode = useTerminalStore((s) => s.envMode);

  const [showArchivedAccounts, setShowArchivedAccounts] = useState(false);
  const [accountTrades, setAccountTrades] = useState<RoundTripTrade[]>([]);
  const [selectedTrade, setSelectedTrade] = useState<RoundTripTrade | null>(null);

  const loadAccounts = useCallback(async () => {
    setLoading(true);
    try {
      const rows: AccountRow[] = [];
      const limit = 1_000;
      for (let offset = 0; ; offset += limit) {
        const batch = await apiRequest<AccountRow[]>(`/accounts?include_archived=true&limit=${limit}&offset=${offset}`, { cache: "no-store" });
        rows.push(...batch);
        if (batch.length < limit) break;
      }
      setAccounts(rows);
    } catch {
      setAccounts([]);
    } finally {
      setLoading(false);
    }
  }, []);

  const handleArchiveAccount = useCallback(
    async (acc: AccountRow, isArchived: boolean) => {
      try {
        await apiRequest(`/accounts/${acc.id}/archive`, {
          method: "PATCH",
          body: JSON.stringify({ is_archived: isArchived }),
        });
        notify.success(isArchived ? "Счёт перенесён в архив" : "Счёт восстановлен из архива");
        if (isArchived && selectedAccount?.id === acc.id) setSelectedId(null);
        await loadAccounts();
      } catch {
        notify.error("Не удалось изменить статус архива");
      }
    },
    [loadAccounts, selectedAccount?.id],
  );

  const loadDetail = useCallback(async (accId: string) => {
    setDetailLoading(true);
    setSelectedTrade(null);
    try {
      const [res, tradesRes] = await Promise.all([
        apiRequest<AccountDetailResponse>(`/accounts/${accId}`),
        apiRequest<{ trades?: RoundTripTrade[]; items?: RoundTripTrade[] } | RoundTripTrade[]>(
          `/journal/trades?account_id=${accId}&limit=100`,
        ).catch(() => ({ trades: [] as RoundTripTrade[], items: [] as RoundTripTrade[] })),
      ]);
      setDetail(res);
      const tItems = Array.isArray(tradesRes)
        ? tradesRes
        : Array.isArray(tradesRes?.trades)
          ? tradesRes.trades
          : Array.isArray(tradesRes?.items)
            ? tradesRes.items
            : [];
      setAccountTrades(tItems);
    } catch {
      setDetail(null);
      setAccountTrades([]);
    } finally {
      setDetailLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadBrokers();
  }, [loadBrokers]);

  const canonicalMonitorIds = JSON.stringify(connections.map((connection) => connection.account_id).filter(Boolean).sort());
  useEffect(() => {
    void loadAccounts();
  }, [loadAccounts, canonicalMonitorIds]);

  useEffect(() => {
    if (selectedId) {
      void loadDetail(selectedId);
    } else {
      setDetail(null);
    }
  }, [selectedId, loadDetail]);

  // Countdown for 60s revealed Bridge key modal
  useEffect(() => {
    if (!revealedKey) return;
    if (revealedKey.secondsLeft <= 0) {
      setRevealedKey(null);
      return;
    }
    const t = window.setTimeout(() => {
      setRevealedKey((prev) => (prev ? { ...prev, secondsLeft: prev.secondsLeft - 1 } : null));
    }, 1000);
    return () => window.clearTimeout(t);
  }, [revealedKey]);

  // Live Zero-Reload updates from /ws/account (lossless filtered event bus)
  useLiveEvents(["snapshot", "account_update", "entity.changed", "trade_event"], (evt) => {
    if (evt.type === "snapshot" || evt.type === "account_update") {
      const d = (evt.data ?? {}) as Record<string, unknown>;
      const accId = String(d.account_id ?? "");
      if (accId) {
        const nextConnected = typeof d.terminal_connected === "boolean" ? d.terminal_connected : undefined;
        const integrityFailure = d.source === "MT5_MONITORING" && d.financial_state === "INTEGRITY_FAILURE";
        const incomingBal = typeof d.balance_usd === "number" ? d.balance_usd : undefined;
        const incomingEq = typeof d.equity_usd === "number" ? d.equity_usd : undefined;
        const nowIso = new Date().toISOString();
        setAccounts((prev) =>
          prev.map((a) => {
            if (a.id !== accId) return a;
            const online = nextConnected ?? a.terminal_connected;
            const keepPrevBal = !online || (d.source !== "MT5_MONITORING" && incomingBal === 0 && a.last_balance_usd > 0);
            const nextBal = !keepPrevBal && incomingBal !== undefined ? incomingBal : a.last_balance_usd;
            const nextEq = !keepPrevBal && incomingEq !== undefined ? incomingEq : a.last_equity_usd;
            const rawPing = typeof d.ping_ms === "number" ? d.ping_ms : a.last_ping_ms;
            return {
              ...a,
              last_balance_usd: nextBal,
              last_equity_usd: nextEq,
              last_floating_pnl_usd: Number(d.floating_pnl_usd ?? a.last_floating_pnl_usd),
              margin_usd: Number(d.margin_usd ?? a.margin_usd),
              free_margin_usd: Number(d.free_margin_usd ?? a.free_margin_usd),
              last_margin_level: Number(d.margin_level ?? a.last_margin_level),
              terminal_connected: online,
              is_online: online,
              algo_trading_enabled: Boolean(d.algo_trading_enabled ?? a.algo_trading_enabled),
              last_ping_ms: online && rawPing && rawPing > 0 ? rawPing : null,
              last_heartbeat_at: nowIso,
              heartbeat_age_sec: 0,
              balance_updated_at: !keepPrevBal ? nowIso : a.balance_updated_at,
              has_balance: !integrityFailure && (a.has_balance || (!keepPrevBal && incomingBal !== undefined)),
              open_positions_count: Number(d.open_count ?? a.open_positions_count),
            };
          }),
        );
        setDetail((prev) => {
          if (prev?.id !== accId) return prev;
          const online = nextConnected ?? prev.terminal_connected;
          const keepPrevBal = !online || (d.source !== "MT5_MONITORING" && incomingBal === 0 && prev.last_balance_usd > 0);
          return {
            ...prev,
            terminal_connected: online,
            has_balance: !integrityFailure && (prev.has_balance || (!keepPrevBal && incomingBal !== undefined)),
            last_balance_usd: !keepPrevBal && incomingBal !== undefined ? incomingBal : prev.last_balance_usd,
            last_equity_usd: !keepPrevBal && incomingEq !== undefined ? incomingEq : prev.last_equity_usd,
            last_floating_pnl_usd: Number(d.floating_pnl_usd ?? prev.last_floating_pnl_usd),
            margin_usd: Number(d.margin_usd ?? prev.margin_usd),
            free_margin_usd: Number(d.free_margin_usd ?? prev.free_margin_usd),
            open_positions: Array.isArray(d.positions)
              ? (d.positions as AccountDetailResponse["open_positions"])
              : prev.open_positions,
          };
        });
      }
    } else if (evt.type === "entity.changed") {
      const ent = String(evt.domain ?? evt.data?.domain ?? evt.data?.entity ?? "");
      if (ent === "broker") {
        void loadBrokers();
        void loadAccounts();
      } else if (selectedId && historyChanged(evt, selectedId)) {
        void loadDetail(selectedId);
      } else if (ent === "account" || ent === "robot") {
        void loadAccounts();
        if (selectedId) void loadDetail(selectedId);
      }
    } else if (evt.type === "trade_event") {
      if (selectedId) void loadDetail(selectedId);
    }
  });

  const directory = useMemo(() => mergeDirectory(accounts, connections).filter((row) =>
    matchesDirectory(row, envMode, brokerFilter, search, brokers.find((broker) => broker.id === brokerFilter)?.name)),
  [accounts, connections, envMode, brokerFilter, search, brokers]);
  const activeAccounts = directory.filter(({ account }) => !account?.is_archived);
  const archivedAccounts = directory.filter(({ account }) => account?.is_archived);
  const visibleAccounts = showArchivedAccounts ? archivedAccounts : activeAccounts;
  const bridgeAccounts = activeAccounts.filter(({ account }) => account && account.api_key_prefix !== "monitor-only");
  const financials = activeAccounts.flatMap((row) => {
    if (row.connection) {
      const { balance, equity, floating } = monitoringFinancials(row, monitorNow);
      return balance == null || equity == null || floating == null ? [] : [{ balance, equity, floating }];
    }
    const acc = row.account;
    return acc && acc.api_key_prefix !== "monitor-only" && acc.has_balance !== false
      ? [{ balance: acc.last_balance_usd, equity: acc.last_equity_usd, floating: acc.last_floating_pnl_usd }] : [];
  });
  const totals = {
    balance: financials.reduce((sum, value) => sum + value.balance, 0),
    equity: financials.reduce((sum, value) => sum + value.equity, 0),
    floating: financials.reduce((sum, value) => sum + value.floating, 0),
    openPos: activeAccounts.reduce((sum, { account }) => sum + (account?.open_positions_count ?? 0), 0),
    online: bridgeAccounts.filter(({ account, connection }) =>
      account?.terminal_connected && connection?.primary_source !== "MT5_MONITORING").length,
  };
  const selectionKey = (row: DirectoryAccount<AccountRow>) => row.connection?.id ?? row.id;
  const isSelected = (row: DirectoryAccount<AccountRow>) => selectedKey === selectionKey(row) || selectedKey === row.id;
  const selectAccount = (row: DirectoryAccount<AccountRow>) => setSelectedId(isSelected(row) ? null : selectionKey(row));

  function handleRegistered(connection: MonitorConnection) {
    addConnection(connection);
    setAccountModalOpen(false);
    setPageTab("accounts");
    setShowArchivedAccounts(false);
    setBrokerFilter("");
    setSearch(connection.login);
    setSelectedId(connection.id);
    syncUrlParam("tab", "");
    syncUrlParam("broker", "");
    syncUrlParam("q", connection.login);
  }

  const monitorInspector = selectedMonitor ? (
    <MonitorConnectionInspector key={selectedMonitor.id} connection={selectedMonitor} isAdmin={isAdmin && !monitoringFailed}
      now={monitorNow} lastUpdatedAt={monitoringFinancials({ id: selectedMonitor.id, account: selectedAccount, connection: selectedMonitor }, monitorNow).lastUpdatedAt}
      ledgerEnabled={Boolean(selectedAccount?.ledger_enabled)} onChanged={refreshMonitoring} />
  ) : null;

  const handleSaveBroker = async () => {
    if (!brokerForm.name.trim()) {
      notify.error("Укажите название брокера");
      return;
    }
    setSavingBroker(true);
    try {
      if (editingBroker) {
        await apiRequest(`/brokers/${editingBroker.id}`, {
          method: "PATCH",
          body: JSON.stringify(brokerForm),
        });
        notify.success("Брокер обновлён");
      } else {
        await apiRequest("/brokers", {
          method: "POST",
          body: JSON.stringify(brokerForm),
        });
        notify.success("Брокер создан");
      }
      setEditingBroker(null);
      setBrokerForm({ name: "", short_tag: "", color: "#3B82F6", notes: "" });
      await loadBrokers();
      await loadAccounts();
    } catch (e) {
      notify.error(e instanceof Error ? e.message : "Ошибка сохранения брокера");
    } finally {
      setSavingBroker(false);
    }
  };

  const handleDeleteBroker = async () => {
    if (!deleteBrokerTarget) return;
    try {
      await apiRequest(`/brokers/${deleteBrokerTarget.id}`, { method: "DELETE" });
      notify.success(`Брокер ${deleteBrokerTarget.name} удалён`);
      setDeleteBrokerTarget(null);
      await loadBrokers();
      await loadAccounts();
    } catch (e) {
      notify.error(e instanceof Error ? e.message : "Ошибка удаления брокера");
    }
  };

  const [monitorMode, setMonitorMode] = useState<"bridge" | "monitor">("bridge");
  const [monitorCatalog, setMonitorCatalog] = useState<MonitorCatalog>();
  useEffect(() => {
    if (!accountModalOpen || editingAccount) return;
    const controller = new AbortController();
    void apiRequest<MonitorCatalog>("/accounts/monitoring/catalog", { signal: controller.signal, cache: "no-store" })
      .then((catalog) => {
        if (!controller.signal.aborted) setMonitorCatalog(catalog);
      })
      .catch(() => {});
    return () => controller.abort();
  }, [accountModalOpen, editingAccount]);

  const openCreateAccount = () => {
    setMonitorMode("bridge");
    setMonitorCatalog(undefined);
    setEditingAccount(null);
    setAccForm({
      profile_id: brokers[0]?.id ?? "",
      name: "",
      mt5_login: "",
      mt5_server: "",
      account_type: "PRO",
      currency: "USD",
      leverage: "2000",
      is_demo: false,
    });
    setAccountModalOpen(true);
  };

  const openEditAccount = (acc: AccountRow) => {
    setEditingAccount(acc);
    setAccForm({
      profile_id: acc.broker_id || acc.profile_id,
      name: acc.name,
      mt5_login: acc.mt5_login,
      mt5_server: acc.mt5_server,
      account_type: acc.account_type,
      currency: acc.currency,
      leverage: String(acc.leverage || 2000),
      is_demo: acc.is_demo,
    });
    setAccountModalOpen(true);
  };

  const handleSaveAccount = async () => {
    if (!accForm.name.trim() || !accForm.mt5_login.trim() || !accForm.mt5_server.trim()) {
      notify.error("Заполните название, MT5 логин и сервер");
      return;
    }
    setSavingAccount(true);
    try {
      if (editingAccount) {
        await apiRequest(`/accounts/${editingAccount.id}`, {
          method: "PATCH",
          body: JSON.stringify({
            profile_id: accForm.profile_id || undefined,
            name: accForm.name.trim(),
            mt5_server: accForm.mt5_server.trim(),
            account_type: accForm.account_type,
            currency: accForm.currency,
            leverage: Number(accForm.leverage) || 0,
            is_demo: accForm.is_demo,
          }),
        });
        notify.success("Счёт обновлён");
      } else {
        const created = await apiRequest<AccountRow & { api_key?: string }>("/accounts", {
          method: "POST",
          body: JSON.stringify({
            profile_id: accForm.profile_id || undefined,
            name: accForm.name.trim(),
            mt5_login: accForm.mt5_login.trim(),
            mt5_server: accForm.mt5_server.trim(),
            account_type: accForm.account_type,
            currency: accForm.currency,
            leverage: Number(accForm.leverage) || 0,
            is_demo: accForm.is_demo,
          }),
        });
        notify.success("Счёт добавлен");
        if (created.api_key) {
          setRevealedKey({
            account_id: created.id,
            mt5_login: created.mt5_login,
            api_key: created.api_key,
            secondsLeft: 60,
          });
        }
      }
      setAccountModalOpen(false);
      await loadAccounts();
    } catch (e) {
      notify.error(e instanceof Error ? e.message : "Ошибка сохранения счёта");
    } finally {
      setSavingAccount(false);
    }
  };

  const handleDeleteAccount = async () => {
    if (!deleteAccTarget) return;
    try {
      await apiRequest(`/accounts/${deleteAccTarget.id}`, { method: "DELETE" });
      notify.success(`Счёт #${deleteAccTarget.mt5_login} удалён`);
      if (selectedAccount?.id === deleteAccTarget.id) setSelectedId(null);
      setDeleteAccTarget(null);
      await loadAccounts();
    } catch (e) {
      notify.error(e instanceof Error ? e.message : "Ошибка удаления счёта");
    }
  };

  const execute2faAction = async (res: TwoFactorResult) => {
    if (!twoFaAction) return;
    setTwoFaBusy(true);
    setTwoFaError(null);
    const { kind, account } = twoFaAction;
    try {
      const payload = {
        totp_code: res.method === "totp" ? res.code : undefined,
        biometric_signature: res.method === "biometric" ? res.biometricSignature : undefined,
      };
      if (kind === "reveal") {
        const data = await apiRequest<{
          account_id: string;
          mt5_login: string;
          api_key: string;
          ws_url: string;
          expires_in_sec: number;
        }>(`/accounts/${account.id}/reveal-key`, {
          method: "POST",
          body: JSON.stringify(payload),
        });
        setTwoFaAction(null);
        setRevealedKey({
          account_id: data.account_id,
          mt5_login: data.mt5_login,
          api_key: data.api_key,
          ws_url: data.ws_url,
          secondsLeft: data.expires_in_sec || 60,
        });
      } else if (kind === "download_set") {
        const resp = await apiRequestRaw(`/accounts/${account.id}/bridge-set`, {
          method: "POST",
          body: JSON.stringify(payload),
        });
        if (!resp.ok) {
          throw new Error("Не удалось сформировать .set файл (проверьте код 2FA)");
        }
        const blob = await resp.blob();
        await exportFile(blob, `MT5Bridge_${account.mt5_login}.set`, "application/octet-stream");
        notify.success(`Файл MT5Bridge_${account.mt5_login}.set сохранён (UTF-16LE)`);
        setTwoFaAction(null);
      } else if (kind === "rotate") {
        const rotated = await apiRequest<AccountRow & { api_key?: string }>(`/accounts/${account.id}/rotate-key`, {
          method: "POST",
          body: JSON.stringify(payload),
        });
        notify.success("Ключ моста перевыпущен");
        setTwoFaAction(null);
        if (rotated.api_key) {
          setRevealedKey({
            account_id: rotated.id,
            mt5_login: rotated.mt5_login,
            api_key: rotated.api_key,
            secondsLeft: 60,
          });
        }
      }
    } catch (e) {
      setTwoFaError(e instanceof Error ? e.message : "Ошибка подтверждения 2FA");
    } finally {
      setTwoFaBusy(false);
    }
  };

  return (
    <div
      data-layout-kind={pageTab === "accounts" ? "fixed" : "analytics"}
      className="flex h-full min-h-0 flex-col gap-[var(--panel-gap)] overflow-hidden"
    >
      <PageHeader
        title="Счета и Брокеры"
        actions={
          <div className="flex flex-wrap items-center gap-1.5">
            <EnvModeSwitcher />
            <button
              type="button"
              data-no-press="true"
              onClick={() => {
                setEditingBroker(null);
                setBrokerForm({ name: "", short_tag: "", color: "#3B82F6", notes: "" });
                setBrokersModalOpen(true);
              }}
              className="inline-flex h-[var(--control-sm)] items-center gap-1.5 rounded-[var(--radius-control)] border border-[var(--border-default)] bg-[var(--bg-surface)] px-2.5 text-[12px] font-medium text-[var(--text-primary)] transition-colors duration-[var(--motion-micro)] hover:border-[var(--border-active)] hover:bg-[var(--bg-hover)]"
            >
              <Building2 className="size-3.5 text-[var(--color-primary)]" />
              Брокеры ({brokers.length})
            </button>
            <button
              type="button"
              data-no-press="true"
              onClick={openCreateAccount}
              className="inline-flex h-[var(--control-sm)] items-center gap-1.5 rounded-[var(--radius-control)] border border-[var(--color-primary)] bg-[var(--color-primary)] px-3 text-[12px] font-medium text-[var(--text-on-primary)] transition-colors duration-[var(--motion-micro)] hover:bg-[var(--color-primary-hover)]"
            >
              <Plus className="size-3.5" />
              Добавить счёт
            </button>
          </div>
        }
        toolbar={
          <PageTabs<"accounts" | "execution" | "stop_out">
            fullWidth
            aria-label="Разделы счетов и брокеров"
            value={pageTab}
            onChange={(next) => {
              setPageTab(next);
              syncUrlParam("tab", next === "accounts" ? "" : next);
            }}
            items={[
              { id: "accounts", label: `${copy.accounts} (${directory.length})` },
              { id: "execution", label: "Качество исполнения (Execution Quality)", icon: <Activity className="size-3.5" /> },
              { id: "stop_out", label: "Стресс-тест маржи / Stop Out" },
            ]}
          />
        }
      />

      {pageTab === "accounts" ? (
        <div className="flex shrink-0 flex-wrap items-center justify-end gap-2">
          <div className="w-[175px]">
            <DropSelect
              className="h-[var(--control-sm)] text-[12px]"
              value={brokerFilter}
              onValueChange={(val) => {
                setBrokerFilter(val);
                syncUrlParam("broker", val);
              }}
              placeholder="Все брокеры"
              options={[
                { value: "", label: "Все брокеры" },
                ...brokers.map((b) => ({ value: b.id, label: `${b.name} (${b.accounts_count})` })),
              ]}
            />
          </div>
          <input
            type="text"
            value={search}
            onChange={(e) => {
              setSearch(e.target.value);
              syncUrlParam("q", e.target.value);
            }}
            placeholder="Поиск по логину, серверу, имени..."
            className="h-[var(--control-sm)] w-[220px] rounded-[var(--radius-control)] border border-[var(--border-default)] bg-[var(--bg-surface)] px-2.5 text-[12px] text-[var(--text-primary)] placeholder:text-[var(--text-secondary)] focus:border-[var(--focus-ring)] focus:outline-none"
          />
        </div>
      ) : null}

      {pageTab === "execution" ? (
        <div className="pro-scroll min-h-0 flex-1 overflow-y-auto">
          <ExecutionQualityPanel brokerId={brokerFilter} />
        </div>
      ) : pageTab === "stop_out" ? (
        <div className="pro-scroll min-h-0 flex-1 overflow-y-auto">
          <StopOutStressPanel />
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col gap-[var(--panel-gap)] overflow-hidden">
          {/* Summary KPI Strip */}
          {loading && accounts.length === 0 ? (
            <div className="shrink-0">
              <KpiGridSkeleton count={5} />
            </div>
          ) : (
            <div className="grid shrink-0 grid-cols-2 gap-1 md:grid-cols-5">
              <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5">
                <div className="text-[10px] uppercase tracking-wider text-[var(--text-secondary)]">Суммарный баланс</div>
                <div className="mt-0.5 font-mono text-sm font-semibold text-[var(--text-primary)] tabular-nums">
                  {financials.length ? fmtUsd(totals.balance) : MISSING_VALUE}
                </div>
              </div>
              <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5">
                <div className="text-[10px] uppercase tracking-wider text-[var(--text-secondary)]">Суммарное эквити</div>
                <div className="mt-0.5 font-mono text-sm font-semibold text-[var(--text-primary)] tabular-nums">
                  {financials.length ? fmtUsd(totals.equity) : MISSING_VALUE}
                </div>
              </div>
              <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5">
                <div className="text-[10px] uppercase tracking-wider text-[var(--text-secondary)]">Плавающий PnL</div>
                <div
                  className={`mt-0.5 font-mono text-sm font-semibold tabular-nums ${
                    totals.floating >= 0 ? "text-[var(--color-profit)]" : "text-[var(--color-loss)]"
                  }`}
                >
                  {financials.length ? fmtSignedUsd(totals.floating) : MISSING_VALUE}
                </div>
              </div>
              <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5">
                <div className="text-[10px] uppercase tracking-wider text-[var(--text-secondary)]">Открытых позиций</div>
                <div className="mt-0.5 font-mono text-sm font-semibold text-[var(--text-primary)] tabular-nums">
                  {totals.openPos}
                </div>
              </div>
              <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5">
                <div className="text-[10px] uppercase tracking-wider text-[var(--text-secondary)]">Мосты MT5 онлайн</div>
                <div className="mt-0.5 font-mono text-sm font-semibold text-[var(--color-profit)] tabular-nums">
                  {totals.online} / {bridgeAccounts.length}
                </div>
              </div>
            </div>
          )}

          {/* Accounts Table */}
          {monitoringFailed && <p role="status" className="text-[12px] text-[var(--color-warning)]">{copy.listFailed}</p>}
          <DataTable<DirectoryAccount<AccountRow>>
            tableId="accounts-main"
            className="min-h-0"
            data={visibleAccounts}
            getRowId={(acc) => acc.id}
            loading={loading && accounts.length === 0}
            skeletonRows={5}
            emptyText={showArchivedAccounts ? "Архив счетов пуст" : "Нет счетов по выбранному фильтру"}
            searchable={false}
            paginate
            toolbarLeft={
              <SegmentedControl<"active" | "archive">
                size="sm"
                aria-label="Статус счетов"
                value={showArchivedAccounts ? "archive" : "active"}
                onChange={(next) => setShowArchivedAccounts(next === "archive")}
                items={[
                  { id: "active", label: `Активные (${activeAccounts.length})` },
                  { id: "archive", label: `Архив (${archivedAccounts.length})`, icon: <Archive className="size-3" /> },
                ]}
              />
            }
            onRowClick={selectAccount}
            rowClassName={(row) => isSelected(row) ? "bg-[var(--bg-toolbar)]" : ""}
            columns={accountDirectoryColumns<AccountRow>([
              {
                id: "display_label",
                header: "Счёт (Брокер)",
                sortable: true,
                sortValue: (acc) => acc.display_label || formatAccountWithBroker(acc),
                render: (acc) => {
                  const isSel = selectedId === acc.id;
                  return (
                    <div className="flex items-center gap-1.5">
                      <span className="text-[var(--text-secondary)]">
                        {isSel ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
                      </span>
                      <div>
                        <div className="flex items-center gap-1.5">
                          <span
                            className="inline-block size-2 shrink-0 rounded-[2px]"
                            style={{ backgroundColor: acc.broker_color || "#3B82F6" }}
                          />
                          <span className="font-mono font-semibold text-[var(--text-primary)] tabular-nums">
                            {acc.display_label || formatAccountWithBroker(acc)}
                          </span>
                          {acc.is_demo ? (
                            <span className="rounded-[2px] bg-[var(--bg-toolbar)] px-1 py-0.5 text-[9px] font-semibold text-[var(--color-warning)]">
                              DEMO
                            </span>
                          ) : null}
                        </div>
                        <div className="text-[11px] text-[var(--text-secondary)]">{acc.name}</div>
                      </div>
                    </div>
                  );
                },
              },
              {
                id: "mt5_server",
                header: "Сервер / Тип",
                sortable: true,
                sortValue: (acc) => acc.mt5_server,
                render: (acc) => (
                  <div className="text-[var(--text-secondary)]">
                    <div className="font-mono text-[11px]">{acc.mt5_server}</div>
                    <div className="text-[10px] text-[var(--text-secondary)]">
                      Trading Bridge · {acc.account_type} · {acc.currency} · 1:{acc.leverage}
                    </div>
                  </div>
                ),
              },
              {
                id: "terminal_connected",
                header: "Статус",
                sortable: true,
                sortValue: (acc) => (acc.terminal_connected ? 1 : 0),
                render: (acc) => {
                  const hbIso = acc.last_heartbeat_at || acc.last_seen_at;
                  const ageSec =
                    typeof acc.heartbeat_age_sec === "number"
                      ? acc.heartbeat_age_sec
                      : hbIso
                        ? Math.max(0, Math.floor((Date.now() - Date.parse(hbIso)) / 1000))
                        : null;
                  const fmtAge = (sec: number) => {
                    if (sec < 60) return `${sec}с назад`;
                    if (sec < 3600) return `${Math.floor(sec / 60)}м назад`;
                    if (sec < 86400) return `${Math.floor(sec / 3600)}ч назад`;
                    return `${Math.floor(sec / 86400)}д назад`;
                  };
                  const tooltip = acc.terminal_connected
                    ? `Мост · последний сигнал ${ageSec !== null ? fmtAge(ageSec) : "только что"}`
                    : ageSec !== null
                      ? `Мост офлайн · последний сигнал ${fmtAge(ageSec)}`
                      : "Мост офлайн · сигнал ещё не поступал";
                  const pingText =
                    acc.terminal_connected && typeof acc.last_ping_ms === "number" && acc.last_ping_ms > 0
                      ? `${acc.last_ping_ms}ms`
                      : "—";
                  const label = acc.terminal_connected
                    ? `Онлайн · ${pingText}`
                    : hbIso
                      ? "Офлайн · —"
                      : "Ожидает мост · —";
                  return (
                    <span
                      title={tooltip}
                      className={`inline-flex items-center gap-1 rounded-[2px] px-1.5 py-0.5 text-[10px] font-semibold tabular-nums ${
                        acc.terminal_connected
                          ? "bg-[var(--bg-flash-up)] text-[var(--color-profit)]"
                          : "bg-[var(--bg-toolbar)] text-[var(--text-secondary)]"
                      }`}
                    >
                      <span
                        className={`size-1.5 rounded-full ${acc.terminal_connected ? "bg-[var(--color-profit)]" : "bg-[var(--text-secondary)]"}`}
                      />
                      {label}
                    </span>
                  );
                },
              },
              {
                id: "last_balance_usd",
                header: "Баланс ($)",
                align: "right",
                numeric: true,
                sortable: true,
                sortValue: (acc) => acc.last_balance_usd,
                render: (acc) => {
                  const hasBal =
                    acc.has_balance ??
                    Boolean(acc.last_heartbeat_at || acc.last_seen_at || acc.last_balance_usd !== 0 || acc.last_equity_usd !== 0);
                  if (!hasBal) {
                    return <span className="font-mono text-[var(--text-secondary)] tabular-nums">—</span>;
                  }
                  const updIso = acc.balance_updated_at || acc.last_heartbeat_at || acc.last_seen_at;
                  const fmtDdMmHhMm = (iso?: string | null) => {
                    if (!iso) return "";
                    const d = new Date(iso);
                    if (Number.isNaN(d.getTime())) return "";
                    return `${String(d.getDate()).padStart(2, "0")}.${String(d.getMonth() + 1).padStart(2, "0")} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
                  };
                  const stamp = !acc.terminal_connected ? fmtDdMmHhMm(updIso) : "";
                  return (
                    <div className="flex flex-col items-end leading-tight tabular-nums">
                      <span className="font-mono text-[var(--text-primary)]">{fmtUsd(acc.last_balance_usd)}</span>
                      {stamp ? (
                        <span className="text-[9px] text-[var(--text-secondary)]">Офлайн · на {stamp}</span>
                      ) : null}
                    </div>
                  );
                },
              },
              {
                id: "last_equity_usd",
                header: "Эквити ($)",
                align: "right",
                numeric: true,
                sortable: true,
                sortValue: (acc) => acc.last_equity_usd,
                render: (acc) => {
                  const hasBal =
                    acc.has_balance ??
                    Boolean(acc.last_heartbeat_at || acc.last_seen_at || acc.last_balance_usd !== 0 || acc.last_equity_usd !== 0);
                  return (
                    <span className="font-mono font-medium text-[var(--text-primary)] tabular-nums">
                      {hasBal ? fmtUsd(acc.last_equity_usd) : "—"}
                    </span>
                  );
                },
              },
              {
                id: "last_floating_pnl_usd",
                header: "Плав. PnL ($)",
                align: "right",
                numeric: true,
                sortable: true,
                sortValue: (acc) => acc.last_floating_pnl_usd,
                render: (acc) => (
                  <span
                    className={`font-mono font-semibold tabular-nums ${
                      acc.last_floating_pnl_usd >= 0 ? "text-[var(--color-profit)]" : "text-[var(--color-loss)]"
                    }`}
                  >
                    {fmtSignedUsd(acc.last_floating_pnl_usd)}
                  </span>
                ),
              },
              {
                id: "open_positions_count",
                header: "Позиции / Лот",
                align: "right",
                numeric: true,
                sortable: true,
                sortValue: (acc) => acc.open_positions_count,
                render: (acc) => (
                  <span className="font-mono text-[var(--text-secondary)] tabular-nums">
                    {acc.open_positions_count} / {acc.open_volume_lots.toFixed(2)}
                  </span>
                ),
              },
              {
                id: "robots_count",
                header: "Роботы",
                align: "right",
                numeric: true,
                sortable: true,
                sortValue: (acc) => acc.robots_count ?? 0,
                render: (acc) => <span className="font-mono text-[var(--text-secondary)] tabular-nums">{acc.robots_count ?? 0}</span>,
              },
              {
                id: "actions",
                header: "",
                align: "right",
                render: (acc) => {
                  const accountTitle = acc.display_label || formatAccountWithBroker(acc) || acc.name;
                  return (
                    <div className="inline-flex items-center justify-end" onClick={(e) => e.stopPropagation()}>
                      <button
                        type="button"
                        title={`Действия: ${accountTitle}`}
                        aria-label={`Действия для ${accountTitle}`}
                        onClick={(e) =>
                          openMenu(
                            e,
                            [
                              {
                                id: "edit",
                                label: "Редактировать счёт",
                                icon: <Pencil className="size-3.5" />,
                                onSelect: () => openEditAccount(acc),
                              },
                              {
                                id: "download_set",
                                label: "Скачать .set для MT5",
                                icon: <Download className="size-3.5" />,
                                onSelect: () => setTwoFaAction({ kind: "download_set", account: acc }),
                              },
                              {
                                id: "reveal_key",
                                label: "Показать ключ моста (2FA)",
                                icon: <KeyRound className="size-3.5" />,
                                separatorBefore: true,
                                onSelect: () => setTwoFaAction({ kind: "reveal", account: acc }),
                              },
                              acc.is_archived
                                ? {
                                    id: "restore",
                                    label: "Восстановить из архива",
                                    icon: <ArchiveRestore className="size-3.5" />,
                                    onSelect: () => void handleArchiveAccount(acc, false),
                                  }
                                : {
                                    id: "archive",
                                    label: "В архив / Отключить",
                                    icon: <Archive className="size-3.5" />,
                                    onSelect: () => void handleArchiveAccount(acc, true),
                                  },
                              {
                                id: "delete",
                                label: "Удалить счёт",
                                icon: <Trash2 className="size-3.5" />,
                                danger: true,
                                separatorBefore: true,
                                onSelect: () => setDeleteAccTarget(acc),
                              },
                            ],
                            accountTitle,
                          )
                        }
                        className="inline-flex size-[var(--control-xs)] items-center justify-center rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:border-[var(--border-active)] hover:text-[var(--text-primary)]"
                      >
                        <MoreHorizontal className="size-3.5" />
                      </button>
                    </div>
                  );
                },
              },
            ], copy, monitorNow, selectedKey, selectAccount, fmtUsd, fmtSignedUsd)}
          />

          {/* External Broker & Crypto Read-Only Auto-Sync Accounts (IBKR Flex, Alpaca, Binance, Bybit, OKX) */}
          <div className="shrink-0">
            <ExternalBrokerAccountsSection />
          </div>

          {/* Inline Split-Panel Details on the SAME page */}
          {selectedMonitor && !selectedId ? (
            <section className="pro-scroll flex max-h-[42%] shrink-0 flex-col gap-2 overflow-y-auto rounded-[var(--radius-control)] border border-[var(--border-active)] bg-[var(--bg-surface)] p-3" aria-label={copy.manage}>
              <div className="flex items-center justify-between gap-2 border-b border-[var(--border-subtle)] pb-2">
                <h2 className="text-sm font-semibold">{selectedMonitor.name} · {selectedMonitor.login} · {selectedMonitor.server}</h2>
                <button type="button" aria-label={t.common.close} onClick={() => setSelectedId(null)}
                  className="inline-flex size-[var(--control-xs)] items-center justify-center rounded-[var(--radius-control)] text-[var(--text-secondary)] hover:bg-[var(--bg-toolbar)]">
                  <X className="size-4" />
                </button>
              </div>
              {monitorInspector}
              {selectedMonitor.account_id && selectedAccount?.ledger_enabled && (
                <LedgerSyncPanel key={selectedMonitor.account_id} accountId={selectedMonitor.account_id} />
              )}
            </section>
          ) : selectedId ? (
            <div className="pro-scroll flex max-h-[42%] shrink-0 flex-col gap-2 overflow-y-auto rounded-[4px] border border-[var(--border-active)] bg-[var(--bg-surface)] p-3">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] pb-2">
                <div className="flex items-center gap-2">
                  <span className="font-mono text-xs font-bold text-[var(--text-primary)]">
                    {detail?.display_label ?? "Детали счёта"}
                  </span>
                  {detail ? (
                    <span className="text-xs text-[var(--text-secondary)]">
                      {detail.name} · {detail.mt5_server} · Маржа: {detail.has_balance ? fmtUsd(detail.margin_usd) : MISSING_VALUE} · Свободно:{" "}
                      {detail.has_balance ? fmtUsd(detail.free_margin_usd) : MISSING_VALUE}
                    </span>
                  ) : null}
                </div>
                <div className="flex items-center gap-1.5">
                  {detail ? (
                    <>
                      <button
                        type="button"
                        onClick={() => setTwoFaAction({ kind: "reveal", account: detail })}
                        className="inline-flex h-[var(--control-sm)] items-center gap-1 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2 text-[11px] font-medium text-[var(--text-primary)] hover:border-[var(--border-active)]"
                      >
                        <KeyRound className="size-3" /> Показать ключ
                      </button>
                      <button
                        type="button"
                        onClick={() => setTwoFaAction({ kind: "download_set", account: detail })}
                        className="inline-flex h-[var(--control-sm)] items-center gap-1 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2 text-[11px] font-medium text-[var(--text-primary)] hover:border-[var(--border-active)]"
                      >
                        <Download className="size-3" /> Скачать .set (UTF-16LE)
                      </button>
                      <button
                        type="button"
                        onClick={() => setTwoFaAction({ kind: "rotate", account: detail })}
                        className="inline-flex h-[var(--control-sm)] items-center gap-1 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2 text-[11px] font-medium text-[var(--color-warning)] hover:border-[var(--border-active)]"
                      >
                        <RefreshCw className="size-3" /> Перевыпустить ключ
                      </button>
                    </>
                  ) : null}
                  <button
                    type="button"
                    onClick={() => setSelectedId(null)}
                    className="rounded-[4px] p-1 text-[var(--text-secondary)] hover:bg-[var(--bg-toolbar)] hover:text-[var(--text-primary)]"
                  >
                    <X className="size-4" />
                  </button>
                </div>
              </div>

              {monitorInspector}
              {detail?.id === selectedId && detail.ledger_enabled && <AccountBalanceLedger key={selectedId} accountId={selectedId} masked={ledgerPrivacy} />}
              <LedgerSyncPanel key={selectedId} accountId={selectedId} />

              {/* Scenario B: Breakdown by all symbols & robots on this account */}
              {detail && detail.symbol_breakdown.length > 0 ? (
                <div className="flex flex-wrap gap-1.5">
                  {detail.symbol_breakdown.map((sb) => (
                    <div
                      key={sb.symbol}
                      className="flex items-center gap-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2.5 py-1 text-[11px]"
                    >
                      <span className="font-mono font-semibold text-[var(--text-primary)]">{sb.symbol}</span>
                      <span className="font-mono text-[var(--text-secondary)] tabular-nums">
                        {sb.open_positions} поз. ({sb.open_lots.toFixed(2)} л.)
                      </span>
                      <span
                        className={`font-mono font-medium tabular-nums ${
                          sb.floating_pnl_usd + sb.realized_pnl_usd >= 0 ? "text-[var(--color-profit)]" : "text-[var(--color-loss)]"
                        }`}
                      >
                        {sb.realized_pnl_usd == null ? "—" : fmtSignedUsd(sb.floating_pnl_usd + sb.realized_pnl_usd)}
                      </span>
                      {sb.robots.length > 0 ? (
                        <span className="text-[10px] text-[var(--text-secondary)]">· {sb.robots.join(", ")}</span>
                      ) : null}
                    </div>
                  ))}
                </div>
              ) : null}

              {/* 3 Tabs inside Account Detail */}
              <div className="flex items-center gap-1 border-b border-[var(--border-subtle)] pb-1.5">
                {(
                  [
                    { id: "open", label: `Открытые позиции (${detail?.open_positions.length ?? 0})` },
                    { id: "closed", label: `Закрытые позиции (${detail?.closed_deals.length ?? 0})` },
                    { id: "robots", label: `Привязанные роботы (${detail?.robots.length ?? 0})` },
                  ] as const
                ).map((t) => (
                  <button
                    key={t.id}
                    type="button"
                    onClick={() => setDetailTab(t.id)}
                    className={`h-[var(--control-sm)] rounded-[4px] px-2.5 text-xs font-medium ${
                      detailTab === t.id
                        ? "bg-[var(--color-primary)] text-white"
                        : "text-[var(--text-secondary)] hover:bg-[var(--bg-toolbar)]"
                    }`}
                  >
                    {t.label}
                  </button>
                ))}
              </div>

              {detailLoading ? (
                <TableSkeleton rows={4} columns={7} />
              ) : detail && detailTab === "open" ? (
                <div className="overflow-x-auto">
                  <table className="w-full border-collapse text-xs">
                    <thead className="bg-[var(--bg-toolbar)] text-[10px] uppercase text-[var(--text-secondary)]">
                      <tr>
                        <th className="px-2.5 py-1.5 text-left">Тикет</th>
                        <th className="px-2.5 py-1.5 text-left">Символ</th>
                        <th className="px-2.5 py-1.5 text-left">Сторона</th>
                        <th className="px-2.5 py-1.5 text-right">Лот</th>
                        <th className="px-2.5 py-1.5 text-right">Вход → Текущая</th>
                        <th className="px-2.5 py-1.5 text-right">SL / TP</th>
                        <th className="px-2.5 py-1.5 text-right">MAE / MFE ($)</th>
                        <th className="px-2.5 py-1.5 text-right">Прибыль ($)</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[var(--border-subtle)] font-mono tabular-nums">
                      {detail.open_positions.length === 0 ? (
                        <tr>
                          <td colSpan={8} className="px-3 py-4 text-center font-sans text-[var(--text-secondary)]">
                            Нет открытых позиций
                          </td>
                        </tr>
                      ) : (
                        detail.open_positions.map((p) => (
                          <tr key={p.position_ticket}>
                            <td className="px-2.5 py-1.5 text-[var(--text-secondary)]">#{p.position_ticket}</td>
                            <td className="px-2.5 py-1.5 font-semibold text-[var(--text-primary)]">{p.symbol}</td>
                            <td className="px-2.5 py-1.5">
                              <span
                                className={`rounded-[2px] px-1.5 py-0.5 text-[10px] font-bold ${
                                  p.side === "BUY" ? "bg-[var(--bg-flash-up)] text-[var(--color-profit)]" : "bg-[var(--bg-flash-down)] text-[var(--color-loss)]"
                                }`}
                              >
                                {p.side}
                              </span>
                            </td>
                            <td className="px-2.5 py-1.5 text-right">{p.volume.toFixed(2)}</td>
                            <td className="px-2.5 py-1.5 text-right">
                              {p.open_price} → {p.current_price}
                            </td>
                            <td className="px-2.5 py-1.5 text-right text-[var(--text-secondary)]">
                              {p.sl || "—"} / {p.tp || "—"}
                            </td>
                            <td className="px-2.5 py-1.5 text-right">
                              <span className="text-[var(--color-loss)]">{fmtSignedUsd(p.mae_usd)}</span> /{" "}
                              <span className="text-[var(--color-profit)]">{fmtSignedUsd(p.mfe_usd)}</span>
                            </td>
                            <td
                              className={`px-2.5 py-1.5 text-right font-semibold ${
                                p.profit_usd >= 0 ? "text-[var(--color-profit)]" : "text-[var(--color-loss)]"
                              }`}
                            >
                              {fmtSignedUsd(p.profit_usd)}
                            </td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                </div>
              ) : detail && detailTab === "closed" ? (
                <div className="flex flex-col gap-2 lg:flex-row">
                  <div className="max-h-[340px] flex-1 overflow-auto">
                    <table className="w-full border-collapse text-xs">
                      <thead className="sticky top-0 bg-[var(--bg-toolbar)] text-[10px] uppercase text-[var(--text-secondary)]">
                        <tr>
                          <th className="px-2.5 py-1.5 text-left">Время (UTC)</th>
                          <th className="px-2.5 py-1.5 text-left">Символ</th>
                          <th className="px-2.5 py-1.5 text-left">Сторона</th>
                          <th className="px-2.5 py-1.5 text-right">Лот</th>
                          <th className="px-2.5 py-1.5 text-right">Цена</th>
                          <th className="px-2.5 py-1.5 text-right">Комиссия/Своп ($)</th>
                          <th className="px-2.5 py-1.5 text-right">Net PnL ($)</th>
                          <th className="px-2.5 py-1.5 text-right">Magic</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[var(--border-subtle)] font-mono tabular-nums">
                        {detail.closed_deals.length === 0 ? (
                          <tr>
                            <td colSpan={8} className="px-3 py-4 text-center font-sans text-[var(--text-secondary)]">
                              История закрытых сделок пуста
                            </td>
                          </tr>
                        ) : (
                          detail.closed_deals.map((d) => {
                            const matchedTrade =
                              accountTrades.find(
                                (t) =>
                                  t.id === d.id ||
                                  (Math.abs(t.close_time_msc - d.time_msc) < 2000 &&
                                    t.symbol === d.symbol &&
                                    Math.abs(t.net_pnl_usd - d.net_profit_usd) < 0.05),
                              ) ?? null;
                            const fallbackTrade: RoundTripTrade = matchedTrade ?? {
                              id: d.id,
                              account_id: detail.id,
                              account_name: detail.name,
                              account_login: detail.mt5_login,
                              broker_id: detail.broker_id,
                              broker_name: detail.broker_name,
                              account_display: detail.display_label,
                              currency: detail.currency,
                              position_id: d.mt5_deal_ticket,
                              symbol: d.symbol,
                              side: d.side === "BUY" ? "LONG" : "SHORT",
                              open_time_utc: new Date(d.time_msc).toISOString(),
                              close_time_utc: new Date(d.time_msc).toISOString(),
                              close_time_msc: d.time_msc,
                              duration_sec: 0,
                              volume_lots: d.volume,
                              entry_price: d.price,
                              exit_price: d.price,
                              gross_pnl_usd: d.net_profit_usd - d.commission_usd - d.swap_usd,
                              commission_usd: d.commission_usd,
                              swap_usd: d.swap_usd,
                              commission_swap_usd: d.commission_usd + d.swap_usd,
                              net_pnl_usd: d.net_profit_usd,
                              magic_number: d.magic_number,
                              robot_name:
                                detail.robots.find((r) => r.magic_number === d.magic_number)?.name ||
                                (d.magic_number === null ? MISSING_VALUE : d.magic_number > 0 ? `EA #${d.magic_number}` : "Ручная"),
                              notes: "",
                              tags: [],
                              rating: null,
                              comment: d.comment || "",
                            };
                            const isSelected = selectedTrade?.id === fallbackTrade.id;
                            return (
                              <tr
                                key={d.id}
                                onClick={() => setSelectedTrade(isSelected ? null : fallbackTrade)}
                                className={`cursor-pointer transition-colors hover:bg-[var(--bg-toolbar)] ${
                                  isSelected ? "bg-[var(--bg-toolbar)]" : ""
                                }`}
                              >
                                <td className="px-2.5 py-1.5 text-[var(--text-secondary)]">
                                  {new Date(d.time_msc).toISOString().slice(0, 19).replace("T", " ")}
                                </td>
                                <td className="px-2.5 py-1.5 font-semibold text-[var(--text-primary)]">{d.symbol}</td>
                                <td className="px-2.5 py-1.5">{d.side}</td>
                                <td className="px-2.5 py-1.5 text-right">{d.volume.toFixed(2)}</td>
                                <td className="px-2.5 py-1.5 text-right">{d.price}</td>
                                <td className="px-2.5 py-1.5 text-right text-[var(--text-secondary)]">
                                  {d.commission_usd == null || d.swap_usd == null ? "—" : fmtSignedUsd(d.commission_usd + d.swap_usd)}
                                </td>
                                <td
                                  className={`px-2.5 py-1.5 text-right font-semibold ${
                                    d.net_profit_usd >= 0 ? "text-[var(--color-profit)]" : "text-[var(--color-loss)]"
                                  }`}
                                >
                                  {d.net_profit_usd == null ? "—" : fmtSignedUsd(d.net_profit_usd)}
                                </td>
                                <td className="px-2.5 py-1.5 text-right text-[var(--text-secondary)]">
                                  {d.magic_number === null ? MISSING_VALUE : d.magic_number > 0 ? `#${d.magic_number}` : "Ручная"}
                                </td>
                              </tr>
                            );
                          })
                        )}
                      </tbody>
                    </table>
                  </div>
                  {selectedTrade ? (
                    <div className="w-full shrink-0 lg:w-[360px]">
                      <TradeExecutionInspector trade={selectedTrade} onClose={() => setSelectedTrade(null)} />
                    </div>
                  ) : null}
                </div>
              ) : detail && detailTab === "robots" ? (
                <div className="overflow-x-auto">
                  <table className="w-full border-collapse text-xs">
                    <thead className="bg-[var(--bg-toolbar)] text-[10px] uppercase text-[var(--text-secondary)]">
                      <tr>
                        <th className="px-2.5 py-1.5 text-left">Робот</th>
                        <th className="px-2.5 py-1.5 text-right">Magic</th>
                        <th className="px-2.5 py-1.5 text-left">Символ / ТФ</th>
                        <th className="px-2.5 py-1.5 text-left">Статус</th>
                        <th className="px-2.5 py-1.5 text-right">Задержка</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[var(--border-subtle)]">
                      {detail.robots.length === 0 ? (
                        <tr>
                          <td colSpan={5} className="px-3 py-4 text-center text-[var(--text-secondary)]">
                            К этому счёту не привязаны торговые роботы
                          </td>
                        </tr>
                      ) : (
                        detail.robots.map((r) => (
                          <tr key={r.id}>
                            <td className="px-2.5 py-1.5 font-medium text-[var(--text-primary)]">{r.name}</td>
                            <td className="px-2.5 py-1.5 text-right font-mono tabular-nums">#{r.magic_number}</td>
                            <td className="px-2.5 py-1.5 font-mono">
                              {r.symbol || "—"} {r.timeframe ? `· ${r.timeframe}` : ""}
                            </td>
                            <td className="px-2.5 py-1.5">
                              <span className="rounded-[2px] bg-[var(--bg-toolbar)] px-1.5 py-0.5 text-[10px] font-semibold">
                                {localizeRobotStatus(r.live_status)}
                              </span>
                            </td>
                            <td className="px-2.5 py-1.5 text-right font-mono tabular-nums">
                              {r.last_execution_ms} ms
                            </td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
      )}

      {/* Modal: Brokers CRUD */}
      <TerminalModal
        open={brokersModalOpen}
        onClose={() => setBrokersModalOpen(false)}
        title="Универсальные Брокеры MT5"
        size="lg"
      >
        <div className="flex flex-col gap-3">
          <div className="grid grid-cols-1 gap-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] p-2.5 md:grid-cols-12">
            <input
              type="text"
              placeholder="Название (напр. IC Markets, Exness, FTMO)"
              value={brokerForm.name}
              onChange={(e) => setBrokerForm((f) => ({ ...f, name: e.target.value }))}
              className="h-8 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 text-xs text-[var(--text-primary)] md:col-span-4"
            />
            <input
              type="text"
              placeholder="Короткий тег (ICM)"
              value={brokerForm.short_tag}
              onChange={(e) => setBrokerForm((f) => ({ ...f, short_tag: e.target.value.toUpperCase() }))}
              className="h-8 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 font-mono text-xs text-[var(--text-primary)] md:col-span-2"
            />
            <div className="flex items-center gap-1.5 md:col-span-2">
              <input
                type="color"
                value={brokerForm.color}
                onChange={(e) => setBrokerForm((f) => ({ ...f, color: e.target.value }))}
                className="h-8 w-10 cursor-pointer rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-0.5"
              />
              <span className="font-mono text-[11px] text-[var(--text-secondary)]">{brokerForm.color}</span>
            </div>
            <input
              type="text"
              placeholder="Заметка"
              value={brokerForm.notes}
              onChange={(e) => setBrokerForm((f) => ({ ...f, notes: e.target.value }))}
              className="h-8 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 text-xs text-[var(--text-primary)] md:col-span-4"
            />
            <div className="flex items-center justify-end gap-2 md:col-span-12">
              {editingBroker ? (
                <button
                  type="button"
                  onClick={() => {
                    setEditingBroker(null);
                    setBrokerForm({ name: "", short_tag: "", color: "#3B82F6", notes: "" });
                  }}
                  className="h-[var(--control-sm)] rounded-[4px] border border-[var(--border-subtle)] px-2.5 text-xs text-[var(--text-secondary)]"
                >
                  Отмена
                </button>
              ) : null}
              <button
                type="button"
                disabled={savingBroker}
                onClick={() => void handleSaveBroker()}
                className="h-[var(--control-sm)] rounded-[4px] bg-[var(--color-primary)] px-3 text-xs font-medium text-white disabled:opacity-50"
              >
                {editingBroker ? "Сохранить брокера" : "Добавить брокера"}
              </button>
            </div>
          </div>

          <div className="max-h-[300px] overflow-auto rounded-[4px] border border-[var(--border-subtle)]">
            <table className="w-full border-collapse text-xs">
              <thead className="sticky top-0 bg-[var(--bg-toolbar)] text-[10px] uppercase text-[var(--text-secondary)]">
                <tr>
                  <th className="px-2.5 py-2 text-left">Брокер</th>
                  <th className="px-2.5 py-2 text-left">Тег</th>
                  <th className="px-2.5 py-2 text-left">Заметка</th>
                  <th className="px-2.5 py-2 text-right">Счетов</th>
                  <th className="px-2.5 py-2 text-right">Действия</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border-subtle)]">
                {brokers.map((b) => (
                  <tr key={b.id}>
                    <td className="px-2.5 py-2 font-medium text-[var(--text-primary)]">
                      <div className="flex items-center gap-2">
                        <span className="size-2.5 rounded-[2px]" style={{ backgroundColor: b.color || "#3B82F6" }} />
                        {b.name}
                      </div>
                    </td>
                    <td className="px-2.5 py-2 font-mono text-[11px] text-[var(--text-secondary)]">{b.short_tag}</td>
                    <td className="px-2.5 py-2 text-[var(--text-secondary)]">{b.notes || "—"}</td>
                    <td className="px-2.5 py-2 text-right font-mono tabular-nums">{b.accounts_count}</td>
                    <td className="px-2.5 py-2 text-right">
                      <div className="inline-flex items-center gap-1">
                        <button
                          type="button"
                          onClick={() => {
                            setEditingBroker(b);
                            setBrokerForm({
                              name: b.name,
                              short_tag: b.short_tag,
                              color: b.color || "#3B82F6",
                              notes: b.notes || "",
                            });
                          }}
                          className="rounded-[4px] border border-[var(--border-subtle)] p-1 hover:bg-[var(--bg-toolbar)]"
                        >
                          <Pencil className="size-3" />
                        </button>
                        <button
                          type="button"
                          onClick={() => setDeleteBrokerTarget(b)}
                          className="rounded-[4px] border border-[var(--border-subtle)] p-1 text-[var(--color-loss)] hover:bg-[var(--bg-flash-down)]"
                        >
                          <Trash2 className="size-3" />
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </TerminalModal>

      {/* Modal: Create / Edit Account */}
      <TerminalModal
        open={accountModalOpen}
        onClose={() => setAccountModalOpen(false)}
        title={editingAccount ? `Редактировать счёт #${editingAccount.mt5_login}` : "Новый торговый счёт MT5"}
        size="md"
      >
        {!editingAccount && isAdmin && monitorCatalog && (monitorCatalog.monitoring_enabled ?? monitorCatalog.servers.length > 0) && (
          <SegmentedControl<"bridge" | "monitor"> aria-label={copy.type} value={monitorMode} onChange={setMonitorMode}
            items={[{ id: "bridge", label: "Trading Bridge" }, { id: "monitor", label: `MT5 · ${copy.monitorOnly}` }]} />
        )}
        {accountModalOpen && !editingAccount && isAdmin && monitorMode === "monitor" && monitorCatalog ? (
          <MonitorRegistrationForm catalog={monitorCatalog} onRegistered={handleRegistered} />
        ) : <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
          <div className="sm:col-span-2">
            <label className="mb-1 block text-[11px] font-medium text-[var(--text-secondary)]">Брокер</label>
            <DropSelect
              value={accForm.profile_id}
              onValueChange={(v) => setAccForm((f) => ({ ...f, profile_id: v }))}
              placeholder="Выберите брокера"
              options={brokers.map((b) => ({ value: b.id, label: b.name }))}
            />
          </div>
          <div className="sm:col-span-2">
            <label className="mb-1 block text-[11px] font-medium text-[var(--text-secondary)]">Название счёта</label>
            <input
              type="text"
              value={accForm.name}
              onChange={(e) => setAccForm((f) => ({ ...f, name: e.target.value }))}
              placeholder="Напр. Gold Pro USD"
              className="h-8 w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 text-xs text-[var(--text-primary)]"
            />
          </div>
          <div>
            <label className="mb-1 block text-[11px] font-medium text-[var(--text-secondary)]">MT5 Логин</label>
            <input
              type="text"
              disabled={Boolean(editingAccount)}
              value={accForm.mt5_login}
              onChange={(e) => setAccForm((f) => ({ ...f, mt5_login: e.target.value }))}
              placeholder="253752700"
              className="h-8 w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 font-mono text-xs text-[var(--text-primary)] disabled:opacity-60"
            />
          </div>
          <div>
            <label className="mb-1 block text-[11px] font-medium text-[var(--text-secondary)]">MT5 Сервер</label>
            <input
              type="text"
              value={accForm.mt5_server}
              onChange={(e) => setAccForm((f) => ({ ...f, mt5_server: e.target.value }))}
              placeholder="ICMarketsSC-MT5"
              className="h-8 w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 font-mono text-xs text-[var(--text-primary)]"
            />
          </div>
          <div>
            <label className="mb-1 block text-[11px] font-medium text-[var(--text-secondary)]">Тип счёта</label>
            <DropSelect
              value={accForm.account_type}
              onValueChange={(v) =>
                setAccForm((f) => ({
                  ...f,
                  account_type: v,
                  currency: v === "STANDARD_CENT" ? "USC" : f.currency === "USC" ? "USD" : f.currency,
                }))
              }
              options={[
                { value: "PRO", label: "PRO" },
                { value: "RAW_SPREAD", label: "RAW SPREAD" },
                { value: "STANDARD", label: "STANDARD" },
                { value: "STANDARD_CENT", label: "STANDARD CENT (USC ÷ 100)" },
                { value: "ZERO", label: "ZERO" },
              ]}
            />
          </div>
          <div>
            <label className="mb-1 block text-[11px] font-medium text-[var(--text-secondary)]">Валюта</label>
            <DropSelect
              value={accForm.currency}
              onValueChange={(v) =>
                setAccForm((f) => ({
                  ...f,
                  currency: v,
                  account_type:
                    v === "USC"
                      ? "STANDARD_CENT"
                      : f.account_type === "STANDARD_CENT"
                        ? "STANDARD"
                        : f.account_type,
                }))
              }
              options={
                accForm.account_type === "STANDARD_CENT"
                  ? [{ value: "USC", label: "USC (Центы ÷ 100)" }]
                  : [
                      { value: "USD", label: "USD (Доллары)" },
                      { value: "EUR", label: "EUR (Евро)" },
                      { value: "GBP", label: "GBP (Фунты)" },
                    ]
              }
            />
          </div>
          <div className="flex items-center justify-end gap-2 pt-2 sm:col-span-2">
            <button
              type="button"
              onClick={() => setAccountModalOpen(false)}
              className="h-8 rounded-[4px] border border-[var(--border-subtle)] px-3 text-xs text-[var(--text-secondary)]"
            >
              Отмена
            </button>
            <button
              type="button"
              disabled={savingAccount}
              onClick={() => void handleSaveAccount()}
              className="h-8 rounded-[4px] bg-[var(--color-primary)] px-3.5 text-xs font-medium text-white disabled:opacity-50"
            >
              {editingAccount ? "Сохранить" : "Создать счёт"}
            </button>
          </div>
        </div>}
      </TerminalModal>

      {/* Modal: Revealed Bridge Key (60s TTL) */}
      <TerminalModal
        open={Boolean(revealedKey)}
        onClose={() => setRevealedKey(null)}
        title={`Ключ подключения моста MT5 #${revealedKey?.mt5_login ?? ""}`}
        size="md"
      >
        {revealedKey ? (
          <div className="flex flex-col gap-3">
            <div className="flex items-center justify-between text-xs text-[var(--text-secondary)]">
              <span className="inline-flex items-center gap-1.5">
                <ShieldCheck className="size-4 text-[var(--color-profit)]" />
                Окно закроется автоматически через{" "}
                <strong className="font-mono text-[var(--text-primary)]">{revealedKey.secondsLeft}s</strong>
              </span>
            </div>
            <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5 font-mono text-xs break-all text-[var(--text-primary)]">
              {revealedKey.api_key}
            </div>
            <div className="flex flex-wrap items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => {
                  void navigator.clipboard.writeText(revealedKey.api_key);
                  setCopiedKey(true);
                  setTimeout(() => setCopiedKey(false), 1200);
                }}
                className="inline-flex h-8 items-center gap-1.5 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-3 text-xs font-medium text-[var(--text-primary)]"
              >
                {copiedKey ? <Check className="ht-copy-morph size-3.5 text-[var(--color-profit)]" /> : <Copy className="size-3.5" />}
                {copiedKey ? "Скопировано" : "Копировать ключ"}
              </button>
              <button
                type="button"
                onClick={() => {
                  const acc = accounts.find((a) => a.id === revealedKey.account_id);
                  if (acc) setTwoFaAction({ kind: "download_set", account: acc });
                }}
                className="inline-flex h-8 items-center gap-1.5 rounded-[4px] bg-[var(--color-primary)] px-3 text-xs font-medium text-white"
              >
                <Download className="size-3.5" />
                Скачать готовый .set для MT5
              </button>
            </div>
          </div>
        ) : null}
      </TerminalModal>

      {/* Unified 2FA Challenge */}
      <TwoFactorChallenge
        open={Boolean(twoFaAction)}
        onClose={() => {
          setTwoFaAction(null);
          setTwoFaError(null);
        }}
        title={
          twoFaAction?.kind === "reveal"
            ? "Показать ключ моста MT5"
            : twoFaAction?.kind === "download_set"
              ? "Скачать .set файл для MT5 (UTF-16LE)"
              : "Перевыпустить ключ моста MT5"
        }
        description="Критическая операция безопасности (записывается в Audit Log). Подтвердите действие через 2FA или Touch ID."
        loading={twoFaBusy}
        error={twoFaError}
        onVerify={execute2faAction}
      />

      {/* Confirm Delete Account */}
      <ConfirmDialog
        open={Boolean(deleteAccTarget)}
        onClose={() => setDeleteAccTarget(null)}
        title="Удалить торговый счёт?"
        description={`Счёт ${deleteAccTarget?.display_label ?? ""} и его привязанные роботы будут удалены.`}
        confirmLabel="Удалить счёт"
        destructive
        onConfirm={handleDeleteAccount}
      />

      {/* Confirm Delete Broker */}
      <ConfirmDialog
        open={Boolean(deleteBrokerTarget)}
        onClose={() => setDeleteBrokerTarget(null)}
        title="Удалить брокера?"
        description={`Брокер «${deleteBrokerTarget?.name ?? ""}» и связанные с ним счета будут удалены.`}
        confirmLabel="Удалить брокера"
        destructive
        onConfirm={handleDeleteBroker}
      />
      {contextMenuNode}
    </div>
  );
}
