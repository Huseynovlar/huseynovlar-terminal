import { useCallback, useEffect, useState } from "react";

import { createFileRoute } from "@tanstack/react-router";
import { Download, Search, ShieldCheck } from "lucide-react";

import { PageHeader, TableSkeleton } from "@/components/core";
import { DEFAULT_PAGE_SIZE, PagerBar } from "@/components/ui/pager-bar";
import { notify } from "@/components/ui/toast";
import { apiRequestPaged } from "@/framework/api-client";
import { useI18n } from "@/framework/i18n";
import { formatTerminalDateTime } from "@/framework/use-utc-clock";
import { exportFile } from "@/lib/export-file";

export const Route = createFileRoute("/(main)/dashboard/audit/")({
  component: AuditListPage,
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
  created_at?: string;
}

function AuditListPage() {
  const { language } = useI18n();
  const [rows, setRows] = useState<AuditEntry[]>([]);
  const [q, setQ] = useState("");
  const [verificationFilter, setVerificationFilter] = useState("");
  const [statusFilter, setStatusFilter] = useState("");
  const [loading, setLoading] = useState(true);
  const [page, setPage] = useState(1);
  const [total, setTotal] = useState(0);

  const loadAudit = useCallback(async () => {
    setLoading(true);
    try {
      const params = new URLSearchParams();
      if (q.trim()) params.set("q", q.trim());
      if (verificationFilter) params.set("verification_method", verificationFilter);
      if (statusFilter) params.set("status", statusFilter);
      const qs = params.toString() ? `?${params.toString()}` : "";
      const res = await apiRequestPaged<AuditEntry>(`/audit${qs}`, page, DEFAULT_PAGE_SIZE);
      setRows(res.items);
      setTotal(res.total);
    } catch (err) {
      notify.error("Ошибка загрузки аудита", err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [q, verificationFilter, statusFilter, page]);

  useEffect(() => {
    void loadAudit();
  }, [loadAudit]);

  const handleExportCsv = () => {
    const header = "created_at_utc,user_name,action,target_entity,verification_method,status,client_type,ip_address";
    const lines = rows.map((r) =>
      [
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
    void exportFile([header, ...lines].join("\n"), "huseynovlar-audit-log.csv", "text/csv;charset=utf-8");
  };

  return (
    <div className="space-y-3">
      <PageHeader
        title="Неизменяемый Журнал аудита"
        badge={`${total}`}
        showBack
        backTo="/settings"
        actions={
          <button
            type="button"
            onClick={handleExportCsv}
            className="inline-flex h-7 items-center gap-1.5 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 text-[11px] font-medium text-[var(--text-primary)] hover:border-[var(--border-strong)]"
          >
            <Download className="size-3.5" />
            Экспорт CSV
          </button>
        }
      />

      <div className="flex flex-wrap items-center gap-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-2 text-xs">
        <div className="relative min-w-[220px] flex-1">
          <Search className="pointer-events-none absolute top-2 left-2.5 size-3.5 text-[var(--text-muted)]" />
          <input
            type="text"
            value={q}
            onChange={(e) => {
              setQ(e.target.value);
              setPage(1);
            }}
            placeholder="Поиск по пользователю, действию, объекту, IP…"
            className="h-7 w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-input)] pr-2 pl-8 font-mono text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent-blue)]"
          />
        </div>
        <select
          value={verificationFilter}
          onChange={(e) => {
            setVerificationFilter(e.target.value);
            setPage(1);
          }}
          className="h-7 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2 text-xs text-[var(--text-primary)]"
        >
          <option value="">Подтверждение: Все</option>
          <option value="Touch ID">Touch ID</option>
          <option value="2FA TOTP">2FA TOTP</option>
          <option value="Password">Password</option>
        </select>
        <select
          value={statusFilter}
          onChange={(e) => {
            setStatusFilter(e.target.value);
            setPage(1);
          }}
          className="h-7 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2 text-xs text-[var(--text-primary)]"
        >
          <option value="">Статус: Все</option>
          <option value="Успешно">Успешно</option>
          <option value="Отклонено">Отклонено</option>
        </select>
        <span className="ml-auto inline-flex items-center gap-1 font-mono text-[10px] text-[var(--text-muted)]">
          <ShieldCheck className="size-3 text-[var(--bull)]" /> APPEND-ONLY
        </span>
      </div>

      <div className="overflow-hidden rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)]">
        {loading ? (
          <div className="p-3">
            <TableSkeleton rows={8} columns={8} />
          </div>
        ) : (
          <>
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[10.5px] uppercase text-[var(--text-muted)]">
                  <tr className="h-8">
                    <th className="px-3">Время (UTC)</th>
                    <th className="px-3">Пользователь</th>
                    <th className="px-3">Действие</th>
                    <th className="px-3">Объект</th>
                    <th className="px-3">Подтверждение</th>
                    <th className="px-3">Статус</th>
                    <th className="px-3">Клиент</th>
                    <th className="px-3 text-right">IP</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border-subtle)]">
                  {rows.length === 0 ? (
                    <tr>
                      <td colSpan={8} className="py-8 text-center text-xs text-[var(--text-muted)]">
                        Записи аудита отсутствуют
                      </td>
                    </tr>
                  ) : (
                    rows.map((r) => {
                      const ok = (r.status || "Успешно") === "Успешно";
                      return (
                        <tr key={r.id} className="h-8 hover:bg-[var(--bg-elevated)]/50">
                          <td className="px-3 font-mono tabular-nums text-[var(--text-muted)]">
                            {r.created_at ? formatTerminalDateTime(r.created_at) : "—"}
                          </td>
                          <td className="px-3 font-medium text-[var(--text-primary)]">
                            {r.user_name || r.username || "System"}
                          </td>
                          <td className="px-3 font-mono text-[11px]">
                            {r.action_label?.[language] ?? r.action}
                          </td>
                          <td className="px-3 font-mono text-[11px] text-[var(--text-secondary)]">
                            {r.target_entity || `${r.resource_type || "—"} ${r.resource_id ? `#${r.resource_id.slice(0, 8)}` : ""}`}
                          </td>
                          <td className="px-3 font-mono text-[10.5px]">{r.verification_method || "Password"}</td>
                          <td className="px-3">
                            <span
                              className="rounded-[2px] px-1.5 py-0.5 font-mono text-[10px] font-bold"
                              style={{
                                backgroundColor: ok ? "var(--bull-bg)" : "var(--bear-bg)",
                                color: ok ? "var(--bull)" : "var(--bear)",
                              }}
                            >
                              {r.status || "Успешно"}
                            </span>
                          </td>
                          <td className="px-3 font-mono text-[10.5px] text-[var(--text-secondary)]">
                            {r.client_type || "Сайт"}
                          </td>
                          <td className="px-3 text-right font-mono tabular-nums text-[var(--text-muted)]">
                            {r.ip_address || "—"}
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
            <PagerBar page={page} pageSize={DEFAULT_PAGE_SIZE} total={total} onPage={setPage} />
          </>
        )}
      </div>
    </div>
  );
}
