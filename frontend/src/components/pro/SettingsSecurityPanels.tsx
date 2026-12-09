import { useCallback, useEffect, useMemo, useState } from "react";

import { useNavigate } from "@tanstack/react-router";
import { ArrowLeft, History, LogOut, Shield, Trash2, Users } from "lucide-react";

import { DataTable, DropSelect, SplitViewInspector, TerminalModal, UserAvatar } from "@/components/core";
import { notify } from "@/components/ui/toast";
import { apiRequest } from "@/framework/api-client";
import { formatTerminalDateTime } from "@/framework/use-utc-clock";

const ROLE_LABELS: Record<string, string> = {
  ADMIN: "Администратор",
  OPERATOR: "Трейдер",
  VIEWER: "Наблюдатель",
};

interface UserRow {
  id: string;
  username: string;
  email: string;
  display_name?: string;
  avatar_url?: string | null;
  specialization?: string;
  timezone?: string;
  role: string;
  is_active: boolean;
  created_at?: string;
}

interface SessionRow {
  id: string;
  user_id?: string;
  username?: string;
  display_name?: string;
  avatar_url?: string | null;
  ip_address?: string;
  user_agent?: string;
  client_type?: string;
  created_at?: string;
  is_current?: boolean;
}

interface LoginHistoryRow {
  id: string;
  user_id?: string;
  username?: string;
  action?: string;
  ip_address?: string;
  user_agent?: string;
  success?: boolean;
  created_at?: string;
}

interface AuditRow {
  id: string;
  user_id?: string;
  username?: string;
  user_name?: string;
  action: string;
  action_label?: Record<string, string>;
  resource_type?: string;
  resource_id?: string;
  verification_method?: string;
  status?: string;
  client_type?: string;
  ip_address?: string;
  user_agent?: string;
  details?: Record<string, unknown>;
  diff_json?: Record<string, unknown>;
  created_at: string;
}

