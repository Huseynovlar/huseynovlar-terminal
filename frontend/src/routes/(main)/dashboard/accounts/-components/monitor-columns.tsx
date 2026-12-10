import type { DataTableColumn } from "@/components/core";
import { MISSING_VALUE, TerminalButton } from "@/design-system";
import type { TranslationDict } from "@/framework/i18n";

import { type DirectoryAccount, type FinancialAccount, monitoringFinancials } from "./monitor-directory";
import { MonitorStatus, MonitorTime, sourceLabel } from "./MonitorConnections";

export function accountDirectoryColumns<T extends FinancialAccount>(
  bridgeColumns: DataTableColumn<T>[],
  copy: TranslationDict["monitorDirectory"],
  now: number,
  selectedKey: string | null,
  select: (row: DirectoryAccount<T>) => void,
  formatMoney: (amount: number) => string,
  formatSigned: (amount: number) => string,
): DataTableColumn<DirectoryAccount<T>>[] {
  type Row = DirectoryAccount<T>;
  const isMonitoring = (row: Row) => Boolean(row.connection) || row.account?.api_key_prefix === "monitor-only";
  const column = (original: DataTableColumn<T>): DataTableColumn<Row> => {
    const { accessor, render, sortValue, exportValue, ...spec } = original;
    const bridgeValue = (account: T) =>
      accessor ? accessor(account) : (account as unknown as Record<string, unknown>)[original.id];
    return {
      ...spec,
      accessor: (row) => (row.account ? bridgeValue(row.account) : undefined),
      render: (row, index) => (row.account ? render?.(row.account, index) : MISSING_VALUE),
      sortValue: (row) => (row.account ? (sortValue ? sortValue(row.account) : bridgeValue(row.account)) : undefined),
      exportValue: exportValue ? (row) => (row.account ? exportValue(row.account) : undefined) : undefined,
    };
  };
  function money(value: number | null, signed = false) {
    return (
      <span className="font-mono tabular-nums">
        {value == null ? MISSING_VALUE : (signed ? formatSigned : formatMoney)(value)}
      </span>
    );
  }
  const columns = bridgeColumns.map((original): DataTableColumn<Row> => {
    const fallback = column(original);
    switch (original.id) {
      case "display_label":
        return {
          ...fallback,
          exportValue: (row) =>
            row.connection
              ? `${row.connection.name} · ${row.connection.login} · ${row.connection.broker}`
              : row.account?.display_label,
          sortValue: (row) => row.connection?.name ?? fallback.sortValue?.(row),
          render: (row, index) =>
            row.connection ? (
              <div>
                <div className="font-medium text-[var(--text-primary)]">{row.connection.name}</div>
                <div className="text-[11px] text-[var(--text-secondary)]">
                  {row.connection.login} · {row.connection.broker}
                </div>
              </div>
            ) : (
              fallback.render?.(row, index)
            ),
        };
      case "mt5_server":
        return {
          ...fallback,
          exportValue: (row) => row.connection?.server ?? row.account?.mt5_server,
          sortValue: (row) => row.connection?.server ?? fallback.sortValue?.(row),
          render: (row, index) =>
            isMonitoring(row) ? (
              <div className="text-[11px] text-[var(--text-secondary)]">
                <div className="font-mono">{row.connection?.server ?? row.account?.mt5_server}</div>
                <div>
                  {row.connection?.bridge_available
                    ? "Trading Bridge · MT5 Monitoring"
                    : `MT5 Monitoring · ${copy.monitorOnly}`}
                </div>
              </div>
            ) : (
              fallback.render?.(row, index)
            ),
        };
      case "terminal_connected":
        return {
          ...fallback,
          exportValue: (row) => row.connection?.actual ?? row.account?.terminal_connected,
          sortValue: (row) => row.connection?.actual ?? String(fallback.sortValue?.(row) ?? ""),
          render: (row, index) =>
            row.connection ? (
              <MonitorStatus connection={row.connection} now={now} />
            ) : isMonitoring(row) ? (
              MISSING_VALUE
            ) : (
              fallback.render?.(row, index)
            ),
        };
      case "last_balance_usd":
      case "last_equity_usd":
      case "last_floating_pnl_usd": {
        const id = original.id;
        const field = id === "last_balance_usd" ? "balance" : id === "last_equity_usd" ? "equity" : "floating";
        return {
          ...fallback,
          exportValue: (row) => (isMonitoring(row) ? monitoringFinancials(row, now)[field] : row.account?.[id]),
          sortValue: (row) => (isMonitoring(row) ? monitoringFinancials(row, now)[field] : fallback.sortValue?.(row)),
          render: (row, index) =>
            isMonitoring(row)
              ? money(monitoringFinancials(row, now)[field], field === "floating")
              : fallback.render?.(row, index),
        };
      }
      case "actions":
        return {
          ...fallback,
          render: (row, index) =>
            row.connection && !row.connection.bridge_available ? (
              <TerminalButton
                size="xs"
                variant="ghost"
                aria-expanded={selectedKey === row.connection.id}
                onClick={(event) => {
                  event.stopPropagation();
                  select(row);
                }}
              >
                {copy.manage}
              </TerminalButton>
            ) : row.account?.api_key_prefix === "monitor-only" ? null : (
              fallback.render?.(row, index)
            ),
        };
      default:
        return fallback;
    }
  });

  const provenance: DataTableColumn<Row>[] = [
    {
      id: "today_pnl_usd",
      header: "Today P&L ($)",
      align: "right",
      numeric: true,
      sortable: true,
      sortValue: (row) => monitoringFinancials(row, now).today,
      exportValue: (row) => monitoringFinancials(row, now).today,
      render: (row) => money(monitoringFinancials(row, now).today, true),
    },
    {
      id: "currency",
      header: copy.currency,
      sortable: true,
      sortValue: (row) => (isMonitoring(row) ? monitoringFinancials(row, now).currency : row.account?.currency),
      exportValue: (row) => (isMonitoring(row) ? monitoringFinancials(row, now).currency : row.account?.currency),
      render: (row) =>
        (isMonitoring(row) ? monitoringFinancials(row, now).currency : row.account?.currency) ?? MISSING_VALUE,
    },
    {
      id: "last_update",
      header: copy.lastUpdate,
      sortable: true,
      sortValue: (row) => monitoringFinancials(row, now).lastUpdatedAt,
      exportValue: (row) => {
        const time = monitoringFinancials(row, now).lastUpdatedAt;
        return time != null && Number.isFinite(time) ? new Date(time).toISOString() : undefined;
      },
      render: (row) => {
        const { lastUpdatedAt, stale } = monitoringFinancials(row, now);
        return (
          <span className={stale ? "text-[var(--color-warning)]" : "text-[var(--text-secondary)]"}>
            <MonitorTime ms={lastUpdatedAt} />
            {stale ? " · STALE" : null}
          </span>
        );
      },
    },
    {
      id: "primary_source",
      header: copy.primarySource,
      sortable: true,
      sortValue: (row) =>
        row.connection
          ? row.connection.primary_source
          : row.account?.api_key_prefix === "monitor-only"
            ? null
            : "TRADING_BRIDGE",
      exportValue: (row) =>
        row.connection?.primary_source ??
        (row.connection || row.account?.api_key_prefix === "monitor-only" ? null : "TRADING_BRIDGE"),
      render: (row) =>
        sourceLabel(
          row.connection
            ? row.connection.primary_source
            : row.account?.api_key_prefix === "monitor-only"
              ? null
              : "TRADING_BRIDGE",
        ),
    },
  ];
  columns.splice(
    columns.findIndex((item) => item.id === "open_positions_count"),
    0,
    ...provenance,
  );
  return columns;
}
