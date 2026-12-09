import { useCallback, useEffect, useState } from "react";

import { Copy, KeyRound, Plus, Trash2 } from "lucide-react";

import { useRequire2FA } from "@/components/core";
import { notify } from "@/components/ui/toast";
import { apiRequest } from "@/framework/api-client";
import { formatTerminalDateTime } from "@/framework/use-utc-clock";

interface PersonalTokenRow {
  id: string;
  name: string;
  token_prefix: string;
  scope: string;
  last_used_at: string | null;
  created_at: string;
}

/**
 * Personal Read-Only API Tokens management panel (Section 6 — Settings -> Security).
 * Allows issuing and revoking `htro_*` tokens (strictly GET/HEAD) gated by <TwoFactorChallenge /> + Audit Log.
 */
export function PersonalApiTokensPanel() {
  const [tokens, setTokens] = useState<PersonalTokenRow[]>([]);
  const [name, setName] = useState("");
  const [newlyCreatedToken, setNewlyCreatedToken] = useState<string | null>(null);
  const { require2FA, twoFactorModal } = useRequire2FA();

  const loadTokens = useCallback(async () => {
    try {
      const rows = await apiRequest<PersonalTokenRow[]>("/auth/api-tokens");
      setTokens(Array.isArray(rows) ? rows : []);
    } catch {
      setTokens([]);
    }
  }, []);

  useEffect(() => {
    void loadTokens();
  }, [loadTokens]);

  const handleCreate = async () => {
    const clean = name.trim();
    if (clean.length < 2) {
      notify.error("Название токена", "Укажите название (минимум 2 символа)");
      return;
    }
    const res = await require2FA({
      title: "Выпустить Read-Only API Token",
      description: `Токен «${clean}» сможет только читать сводку портфеля, метрики и сигналы (GET/HEAD).`,
    });
    if (!res) return;
    try {
      const created = await apiRequest<PersonalTokenRow & { token: string }>("/auth/api-tokens", {
        method: "POST",
        body: JSON.stringify({ name: clean, totp_code: res.code || undefined }),
      });
      setNewlyCreatedToken(created.token);
      setName("");
      notify.success("API Token выпущен", `${created.token_prefix}…`);
      await loadTokens();
    } catch (err) {
      notify.error("Ошибка выпуска токена", err instanceof Error ? err.message : String(err));
    }
  };

  const handleRevoke = async (row: PersonalTokenRow) => {
    const res = await require2FA({
      title: "Отозвать Read-Only API Token",
      description: `Токен «${row.name}» (${row.token_prefix}…) немедленно перестанет работать.`,
    });
    if (!res) return;
    try {
      await apiRequest(`/auth/api-tokens/${encodeURIComponent(row.id)}`, { method: "DELETE" });
      notify.info("API Token отозван", row.name);
      await loadTokens();
    } catch (err) {
      notify.error("Ошибка отзыва", err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div className="min-w-0 w-full space-y-3 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 text-xs">
      {twoFactorModal}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] pb-2.5">
        <div className="flex min-w-0 items-center gap-2">
          <KeyRound className="size-4 shrink-0 text-[var(--color-primary)]" />
          <div className="min-w-0">
            <div className="text-sm font-semibold text-[var(--text-primary)]">Личные Read-Only API Токены</div>
            <div className="text-[11px] text-[var(--text-secondary)]">
              Для личных Python-скриптов, MT5 Watchdog и Telegram-бота (только чтение GET, без права торговли и изменений)
            </div>
          </div>
        </div>
      </div>

      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <input
          type="text"
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="Название токена (например: Python Analytics / MT5 Watchdog)"
          className="h-8 min-w-0 flex-1 basis-56 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--color-primary)]"
        />
        <button
          type="button"
          onClick={handleCreate}
          className="ht-pressable inline-flex h-8 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-[4px] bg-[var(--color-primary)] px-3 text-xs font-medium text-white"
        >
          <Plus className="size-3.5 shrink-0" />
          <span>Выпустить токен (2FA)</span>
        </button>
      </div>

      {newlyCreatedToken ? (
        <div className="min-w-0 space-y-1.5 rounded-[4px] border border-[var(--color-profit)]/50 bg-[var(--bg-flash-up)] p-3">
          <div className="text-[11px] font-semibold text-[var(--color-profit)]">
            Сохраните токен сейчас — повторно он показан не будет:
          </div>
          <div className="flex min-w-0 items-center gap-2">
            <code className="min-w-0 flex-1 truncate rounded-[3px] bg-[var(--bg-workspace)] px-2 py-1 font-mono text-[11px] text-[var(--text-primary)] select-text">
              {newlyCreatedToken}
            </code>
            <button
              type="button"
              onClick={() => {
                void navigator.clipboard?.writeText(newlyCreatedToken);
                notify.success("Токен скопирован");
              }}
              className="inline-flex h-[var(--control-sm)] shrink-0 items-center gap-1 whitespace-nowrap rounded-[3px] border border-[var(--border-active)] bg-[var(--bg-surface)] px-2 text-[11px]"
            >
              <Copy className="size-3" />
              Копировать
            </button>
          </div>
        </div>
      ) : null}

      <div className="min-w-0 w-full overflow-x-auto rounded-[4px] border border-[var(--border-subtle)]">
        <table className="w-full min-w-[520px] text-left text-xs">
          <thead className="border-b border-[var(--border-subtle)] bg-[var(--bg-toolbar)] text-[10px] uppercase text-[var(--text-secondary)]">
            <tr className="h-[var(--active-table-row-height)]">
              <th className="px-3">Название</th>
              <th className="px-3">Префикс</th>
              <th className="px-3">Права</th>
              <th className="px-3">Последнее использование</th>
              <th className="px-3 text-right">Отзыв</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-[var(--border-subtle)]">
            {tokens.length === 0 ? (
              <tr>
                <td colSpan={5} className="py-5 text-center text-[11px] text-[var(--text-secondary)]">
                  Активных API-токенов пока нет
                </td>
              </tr>
            ) : (
              tokens.map((tok) => (
                <tr key={tok.id} className="h-8">
                  <td className="px-3 font-medium text-[var(--text-primary)]">{tok.name}</td>
                  <td className="px-3 font-mono text-[11px] text-[var(--text-secondary)]">{tok.token_prefix}…</td>
                  <td className="px-3 font-mono text-[10px] whitespace-nowrap text-[var(--color-profit)]">Только чтение</td>
                  <td className="px-3 font-mono text-[10.5px] whitespace-nowrap tabular-nums text-[var(--text-secondary)]">
                    {tok.last_used_at ? formatTerminalDateTime(tok.last_used_at) : "Не использовался"}
                  </td>
                  <td className="px-3 text-right">
                    <button
                      type="button"
                      onClick={() => handleRevoke(tok)}
                      className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-[3px] px-2 py-0.5 text-[11px] text-[var(--color-loss)] hover:bg-[var(--bg-flash-down)]"
                    >
                      <Trash2 className="size-3 shrink-0" />
                      <span>Отозвать</span>
                    </button>
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
