import assert from "node:assert/strict";
import { test } from "node:test";

import {
  availableMonitorActions,
  connectionStatus,
  type FinancialAccount,
  matchesDirectory,
  mergeDirectory,
  monitoringFinancials,
  monitoringPollMs,
  type MonitorConnection,
  pollMonitoringDirectory,
  registeredConnection,
} from "../routes/(main)/dashboard/accounts/-components/monitor-directory.ts";

const stamp = Date.parse("2026-12-10T12:00:00Z");
const registration = registeredConnection(
  "connection-id",
  {
    name: "Exness Cent",
    login: "1234",
    server: "Exness-MT5",
  },
  "Exness",
  "REAL",
);
const bridge: FinancialAccount = {
  id: "account-id",
  name: "Existing Bridge account",
  mt5_login: "1234",
  mt5_server: "Exness-MT5",
  platform: "MT5",
  broker_id: "broker-id",
  broker_name: "Exness",
  is_demo: false,
  api_key_prefix: "bridge-key",
  has_balance: true,
  currency: "USD",
  last_seen_at: new Date(stamp).toISOString(),
  terminal_connected: true,
  last_balance_usd: 100,
  last_equity_usd: 120,
  last_floating_pnl_usd: 20,
};
const monitorOnly = {
  ...registration,
  account_id: bridge.id,
  primary_source: "MT5_MONITORING",
  actual: "LIVE",
  captured_at_ms: stamp,
  financial: {
    updated_at: new Date(stamp).toISOString(),
    currency: "USC",
    balance_usd: 0,
    equity_usd: 0,
    floating_pnl_usd: 0,
    today_pnl_usd: 0,
  },
} as const;

test("accepted registration appears under the connection UUID before a snapshot or account exists", () => {
  const [row] = mergeDirectory([], [registration]);
  assert.equal(row.id, registration.id);
  assert.equal(row.connection?.account_id, null);
  assert.equal(connectionStatus(registration, stamp), "PROVISIONING");
  assert.deepEqual(monitoringFinancials(row, stamp), {
    lastUpdatedAt: null,
    stale: false,
    balance: null,
    equity: null,
    floating: null,
    today: null,
    currency: null,
  });
  assert.equal(matchesDirectory(row, "live", "broker-id", "1234", "Exness"), true);
});

test("bootstrap failure remains a selectable registration without financial data", () => {
  const failure: MonitorConnection = {
    ...registration, actual: "TERMINAL_BOOTSTRAP_FAILED",
    allowed_actions: ["stop", "disconnect", "rotate", "reconnect"],
  };
  const [row] = mergeDirectory([], [failure]);
  assert.equal(connectionStatus(failure, stamp), "TERMINAL_BOOTSTRAP_FAILED");
  assert.equal(row.id, registration.id);
  assert.equal(monitoringFinancials(row, stamp).balance, null);
  assert.ok(availableMonitorActions(failure, true, stamp).includes("reconnect"));
});

test("canonical UUID replaces the registration UUID and joins the existing Bridge record exactly once", () => {
  const linked = {
    ...registration,
    account_id: bridge.id,
    primary_source: "TRADING_BRIDGE",
    bridge_available: true,
  } as const;
  const [waiting] = mergeDirectory([], [linked]);
  assert.equal(waiting.id, bridge.id);
  assert.equal(waiting.connection?.id, registration.id);
  const rows = mergeDirectory([bridge], [linked]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].account, bridge);
  assert.equal(rows[0].connection, linked);
  assert.equal(monitoringFinancials(rows[0], stamp).balance, 100);
  assert.equal(matchesDirectory(rows[0], "live", "broker-id", "Exness Cent"), true);
  assert.equal(matchesDirectory(rows[0], "demo", "broker-id", "Exness Cent"), false);
});

test("unknown amounts stay empty, while observed zero and stale snapshots retain their values", () => {
  const canonicalWithoutSnapshot = { ...monitorOnly, financial: null, captured_at_ms: null };
  const monitorAccount = { ...bridge, api_key_prefix: "monitor-only" };
  assert.equal(
    monitoringFinancials(mergeDirectory([monitorAccount], [canonicalWithoutSnapshot])[0], stamp).balance,
    null,
  );
  const [row] = mergeDirectory([monitorAccount], [monitorOnly]);
  assert.equal(connectionStatus(monitorOnly, stamp), "LIVE");
  assert.equal(monitoringFinancials(row, stamp).balance, 0);
  assert.equal(monitoringFinancials(row, stamp).today, 0);
  assert.equal(connectionStatus(monitorOnly, stamp + 30_001), "STALE");
  const outdated = monitoringFinancials(row, stamp + 86_400_000);
  assert.equal(outdated.stale, true);
  assert.equal(outdated.lastUpdatedAt, stamp);
  assert.equal(outdated.balance, 0);
  assert.equal(outdated.today, null);
});

