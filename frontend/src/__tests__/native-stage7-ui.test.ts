import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { replaceChartMarkersInWindow } from "../components/terminal/asset-deals-sync.ts";
import { updateOrderObservations } from "../components/terminal/pending-orders.ts";

import {
  availableMonitorActions,
  connectionStatus,
  type FinancialAccount,
  type MonitorConnection,
  matchesDirectory,
  mergeDirectory,
  monitoringFinancials,
  registeredConnection,
} from "../routes/(main)/dashboard/accounts/-components/monitor-directory.ts";
import { completedHistoryRange, historyExportBounds } from
  "../routes/(main)/dashboard/accounts/-components/monitor-history-dates.ts";

type Scenario = {
  first: string;
  second: string;
  pending: Record<string, MonitorConnection>;
  approved: Record<string, MonitorConnection>;
  accounts: FinancialAccount[];
  authFailure: Record<string, MonitorConnection>;
  recovered: Record<string, MonitorConnection>;
  disconnected: Record<string, MonitorConnection>;
};

const fixture = process.env.NATIVE_STAGE7_UI_FIXTURE;

test("diagnostic export uses completed UTC days with an inclusive 31-day limit", () => {
  const now = new Date("2026-12-11T22:00:00Z");
  assert.deepEqual(completedHistoryRange(1, now), { day: "2026-12-10", through: "2026-12-10" });
  assert.deepEqual(completedHistoryRange(7, now), { day: "2026-12-04", through: "2026-12-10" });
  assert.deepEqual(completedHistoryRange(30, now), { day: "2026-11-11", through: "2026-12-10" });
  assert.equal(historyExportBounds("2026-01-15", "2026-02-14", now).valid, true);
  assert.equal(historyExportBounds("2026-01-15", "2026-02-15", now).valid, false);
  assert.equal(historyExportBounds("2026-12-11", "", now).valid, false);
  assert.equal(historyExportBounds("2026-12-10", "2026-12-09", now).valid, false);
  assert.equal(historyExportBounds("1999-12-31", "", now).valid, false);
});

test("pending orders accept only fresh-cursor account projections and retain exact ticket identity", () => {
  const order = { ticket: 9007199254740992, ticket_key: "9007199254740993", symbol: "XAUUSDm",
    state: 1, type: 2, price_open: 2200, volume_current: 0.25 };
  const frame = { account_id: "a", financial_cursor: 4, ts: "2026-12-01T12:00:00Z",
    source: "MT5_MONITORING", terminal_connected: true, pending_orders: [order, { ...order, state: 4 }] };
  const initial = updateOrderObservations(new Map(), [frame, { ...frame, account_id: "b" }]);
  assert.deepEqual(initial.get("a")?.orders, [
    { ticket: "9007199254740993", symbol: "XAUUSDm", type: "BUY LIMIT", price: 2200, volume: 0.25 },
  ]);
  const after = updateOrderObservations(initial, [
    { ...frame, financial_cursor: 3, pending_orders: [] },
    { ...frame, financial_cursor: 5, source: "TRADING_BRIDGE" },
    frame,
  ]);
  assert.deepEqual(after.get("a")?.orders, []);
  assert.equal(after.get("b")?.orders.length, 1);
});

test("committed marker refresh clears only the affected account and time window", () => {
  const previous = [
    { id: "removed", account_id: "a", time_msc: 10 },
    { id: "different-account", account_id: "b", time_msc: 12 },
    { id: "exclusive-end", account_id: "a", time_msc: 20 },
  ];
  const incoming = [{ id: "corrected", account_id: "a", time_msc: 19 }];
  assert.deepEqual(
    replaceChartMarkersInWindow(previous, incoming, { from: 10, until: 20, accountId: "a" }, {}),
    [...previous.slice(1), ...incoming],
  );
});

