import * as React from "react";

import { Fingerprint, KeyRound, ShieldAlert } from "lucide-react";

import { isTauriDesktop } from "@/services/tauriBridge";

import { TerminalModal } from "./TerminalModal";

export type TwoFactorMethod = "totp" | "biometric";

export interface TwoFactorResult {
  method: TwoFactorMethod;
  code?: string;
  biometricSignature?: string;
}

export interface TwoFactorChallengeProps {
  open: boolean;
  onClose: () => void;
  title?: string;
  description?: string;
  actionLabel?: string;
  challengeToken?: string;
  allowBiometric?: boolean;
  loading?: boolean;
  error?: string | null;
  onVerify: (result: TwoFactorResult) => void | Promise<void>;
}

/**
 * Unified 2FA verification modal built on `<TerminalModal />`.
 * - 6-digit TOTP input with automatic submission on the 6th digit.
 * - In Tauri desktop (`isTauriDesktop()`), offers both Touch ID / Windows Hello and 6-digit TOTP.
 */
export function TwoFactorChallenge({
  open,
  onClose,
  title = "Подтверждение 2FA",
  description = "Введите 6-значный код из приложения-аутентификатора для выполнения критического действия.",
  actionLabel = "Подтвердить",
  challengeToken,
  allowBiometric = true,
  loading = false,
  error = null,
  onVerify,
}: TwoFactorChallengeProps) {
  const [digits, setDigits] = React.useState<string[]>(["", "", "", "", "", ""]);
  const [localError, setLocalError] = React.useState<string | null>(null);
  const [biometricPending, setBiometricPending] = React.useState(false);
  const [biometricEnrolled, setBiometricEnrolled] = React.useState(false);
  const inputRefs = React.useRef<Array<HTMLInputElement | null>>([]);
  const submittedCodeRef = React.useRef<string | null>(null);

  const isDesktop = isTauriDesktop() && allowBiometric && biometricEnrolled;
  const code = digits.join("");
  const displayError = error ?? localError;
  const busy = loading || biometricPending;

  React.useEffect(() => {
    if (open) {
      setDigits(["", "", "", "", "", ""]);
      setLocalError(null);
      setBiometricPending(false);
      submittedCodeRef.current = null;
      if (isTauriDesktop() && allowBiometric) {
        void (async () => {
          const bridge = await import("@/services/tauriBridge");
          if (bridge.getCachedBiometricEnrolled()) {
            setBiometricEnrolled(true);
          }
          const st = await bridge.biometricStatus().catch(() => ({ enrolled: false }));
          if (st.enrolled) {
            setBiometricEnrolled(true);
            return;
          }
          try {
            const { apiRequest } = await import("@/framework/api-client");
            const res = await apiRequest<{ devices?: unknown[] }>("/auth/biometric/devices");
            const hasServerDev = Array.isArray(res?.devices) && res.devices.length > 0;
            if (hasServerDev) bridge.setCachedBiometricEnrolled(true);
            setBiometricEnrolled(hasServerDev);
          } catch {
            setBiometricEnrolled(bridge.getCachedBiometricEnrolled());
          }
        })();
      } else {
        setBiometricEnrolled(false);
      }
      requestAnimationFrame(() => {
        inputRefs.current[0]?.focus();
      });
    }
  }, [open, allowBiometric]);

  const submitTotp = React.useCallback(
    async (sixDigits: string) => {
      if (sixDigits.length !== 6 || busy) return;
      if (submittedCodeRef.current === sixDigits) return;
      submittedCodeRef.current = sixDigits;
      setLocalError(null);
      try {
        await onVerify({ method: "totp", code: sixDigits });
      } catch (err) {
        submittedCodeRef.current = null;
        setLocalError(err instanceof Error ? err.message : "Неверный код 2FA");
      }
    },
    [busy, onVerify],
  );

  React.useEffect(() => {
    if (open && code.length === 6 && /^\d{6}$/.test(code)) {
      void submitTotp(code);
    }
  }, [open, code, submitTotp]);

  const handleDigitChange = (index: number, raw: string) => {
    const cleaned = raw.replace(/\D/g, "");
    if (!cleaned) {
      setDigits((prev) => {
        const next = [...prev];
        next[index] = "";
        return next;
      });
      submittedCodeRef.current = null;
      return;
    }

    if (cleaned.length > 1) {
      const chars = cleaned.slice(0, 6).split("");
      setDigits((prev) => {
        const next = [...prev];
        for (let i = 0; i < 6; i++) {
          next[i] = chars[i] ?? "";
        }
        return next;
      });
      const focusIdx = Math.min(chars.length, 5);
      inputRefs.current[focusIdx]?.focus();
      return;
    }

    setDigits((prev) => {
      const next = [...prev];
      next[index] = cleaned;
      return next;
    });
    submittedCodeRef.current = null;
    if (index < 5) {
      inputRefs.current[index + 1]?.focus();
    }
  };

  const handleKeyDown = (index: number, e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Backspace" && !digits[index] && index > 0) {
      inputRefs.current[index - 1]?.focus();
    } else if (e.key === "ArrowLeft" && index > 0) {
      e.preventDefault();
      inputRefs.current[index - 1]?.focus();
    } else if (e.key === "ArrowRight" && index < 5) {
      e.preventDefault();
      inputRefs.current[index + 1]?.focus();
    } else if (e.key === "Enter" && code.length === 6) {
      e.preventDefault();
      void submitTotp(code);
    }
  };

  const handleBiometric = async () => {
    if (busy) return;
    setBiometricPending(true);
    setLocalError(null);
    try {
      const { biometricGetDeviceId, biometricSignChallenge, triggerHaptic } = await import(
        "@/services/tauriBridge"
      );
      const { authApi } = await import("@/framework/api-client");
      const challenge = challengeToken ?? `2fa:${Date.now()}`;
      const signature = await biometricSignChallenge(
        challenge,
        title || "Подтверждение 2FA (Touch ID / Windows Hello)",
      );
      const deviceId = await biometricGetDeviceId();
      if (deviceId) {
        await authApi.biometric2faVerify({
          device_id: deviceId,
          challenge,
          signature_b64: signature,
          action: "2fa.biometric_confirm",
        });
      }
      void triggerHaptic("alignment");
      await onVerify({ method: "biometric", biometricSignature: signature });
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : "Не удалось пройти проверку Touch ID / Windows Hello");
    } finally {
      setBiometricPending(false);
    }
  };

  return (
    <TerminalModal
      open={open}
      onClose={busy ? () => undefined : onClose}
      size="sm"
      title={title}
      icon={<KeyRound className="size-4 text-[var(--accent-blue)]" />}
      closeOnOverlayClick={!busy}
      closeOnEscape={!busy}
      footer={
        <>
          <button
            type="button"
            disabled={busy}
            onClick={onClose}
            className="ht-pressable h-8 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-3 text-[12px] font-medium text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)] disabled:opacity-50"
          >
            Отмена
          </button>
          <button
            type="button"
            disabled={busy || code.length !== 6}
            onClick={() => void submitTotp(code)}
            className="ht-pressable h-8 rounded-[4px] border border-[var(--accent-blue)] bg-[var(--accent-blue)] px-3 text-[12px] font-medium text-white hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-45"
          >
            {busy ? "Проверка…" : actionLabel}
          </button>
        </>
      }
    >
      <div className="space-y-4">
        <p className="text-[12px] leading-relaxed text-[var(--text-secondary)]">{description}</p>

        {isDesktop ? (
          <div className="space-y-2">
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleBiometric()}
              className="ht-pressable flex h-9 w-full items-center justify-center gap-2 rounded-[4px] border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 text-[12px] font-medium text-[var(--text-primary)] hover:border-[var(--accent-blue)] disabled:opacity-50"
            >
              <Fingerprint className="size-4 text-[var(--accent-blue)]" />
              <span>Touch ID / Windows Hello</span>
            </button>
            <div className="flex items-center gap-2 text-[10px] uppercase tracking-wider text-[var(--text-muted)]">
              <div className="h-px flex-1 bg-[var(--border-subtle)]" />
              <span>или код 2FA (6 цифр)</span>
              <div className="h-px flex-1 bg-[var(--border-subtle)]" />
            </div>
          </div>
        ) : null}

        <div className="flex items-center justify-between gap-2">
          {digits.map((digit, idx) => (
            <input
              key={idx}
              ref={(el) => {
                inputRefs.current[idx] = el;
              }}
              type="text"
              inputMode="numeric"
              autoComplete={idx === 0 ? "one-time-code" : "off"}
              maxLength={6}
              disabled={busy}
              value={digit}
              onChange={(e) => handleDigitChange(idx, e.target.value)}
              onKeyDown={(e) => handleKeyDown(idx, e)}
              aria-label={`Цифра ${idx + 1} кода 2FA`}
              className="h-11 w-full rounded-[4px] border border-[var(--border-strong)] bg-[var(--bg-input)] text-center font-mono text-[18px] font-semibold text-[var(--text-primary)] tabular-nums outline-none focus:border-[var(--accent-blue)] disabled:opacity-50"
            />
          ))}
        </div>

        {displayError ? (
          <div className="flex items-center gap-2 rounded-[4px] border border-[var(--bear)] bg-[var(--bear-bg)] px-2.5 py-2 text-[11px] text-[var(--bear)]">
            <ShieldAlert className="size-3.5 shrink-0" />
            <span>{displayError}</span>
          </div>
        ) : null}
      </div>
    </TerminalModal>
  );
}

