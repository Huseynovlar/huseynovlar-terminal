import { isLiveDataFresh } from "../../../../../design-system/primitives/freshness.ts";

export const monitoringPath = "/accounts/monitoring";
export const monitoringPollMs = 5_000;

export type MonitorSource = "MT5_MONITORING" | "TRADING_BRIDGE";
export type AccountMode = "DEMO" | "REAL";

export interface MonitorServer {
  server: string;
  company: string;
  account_mode: AccountMode;
  broker_id?: "EXNESS";
  aliases: string[];
  admitted: boolean;
}

export interface MonitorCatalog {
  servers: string[];
  companies?: Record<string, string>;
  entries?: MonitorServer[];
  brokers?: { id: string; name: string }[];
  monitoring_enabled?: boolean;
  real_admission?: boolean;
}

export interface MonitorConnection {
  id: string;
  account_id: string | null;
  status_received_at_ms?: number;
  name: string;
  login: string;
  server: string;
  broker: string;
  broker_id: string | null;
  is_demo: boolean | null;
  actual: string;
  monitor_status?: string;
  allowed_actions?: MonitorAction[];
  desired: string;
  gateway_owner?: "NATIVE" | "LEGACY";
  captured_at_ms: number | null;
  financial?: {
    updated_at: string;
    currency: string | null;
    balance_usd: number | null;
    equity_usd: number | null;
    floating_pnl_usd: number | null;
    today_pnl_usd: number | null;
  } | null;
  history_error: string | null;
  history_from: number | null;
  history_until: number | null;
  history_paused: boolean;
  access_status: string | null;
  pending_source: MonitorSource | null;
  primary_source: MonitorSource | null;
  bridge_available: boolean;
  password_configured: boolean;
}

export interface MonitorRegistration {
  name: string;
  login: string;
  server: string;
}

export function registeredConnection(id: string, fields: MonitorRegistration, broker: string, mode: AccountMode): MonitorConnection {
  return {
    ...fields,
    id,
    broker,
    account_id: null,
    broker_id: null,
    is_demo: mode === "DEMO",
    gateway_owner: "NATIVE",
    allowed_actions: [],
    actual: "PROVISIONING",
    desired: "RUNNING",
    captured_at_ms: null,
    history_error: null,
    history_from: null,
    history_until: null,
    history_paused: false,
    access_status: null,
    pending_source: null,
    primary_source: null,
    bridge_available: false,
    password_configured: true,
  };
}

export interface AccountIdentity {
  id: string;
  name: string;
  mt5_login: string;
  mt5_server: string;
  broker_id: string;
  broker_name: string;
  display_label?: string;
  platform: string;
  is_demo: boolean;
  is_archived?: boolean;
  api_key_prefix: string;
}

export interface DirectoryAccount<T extends AccountIdentity> {
  id: string;
  account?: T;
  connection?: MonitorConnection;
}

export function mergeDirectory<T extends AccountIdentity>(
  accounts: T[],
  connections: MonitorConnection[],
): DirectoryAccount<T>[] {
  const byAccount = new Map(connections.filter((c) => c.account_id).map((c) => [c.account_id, c]));
  const existing = new Set(accounts.map((a) => a.id));
  return [
    ...accounts.map((account) => ({ id: account.id, account, connection: byAccount.get(account.id) })),
    ...connections
      .filter((c) => !c.account_id || !existing.has(c.account_id))
      .map((connection) => ({ id: connection.account_id ?? connection.id, connection })),
  ];
}

export function matchesDirectory<T extends AccountIdentity>(
  { id, account, connection }: DirectoryAccount<T>,
  env: "all" | "live" | "demo",
  brokerId: string,
  search: string,
  brokerName?: string,
): boolean {
  const demo = account?.is_demo ?? connection?.is_demo;
  if (demo != null && env !== "all" && demo !== (env === "demo")) return false;
  if (
    brokerId &&
    (account?.broker_id ??
      connection?.broker_id ??
      (connection?.broker.toLowerCase() === brokerName?.toLowerCase() ? brokerId : null)) !== brokerId
  )
    return false;
  const query = search.trim().toLowerCase();
  return (
    !query ||
    [
      id,
      account?.name,
      account?.mt5_login,
      account?.mt5_server,
      account?.platform,
      account?.broker_name,
      connection?.id,
      connection?.name,
      connection?.login,
      connection?.server,
      connection?.broker,
    ].some((value) => value?.toLowerCase().includes(query))
  );
}

