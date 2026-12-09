import { useCallback, useEffect, useState } from "react";

import { createFileRoute, Link } from "@tanstack/react-router";
import { Laptop, LogOut, Plus, ShieldCheck, Trash2, Users } from "lucide-react";

import { ConfirmDialog, PageHeader, TableSkeleton, useRequire2FA } from "@/components/core";
import { notify } from "@/components/ui/toast";
import { apiRequest, apiRequestPaged } from "@/framework/api-client";
import { formatTerminalDateTime } from "@/framework/use-utc-clock";

export const Route = createFileRoute("/(main)/dashboard/users/")({
  component: UsersListPage,
});

interface UserRecord {
  id: string;
  username: string;
  email?: string;
  display_name?: string;
  avatar_url?: string;
  role: "ADMIN" | "OPERATOR" | "VIEWER" | string;
  is_active: boolean;
  totp_enabled?: boolean;
  last_login_at?: string | null;
  created_at?: string;
}

interface UserDetailRecord extends UserRecord {
  active_sessions?: Array<{
    id: string;
    ip_address: string;
    user_agent: string;
    client_type?: string;
    created_at: string;
    expires_at: string;
  }>;
  recent_logins?: Array<{
    id: string;
    action: string;
    ip_address: string;
    client_type?: string;
    status?: string;
    created_at: string;
  }>;
  recent_audit?: Array<{
    id: string;
    action: string;
    resource_type: string;
    resource_id: string;
    verification_method?: string;
    status?: string;
    client_type?: string;
    ip_address: string;
    created_at: string;
  }>;
}

const ROLE_MATRIX: Record<string, Record<string, boolean>> = {
  ADMIN: {
    "Управление пользователями (RBAC)": true,
    "Docker-контейнеры и Docker Drop": true,
    "Брокеры, счета и Kill-Switch": true,
    "Торговые роботы и Казна": true,
    "Журнал аудита и Бэкапы": true,
  },
  OPERATOR: {
    "Управление пользователями (RBAC)": false,
    "Docker-контейнеры и Docker Drop": true,
    "Брокеры, счета и Kill-Switch": true,
    "Торговые роботы и Казна": true,
    "Журнал аудита и Бэкапы": false,
  },
  VIEWER: {
    "Управление пользователями (RBAC)": false,
    "Docker-контейнеры и Docker Drop": false,
    "Брокеры, счета и Kill-Switch": false,
    "Торговые роботы и Казна": false,
    "Журнал аудита и Бэкапы": false,
  },
};

function ClientBadge({ type }: { type?: string }) {
  const isApp = type === "Приложение";
  return (
    <span
      className={`inline-flex items-center gap-1 rounded-[2px] border px-1.5 py-0.5 font-mono text-[10px] font-semibold ${
        isApp
          ? "border-[var(--color-primary)]/50 bg-[var(--color-primary)]/15 text-[var(--color-primary)]"
          : "border-[var(--border-subtle)] bg-[var(--bg-toolbar)] text-[var(--text-secondary)]"
      }`}
    >
      <Laptop className="size-2.5" />
      {isApp ? "Приложение" : "Сайт"}
    </span>
  );
}