test("lifecycle controls respect administrator access, current state, and source availability", () => {
  const existing = { ...registration, allowed_actions: undefined };
  assert.deepEqual(availableMonitorActions(existing, false), []);
  assert.deepEqual(availableMonitorActions(existing, true), [
    "stop",
    "reconnect",
    "pause-history",
    "rotate",
    "disconnect",
  ]);
  const stopped = { ...existing, desired: "STOPPED", actual: "STOPPED", history_paused: true };
  assert.deepEqual(availableMonitorActions(stopped, true), ["start", "resume-history", "rotate", "disconnect"]);
  assert.deepEqual(availableMonitorActions({ ...stopped, password_configured: false }, true), ["rotate"]);
  const dual = { ...monitorOnly, allowed_actions: undefined, bridge_available: true, primary_source: "TRADING_BRIDGE" } as const;
  assert.ok(availableMonitorActions(dual, true, stamp).includes("prefer-monitor"));
  assert.ok(availableMonitorActions(dual, true, stamp).includes("resync"));
  assert.ok(!availableMonitorActions(dual, true, stamp + 30_001).includes("resync"));
  assert.ok(
    !availableMonitorActions({ ...dual, pending_source: "MT5_MONITORING" }, true, stamp).includes("prefer-monitor"),
  );
  assert.ok(
    availableMonitorActions({ ...dual, primary_source: "MT5_MONITORING" }, true, stamp).includes("prefer-bridge"),
  );
  assert.ok(!availableMonitorActions(monitorOnly, true, stamp).includes("prefer-bridge"));
});

test("diagnostic and archived lifecycle actions use the Backend decision", () => {
  const diagnostic: MonitorConnection = {
    ...registration, actual: "DIAGNOSTIC_OBSERVATION",
    monitor_status: "DIAGNOSTIC_OBSERVATION", allowed_actions: ["stop", "disconnect"],
  };
  assert.deepEqual(availableMonitorActions(diagnostic, true), ["stop", "disconnect"]);
  assert.deepEqual(availableMonitorActions(diagnostic, false), []);
  const stopped: MonitorConnection = {
    ...diagnostic, desired: "STOPPED", password_configured: false, monitor_status: "DISCONNECTED",
    allowed_actions: ["delete", "rotate"],
  };
  assert.equal(connectionStatus(stopped, stamp), "DISCONNECTED");
  assert.deepEqual(availableMonitorActions(stopped, true), ["delete", "rotate"]);
  assert.deepEqual(availableMonitorActions({ ...stopped, monitor_status: "ARCHIVED", allowed_actions: [] }, true), []);
});

test("polling delivers new backend states, reports transient failures, and stops on cleanup", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const statuses: string[] = [];
  let callCount = 0;
  const stop = pollMonitoringDirectory(
    async () => {
      callCount += 1;
      if (callCount === 2) throw new Error("Temporary failure");
      return [callCount === 1 ? registration : monitorOnly];
    },
    (rows) => statuses.push(rows[0].actual),
    () => statuses.push("retry"),
  );
  await Promise.resolve();
  context.mock.timers.tick(monitoringPollMs);
  await Promise.resolve();
  context.mock.timers.tick(monitoringPollMs);
  await Promise.resolve();
  stop();
  context.mock.timers.tick(monitoringPollMs);
  assert.deepEqual(statuses, ["PROVISIONING", "retry", "LIVE"]);
});

test("refresh cancels an older response before it can replace the optimistic registration", async () => {
  let complete!: (rows: (typeof registration)[]) => void;
  const pending = new Promise<(typeof registration)[]>((resolve) => {
    complete = resolve;
  });
  const stop = pollMonitoringDirectory(
    () => pending,
    () => assert.fail("cancelled response applied"),
    () => {},
  );
  stop();
  complete([]);
  await Promise.resolve();
});

test("Bridge-only rows retain identity, balances and archive filtering metadata", () => {
  const archived = { ...bridge, id: "archived", is_archived: true };
  const rows = mergeDirectory([bridge, archived], []);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].account, bridge);
  assert.equal(rows[0].connection, undefined);
  assert.equal(rows[1].account?.is_archived, true);
  assert.equal(monitoringFinancials(rows[0], stamp).balance, 100);
  assert.equal(matchesDirectory(rows[0], "live", "broker-id", "Existing Bridge"), true);
});
