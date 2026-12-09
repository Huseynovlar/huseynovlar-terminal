import { useCallback, useEffect, useMemo, useState } from "react";

import { createFileRoute } from "@tanstack/react-router";
import { AlertTriangle, Download, History, Search, ShieldCheck } from "lucide-react";

import {
  DataTable,
  type DataTableColumn,
  DropSelect,
  PageHeader,
  SegmentedTabs,
  SplitViewInspector,
} from "@/components/core";
import { DEFAULT_PAGE_SIZE, PagerBar } from "@/components/ui/pager-bar";
import { notify } from "@/components/ui/toast";
import { apiRequestPaged } from "@/framework/api-client";
import { useI18n } from "@/framework/i18n";
import { formatTerminalDateTime } from "@/framework/use-utc-clock";
import { type ErrorLogEntry, getErrorLogEntries, subscribeErrorLog } from "@/lib/error-logger";
import { exportFile } from "@/lib/export-file";

export const Route = createFileRoute("/(main)/dashboard/audit/")({
  component: AllLogsAndAuditPage,
});

interface AuditEntry {
  id: string;
  user_id?: string | null;
  user_name?: string;
  username?: string;
  action: string;
  action_label?: Record<string, string>;
  resource_type?: string;
  resource_id?: string;
  target_entity?: string;
  verification_method?: string;
  status?: string;
  client_type?: string;
  ip_address?: string;
  user_agent?: string;
  details?: Record<string, unknown>;
  diff_json?: Record<string, unknown>;
  created_at?: string;
}

type LogsTab = "audit" | "errors" | "logins";