export function SettingsSecurityPanels() {
  const navigate = useNavigate();
  const [subTab, setSubTab] = useState<"rbac" | "sessions" | "logins" | "audit">("rbac");
  const [loading, setLoading] = useState(true);
  const [users, setUsers] = useState<UserRow[]>([]);
  const [sessions, setSessions] = useState<SessionRow[]>([]);
  const [loginHistory, setLoginHistory] = useState<LoginHistoryRow[]>([]);
  const [auditLogs, setAuditLogs] = useState<AuditRow[]>([]);
  const [userFilter, setUserFilter] = useState<string>("all");
  const [selectedUser, setSelectedUser] = useState<UserRow | null>(null);
  const [selectedAudit, setSelectedAudit] = useState<AuditRow | null>(null);
  const [roleModalUser, setRoleModalUser] = useState<UserRow | null>(null);
  const [pendingRole, setPendingRole] = useState<string>("OPERATOR");
  const [savingRole, setSavingRole] = useState(false);

  const loadAll = useCallback(async () => {
    setLoading(true);
    try {
      const [uRes, sRes, lRes, aRes] = await Promise.allSettled([
        apiRequest<{ items?: UserRow[] } | UserRow[]>("/users?page=1&page_size=100"),
        apiRequest<{ items?: SessionRow[] } | SessionRow[]>("/auth/sessions?scope=all"),
        apiRequest<{ items?: LoginHistoryRow[] } | LoginHistoryRow[]>("/auth/login-history?page=1&page_size=50"),
        apiRequest<{ items?: AuditRow[] } | AuditRow[]>("/audit?page=1&page_size=80"),
      ]);
      if (uRes.status === "fulfilled") {
        setUsers(Array.isArray(uRes.value) ? uRes.value : uRes.value?.items || []);
      }
      if (sRes.status === "fulfilled") {
        setSessions(Array.isArray(sRes.value) ? sRes.value : sRes.value?.items || []);
      }
      if (lRes.status === "fulfilled") {
        setLoginHistory(Array.isArray(lRes.value) ? lRes.value : lRes.value?.items || []);
      }
      if (aRes.status === "fulfilled") {
        setAuditLogs(Array.isArray(aRes.value) ? aRes.value : aRes.value?.items || []);
      }
    } catch {
      // silent
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const userById = useMemo(() => {
    const m = new Map<string, UserRow>();
    for (const u of users) m.set(u.id, u);
    return m;
  }, [users]);

  const resolveUser = (userId?: string, fallbackUsername?: string) => {
    const found = userId ? userById.get(userId) : undefined;
    return {
      name: found?.display_name || found?.username || fallbackUsername || "Пользователь",
      username: found?.username || fallbackUsername || "",
      avatarUrl: found?.avatar_url ?? null,
      email: found?.email || "",
    };
  };

  const handleRoleChange = async (userId: string, role: string) => {
    try {
      await apiRequest(`/users/${encodeURIComponent(userId)}`, {
        method: "PATCH",
        body: JSON.stringify({ role }),
      });
      setUsers((prev) => prev.map((u) => (u.id === userId ? { ...u, role } : u)));
      notify.success("Роль обновлена", `Новая роль: ${role}`);
    } catch (err) {
      notify.error("Ошибка смены роли", err instanceof Error ? err.message : String(err));
    }
  };

  const handleRevokeSession = async (sessionId: string) => {
    try {
      await apiRequest(`/auth/sessions/${encodeURIComponent(sessionId)}`, { method: "DELETE" });
      setSessions((prev) => prev.filter((s) => s.id !== sessionId));
      notify.success("Сессия завершена");
    } catch (err) {
      notify.error("Ошибка", err instanceof Error ? err.message : String(err));
    }
  };

  const handleRevokeOtherSessions = async () => {
    const others = sessions.filter((s) => !s.is_current);
    if (others.length === 0) {
      notify.info("Нет других активных сессий");
      return;
    }
    try {
      await Promise.all(
        others.map((s) => apiRequest(`/auth/sessions/${encodeURIComponent(s.id)}`, { method: "DELETE" })),
      );
      setSessions((prev) => prev.filter((s) => s.is_current));
      notify.success("Все остальные устройства отключены");
    } catch (err) {
      notify.error("Ошибка", err instanceof Error ? err.message : String(err));
    }
  };

  const userOptions = useMemo(
    () => [
      { value: "all", label: "Все пользователи" },
      ...users.map((u) => ({
        value: u.id,
        label: u.display_name ? `${u.display_name} (@${u.username})` : `@${u.username}`,
      })),
    ],
    [users],
  );

  const filteredSessions = useMemo(
    () => (userFilter === "all" ? sessions : sessions.filter((s) => s.user_id === userFilter)),
    [sessions, userFilter],
  );
  const filteredLogins = useMemo(
    () => (userFilter === "all" ? loginHistory : loginHistory.filter((l) => l.user_id === userFilter)),
    [loginHistory, userFilter],
  );
  const filteredAudit = useMemo(
    () => (userFilter === "all" ? auditLogs : auditLogs.filter((a) => a.user_id === userFilter)),
    [auditLogs, userFilter],
  );

  return (
    <div className="w-full space-y-3 text-[11.5px]">
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2">
        <div className="flex flex-wrap items-center gap-1">
          {(
            [
              { id: "rbac", label: `Пользователи (${users.length})`, icon: Users },
              { id: "sessions", label: `Активные сессии (${filteredSessions.length})`, icon: History },
              { id: "logins", label: `История входов (${filteredLogins.length})`, icon: History },
              { id: "audit", label: `Журнал аудита (${filteredAudit.length})`, icon: Shield },
            ] as const
          ).map((t) => {
            const Icon = t.icon;
            return (
              <button
                key={t.id}
                type="button"
                onClick={() => {
                  setSubTab(t.id);
                  setSelectedUser(null);
                }}
                className={`ht-pressable inline-flex h-[var(--control-sm)] items-center gap-1.5 rounded-[4px] border px-2.5 text-[11px] font-semibold transition-colors ${
                  subTab === t.id
                    ? "border-[var(--color-primary)] bg-[var(--color-primary)] text-white"
                    : "border-transparent text-[var(--text-secondary)] hover:bg-[var(--bg-toolbar)] hover:text-[var(--text-primary)]"
                }`}
              >
                <Icon className="size-3.5" />
                {t.label}
              </button>
            );
          })}
        </div>

        <div className="w-56">
          <DropSelect value={userFilter} onValueChange={setUserFilter} options={userOptions} />
        </div>
      </div>

      {/* RBAC Users + Split-View Profile */}
      {subTab === "rbac" && (
        <div className={selectedUser ? "grid grid-cols-1 gap-3 lg:grid-cols-12" : "w-full"}>
          <div className={selectedUser ? "min-w-0 lg:col-span-8" : "w-full"}>
            <DataTable
              tableId="settings-users-rbac-v2"
              data={users}
              loading={loading}
              getRowId={(u) => u.id}
              selectable={false}
              searchable
              searchPlaceholder="Поиск по пользователям…"
              enableColumnManager={false}
              onRowClick={(u) => setSelectedUser(u)}
              columns={[
                {
                  id: "username",
                  header: "Пользователь",
                  sortable: true,
                  accessor: (u) => u.display_name || u.username,
                  render: (u) => (
                    <div className="flex items-center gap-2">
                      <UserAvatar name={u.display_name} username={u.username} avatarUrl={u.avatar_url} size="sm" />
                      <div className="min-w-0">
                        <div className="truncate font-semibold text-[var(--text-primary)]">
                          {u.display_name || u.username}
                        </div>
                        <div className="truncate font-mono text-[10px] text-[var(--text-secondary)]">@{u.username}</div>
                      </div>
                    </div>
                  ),
                },
                {
                  id: "email",
                  header: "Email",
                  sortable: true,
                  accessor: (u) => u.email || "",
                  render: (u) => <span className="font-mono text-[11px] text-[var(--text-secondary)]">{u.email || "—"}</span>,
                },
                {
                  id: "role",
                  header: "Роль",
                  sortable: true,
                  accessor: (u) => ROLE_LABELS[u.role] ?? u.role,
                  render: (u) => (
                    <span className="inline-flex items-center rounded-[2px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2 py-0.5 text-[11px] font-medium text-[var(--text-primary)]">
                      {ROLE_LABELS[u.role] ?? u.role}
                    </span>
                  ),
                },
                {
                  id: "status",
                  header: "Статус",
                  align: "right",
                  sortable: true,
                  accessor: (u) => (u.is_active ? "Активен" : "Отключён"),
                  render: (u) => (
                    <span
                      className="rounded-[2px] px-1.5 py-0.5 font-mono text-[10px] font-semibold"
                      style={{
                        color: u.is_active ? "var(--color-profit)" : "var(--color-loss)",
                        backgroundColor: u.is_active ? "var(--bg-flash-up)" : "var(--bg-flash-down)",
                      }}
                    >
                      {u.is_active ? "Активен" : "Отключён"}
                    </span>
                  ),
                },
                {
                  id: "actions",
                  header: "",
                  sortable: false,
                  align: "right",
                  render: (u) => (
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        setRoleModalUser(u);
                        setPendingRole(u.role);
                      }}
                      className="ht-pressable h-6 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2 text-[10.5px] font-medium text-[var(--text-secondary)] hover:border-[var(--color-primary)] hover:text-[var(--text-primary)]"
                    >
                      Изменить роль
                    </button>
                  ),
                },
              ]}
            />
          </div>

          {selectedUser ? (
            <div className="space-y-3 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.5 lg:col-span-4">
              <div className="flex items-center justify-between border-b border-[var(--border-subtle)] pb-2">
                <button
                  type="button"
                  onClick={() => setSelectedUser(null)}
                  className="ht-pressable inline-flex h-[var(--control-sm)] items-center gap-1 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2 text-[11px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                >
                  <ArrowLeft className="size-3.5" />
                  <span>Назад</span>
                </button>
                <span className="rounded-[2px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-1.5 py-0.5 font-mono text-[10px] font-semibold text-[var(--color-primary)]">
                  {ROLE_LABELS[selectedUser.role] ?? selectedUser.role}
                </span>
              </div>

              <div className="flex items-center gap-3">
                <UserAvatar
                  name={selectedUser.display_name}
                  username={selectedUser.username}
                  avatarUrl={selectedUser.avatar_url}
                  size="md"
                />
                <div className="min-w-0">
                  <div className="truncate text-[13px] font-semibold text-[var(--text-primary)]">
                    {selectedUser.display_name || selectedUser.username}
                  </div>
                  <div className="truncate font-mono text-[11px] text-[var(--text-secondary)]">
                    @{selectedUser.username}
                  </div>
                </div>
              </div>

              <div className="space-y-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2.5 text-[11px]">
                <div className="flex justify-between gap-2">
                  <span className="text-[var(--text-secondary)]">Email</span>
                  <span className="font-mono text-[var(--text-primary)]">{selectedUser.email || "—"}</span>
                </div>
                <div className="flex justify-between gap-2">
                  <span className="text-[var(--text-secondary)]">Специализация</span>
                  <span className="text-[var(--text-primary)]">{selectedUser.specialization || "—"}</span>
                </div>
                <div className="flex justify-between gap-2">
                  <span className="text-[var(--text-secondary)]">Часовой пояс</span>
                  <span className="font-mono text-[var(--text-primary)]">{selectedUser.timezone || "UTC"}</span>
                </div>
              </div>

              <div className="flex flex-wrap gap-1.5">
                <button
                  type="button"
                  onClick={() => {
                    setRoleModalUser(selectedUser);
                    setPendingRole(selectedUser.role);
                  }}
                  className="ht-pressable h-[var(--control-sm)] w-full rounded-[4px] border border-[var(--color-primary)]/50 bg-[var(--bg-toolbar)] px-2.5 text-[11px] font-medium text-[var(--color-primary)] hover:bg-[var(--color-primary)] hover:text-white"
                >
                  Изменить роль пользователя
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setUserFilter(selectedUser.id);
                    setSubTab("sessions");
                  }}
                  className="ht-pressable h-[var(--control-sm)] flex-1 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2.5 text-[11px] font-medium text-[var(--text-primary)] hover:border-[var(--color-primary)]"
                >
                  Сессии пользователя
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setUserFilter(selectedUser.id);
                    setSubTab("audit");
                  }}
                  className="ht-pressable h-[var(--control-sm)] flex-1 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2.5 text-[11px] font-medium text-[var(--text-primary)] hover:border-[var(--color-primary)]"
                >
                  Журнал аудита
                </button>
              </div>
            </div>
          ) : null}
        </div>
      )}

      <TerminalModal
        open={roleModalUser !== null}
        onClose={() => {
          if (!savingRole) setRoleModalUser(null);
        }}
        size="sm"
        title="Изменение роли пользователя"
        footer={
          <>
            <button
              type="button"
              disabled={savingRole}
              onClick={() => setRoleModalUser(null)}
              className="ht-pressable h-8 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 text-[12px] text-[var(--text-secondary)]"
            >
              Отмена
            </button>
            <button
              type="button"
              disabled={savingRole || !roleModalUser || pendingRole === roleModalUser.role}
              onClick={async () => {
                if (!roleModalUser) return;
                setSavingRole(true);
                await handleRoleChange(roleModalUser.id, pendingRole);
                setSelectedUser((prev) =>
                  prev && prev.id === roleModalUser.id ? { ...prev, role: pendingRole } : prev,
                );
                setSavingRole(false);
                setRoleModalUser(null);
              }}
              className="ht-pressable h-8 rounded-[4px] border border-[var(--color-primary)] bg-[var(--color-primary)] px-3 text-[12px] font-medium text-white disabled:opacity-45"
            >
              {savingRole ? "Сохранение…" : "Подтвердить смену роли"}
            </button>
          </>
        }
      >
        {roleModalUser ? (
          <div className="space-y-3 text-[12px]">
            <p className="text-[var(--text-secondary)]">
              Пользователь:{" "}
              <strong className="text-[var(--text-primary)]">
                {roleModalUser.display_name || roleModalUser.username}
              </strong>{" "}
              <span className="font-mono text-[11px] text-[var(--text-secondary)]">(@{roleModalUser.username})</span>
            </p>
            <div className="space-y-1">
              <span className="text-[11px] text-[var(--text-secondary)]">Новая роль доступа</span>
              <DropSelect
                value={pendingRole}
                onValueChange={setPendingRole}
                options={[
                  { value: "ADMIN", label: "Администратор (полный доступ)" },
                  { value: "OPERATOR", label: "Трейдер (торговля и аналитика)" },
                  { value: "VIEWER", label: "Наблюдатель (только чтение)" },
                ]}
              />
            </div>
          </div>
        ) : null}
      </TerminalModal>

      {/* Active Sessions (100% width DataTable) */}
      {subTab === "sessions" && (
        <DataTable
          tableId="settings-active-sessions-v2"
          data={filteredSessions}
          loading={loading}
          getRowId={(s) => s.id}
          selectable={false}
          searchable
          searchPlaceholder="Поиск по IP, устройству, пользователю…"
          enableColumnManager={false}
          toolbarRight={
            <button
              type="button"
              onClick={() => void handleRevokeOtherSessions()}
              className="ht-pressable inline-flex h-[var(--control-sm)] items-center gap-1.5 rounded-[4px] border border-[var(--color-loss)]/50 bg-[var(--bg-flash-down)] px-2.5 text-[11px] font-semibold text-[var(--color-loss)] hover:opacity-90"
            >
              <LogOut className="size-3.5" />
              Выйти со всех устройств
            </button>
          }
          columns={[
            {
              id: "user",
              header: "Пользователь",
              sortable: true,
              accessor: (s) => resolveUser(s.user_id, s.username).name,
              render: (s) => {
                const u = resolveUser(s.user_id, s.username);
                return (
                  <div className="flex items-center gap-2">
                    <UserAvatar name={u.name} username={u.username} avatarUrl={u.avatarUrl} size="xs" />
                    <div className="min-w-0">
                      <span className="font-medium text-[var(--text-primary)]">{u.name}</span>
                      {u.username ? (
                        <span className="ml-1.5 font-mono text-[10px] text-[var(--text-secondary)]">@{u.username}</span>
                      ) : null}
                    </div>
                  </div>
                );
              },
            },
            {
              id: "ip_address",
              header: "IP-адрес",
              sortable: true,
              accessor: (s) => s.ip_address || "",
              render: (s) => <span className="font-mono text-[11px]">{s.ip_address || "—"}</span>,
            },
            {
              id: "user_agent",
              header: "Устройство / Клиент",
              sortable: true,
              accessor: (s) => s.user_agent || "",
              render: (s) => (
                <span className="block max-w-[280px] truncate text-[11px] text-[var(--text-secondary)]" title={s.user_agent}>
                  {s.user_agent || "—"}
                </span>
              ),
            },
            {
              id: "created_at",
              header: "Создана (UTC)",
              sortable: true,
              accessor: (s) => s.created_at || "",
              render: (s) => (
                <span className="font-mono text-[10.5px] tabular-nums text-[var(--text-secondary)]">
                  {s.created_at ? formatTerminalDateTime(s.created_at) : "—"}
                </span>
              ),
            },
            {
              id: "actions",
              header: "Статус / Действие",
              align: "right",
              render: (s) =>
                s.is_current ? (
                  <span className="rounded-[2px] bg-[var(--bg-flash-up)] px-1.5 py-0.5 font-mono text-[10px] font-semibold text-[var(--color-profit)]">
                    Текущая
                  </span>
                ) : (
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      void handleRevokeSession(s.id);
                    }}
                    className="inline-flex items-center gap-1 rounded-[4px] border border-[var(--color-loss)]/40 bg-[var(--bg-flash-down)] px-2 py-0.5 text-[10px] font-semibold text-[var(--color-loss)] hover:opacity-90"
                  >
                    <Trash2 className="size-3" /> Завершить
                  </button>
                ),
            },
          ]}
        />
      )}

      {/* Login History (100% width DataTable) */}
      {subTab === "logins" && (
        <DataTable
          tableId="settings-login-history-v2"
          data={filteredLogins}
          loading={loading}
          getRowId={(l) => l.id}
          selectable={false}
          searchable
          searchPlaceholder="Поиск по истории входов…"
          enableColumnManager={false}
          onRowClick={(l) => void navigate({ to: `/dashboard/login-history/${encodeURIComponent(l.id)}` as never })}
          columns={[
            {
              id: "user",
              header: "Пользователь",
              sortable: true,
              accessor: (l) => resolveUser(l.user_id, l.username).name,
              render: (l) => {
                const u = resolveUser(l.user_id, l.username);
                return (
                  <div className="flex items-center gap-2">
                    <UserAvatar name={u.name} username={u.username} avatarUrl={u.avatarUrl} size="xs" />
                    <span className="font-medium text-[var(--text-primary)]">{u.name}</span>
                  </div>
                );
              },
            },
            {
              id: "ip_address",
              header: "IP-адрес",
              sortable: true,
              accessor: (l) => l.ip_address || "",
              render: (l) => <span className="font-mono text-[11px]">{l.ip_address || "—"}</span>,
            },
            {
              id: "action",
              header: "Событие",
              sortable: true,
              accessor: (l) => l.action || (l.success === false ? "FAILED" : "LOGIN"),
              render: (l) => <span className="font-mono text-[11px] text-[var(--text-secondary)]">{l.action || "LOGIN"}</span>,
            },
            {
              id: "created_at",
              header: "Время (UTC)",
              sortable: true,
              accessor: (l) => l.created_at || "",
              render: (l) => (
                <span className="font-mono text-[10.5px] tabular-nums text-[var(--text-secondary)]">
                  {l.created_at ? formatTerminalDateTime(l.created_at) : "—"}
                </span>
              ),
            },
            {
              id: "success",
              header: "Результат",
              align: "right",
              sortable: true,
              accessor: (l) => (l.success === false ? "Ошибка" : "Успешно"),
              render: (l) => (
                <span
                  className="rounded-[2px] px-1.5 py-0.5 font-mono text-[10px] font-semibold"
                  style={{
                    color: l.success === false ? "var(--color-loss)" : "var(--color-profit)",
                    backgroundColor: l.success === false ? "var(--bg-flash-down)" : "var(--bg-flash-up)",
                  }}
                >
                  {l.success === false ? "Ошибка" : "Успешно"}
                </span>
              ),
            },
          ]}
        />
      )}

      {/* Audit Log (Clickable rows + Unified SplitViewInspector) */}
      {subTab === "audit" && (
        <div className={selectedAudit ? "grid grid-cols-1 gap-3 lg:grid-cols-12" : "w-full"}>
          <div className={selectedAudit ? "min-w-0 lg:col-span-7" : "w-full"}>
            <DataTable
              tableId="settings-audit-log-v2"
              data={filteredAudit}
              loading={loading}
              getRowId={(a) => a.id}
              selectable={false}
              searchable
              searchPlaceholder="Поиск по журналу аудита…"
              enableColumnManager={false}
              onRowClick={(a) => setSelectedAudit(a)}
              columns={[
                {
                  id: "created_at",
                  header: "Время (UTC)",
                  sortable: true,
                  accessor: (a) => a.created_at,
                  render: (a) => (
                    <span className="font-mono text-[10.5px] tabular-nums text-[var(--text-secondary)]">
                      {formatTerminalDateTime(a.created_at)}
                    </span>
                  ),
                },
                {
                  id: "user",
                  header: "Пользователь",
                  sortable: true,
                  accessor: (a) => resolveUser(a.user_id, a.username || a.user_name).name,
                  render: (a) => {
                    const u = resolveUser(a.user_id, a.username || a.user_name);
                    return (
                      <div className="flex items-center gap-2">
                        <UserAvatar name={u.name} username={u.username} avatarUrl={u.avatarUrl} size="xs" />
                        <span className="font-medium text-[var(--text-primary)]">{u.name}</span>
                      </div>
                    );
                  },
                },
                {
                  id: "action",
                  header: "Действие",
                  sortable: true,
                  accessor: (a) => a.action,
                  render: (a) => (
                    <span className="font-mono text-[11px] font-semibold text-[var(--text-primary)]">
                      {a.action_label?.ru || a.action}
                    </span>
                  ),
                },
                {
                  id: "resource",
                  header: "Объект",
                  sortable: true,
                  accessor: (a) => `${a.resource_type || ""} ${a.resource_id || ""}`,
                  render: (a) => (
                    <span className="font-mono text-[11px] text-[var(--text-secondary)]">
                      {a.resource_type || "—"}
                      {a.resource_id ? ` · ${a.resource_id.slice(0, 14)}` : ""}
                    </span>
                  ),
                },
                {
                  id: "ip_address",
                  header: "IP-адрес",
                  align: "right",
                  sortable: true,
                  accessor: (a) => a.ip_address || "",
                  render: (a) => <span className="font-mono text-[11px] text-[var(--text-secondary)]">{a.ip_address || "—"}</span>,
                },
              ]}
            />
          </div>

          {selectedAudit ? (
            <div className="min-w-0 lg:col-span-5">
              <SplitViewInspector
                open={Boolean(selectedAudit)}
                onClose={() => setSelectedAudit(null)}
                title={selectedAudit.action_label?.ru || selectedAudit.action}
                subtitle={formatTerminalDateTime(selectedAudit.created_at)}
                badge={selectedAudit.status || "Успешно"}
                icon={<Shield className="size-3.5 text-[var(--color-primary)]" />}
              >
                <div className="space-y-3 text-[11.5px]">
                  <div className="divide-y divide-[var(--border-subtle)] rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)]">
                    <div className="flex items-center justify-between gap-2 px-3 py-1.5">
                      <span className="text-[var(--text-secondary)]">Пользователь</span>
                      <span className="font-medium text-[var(--text-primary)]">
                        {resolveUser(selectedAudit.user_id, selectedAudit.username || selectedAudit.user_name).name}
                      </span>
                    </div>
                    <div className="flex items-center justify-between gap-2 px-3 py-1.5">
                      <span className="text-[var(--text-secondary)]">Код действия</span>
                      <span className="font-mono text-[11px] text-[var(--text-primary)]">{selectedAudit.action}</span>
                    </div>
                    <div className="flex items-center justify-between gap-2 px-3 py-1.5">
                      <span className="text-[var(--text-secondary)]">IP-адрес</span>
                      <span className="font-mono tabular-nums text-[var(--text-primary)]">
                        {selectedAudit.ip_address || "—"}
                      </span>
                    </div>
                    <div className="flex items-center justify-between gap-2 px-3 py-1.5">
                      <span className="text-[var(--text-secondary)]">Клиент / Метод</span>
                      <span className="font-mono text-[11px] text-[var(--text-secondary)]">
                        {selectedAudit.client_type || "Сайт"} · {selectedAudit.verification_method || "Password"}
                      </span>
                    </div>
                    <div className="flex items-center justify-between gap-2 px-3 py-1.5">
                      <span className="text-[var(--text-secondary)]">Объект</span>
                      <span className="font-mono text-[11px] text-[var(--text-secondary)]">
                        {selectedAudit.resource_type || "—"}
                        {selectedAudit.resource_id ? ` · ${selectedAudit.resource_id}` : ""}
                      </span>
                    </div>
                    <div className="flex items-center justify-between gap-2 px-3 py-1.5">
                      <span className="text-[var(--text-secondary)]">Время (UTC)</span>
                      <span className="font-mono tabular-nums text-[var(--text-secondary)]">
                        {formatTerminalDateTime(selectedAudit.created_at)}
                      </span>
                    </div>
                  </div>

                  {selectedAudit.user_agent ||
                  (selectedAudit.details && typeof selectedAudit.details.user_agent === "string") ? (
                    <div className="space-y-1">
                      <div className="font-mono text-[10px] font-semibold uppercase tracking-wider text-[var(--text-secondary)]">
                        User-Agent
                      </div>
                      <div className="break-all rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2 font-mono text-[10.5px] text-[var(--text-secondary)]">
                        {selectedAudit.user_agent || String(selectedAudit.details?.user_agent || "")}
                      </div>
                    </div>
                  ) : null}

                  <div className="space-y-1">
                    <div className="font-mono text-[10px] font-semibold uppercase tracking-wider text-[var(--text-secondary)]">
                      Payload / Детали события
                    </div>
                    <pre className="max-h-72 overflow-auto rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2.5 font-mono text-[10.5px] text-[var(--text-primary)]">
                      {JSON.stringify(
                        selectedAudit.details && Object.keys(selectedAudit.details).length > 0
                          ? selectedAudit.details
                          : selectedAudit.diff_json && Object.keys(selectedAudit.diff_json).length > 0
                            ? selectedAudit.diff_json
                            : { id: selectedAudit.id, action: selectedAudit.action },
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
