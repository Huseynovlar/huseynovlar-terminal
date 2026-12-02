import { useCallback, useEffect, useState } from "react";

import { createFileRoute, Link } from "@tanstack/react-router";
import { Eye, Globe, Search } from "lucide-react";

import { PageHeader, TerminalSkeleton } from "@/components/core";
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

  return (
    <div className="space-y-3">
      <PageHeader
        showBack
        backTo="/settings"
        backLabel="Настройки"
        title="История входов и подтверждений"
        badge={`${total}`}
      />

      <div className="flex max-w-md items-center gap-2">
        <div className="relative flex-1">
          <Search className="pointer-events-none absolute top-2 left-2.5 size-3.5 text-[var(--text-muted)]" />
          <input
            type="search"
            className="h-8 w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-input)] pr-2.5 pl-8 font-mono text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent-blue)]"
            placeholder="Поиск по пользователю, IP, событию, методу…"
            value={ipFilter}
            onChange={(e) => {
              setIpFilter(e.target.value);
              setPage(1);
            }}
          />
        </div>
      </div>

      {loading ? (
        <div className="space-y-2">
          <TerminalSkeleton className="h-8 w-full" />
          <TerminalSkeleton className="h-64 w-full" />
        </div>
      ) : (
        <div className="overflow-x-auto rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)]">
          <table className="w-full min-w-[780px] border-collapse text-left text-[11.5px] tabular-nums">
            <thead className="border-b border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[10px] font-semibold uppercase tracking-[0.05em] text-[var(--text-muted)]">
              <tr>
                <th className="whitespace-nowrap px-3 py-2">Время UTC</th>
                <th className="whitespace-nowrap px-3 py-2">Пользователь</th>
                <th className="whitespace-nowrap px-3 py-2">Событие</th>
                <th className="whitespace-nowrap px-3 py-2">Метод</th>
                <th className="whitespace-nowrap px-3 py-2">IP / Клиент</th>
                <th className="whitespace-nowrap px-3 py-2 text-right">Статус</th>
                <th className="whitespace-nowrap px-3 py-2 text-right">Детали</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--border-subtle)]">
              {entries.length === 0 ? (
                <tr>
                  <td colSpan={7} className="py-8 text-center text-[var(--text-muted)]">
                    {t.common.noData}
                  </td>
                </tr>
              ) : (
                entries.map((entry) => {
                  const eventLabel = entry.action_label?.[language] || entry.action_label?.ru || entry.action;
                  const denied = entry.status === "Отклонено" || entry.action.includes("fail");
                  const userName = entry.display_name || entry.user_name || entry.username || "—";
                  return (
                    <tr key={entry.id} className="hover:bg-[var(--bg-elevated)]/50">
                      <td className="whitespace-nowrap px-3 py-2 font-mono text-[11px] text-[var(--text-muted)]">
                        {entry.created_at ? formatTerminalDateTime(entry.created_at) : "—"}
                      </td>
                      <td className="whitespace-nowrap px-3 py-2">
                        <div className="font-medium text-[var(--text-primary)]">{userName}</div>
                        {entry.username ? (
                          <div className="font-mono text-[10px] text-[var(--text-muted)]">@{entry.username}</div>
                        ) : null}
                      </td>
                      <td className="px-3 py-2 text-[var(--text-primary)]">{eventLabel}</td>
                      <td className="whitespace-nowrap px-3 py-2 font-mono text-[11px] text-[var(--text-secondary)]">
                        {entry.verification_method || "Password"}
                      </td>
                      <td className="whitespace-nowrap px-3 py-2 font-mono text-[11px] text-[var(--text-secondary)]">
                        <span className="inline-flex items-center gap-1.5">
                          <Globe className="size-3 text-[var(--text-muted)]" />
                          {entry.ip_address || "—"}
                          <span className="text-[var(--text-muted)]">· {entry.client_type || "Сайт"}</span>
                        </span>
                      </td>
                      <td className="whitespace-nowrap px-3 py-2 text-right">
                        <span
                          className="inline-block rounded-[2px] px-1.5 py-0.5 font-mono text-[10px] font-semibold"
                          style={{
                            color: denied ? "var(--bear)" : "var(--bull)",
                            backgroundColor: denied ? "var(--bear-bg)" : "var(--bull-bg)",
                          }}
                        >
                          {denied ? "Отклонено" : "Успешно"}
                        </span>
                      </td>
                      <td className="whitespace-nowrap px-3 py-2 text-right">
                        <Link
                          to="/dashboard/login-history/$entryId"
                          params={{ entryId: entry.id }}
                          className="inline-flex items-center gap-1 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2 py-1 text-[10.5px] font-medium text-[var(--text-primary)] hover:border-[var(--accent-blue)]"
                        >
                          <Eye className="size-3" />
                          <span>Открыть</span>
                        </Link>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
          <PagerBar page={page} pageSize={DEFAULT_PAGE_SIZE} total={total} onPage={setPage} />
        </div>
      )}
    </div>
  );
}
