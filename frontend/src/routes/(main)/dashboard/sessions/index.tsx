import { useCallback, useEffect, useMemo, useState } from "react";

import { createFileRoute, Link } from "@tanstack/react-router";
import { Eye, LogOut, MonitorSmartphone, Trash2 } from "lucide-react";

import { ConfirmDialog, DataTable, type DataTableColumn, PageHeader } from "@/components/core";
import { DEFAULT_PAGE_SIZE, PagerBar } from "@/components/ui/pager-bar";
import { notify } from "@/components/ui/toast";
import { apiRequest, apiRequestPaged } from "@/framework/api-client";
import { useI18n } from "@/framework/i18n";
import { formatTerminalDateTime } from "@/framework/use-utc-clock";

export const Route = createFileRoute("/(main)/dashboard/sessions/")({
  component: SessionsListPage,
});

interface SessionRecord {
  id: string;
  ip_address?: string;
  user_agent?: string;
  is_current?: boolean;
  created_at?: string;
  expires_at?: string;
}

function SessionsListPage() {
  const { t } = useI18n();
  const [sessions, setSessions] = useState<SessionRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [page, setPage] = useState(1);
  const [total, setTotal] = useState(0);
  const [revokeTarget, setRevokeTarget] = useState<SessionRecord | null>(null);
  const [revokeOthersOpen, setRevokeOthersOpen] = useState(false);
  const [busy, setBusy] = useState(false);

  const loadSessions = useCallback(async () => {
    setLoading(true);
    try {
      const res = await apiRequestPaged<SessionRecord>("/auth/sessions", page, DEFAULT_PAGE_SIZE);
      setSessions(res.items);
      setTotal(res.total);
    } catch (err) {
      notify.error(t.common.errorTitle, err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [page, t.common.errorTitle]);

  useEffect(() => {
    void loadSessions();
  }, [loadSessions]);

  useEffect(() => {
    const onEntity = (ev: Event) => {
      const detail = (ev as CustomEvent<{ domain?: string }>).detail;
      if (!detail?.domain || detail.domain === "auth" || detail.domain === "sessions") {
        void loadSessions();
      }
    };
    window.addEventListener("ht:entity-changed", onEntity);
    return () => window.removeEventListener("ht:entity-changed", onEntity);
  }, [loadSessions]);

  async function handleRevokeOne() {
    if (!revokeTarget) return;
    setBusy(true);
    try {
      await apiRequest(`/auth/sessions/${encodeURIComponent(revokeTarget.id)}`, { method: "DELETE" });
      notify.success(t.common.deletedSuccess);
      setRevokeTarget(null);
      await loadSessions();
    } catch (err) {
      notify.error(t.common.errorTitle, err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleRevokeOthers() {
    setBusy(true);
    try {
      await apiRequest("/auth/sessions/revoke-others", { method: "POST" });
      notify.success(t.common.savedSuccess);
      setRevokeOthersOpen(false);
      await loadSessions();
    } catch (err) {
      notify.error(t.common.errorTitle, err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  const columns = useMemo<DataTableColumn<SessionRecord>[]>(
    () => [
      {
        id: "id",
        header: "ID",
        label: "ID",
        defaultWidth: 88,
        render: (s) => (
          <span className="font-mono text-[11px] text-[var(--text-secondary)] tabular-nums">
            {String(s.id).slice(0, 8)}
          </span>
        ),
        exportValue: (s) => s.id,
      },
      {
        id: "ip_address",
        header: "IP-адрес",
        label: "IP-адрес",
        sortable: true,
        render: (s) => (
          <div className="flex items-center gap-2 font-mono text-[11.5px] text-[var(--text-primary)] tabular-nums">
            <MonitorSmartphone className="size-3.5 shrink-0 text-[var(--color-primary)]" />
            <span>{s.ip_address || "—"}</span>
            {s.is_current ? (
              <span
                className="rounded-[2px] px-1.5 py-0.5 text-[10px] font-semibold"
                style={{ backgroundColor: "var(--bg-flash-up)", color: "var(--color-profit)" }}
              >
                {t.sessions.currentBadge}
              </span>
            ) : null}
          </div>
        ),
        exportValue: (s) => s.ip_address || "",
      },
      {
        id: "user_agent",
        header: "Устройство / Клиент",
        label: "Устройство / Клиент",
        render: (s) => (
          <span className="block max-w-[360px] truncate text-[11.5px] text-[var(--text-secondary)]">
            {s.user_agent || t.common.unknown}
          </span>
        ),
        exportValue: (s) => s.user_agent || "",
      },
      {
        id: "created_at",
        header: "Создана (UTC)",
        label: "Создана (UTC)",
        sortable: true,
        align: "right",
        render: (s) => (
          <span className="font-mono text-[11px] text-[var(--text-secondary)] tabular-nums">
            {s.created_at ? formatTerminalDateTime(s.created_at) : "—"}
          </span>
        ),
        exportValue: (s) => s.created_at || "",
      },
      {
        id: "expires_at",
        header: "Истекает (UTC)",
        label: "Истекает (UTC)",
        sortable: true,
        align: "right",
        render: (s) => (
          <span className="font-mono text-[11px] text-[var(--text-secondary)] tabular-nums">
            {s.expires_at ? formatTerminalDateTime(s.expires_at) : "—"}
          </span>
        ),
        exportValue: (s) => s.expires_at || "",
      },
      {
        id: "actions",
        header: "Действия",
        label: "Действия",
        align: "right",
        sortable: false,
        render: (s) => (
          <div className="inline-flex items-center justify-end gap-1" onClick={(e) => e.stopPropagation()}>
            <Link
              to="/dashboard/sessions/$sessionId"
              params={{ sessionId: s.id }}
              className="ht-pressable inline-flex h-6 items-center gap-1 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2 text-[10.5px] font-medium text-[var(--text-primary)] hover:border-[var(--color-primary)]"
            >
              <Eye className="size-3" />
              <span>{t.common.view}</span>
            </Link>
            <button
              type="button"
              onClick={() => setRevokeTarget(s)}
              className="ht-pressable inline-flex h-6 items-center gap-1 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2 text-[10.5px] font-medium text-[var(--color-loss)] hover:border-[var(--color-loss)]"
            >
              <Trash2 className="size-3" />
              <span>{t.sessions.revokeBtn}</span>
            </button>
          </div>
        ),
      },
    ],
    [t],
  );

  return (
    <div data-layout-kind="fixed" className="flex h-full min-h-0 flex-col gap-2.5 overflow-hidden">
      <PageHeader
        showBack
        backTo="/dashboard/profile"
        backLabel="Профиль"
        title="Активные устройства и сессии"
        badge={`${total}`}
        actions={
          <button
            type="button"
            onClick={() => setRevokeOthersOpen(true)}
            className="ht-pressable inline-flex h-[var(--control-sm)] items-center gap-1.5 rounded-[4px] border border-[var(--color-loss)] bg-[var(--bg-flash-down)] px-2.5 text-[11px] font-semibold text-[var(--color-loss)] hover:opacity-90"
          >
            <LogOut className="size-3.5" />
            <span>{t.sessions.revokeOthers}</span>
          </button>
        }
      />

      <DataTable
        tableId="active_devices_sessions"
        className="min-h-0 flex-1"
        data={sessions}
        columns={columns}
        getRowId={(s) => s.id}
        loading={loading}
        searchable
        searchPlaceholder="Поиск по IP, устройству, ID…"
        selectable={false}
        emptyText={t.common.noData}
      />

      <div className="shrink-0">
        <PagerBar page={page} pageSize={DEFAULT_PAGE_SIZE} total={total} onPage={setPage} />
      </div>

      <ConfirmDialog
        open={Boolean(revokeTarget)}
        onClose={() => setRevokeTarget(null)}
        title={t.sessions.confirmRevokeTitle}
        description={t.sessions.confirmRevokeDesc}
        confirmLabel={t.sessions.revokeBtn}
        destructive
        loading={busy}
        onConfirm={handleRevokeOne}
      />

      <ConfirmDialog
        open={revokeOthersOpen}
        onClose={() => setRevokeOthersOpen(false)}
        title={t.sessions.confirmRevokeOthersTitle}
        description={t.sessions.confirmRevokeOthersDesc}
        confirmLabel={t.sessions.revokeOthers}
        destructive
        loading={busy}
        onConfirm={handleRevokeOthers}
      />
    </div>
  );
}