function UsersListPage() {
  const [users, setUsers] = useState<UserRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [selectedUser, setSelectedUser] = useState<UserDetailRecord | null>(null);
  const [detailTab, setDetailTab] = useState<"sessions" | "logins" | "audit">("sessions");
  const [deleteTarget, setDeleteTarget] = useState<UserRecord | null>(null);
  const { require2FA, twoFactorModal } = useRequire2FA();

  const loadUsers = useCallback(async () => {
    setLoading(true);
    try {
      const res = await apiRequestPaged<UserRecord>("/users", 1, 100);
      setUsers(res.items);
    } catch (err) {
      notify.error("Ошибка загрузки пользователей", err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadUsers();
  }, [loadUsers]);

  const openUserCard = async (id: string) => {
    try {
      const detail = await apiRequest<UserDetailRecord>(`/users/${encodeURIComponent(id)}`);
      setSelectedUser(detail);
      setDetailTab("sessions");
    } catch (err) {
      notify.error("Ошибка загрузки карточки", err instanceof Error ? err.message : String(err));
    }
  };

  const handleRoleChange = async (newRole: string) => {
    if (!selectedUser) return;
    const res = await require2FA({
      title: "Изменить роль пользователя",
      description: `${selectedUser.display_name || selectedUser.username}: ${selectedUser.role} → ${newRole}`,
    });
    if (!res) return;
    try {
      await apiRequest(`/users/${encodeURIComponent(selectedUser.id)}`, {
        method: "PATCH",
        body: JSON.stringify({ role: newRole }),
      });
      notify.success("RBAC обновлён", `Новая роль: ${newRole}`);
      await openUserCard(selectedUser.id);
      await loadUsers();
    } catch (err) {
      notify.error("Ошибка RBAC", err instanceof Error ? err.message : String(err));
    }
  };

  const handleRevokeAllSessions = async () => {
    if (!selectedUser) return;
    const res = await require2FA({
      title: "Завершить все сессии пользователя",
      description: `Все активные сессии ${selectedUser.username} будут немедленно отозваны.`,
    });
    if (!res) return;
    try {
      const data = await apiRequest<{ revoked_count: number }>(
        `/users/${encodeURIComponent(selectedUser.id)}/revoke-sessions`,
        { method: "POST" },
      );
      notify.success("Сессии завершены", `Отозвано сессий: ${data.revoked_count}`);
      await openUserCard(selectedUser.id);
    } catch (err) {
      notify.error("Ошибка", err instanceof Error ? err.message : String(err));
    }
  };

  const handleDelete = async () => {
    if (!deleteTarget) return;
    try {
      await apiRequest(`/users/${encodeURIComponent(deleteTarget.id)}`, { method: "DELETE" });
      notify.success("Пользователь удалён", deleteTarget.username);
      setDeleteTarget(null);
      if (selectedUser?.id === deleteTarget.id) setSelectedUser(null);
      await loadUsers();
    } catch (err) {
      notify.error("Ошибка удаления", err instanceof Error ? err.message : String(err));
    }
  };

  // Full User View Card (Section 3.1)
  if (selectedUser) {
    const perms = ROLE_MATRIX[selectedUser.role] ?? ROLE_MATRIX.VIEWER;
    return (
      <div className="space-y-3">
        <PageHeader
          title={`Пользователь · ${selectedUser.display_name || selectedUser.username}`}
          badge={selectedUser.role}
          showBack
          onBack={() => setSelectedUser(null)}
          actions={
            <button
              type="button"
              onClick={() => void handleRevokeAllSessions()}
              className="inline-flex h-[var(--control-sm)] items-center gap-1 rounded-[4px] border border-[var(--color-loss)]/50 bg-[var(--bg-flash-down)] px-2.5 text-[11px] font-medium text-[var(--color-loss)]"
            >
              <LogOut className="size-3.5" />
              Завершить все сессии
            </button>
          }
        />
        {twoFactorModal}

        <div className="grid grid-cols-1 gap-3 lg:grid-cols-12">
          {/* Profile & Permissions Matrix */}
          <div className="space-y-3 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 text-xs lg:col-span-4">
            <div className="flex items-center justify-between border-b border-[var(--border-subtle)] pb-2.5">
              <div>
                <div className="text-sm font-semibold text-[var(--text-primary)]">
                  {selectedUser.display_name || selectedUser.username}
                </div>
                <div className="font-mono text-[11px] text-[var(--text-secondary)]">
                  @{selectedUser.username} · {selectedUser.email || "—"}
                </div>
              </div>
              <span
                className="rounded-[2px] px-1.5 py-0.5 font-mono text-[10px] font-bold"
                style={{
                  backgroundColor: selectedUser.is_active ? "var(--bg-flash-up)" : "var(--bg-flash-down)",
                  color: selectedUser.is_active ? "var(--color-profit)" : "var(--color-loss)",
                }}
              >
                {selectedUser.is_active ? "АКТИВЕН" : "ОТКЛЮЧЁН"}
              </span>
            </div>

            <div>
              <div className="mb-1 text-[10px] font-semibold uppercase tracking-wider text-[var(--text-secondary)]">
                Роль доступа (RBAC)
              </div>
              <div className="grid grid-cols-3 gap-1">
                {(["ADMIN", "OPERATOR", "VIEWER"] as const).map((r) => (
                  <button
                    key={r}
                    type="button"
                    onClick={() => handleRoleChange(r)}
                    className={`rounded-[3px] border py-1 font-mono text-[10.5px] font-semibold ${
                      selectedUser.role === r
                        ? "border-[var(--color-primary)] bg-[var(--color-primary)] text-white"
                        : "border-[var(--border-subtle)] bg-[var(--bg-toolbar)] text-[var(--text-secondary)]"
                    }`}
                  >
                    {r}
                  </button>
                ))}
              </div>
            </div>

            <div className="space-y-1">
              <div className="text-[10px] font-semibold uppercase tracking-wider text-[var(--text-secondary)]">
                Матрица прав доступа
              </div>
              <div className="divide-y divide-[var(--border-subtle)] rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)]">
                {Object.entries(perms).map(([label, allowed]) => (
                  <div key={label} className="flex items-center justify-between px-2.5 py-1.5 text-[11px]">
                    <span className="text-[var(--text-secondary)]">{label}</span>
                    <span className="font-mono text-[10px] font-bold" style={{ color: allowed ? "var(--color-profit)" : "var(--text-secondary)" }}>
                      {allowed ? "ДА" : "НЕТ"}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          </div>

          {/* Tabs: Active Sessions | Login History | Audit Log */}
          <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] lg:col-span-8">
            <div className="flex items-center gap-1 border-b border-[var(--border-subtle)] px-3 py-2">
              {(
                [
                  { id: "sessions", label: `Активные сессии (${selectedUser.active_sessions?.length ?? 0})` },
                  { id: "logins", label: `История входов (${selectedUser.recent_logins?.length ?? 0})` },
                  { id: "audit", label: `Журнал аудита (${selectedUser.recent_audit?.length ?? 0})` },
                ] as const
              ).map((t) => (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => setDetailTab(t.id)}
                  className={`rounded-[3px] px-2.5 py-1 text-[11px] font-medium ${
                    detailTab === t.id
                      ? "bg-[var(--bg-toolbar)] text-[var(--text-primary)] ring-1 ring-[var(--border-active)]"
                      : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  {t.label}
                </button>
              ))}
            </div>

            <div className="overflow-x-auto p-3 text-xs">
              {detailTab === "sessions" ? (
                <table className="w-full text-left">
                  <thead className="border-b border-[var(--border-subtle)] text-[10px] uppercase text-[var(--text-secondary)]">
                    <tr className="h-[var(--active-table-row-height)]">
                      <th className="px-2">Клиент</th>
                      <th className="px-2">IP</th>
                      <th className="px-2">User-Agent</th>
                      <th className="px-2 text-right">Создана (UTC)</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--border-subtle)]">
                    {(selectedUser.active_sessions ?? []).map((s) => (
                      <tr key={s.id} className="h-8">
                        <td className="px-2">
                          <ClientBadge type={s.client_type} />
                        </td>
                        <td className="px-2 font-mono tabular-nums">{s.ip_address || "—"}</td>
                        <td className="max-w-[260px] truncate px-2 text-[var(--text-secondary)]">{s.user_agent || "—"}</td>
                        <td className="px-2 text-right font-mono tabular-nums text-[var(--text-secondary)]">
                          {formatTerminalDateTime(s.created_at)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              ) : detailTab === "logins" ? (
                <table className="w-full text-left">
                  <thead className="border-b border-[var(--border-subtle)] text-[10px] uppercase text-[var(--text-secondary)]">
                    <tr className="h-[var(--active-table-row-height)]">
                      <th className="px-2">Событие</th>
                      <th className="px-2">Клиент</th>
                      <th className="px-2">Статус</th>
                      <th className="px-2">IP</th>
                      <th className="px-2 text-right">Время (UTC)</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--border-subtle)]">
                    {(selectedUser.recent_logins ?? []).map((l) => (
                      <tr key={l.id} className="h-8">
                        <td className="px-2 font-mono">{l.action}</td>
                        <td className="px-2">
                          <ClientBadge type={l.client_type} />
                        </td>
                        <td className="px-2 font-mono text-[10.5px]">{l.status || "Успешно"}</td>
                        <td className="px-2 font-mono tabular-nums">{l.ip_address || "—"}</td>
                        <td className="px-2 text-right font-mono tabular-nums text-[var(--text-secondary)]">
                          {formatTerminalDateTime(l.created_at)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              ) : (
                <table className="w-full text-left">
                  <thead className="border-b border-[var(--border-subtle)] text-[10px] uppercase text-[var(--text-secondary)]">
                    <tr className="h-[var(--active-table-row-height)]">
                      <th className="px-2">Действие</th>
                      <th className="px-2">Подтверждение</th>
                      <th className="px-2">Клиент</th>
                      <th className="px-2">IP</th>
                      <th className="px-2 text-right">Время (UTC)</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--border-subtle)]">
                    {(selectedUser.recent_audit ?? []).map((a) => (
                      <tr key={a.id} className="h-8">
                        <td className="px-2 font-mono">{a.action}</td>
                        <td className="px-2 font-mono text-[10.5px]">{a.verification_method || "Password"}</td>
                        <td className="px-2">
                          <ClientBadge type={a.client_type} />
                        </td>
                        <td className="px-2 font-mono tabular-nums">{a.ip_address || "—"}</td>
                        <td className="px-2 text-right font-mono tabular-nums text-[var(--text-secondary)]">
                          {formatTerminalDateTime(a.created_at)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-3">
      <PageHeader
        title="Пользователи и роли (RBAC)"
        badge={`${users.length}`}
        showBack
        backTo="/settings"
        actions={
          <Link
            to="/dashboard/users/new"
            className="inline-flex h-[var(--control-sm)] items-center gap-1 rounded-[4px] bg-[var(--color-primary)] px-2.5 text-[11px] font-medium text-white"
          >
            <Plus className="size-3.5" />
            Добавить пользователя
          </Link>
        }
      />

      <div className="overflow-hidden rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
        {loading ? (
          <div className="p-3">
            <TableSkeleton rows={5} columns={6} />
          </div>
        ) : (
          <table className="w-full text-left text-xs">
            <thead className="border-b border-[var(--border-subtle)] bg-[var(--bg-toolbar)] text-[10.5px] uppercase text-[var(--text-secondary)]">
              <tr className="h-8">
                <th className="px-3">Пользователь</th>
                <th className="px-3">Email</th>
                <th className="px-3">Роль</th>
                <th className="px-3">Статус</th>
                <th className="px-3">2FA</th>
                <th className="px-3 text-right">Действия</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--border-subtle)]">
              {users.map((u) => (
                <tr
                  key={u.id}
                  onClick={() => void openUserCard(u.id)}
                  className="h-9 cursor-pointer hover:bg-[var(--bg-toolbar)]/60"
                >
                  <td className="px-3 font-medium text-[var(--text-primary)]">
                    <div className="flex items-center gap-1.5">
                      <Users className="size-3.5 text-[var(--color-primary)]" />
                      <span>{u.display_name || u.username}</span>
                      <span className="font-mono text-[10px] text-[var(--text-secondary)]">@{u.username}</span>
                    </div>
                  </td>
                  <td className="px-3 text-[var(--text-secondary)]">{u.email || "—"}</td>
                  <td className="px-3 font-mono text-[10.5px] font-semibold">{u.role}</td>
                  <td className="px-3">
                    <span
                      className="rounded-[2px] px-1.5 py-0.5 font-mono text-[10px] font-bold"
                      style={{
                        backgroundColor: u.is_active ? "var(--bg-flash-up)" : "var(--bg-flash-down)",
                        color: u.is_active ? "var(--color-profit)" : "var(--color-loss)",
                      }}
                    >
                      {u.is_active ? "Активен" : "Отключён"}
                    </span>
                  </td>
                  <td className="px-3">
                    {u.totp_enabled ? (
                      <span className="inline-flex items-center gap-1 text-[var(--color-profit)]">
                        <ShieldCheck className="size-3.5" /> Вкл
                      </span>
                    ) : (
                      <span className="text-[var(--text-secondary)]">Выкл</span>
                    )}
                  </td>
                  <td className="px-3 text-right" onClick={(e) => e.stopPropagation()}>
                    <button
                      type="button"
                      onClick={() => setDeleteTarget(u)}
                      className="rounded-[3px] p-1 text-[var(--text-secondary)] hover:text-[var(--color-loss)]"
                    >
                      <Trash2 className="size-3.5" />
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      <ConfirmDialog
        open={Boolean(deleteTarget)}
        onClose={() => setDeleteTarget(null)}
        title="Удалить пользователя"
        description={`Удалить ${deleteTarget?.username || ""}?`}
        confirmLabel="Удалить"
        destructive
        onConfirm={handleDelete}
      />
    </div>
  );
}