export interface Require2FAOptions {
  title?: string;
  description?: string;
  actionLabel?: string;
  challengeToken?: string;
  allowBiometric?: boolean;
}

interface Pending2FARequest extends Require2FAOptions {
  resolve: (result: TwoFactorResult | null) => void;
}

/**
 * Imperative hook for triggering `<TwoFactorChallenge />` on critical actions without pre-rendered 2FA fields.
 * Usage:
 * ```tsx
 * const { require2FA, twoFactorModal } = useRequire2FA();
 * const res = await require2FA({ title: "Остановка робота", actionLabel: "Подтвердить Kill Switch" });
 * if (!res) return; // cancelled
 * ```
 */
export function useRequire2FA() {
  const [pending, setPending] = React.useState<Pending2FARequest | null>(null);

  const require2FA = React.useCallback((options: Require2FAOptions = {}): Promise<TwoFactorResult | null> => {
    return new Promise((resolve) => {
      setPending({ ...options, resolve });
    });
  }, []);

  const handleClose = React.useCallback(() => {
    setPending((prev) => {
      prev?.resolve(null);
      return null;
    });
  }, []);

  const handleVerify = React.useCallback((result: TwoFactorResult) => {
    setPending((prev) => {
      prev?.resolve(result);
      return null;
    });
  }, []);

  const twoFactorModal = (
    <TwoFactorChallenge
      open={pending !== null}
      onClose={handleClose}
      title={pending?.title}
      description={pending?.description}
      actionLabel={pending?.actionLabel}
      challengeToken={pending?.challengeToken}
      allowBiometric={pending?.allowBiometric}
      onVerify={handleVerify}
    />
  );

  return { require2FA, twoFactorModal };
}