export function connectionStatus(connection: MonitorConnection, nowMs = Date.now()): string {
  const state = connection.monitor_status ?? connection.actual;
  const receiving = state === "LIVE" || state === "SYNCING_HISTORY";
  return receiving && !isLiveDataFresh({ connected: true, lastUpdatedAt: connection.captured_at_ms, nowMs })
    ? "STALE"
    : state;
}

export interface FinancialAccount extends AccountIdentity {
  has_balance?: boolean;
  currency: string;
  balance_updated_at?: string | null;
  last_seen_at: string | null;
  terminal_connected: boolean;
  last_balance_usd: number;
  last_equity_usd: number;
  last_floating_pnl_usd: number;
}

export function monitoringFinancials({ connection, account }: DirectoryAccount<FinancialAccount>, nowMs = Date.now()) {
  const monitorPrimary = connection?.primary_source === "MT5_MONITORING";
  const latest = connection?.financial;
  const bridgeKnown = !monitorPrimary && account && account.api_key_prefix !== "monitor-only" && account.has_balance;
  const bridgeUpdatedAt = bridgeKnown ? account.balance_updated_at || account.last_seen_at : null;
  const observationTime = latest ? Date.parse(latest.updated_at) : null;
  const lastUpdatedAt = monitorPrimary ? observationTime : bridgeUpdatedAt ? Date.parse(bridgeUpdatedAt) : null;
  const status = connection && connectionStatus(connection, nowMs);
  const receiving = monitorPrimary
    ? status === "LIVE" || status === "SYNCING_HISTORY"
    : account?.terminal_connected === true;
  const fresh = isLiveDataFresh({ connected: receiving, lastUpdatedAt, nowMs });
  const currentUtcDay = Math.floor(nowMs / 86_400_000);
  const latestIsToday = observationTime != null && Math.floor(observationTime / 86_400_000) === currentUtcDay;

  return {
    lastUpdatedAt,
    stale: lastUpdatedAt != null && !fresh,
    balance: monitorPrimary ? (latest?.balance_usd ?? null) : bridgeKnown ? account.last_balance_usd : null,
    equity: monitorPrimary ? (latest?.equity_usd ?? null) : bridgeKnown ? account.last_equity_usd : null,
    floating: monitorPrimary ? (latest?.floating_pnl_usd ?? null) : bridgeKnown ? account.last_floating_pnl_usd : null,
    today: latestIsToday && (monitorPrimary || bridgeKnown) ? (latest?.today_pnl_usd ?? null) : null,
    currency: monitorPrimary ? (latest?.currency ?? null) : bridgeKnown ? account.currency : null,
  };
}

export type MonitorAction =
  | "start"
  | "stop"
  | "reconnect"
  | "resync"
  | "pause-history"
  | "resume-history"
  | "rotate"
  | "disconnect"
  | "delete"
  | "prefer-monitor"
  | "prefer-bridge";

export function availableMonitorActions(
  connection: MonitorConnection,
  isAdmin: boolean,
  nowMs = Date.now(),
): MonitorAction[] {
  if (!isAdmin) return [];
  if (connection.allowed_actions) {
    return connectionStatus(connection, nowMs) === "STALE"
      ? connection.allowed_actions.filter((action) => action !== "resync" && action !== "prefer-monitor")
      : connection.allowed_actions;
  }
  const running = connection.desired === "RUNNING";
  const live = connectionStatus(connection, nowMs) === "LIVE";
  const actions: MonitorAction[] = [];
  if (connection.password_configured) {
    actions.push(...(running ? (["stop", "reconnect"] as const) : (["start"] as const)));
    if (running && live) actions.push("resync");
    if (running || connection.history_paused)
      actions.push(connection.history_paused ? "resume-history" : "pause-history");
  }
  actions.push("rotate");
  if (connection.password_configured) actions.push("disconnect");
  if (connection.account_id && connection.bridge_available && !connection.pending_source) {
    if (connection.primary_source === "TRADING_BRIDGE" && live) actions.push("prefer-monitor");
    if (connection.primary_source === "MT5_MONITORING") actions.push("prefer-bridge");
  }
  return actions;
}

export function pollMonitoringDirectory(
  read: (signal: AbortSignal) => Promise<MonitorConnection[] | null>,
  receive: (rows: MonitorConnection[]) => void,
  fail: () => void,
) {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout>;
  async function poll() {
    try {
      const rows = await read(controller.signal);
      if (controller.signal.aborted) return;
      if (rows === null) {
        receive([]);
        return;
      }
      receive(rows);
    } catch {
      if (controller.signal.aborted) return;
      fail();
    }
    if (!controller.signal.aborted) timer = setTimeout(poll, monitoringPollMs);
  }
  void poll();
  return () => {
    controller.abort();
    clearTimeout(timer);
  };
}
