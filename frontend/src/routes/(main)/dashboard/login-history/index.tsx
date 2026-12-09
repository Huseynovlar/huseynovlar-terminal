import { useCallback, useEffect, useMemo, useState } from "react";

import { createFileRoute, Link } from "@tanstack/react-router";
import { Eye, Globe, Search } from "lucide-react";

import { DataTable, type DataTableColumn, PageHeader } from "@/components/core";
import { DEFAULT_PAGE_SIZE, PagerBar } from "@/components/ui/pager-bar";
import { notify } from "@/components/ui/toast";
import { apiRequestPaged } from "@/framework/api-client";
import { useI18n } from "@/framework/i18n";
import { formatTerminalDateTime } from "@/framework/use-utc-clock";

export const Route = createFileRoute("/(main)/dashboard/login-history/")({
  component: LoginHistoryListPage,
});

interface LoginHistoryEntry {
  id: string;
  user_id?: string;
  user_name?: string;
  display_name?: string;
  username?: string;
  email?: string;
  action: string;
  action_label?: Record<string, string>;
  client_type?: string;
  verification_method?: string;
  status?: string;
  ip_address?: string;
  created_at?: string;
  details?: Record<string, unknown>;
}

function LoginHistoryListPage() {
  const { t, language } = useI18n();
  const [entries, setEntries] = useState<LoginHistoryEntry[]>([]);
  const [ipFilter, setIpFilter] = useState("");
  const [loading, setLoading] = useState(true);
  const [page, setPage] = useState(1);
  const [total, setTotal] = useState(0);

  const loadHistory = useCallback(async () => {
    setLoading(true);
    try {
      const qs = ipFilter.trim() ? `?q=${encodeURIComponent(ipFilter.trim())}` : "";
      const res = await apiRequestPaged<LoginHistoryEntry>(`/auth/login-history${qs}`, page, DEFAULT_PAGE_SIZE);
      setEntries(res.items);
      setTotal(res.total);
    } catch (err) {
      notify.error(t.common.errorTitle, err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [ipFilter, page, t.common.errorTitle]);

  useEffect(() => {
    void loadHistory();
  }, [loadHistory]);

  useEffect(() => {
    const onEntity = (ev: Event) => {
      const detail = (ev as CustomEvent<{ domain?: string }>).detail;
      if (!detail?.domain || detail.domain === "login_history" || detail.domain === "auth") {
        void loadHistory();
      }
    };
    window.addEventListener("ht:entity-changed", onEntity);
    return () => window.removeEventListener("ht:entity-changed", onEntity);
  }, [loadHistory]);

  const columns = useMemo<DataTableColumn<LoginHistoryEntry>[]>(
    () => [
      {
        id: "id",
        header: "ID",
        label: "ID",
        defaultWidth: 84,
        render: (entry) => (
          <span className="font-mono text-[11px] text-[var(--text-secondary)] tabular-nums">
            {String(entry.id).slice(0, 8)}
          </span>
        ),
        exportValue: (entry) => entry.id,
      },
      {
        id: "created_at",
        header: "Время UTC",
        label: "Время UTC",
        sortable: true,
        render: (entry) => (
          <span className="font-mono text-[11px] text-[var(--text-secondary)] tabular-nums">
            {entry.created_at ? formatTerminalDateTime(entry.created_at) : "—"}
          </span>
        ),
        exportValue: (entry) => entry.created_at || "",
      },
      {
        id: "user",
        header: "Пользователь",
        label: "Пользователь",
        sortable: true,
        render: (entry) => {
          const userName = entry.display_name || entry.user_name || entry.username || "—";
          return (
            <div>
              <div className="font-medium text-[var(--text-primary)]">{userName}</div>
              {entry.username ? (
                <div className="font-mono text-[10px] text-[var(--text-secondary)]">@{entry.username}</div>
              ) : null}
            </div>
          );
        },
        exportValue: (entry) => entry.display_name || entry.user_name || entry.username || "",
      },
      {
        id: "action",
        header: "Событие",
        label: "Событие",
        sortable: true,
        render: (entry) => (
          <span className="text-[var(--text-primary)]">
            {entry.action_label?.[language] || entry.action_label?.ru || entry.action}
          </span>
        ),
        exportValue: (entry) => entry.action_label?.[language] || entry.action,
      },
      {
        id: "verification_method",
        header: "Метод",
        label: "Метод",
        sortable: true,
        render: (entry) => (
          <span className="font-mono text-[11px] text-[var(--text-secondary)]">
            {entry.verification_method || "Password"}
          </span>
        ),
        exportValue: (entry) => entry.verification_method || "Password",
      },
      {
        id: "ip_address",
        header: "IP / Клиент",
        label: "IP / Клиент",
        sortable: true,
        render: (entry) => (
          <span className="inline-flex items-center gap-1.5 font-mono text-[11px] text-[var(--text-secondary)] tabular-nums">
            <Globe className="size-3 text-[var(--text-secondary)]" />
            {entry.ip_address || "—"}
            <span className="text-[var(--text-secondary)]">· {entry.client_type || "Сайт"}</span>
          </span>
        ),
        exportValue: (entry) => `${entry.ip_address || ""} (${entry.client_type || "Сайт"})`,
      },
      {
        id: "status",
        header: "Статус",
        label: "Статус",
        align: "right",
        sortable: true,
        render: (entry) => {
          const denied = entry.status === "Отклонено" || entry.action.includes("fail");
          return (
            <span
              className="inline-block rounded-[2px] px-1.5 py-0.5 font-mono text-[10px] font-semibold"
              style={{
                color: denied ? "var(--color-loss)" : "var(--color-profit)",
                backgroundColor: denied ? "var(--bg-flash-down)" : "var(--bg-flash-up)",
              }}
            >
              {denied ? "Отклонено" : "Успешно"}
            </span>
          );
        },
        exportValue: (entry) => (entry.status === "Отклонено" || entry.action.includes("fail") ? "Отклонено" : "Успешно"),
      },
      {
        id: "details",
        header: "Детали",
        label: "Детали",
        align: "right",
        sortable: false,
        render: (entry) => (
          <Link
            to="/dashboard/login-history/$entryId"
            params={{ entryId: entry.id }}
            className="ht-pressable inline-flex h-6 items-center gap-1 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2 text-[10.5px] font-medium text-[var(--text-primary)] hover:border-[var(--color-primary)]"
          >
            <Eye className="size-3" />
            <span>Открыть</span>
          </Link>
        ),
      },
    ],
    [language],
  );

  return (
    <div data-layout-kind="fixed" className="flex h-full min-h-0 flex-col gap-2.5 overflow-hidden">
      <PageHeader
        showBack
        backTo="/dashboard/profile"
        backLabel="Профиль"
        title="История входов и подтверждений"
        badge={`${total}`}
      />

      <DataTable
        tableId="login_history_table"
        className="min-h-0 flex-1"
        data={entries}
        columns={columns}
        getRowId={(e) => e.id}
        loading={loading}
        selectable={false}
        emptyText={t.common.noData}
        toolbarLeft={
          <div className="relative w-72 max-w-full">
            <Search className="pointer-events-none absolute top-1.5 left-2.5 size-3.5 text-[var(--text-secondary)]" />
            <input
              type="search"
              className="h-[var(--control-sm)] w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] pr-2.5 pl-8 font-mono text-xs text-[var(--text-primary)] outline-none focus:border-[var(--color-primary)]"
              placeholder="Поиск по пользователю, IP, событию…"
              value={ipFilter}
              onChange={(e) => {
                setIpFilter(e.target.value);
                setPage(1);
              }}
            />
          </div>
        }
      />

      <div className="shrink-0">
        <PagerBar page={page} pageSize={DEFAULT_PAGE_SIZE} total={total} onPage={setPage} />
      </div>
    </div>
  );
}
