import { useEffect, useState } from "react";

import { AlertOctagon, CheckCircle2, Play, ShieldAlert } from "lucide-react";

import { DropSelect, TerminalModal, TwoFactorChallenge, type TwoFactorResult } from "@/components/core";
import { notify } from "@/components/ui/toast";
import { apiRequest } from "@/framework/api-client";
import { soundEngine } from "@/framework/sound-engine";
import { useLiveEvents } from "@/framework/use-live-socket";

export type KillSwitchMode = "PAUSE_EA" | "PAUSE_AND_BE" | "EMERGENCY_CLOSE_ALL";
export type KillSwitchScope = "all" | "broker" | "account" | "robot";

interface KillSwitchModalProps {
  open: boolean;
  onClose: () => void;
  brokers: Array<{ id: string; name: string }>;
  accounts: Array<{ id: string; display_label: string; mt5_login: string }>;
  robots: Array<{ id: string; name: string; magic_number: number }>;
  defaultScope?: KillSwitchScope;
  defaultTargetId?: string;
}

interface DispatchedItem {
  command_id: string;
  account_id: string;
  mt5_login: string;
  account_name: string;
  status: string;
  latency_ms?: number;
}

export function KillSwitchModal({
  open,
  onClose,
  brokers,
  accounts,
  robots,
  defaultScope = "all",
  defaultTargetId = "",
}: KillSwitchModalProps) {
  const [mode, setMode] = useState<KillSwitchMode>("PAUSE_EA");
  const [scope, setScope] = useState<KillSwitchScope>(defaultScope);
  const [targetId, setTargetId] = useState(defaultTargetId);
  const [reason, setReason] = useState("");
  const [flatConfirmed, setFlatConfirmed] = useState(false);

  const [pendingAction, setPendingAction] = useState<"trigger" | "resume" | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [dispatched, setDispatched] = useState<DispatchedItem[]>([]);

  useEffect(() => {
    if (open) {
      setScope(defaultScope);
      setTargetId(defaultTargetId);
      setFlatConfirmed(false);
      setError(null);
    }
  }, [open, defaultScope, defaultTargetId]);

  // Mark unacknowledged commands as NO_RESPONSE after 12 seconds so user gets clear feedback
  useEffect(() => {
    const hasPending = dispatched.some((d) => d.status !== "CONFIRMED" && d.status !== "NO_RESPONSE");
    if (!hasPending) return;
    const timer = window.setTimeout(() => {
      setDispatched((prev) =>
        prev.map((item) =>
          item.status === "CONFIRMED" ? item : { ...item, status: "NO_RESPONSE" },
        ),
      );
    }, 12_000);
    return () => window.clearTimeout(timer);
  }, [dispatched]);

  // Listen for real-time bridge ACK over /ws/account (lossless)
  useLiveEvents("kill_switch.ack", (evt) => {
    const d = (evt.data ?? {}) as Record<string, unknown>;
    const accId = String(d.account_id ?? "");
    const latency = Number(d.latency_ms ?? 0);
    setDispatched((prev) =>
      prev.map((item) =>
        item.account_id === accId
          ? { ...item, status: "CONFIRMED", latency_ms: latency }
          : item,
      ),
    );
  });

  const targetSummary = (() => {
    if (scope === "all") {
      return `Все роботы (${robots.length}) на подключённых счетах (${accounts.length})`;
    }
    if (scope === "broker") {
      const b = brokers.find((x) => x.id === targetId);
      return b ? `Брокер: ${b.name} (все счета и роботы этого брокера)` : "Брокер не выбран";
    }
    if (scope === "account") {
      const a = accounts.find((x) => x.id === targetId);
      return a ? `Счёт MT5: ${a.display_label} (#${a.mt5_login})` : "Счёт MT5 не выбран";
    }
    const r = robots.find((x) => x.id === targetId);
    return r ? `Робот: ${r.name} (Magic #${r.magic_number})` : "Робот не выбран";
  })();

  const positionsEffect =
    mode === "PAUSE_EA"
      ? "Открытые позиции НЕ закрываются и продолжают сопровождаться текущими SL/TP."
      : mode === "PAUSE_AND_BE"
        ? "Новые входы блокируются; для прибыльных открытых позиций SL переносится в безубыток."
        : "Новые входы блокируются, а ВСЕ открытые позиции выбранного контура немедленно закрываются по рынку.";

  const handleVerify2FA = async (res: TwoFactorResult) => {
    setBusy(true);
    setError(null);
    try {
      const authPayload = {
        totp_code: res.method === "totp" ? res.code : undefined,
        biometric_signature: res.method === "biometric" ? res.biometricSignature : undefined,
      };
      const scopePayload = {
        scope,
        robot_id: scope === "robot" ? targetId : undefined,
        account_id: scope === "account" ? targetId : undefined,
        broker_id: scope === "broker" ? targetId : undefined,
      };

      if (pendingAction === "trigger") {
        const resp = await apiRequest<{ dispatched: DispatchedItem[]; scope_label: string }>("/robots/kill-switch", {
          method: "POST",
          body: JSON.stringify({ mode, reason, ...scopePayload, ...authPayload }),
        });
        soundEngine.play("marginWarning");
        setDispatched(resp.dispatched || []);
        notify.error(`Kill Switch активирован (${mode}): ${resp.scope_label}`);
      } else if (pendingAction === "resume") {
        const resp = await apiRequest<{ scope_label: string }>("/robots/resume", {
          method: "POST",
          body: JSON.stringify({ ...scopePayload, ...authPayload }),
        });
        notify.success(`Торговля возобновлена: ${resp.scope_label}`);
        setDispatched([]);
      }
      setPendingAction(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Ошибка выполнения Kill Switch");
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <TerminalModal
        open={open}
        onClose={onClose}
        title="Аварийный Kill Switch (Экстренное управление роботами MT5)"
        size="lg"
      >
        <div className="flex flex-col gap-3">
          {/* 3 Modes */}
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
            {(
              [
                {
                  id: "PAUSE_EA",
                  title: "Пауза новых входов",
                  code: "PAUSE_EA",
                  desc: "Запрещает новые сделки через MT5 Bridge; открытые позиции продолжают сопровождаться.",
                },
                {
                  id: "PAUSE_AND_BE",
                  title: "Пауза + Безубыток",
                  code: "PAUSE_AND_BE",
                  desc: "Ставит паузу и переводит SL всех плюсовых позиций в безубыток.",
                },
                {
                  id: "EMERGENCY_CLOSE_ALL",
                  title: "Аварийный Flat",
                  code: "EMERGENCY_CLOSE_ALL",
                  desc: "Ставит паузу и немедленно закрывает все открытые позиции выбранного контура.",
                },
              ] as const
            ).map((opt) => (
              <button
                key={opt.id}
                type="button"
                onClick={() => setMode(opt.id)}
                className={`flex flex-col gap-1 rounded-[4px] border p-2.5 text-left transition-colors ${
                  mode === opt.id
                    ? opt.id === "EMERGENCY_CLOSE_ALL"
                      ? "border-[var(--color-loss)] bg-[var(--bg-flash-down)]"
                      : "border-[var(--color-primary)] bg-[var(--bg-toolbar)]"
                    : "border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:bg-[var(--bg-toolbar)]"
                }`}
              >
                <div className="flex items-center justify-between">
                  <span className="text-xs font-semibold text-[var(--text-primary)]">{opt.title}</span>
                  <span className="font-mono text-[9px] text-[var(--text-secondary)]">{opt.code}</span>
                </div>
                <p className="text-[11px] leading-snug text-[var(--text-secondary)]">{opt.desc}</p>
              </button>
            ))}
          </div>

          {/* Scope selector */}
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <div>
              <label className="mb-1 block text-[11px] font-medium text-[var(--text-secondary)]">Область действия</label>
              <DropSelect
                value={scope}
                onValueChange={(v) => {
                  setScope(v as KillSwitchScope);
                  setTargetId("");
                }}
                options={[
                  { value: "all", label: "Все роботы и счета" },
                  { value: "broker", label: "Конкретный брокер" },
                  { value: "account", label: "Конкретный счёт MT5" },
                  { value: "robot", label: "Конкретный робот (Magic)" },
                ]}
              />
            </div>

            {scope !== "all" ? (
              <div>
                <label className="mb-1 block text-[11px] font-medium text-[var(--text-secondary)]">Цель</label>
                <DropSelect
                  value={targetId}
                  onValueChange={setTargetId}
                  placeholder="Выберите цель"
                  options={
                    scope === "broker"
                      ? brokers.map((b) => ({ value: b.id, label: b.name }))
                      : scope === "account"
                        ? accounts.map((a) => ({ value: a.id, label: a.display_label }))
                        : robots.map((r) => ({ value: r.id, label: `${r.name} (Magic #${r.magic_number})` }))
                  }
                />
              </div>
            ) : (
              <div>
                <label className="mb-1 block text-[11px] font-medium text-[var(--text-secondary)]">Причина (для Audit Log / Telegram)</label>
                <input
                  type="text"
                  value={reason}
                  onChange={(e) => setReason(e.target.value)}
                  placeholder="Напр. Аномальная волатильность на FOMC"
                  className="h-8 w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 text-xs text-[var(--text-primary)]"
                />
              </div>
            )}
          </div>

          {/* Explicit Effect Summary */}
          <div className="space-y-1 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-3 py-2 text-[11.5px]">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-[var(--text-secondary)]">Затронутые объекты:</span>
              <span className="font-medium text-[var(--text-primary)]">{targetSummary}</span>
            </div>
            <div className="text-[11px] leading-snug text-[var(--text-secondary)]">
              <strong className="text-[var(--text-primary)]">Что произойдёт с позициями:</strong> {positionsEffect}
            </div>
          </div>

          {mode === "EMERGENCY_CLOSE_ALL" ? (
            <label className="flex cursor-pointer items-center gap-2 rounded-[4px] border border-[var(--color-loss)] bg-[var(--bg-flash-down)] px-3 py-2 text-xs text-[var(--color-loss)]">
              <input
                type="checkbox"
                checked={flatConfirmed}
                onChange={(e) => setFlatConfirmed(e.target.checked)}
                className="accent-[var(--color-loss)]"
              />
              <span>Я подтверждаю немедленное закрытие всех открытых позиций по рынку (Аварийный Flat)</span>
            </label>
          ) : null}

          {/* Real-Time Bridge Feedback */}
          {dispatched.length > 0 ? (
            <div className="flex flex-col gap-1.5 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] p-2.5 text-xs">
              <div className="text-[10px] font-semibold uppercase tracking-wider text-[var(--text-secondary)]">
                Подтверждение исполнения по каждому объекту
              </div>
              {dispatched.map((d) => (
                <div key={d.command_id} className="flex items-center justify-between gap-2 font-mono text-[11px] tabular-nums">
                  <span className="truncate text-[var(--text-primary)]">
                    Мост #{d.mt5_login} ({d.account_name})
                  </span>
                  {d.status === "CONFIRMED" ? (
                    <span className="inline-flex shrink-0 items-center gap-1 rounded-[2px] bg-[var(--bg-flash-up)] px-1.5 py-0.5 text-[10.5px] font-semibold text-[var(--color-profit)]">
                      <CheckCircle2 className="size-3" /> исполнена ({d.latency_ms ?? 0} ms)
                    </span>
                  ) : d.status === "NO_RESPONSE" ? (
                    <span className="shrink-0 rounded-[2px] bg-[var(--bg-flash-down)] px-1.5 py-0.5 text-[10.5px] font-semibold text-[var(--color-loss)]">
                      ответ не получен
                    </span>
                  ) : (
                    <span className="shrink-0 rounded-[2px] bg-[var(--bg-surface)] px-1.5 py-0.5 text-[10.5px] font-semibold text-[var(--color-warning)]">
                      команда отправлена
                    </span>
                  )}
                </div>
              ))}
            </div>
          ) : null}

          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-subtle)] pt-2.5">
            <button
              type="button"
              disabled={scope !== "all" && !targetId}
              onClick={() => setPendingAction("resume")}
              className="inline-flex h-8 items-center gap-1.5 rounded-[4px] border border-[var(--color-profit)] bg-[var(--bg-flash-up)] px-3 text-xs font-medium text-[var(--color-profit)] hover:opacity-90 disabled:opacity-50"
            >
              <Play className="size-3.5" />
              Возобновить торговлю (2FA)
            </button>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={onClose}
                className="h-8 rounded-[4px] border border-[var(--border-subtle)] px-3 text-xs text-[var(--text-secondary)]"
              >
                Отмена
              </button>
              <button
                type="button"
                disabled={
                  (scope !== "all" && !targetId) || (mode === "EMERGENCY_CLOSE_ALL" && !flatConfirmed)
                }
                onClick={() => setPendingAction("trigger")}
                className="inline-flex h-8 items-center gap-1.5 rounded-[4px] bg-[var(--color-loss)] px-3.5 text-xs font-semibold text-white hover:opacity-90 disabled:opacity-50"
              >
                <AlertOctagon className="size-3.5" />
                Активировать Kill Switch (2FA)
              </button>
            </div>
          </div>
        </div>
      </TerminalModal>

      <TwoFactorChallenge
        open={Boolean(pendingAction)}
        onClose={() => {
          setPendingAction(null);
          setError(null);
        }}
        title={pendingAction === "resume" ? "Возобновить торговлю роботов" : `Подтверждение Kill Switch (${mode})`}
        description="Действие записывается в Audit Log и отправляется в Telegram. Подтвердите через 2FA или Touch ID."
        loading={busy}
        error={error}
        onVerify={handleVerify2FA}
      />
    </>
  );
}

export function RiskAlertsOnlyBanner() {
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 text-[11px]">
      <div className="flex items-center gap-2 text-[var(--text-secondary)]">
        <ShieldAlert className="size-3.5 shrink-0 text-[var(--color-warning)]" />
        <span>
          <strong className="text-[var(--text-primary)]">Risk Alerts Only:</strong> мониторинг Daily DD, аномального спреда и
          событий CPI / FOMC / NFP работает только в режиме информационных алертов (UI + Telegram). Терминал{" "}
          <strong>никогда</strong> не останавливает роботов автоматически.
        </span>
      </div>
    </div>
  );
}