test("Accounts & Brokers consumes the native Mock Gateway lifecycle and financial projections", {
  skip: fixture ? false : "run by the Stage 7 backend integration test",
}, async () => {
  assert.ok(fixture);
  const { first, second, pending, approved, accounts, authFailure, recovered, disconnected } = JSON.parse(
    readFileSync(fixture, "utf8"),
  ) as Scenario;

  const { login, name, server, broker } = pending[first];
  const optimistic = registeredConnection(first, { login, name, server }, broker, "DEMO");
  assert.equal(connectionStatus(optimistic), "PROVISIONING");
  assert.equal(monitoringFinancials(mergeDirectory([], [optimistic])[0]).balance, null);

  assert.equal(accounts.length, 2);
  const rows = mergeDirectory(accounts, Object.values(approved));
  assert.equal(rows.length, 2);
  const original = rows.find((row) => row.connection?.id === first);
  assert.ok(original);
  assert.ok(approved[first].account_id);
  assert.equal(original.id, approved[first].account_id);
  assert.equal(original.account?.id, original.id);
  const realAccount = rows.find((row) => row.connection?.id === second);
  assert.ok(realAccount);
  assert.equal(original.account?.is_demo, true);
  assert.equal(realAccount.account?.is_demo, false);
  assert.equal(matchesDirectory(original, "demo", "", ""), true);
  assert.equal(matchesDirectory(original, "live", "", ""), false);
  assert.equal(matchesDirectory(realAccount, "demo", "", ""), false);
  assert.equal(matchesDirectory(realAccount, "live", "", ""), true);
  assert.equal(approved[first].access_status, "INVESTOR_VERIFIED");
  const stamp = approved[first].captured_at_ms;
  assert.ok(stamp);
  assert.equal(connectionStatus(approved[first], stamp), "LIVE");
  assert.equal(monitoringFinancials(original, stamp).balance, 2.5);
  assert.equal(monitoringFinancials(original, stamp).currency, "USC");
  assert.equal(monitoringFinancials(original, stamp + 30_001).stale, true);

  assert.equal(connectionStatus(authFailure[first]), "BROKER_AUTH_FAILED");
  assert.ok(availableMonitorActions(authFailure[first], true).includes("rotate"));
  assert.deepEqual(availableMonitorActions(authFailure[first], false), []);
  assert.equal(approved[second].account_id, authFailure[second].account_id);
  assert.equal(connectionStatus(authFailure[second], authFailure[second].captured_at_ms ?? 0), "LIVE");

  const resumed = mergeDirectory(accounts, Object.values(recovered));
  assert.equal(resumed.length, 2);
  assert.equal(resumed.find((row) => row.connection?.id === first)?.id, original.id);
  assert.equal(connectionStatus(disconnected[first]), "DISCONNECTED");
  assert.deepEqual(availableMonitorActions(disconnected[first], true), ["delete", "rotate"]);
  assert.equal(connectionStatus(disconnected[second], disconnected[second].captured_at_ms ?? 0), "LIVE");

  // Render the existing form, table columns and Inspector with these same API
  // responses. Registration and mutations went through the real API fixture.
  await import("./helpers/tsx-node-loader.ts");
  const { createElement } = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { getDictionary } = await import("../framework/i18n/index.ts");
  const { accountDirectoryColumns } = await import(
    "../routes/(main)/dashboard/accounts/-components/monitor-columns.tsx"
  );
  const { MonitorRegistrationForm, MonitorConnectionInspector } = await import(
    "../routes/(main)/dashboard/accounts/-components/MonitorConnections.tsx"
  );
  const form = renderToStaticMarkup(createElement(MonitorRegistrationForm, {
    catalog: {
      servers: [server], real_admission: false,
      entries: [
        { server, company: broker, account_mode: "DEMO", aliases: [], admitted: true },
        { server: "Verified-Real", company: broker, account_mode: "REAL", aliases: [], admitted: true },
        { server: "Unknown-Real", company: broker, account_mode: "REAL", aliases: [], admitted: false },
      ],
    },
    onRegistered: () => {},
  }));
  assert.match(form, /name="login"/);
  assert.match(form, /name="investor_password"/);
  assert.match(form, /optgroup label="DEMO"/);
  assert.match(form, /optgroup label="REAL"/);
  assert.doesNotMatch(form, /Unknown-Real|name="name"/);
  assert.ok(form.includes(server));
  assert.ok(!form.includes("test-only-investor"));

  const inspector = (connection: MonitorConnection, now: number) =>
    renderToStaticMarkup(createElement(MonitorConnectionInspector, {
      connection, isAdmin: true, now, lastUpdatedAt: connection.captured_at_ms, ledgerEnabled: true,
      onChanged: () => {},
    }));
  assert.match(inspector(approved[first], stamp), /title="LIVE"/);
  assert.match(inspector(approved[first], stamp + 30_001), /title="STALE"/);
  assert.match(inspector(authFailure[first], stamp), /title="BROKER_AUTH_FAILED"/);
  assert.match(inspector(disconnected[first], stamp), /title="DISCONNECTED"/);
  assert.ok(inspector(disconnected[first], stamp).includes(getDictionary("ru").monitorActions.delete));

  const columns = accountDirectoryColumns(
    [{ id: "last_balance_usd", header: "Balance" }],
    getDictionary("en").monitorDirectory, stamp, first, () => {},
    (amount) => amount.toFixed(2), (amount) => amount.toFixed(2),
  );
  const balance = columns.find((column) => column.id === "last_balance_usd");
  assert.ok(balance?.render);
  assert.match(renderToStaticMarkup(balance.render(original, 0)), />2\.50</);
  assert.match(renderToStaticMarkup(balance.render(mergeDirectory([], [optimistic])[0], 0)), /—/);
});