function AllLogsAndAuditPage() {
  const { language } = useI18n();
  const [activeTab, setActiveTab] = useState<LogsTab>("audit");
  const [rows, setRows] = useState<AuditEntry[]>([]);
  const [loginRows, setLoginRows] = useState<AuditEntry[]>([]);
  const [errorRows, setErrorRows] = useState<ErrorLogEntry[]>(() => getErrorLogEntries());
  const [selectedEntry, setSelectedEntry] = useState<AuditEntry | null>(null);
  const [q, setQ] = useState("");
  const [verificationFilter, setVerificationFilter] = useState("");
  const [statusFilter, setStatusFilter] = useState("");
  const [loading, setLoading] = useState(true);
  const [page, setPage] = useState(1);
  const [total, setTotal] = useState(0);

  useEffect(() => {
    return subscribeErrorLog(() => setErrorRows(getErrorLogEntries()));
  }, []);

  const loadAudit = useCallback(async () => {
    setLoading(true);
    try {
      const params = new URLSearchParams();
      if (q.trim()) params.set("q", q.trim());
      if (verificationFilter) params.set("verification_method", verificationFilter);
      if (statusFilter) params.set("status", statusFilter);
      const qs = params.toString() ? `?${params.toString()}` : "";
      if (activeTab === "audit") {
        const res = await apiRequestPaged<AuditEntry>(`/audit${qs}`, page, DEFAULT_PAGE_SIZE);
        setRows(res.items);
        setTotal(res.total);
      } else if (activeTab === "logins") {
        const loginQs = q.trim() ? `?q=${encodeURIComponent(q.trim())}` : "";
        const res = await apiRequestPaged<AuditEntry>(`/auth/login-history${loginQs}`, page, DEFAULT_PAGE_SIZE);
        setLoginRows(res.items);
        setTotal(res.total);
      }
    } catch (err) {
      notify.error("Ошибка загрузки логов", err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [activeTab, q, verificationFilter, statusFilter, page]);

  useEffect(() => {
    if (activeTab !== "errors") {
      void loadAudit();
    } else {
      setLoading(false);
    }
  }, [activeTab, loadAudit]);

  const filteredErrors = useMemo(() => {
    const ql = q.trim().toLowerCase();
    if (!ql) return errorRows;
    return errorRows.filter(
      (e) =>
        e.message.toLowerCase().includes(ql) ||
        e.category.toLowerCase().includes(ql) ||
        e.route.toLowerCase().includes(ql) ||
        (e.context || "").toLowerCase().includes(ql),
    );
  }, [errorRows, q]);

  const handleExportCsv = () => {
    const source = activeTab === "logins" ? loginRows : rows;
    const header = "id,created_at_utc,user_name,action,target_entity,verification_method,status,client_type,ip_address";
    const lines = source.map((r) =>
      [
        r.id,
        r.created_at || "",
        (r.user_name || r.username || "System").replace(/,/g, " "),
        r.action,
        (r.target_entity || `${r.resource_type || ""}:${r.resource_id || ""}`).replace(/,/g, " "),
        r.verification_method || "Password",
        r.status || "Успешно",
        r.client_type || "Сайт",
        r.ip_address || "",
      ].join(","),
    );
    void exportFile([header, ...lines].join("\n"), `huseynovlar-${activeTab}-log.csv`, "text/csv;charset=utf-8");
  };

  const auditColumns = useMemo<DataTableColumn<AuditEntry>[]>(
    () => [
      {
        id: "id",
        header: "ID",
        label: "ID",
        defaultWidth: 84,
        render: (r) => (
          <span className="font-mono text-[11px] text-[var(--text-secondary)] tabular-nums">
            {String(r.id).slice(0, 8)}
          </span>
        ),
        exportValue: (r) => r.id,
      },
      {
        id: "created_at",
        header: "Время (UTC)",
        label: "Время (UTC)",
        sortable: true,
        render: (r) => (
          <span className="font-mono text-[11px] text-[var(--text-secondary)] tabular-nums">
            {r.created_at ? formatTerminalDateTime(r.created_at, { timezone: "UTC" }) : "—"}
          </span>
        ),
        exportValue: (r) => r.created_at || "",
      },
      {
        id: "user_name",
        header: "Пользователь",
        label: "Пользователь",
        sortable: true,
        render: (r) => (
          <span className="font-medium text-[var(--text-primary)]">{r.user_name || r.username || "Система"}</span>
        ),
        exportValue: (r) => r.user_name || r.username || "Система",
      },
      {
        id: "action",
        header: "Действие",
        label: "Действие",
        sortable: true,
        render: (r) => (
          <span className="text-[var(--text-primary)]">
            {r.action_label?.[language] || r.action_label?.ru || r.action}
          </span>
        ),
        exportValue: (r) => r.action_label?.[language] || r.action,
      },
      {
        id: "target_entity",
        header: "Объект",
        label: "Объект",
        render: (r) => (
          <span className="font-mono text-[11px] text-[var(--text-secondary)]">
            {r.target_entity || (r.resource_type ? `${r.resource_type}:${r.resource_id || ""}` : "—")}
          </span>
        ),
        exportValue: (r) => r.target_entity || `${r.resource_type || ""}:${r.resource_id || ""}`,
      },
      {
        id: "verification_method",
        header: "Подтверждение",
        label: "Подтверждение",
        sortable: true,
        render: (r) => (
          <span className="font-mono text-[11px] text-[var(--text-secondary)]">
            {r.verification_method || "Password"}
          </span>
        ),
        exportValue: (r) => r.verification_method || "Password",
      },
      {
        id: "ip_address",
        header: "IP / Клиент",
        label: "IP / Клиент",
        render: (r) => (
          <span className="font-mono text-[11px] text-[var(--text-secondary)] tabular-nums">
            {r.ip_address || "—"} · {r.client_type || "Сайт"}
          </span>
        ),
        exportValue: (r) => `${r.ip_address || ""} ${r.client_type || ""}`,
      },
      {
        id: "status",
        header: "Статус",
        label: "Статус",
        align: "right",
        sortable: true,
        render: (r) => {
          const denied = r.status === "Отклонено" || r.action.includes("fail");
          return (
            <span
              className="inline-block rounded-[2px] px-1.5 py-0.5 font-mono text-[10px] font-semibold"
              style={{
                color: denied ? "var(--color-loss)" : "var(--color-profit)",
                backgroundColor: denied ? "var(--bg-flash-down)" : "var(--bg-flash-up)",
              }}
            >
              {denied ? "Отклонено" : r.status || "Успешно"}
            </span>
          );
        },
        exportValue: (r) => r.status || "Успешно",
      },
    ],
    [language],
  );

  const errorColumns = useMemo<DataTableColumn<ErrorLogEntry>[]>(
    () => [
      {
        id: "id",
        header: "ID",
        label: "ID",
        defaultWidth: 88,
        render: (e) => (
          <span className="font-mono text-[11px] text-[var(--text-secondary)] tabular-nums">{e.id.slice(0, 10)}</span>
        ),
        exportValue: (e) => e.id,
      },
      {
        id: "timestamp_utc",
        header: "Время (UTC)",
        label: "Время (UTC)",
        sortable: true,
        render: (e) => (
          <span className="font-mono text-[11px] text-[var(--text-secondary)] tabular-nums">
            {formatTerminalDateTime(e.timestamp_utc, { timezone: "UTC" })}
          </span>
        ),
        exportValue: (e) => e.timestamp_utc,
      },
      {
        id: "category",
        header: "Категория",
        label: "Категория",
        sortable: true,
        render: (e) => (
          <span
            className="rounded-[2px] px-1.5 py-0.5 font-mono text-[10px] font-semibold uppercase"
            style={{ backgroundColor: "var(--bg-flash-down)", color: "var(--color-loss)" }}
          >
            {e.category}
          </span>
        ),
        exportValue: (e) => e.category,
      },
      {
        id: "route",
        header: "Маршрут",
        label: "Маршрут",
        render: (e) => <span className="font-mono text-[11px] text-[var(--text-secondary)]">{e.route}</span>,
        exportValue: (e) => e.route,
      },
      {
        id: "message",
        header: "Сообщение",
        label: "Сообщение",
        render: (e) => (
          <div className="max-w-[440px] truncate text-[11.5px] text-[var(--text-primary)]" title={e.message}>
            {e.message}
          </div>
        ),
        exportValue: (e) => e.message,
      },
      {
        id: "context",
        header: "Контекст",
        label: "Контекст",
        render: (e) => (
          <span className="font-mono text-[10.5px] text-[var(--text-secondary)]">{e.context || "—"}</span>
        ),
        exportValue: (e) => e.context || "",
      },
    ],
    [],
  );

  return (
    <div data-layout-kind="fixed" className="flex h-full min-h-0 flex-col gap-2.5 overflow-hidden">
      <PageHeader
        title="Все логи и аудит"
        badge={`${activeTab === "errors" ? filteredErrors.length : total}`}
        showBack
        backTo="/dashboard/profile"
        backLabel="Профиль"
        actions={
          <div className="flex items-center gap-2">
            <span className="inline-flex items-center gap-1 font-mono text-[10px] text-[var(--text-secondary)]">
              <ShieldCheck className="size-3 text-[var(--color-profit)]" /> APPEND-ONLY
            </span>
            <button
              type="button"
              onClick={handleExportCsv}
              className="ht-pressable inline-flex h-[var(--control-sm)] items-center gap-1.5 rounded-[var(--radius-control)] border border-[var(--border-default)] bg-[var(--bg-surface)] px-2.5 text-[11px] font-medium text-[var(--text-primary)] hover:border-[var(--border-active)] hover:bg-[var(--bg-hover)]"
            >
              <Download className="size-3.5" />
              Экспорт CSV
            </button>
          </div>
        }
        toolbar={
          <SegmentedTabs<LogsTab>
            value={activeTab}
            onChange={(v) => {
              setActiveTab(v);
              setPage(1);
            }}
            items={[
              { id: "audit", label: "Журнал аудита", icon: <ShieldCheck className="size-3.5" /> },
              { id: "logins", label: "История входов", icon: <History className="size-3.5" /> },
              {
                id: "errors",
                label: "Ошибки и диагностика",
                icon: <AlertTriangle className="size-3.5" />,
                badge: errorRows.length,
              },
            ]}
          />
        }
      />

      {activeTab === "errors" ? (
        <DataTable
          tableId="all_logs_errors"
          className="min-h-0 flex-1"
          data={filteredErrors}
          columns={errorColumns}
          getRowId={(e) => e.id}
          loading={false}
          selectable={false}
          emptyText="Ошибок не зафиксировано"
          toolbarLeft={
            <div className="relative w-72 max-w-full">
              <Search className="pointer-events-none absolute top-1.5 left-2.5 size-3.5 text-[var(--text-secondary)]" />
              <input
                type="text"
                value={q}
                onChange={(e) => setQ(e.target.value)}
                placeholder="Поиск по ошибкам, маршрутам, контексту…"
                className="h-[var(--control-sm)] w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] pr-2 pl-8 font-mono text-xs text-[var(--text-primary)] outline-none focus:border-[var(--color-primary)]"
              />
            </div>
          }
        />
      ) : (
        <div
          className={
            selectedEntry
              ? "grid min-h-0 flex-1 grid-cols-1 gap-3 overflow-hidden lg:grid-cols-12"
              : "flex min-h-0 flex-1 flex-col gap-2 overflow-hidden"
          }
        >
          <div
            className={
              selectedEntry
                ? "flex min-h-0 min-w-0 flex-col gap-2 overflow-hidden lg:col-span-7"
                : "flex min-h-0 flex-1 flex-col gap-2 overflow-hidden"
            }
          >
            <DataTable
              tableId={`all_logs_${activeTab}`}
              className="min-h-0 flex-1"
              data={activeTab === "logins" ? loginRows : rows}
              columns={auditColumns}
              getRowId={(r) => r.id}
              loading={loading}
              selectable={false}
              emptyText="Записи не найдены"
              onRowClick={(r) => setSelectedEntry(r)}
              toolbarLeft={
                <div className="flex flex-wrap items-center gap-2">
                  <div className="relative w-64 max-w-full">
                    <Search className="pointer-events-none absolute top-1.5 left-2.5 size-3.5 text-[var(--text-secondary)]" />
                    <input
                      type="text"
                      value={q}
                      onChange={(e) => {
                        setQ(e.target.value);
                        setPage(1);
                      }}
                      placeholder="Поиск по пользователю, действию, IP…"
                      className="h-[var(--control-sm)] w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] pr-2 pl-8 font-mono text-xs text-[var(--text-primary)] outline-none focus:border-[var(--color-primary)]"
                    />
                  </div>
                  {activeTab === "audit" ? (
                    <>
                      <div className="w-40">
                        <DropSelect
                          value={verificationFilter}
                          onValueChange={(v) => {
                            setVerificationFilter(v);
                            setPage(1);
                          }}
                          options={[
                            { value: "", label: "Метод: Все" },
                            { value: "Touch ID", label: "Touch ID" },
                            { value: "2FA TOTP", label: "2FA TOTP" },
                            { value: "Password", label: "Password" },
                          ]}
                          className="h-[var(--control-sm)] text-[11px]"
                        />
                      </div>
                      <div className="w-36">
                        <DropSelect
                          value={statusFilter}
                          onValueChange={(v) => {
                            setStatusFilter(v);
                            setPage(1);
                          }}
                          options={[
                            { value: "", label: "Статус: Все" },
                            { value: "Успешно", label: "Успешно" },
                            { value: "Отклонено", label: "Отклонено" },
                          ]}
                          className="h-[var(--control-sm)] text-[11px]"
                        />
                      </div>
                    </>
                  ) : null}
                </div>
              }
            />
            <div className="shrink-0">
              <PagerBar page={page} pageSize={DEFAULT_PAGE_SIZE} total={total} onPage={setPage} />
            </div>
          </div>

          {selectedEntry ? (
            <div className="pro-scroll min-h-0 min-w-0 overflow-y-auto lg:col-span-5">
              <SplitViewInspector
                open={Boolean(selectedEntry)}
                onClose={() => setSelectedEntry(null)}
                title={selectedEntry.action_label?.[language] || selectedEntry.action_label?.ru || selectedEntry.action}
                subtitle={selectedEntry.created_at ? formatTerminalDateTime(selectedEntry.created_at) : undefined}
                badge={selectedEntry.status || "Успешно"}
                icon={<ShieldCheck className="size-3.5 text-[var(--color-primary)]" />}
              >
                <div className="space-y-3 text-[11.5px]">
                  <div className="divide-y divide-[var(--border-subtle)] rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)]">
                    <div className="flex items-center justify-between gap-2 px-3 py-1.5">
                      <span className="text-[var(--text-secondary)]">Пользователь</span>
                      <span className="font-medium text-[var(--text-primary)]">
                        {selectedEntry.user_name || selectedEntry.username || "System"}
                      </span>
                    </div>
                    <div className="flex items-center justify-between gap-2 px-3 py-1.5">
                      <span className="text-[var(--text-secondary)]">Действие</span>
                      <span className="font-mono text-[11px] text-[var(--text-primary)]">{selectedEntry.action}</span>
                    </div>
                    <div className="flex items-center justify-between gap-2 px-3 py-1.5">
                      <span className="text-[var(--text-secondary)]">IP-адрес</span>
                      <span className="font-mono tabular-nums text-[var(--text-primary)]">
                        {selectedEntry.ip_address || "—"}
                      </span>
                    </div>
                    <div className="flex items-center justify-between gap-2 px-3 py-1.5">
                      <span className="text-[var(--text-secondary)]">Клиент / Метод</span>
                      <span className="font-mono text-[11px] text-[var(--text-secondary)]">
                        {selectedEntry.client_type || "Сайт"} · {selectedEntry.verification_method || "Password"}
                      </span>
                    </div>
                    <div className="flex items-center justify-between gap-2 px-3 py-1.5">
                      <span className="text-[var(--text-secondary)]">Объект</span>
                      <span className="font-mono text-[11px] text-[var(--text-secondary)]">
                        {selectedEntry.target_entity ||
                          [selectedEntry.resource_type, selectedEntry.resource_id].filter(Boolean).join(" · ") ||
                          "—"}
                      </span>
                    </div>
                    <div className="flex items-center justify-between gap-2 px-3 py-1.5">
                      <span className="text-[var(--text-secondary)]">Время (UTC)</span>
                      <span className="font-mono tabular-nums text-[var(--text-secondary)]">
                        {selectedEntry.created_at ? formatTerminalDateTime(selectedEntry.created_at) : "—"}
                      </span>
                    </div>
                  </div>

                  {selectedEntry.user_agent ||
                  (selectedEntry.details && typeof selectedEntry.details.user_agent === "string") ? (
                    <div className="space-y-1">
                      <div className="font-mono text-[10px] font-semibold uppercase tracking-wider text-[var(--text-secondary)]">
                        User-Agent
                      </div>
                      <div className="break-all rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2 font-mono text-[10.5px] text-[var(--text-secondary)]">
                        {selectedEntry.user_agent || String(selectedEntry.details?.user_agent || "")}
                      </div>
                    </div>
                  ) : null}

                  <div className="space-y-1">
                    <div className="font-mono text-[10px] font-semibold uppercase tracking-wider text-[var(--text-secondary)]">
                      Payload / Детали события
                    </div>
                    <pre className="max-h-72 overflow-auto rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2.5 font-mono text-[10.5px] text-[var(--text-primary)]">
                      {JSON.stringify(
                        selectedEntry.details && Object.keys(selectedEntry.details).length > 0
                          ? selectedEntry.details
                          : selectedEntry.diff_json && Object.keys(selectedEntry.diff_json).length > 0
                            ? selectedEntry.diff_json
                            : { id: selectedEntry.id, action: selectedEntry.action },
                        null,
                        2,
                      )}
                    </pre>
                  </div>
                </div>
              </SplitViewInspector>
            </div>
          ) : null}
        </div>
      )}
    </div>
  );
}
