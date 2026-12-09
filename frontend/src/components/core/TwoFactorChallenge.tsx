import * as React from "react";

import { Fingerprint, KeyRound, ShieldAlert } from "lucide-react";

import { useTerminalStore } from "@/framework/terminal-store";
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
  username?: string;
  allowBiometric?: boolean;
  loading?: boolean;
  error?: string | null;
  onVerify: (result: TwoFactorResult) => void | Promise<void>;
}

/**
 * Unified 2FA verification modal built on `<TerminalModal />`.
 * - Single semantic `<input name="otp" autoComplete="one-time-code">` inside `<form>` with `sr-only` username
 *   for Apple Passwords / Safari / Password Manager AutoFill.
 * - Automatic submission on the 6th digit.
 * - In Tauri desktop (`isTauriDesktop()`), offers both Touch ID / Windows Hello and 6-digit TOTP.
 */
export function TwoFactorChallenge({
  open,
  onClose,
  title = "Подтверждение 2FA",
  description = "Введите 6-значный код из приложения-аутентификатора для выполнения критического действия.",
  actionLabel = "Подтвердить",
  challengeToken,
  username,
  allowBiometric = true,
  loading = false,
  error = null,
  onVerify,
}: TwoFactorChallengeProps) {
  const cachedUser = useTerminalStore((s) => s.cachedUser);
  const resolvedUsername = username || cachedUser?.email || cachedUser?.username || "";
  const [code, setCode] = React.useState("");
  const [localError, setLocalError] = React.useState<string | null>(null);
  const [shakeKey, setShakeKey] = React.useState(0);
  const [biometricPending, setBiometricPending] = React.useState(false);
  const [biometricEnrolled, setBiometricEnrolled] = React.useState(false);
  const inputRef = React.useRef<HTMLInputElement | null>(null);
  const submittedCodeRef = React.useRef<string | null>(null);

  const isDesktop = isTauriDesktop() && allowBiometric && biometricEnrolled;
  const displayError = error ?? localError;
  const busy = loading || biometricPending;

  React.useEffect(() => {
    if (displayError) {
      setShakeKey((k) => k + 1);
    }
  }, [displayError]);

  React.useEffect(() => {
    if (open) {
      setCode("");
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
        inputRef.current?.focus();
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

  const handleCodeChange = (raw: string) => {
    const cleaned = raw.replace(/\D/g, "").slice(0, 6);
    setCode(cleaned);
    if (cleaned.length < 6) {
      submittedCodeRef.current = null;
    }
  };

  const handleFormSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (code.length === 6) {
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
      icon={<KeyRound className="size-4 text-[var(--color-primary)]" />}
      closeOnOverlayClick={!busy}
      closeOnEscape={!busy}
      footer={
        <>
          <button
            type="button"
            disabled={busy}
            onClick={onClose}
            className="ht-pressable h-8 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 text-[12px] font-medium text-[var(--text-secondary)] hover:border-[var(--border-active)] hover:text-[var(--text-primary)] disabled:opacity-50"
          >
            Отмена
          </button>
          <button
            type="submit"
            form="two-factor-challenge-form"
            disabled={busy || code.length !== 6}
            className="ht-pressable h-8 rounded-[4px] border border-[var(--color-primary)] bg-[var(--color-primary)] px-3 text-[12px] font-medium text-white hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-45"
          >
            {busy ? "Проверка…" : actionLabel}
          </button>
        </>
      }
    >
      <form id="two-factor-challenge-form" onSubmit={handleFormSubmit} className="space-y-4">
        {/* Visually hidden semantic username field for Apple Passwords / Safari 2FA AutoFill */}
        <input
          type="email"
          name="username"
          autoComplete="username"
          value={resolvedUsername}
          readOnly
          tabIndex={-1}
          className="sr-only"
        />

        <p className="text-[12px] leading-relaxed text-[var(--text-secondary)]">{description}</p>

        {isDesktop ? (
          <div className="space-y-2">
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleBiometric()}
              className={`ht-pressable flex h-9 w-full items-center justify-center gap-2 rounded-[4px] border border-[var(--border-active)] bg-[var(--bg-toolbar)] px-3 text-[12px] font-medium text-[var(--text-primary)] hover:border-[var(--color-primary)] disabled:opacity-50 ${
                biometricPending ? "ht-touchid-scanning border-[var(--color-primary)]" : ""
              }`}
            >
              <Fingerprint className="size-4 text-[var(--color-primary)]" />
              <span>Touch ID / Windows Hello</span>
            </button>
            <div className="flex items-center gap-2 text-[10px] uppercase tracking-wider text-[var(--text-secondary)]">
              <div className="h-px flex-1 bg-[var(--border-subtle)]" />
              <span>или код 2FA (6 цифр)</span>
              <div className="h-px flex-1 bg-[var(--border-subtle)]" />
            </div>
          </div>
        ) : null}

        <div key={shakeKey} className={shakeKey > 0 && displayError ? "ht-shake" : undefined}>
          <input
            ref={inputRef}
            type="text"
            inputMode="numeric"
            pattern="[0-9]*"
            name="otp"
            autoComplete="one-time-code"
            maxLength={6}
            disabled={busy}
            value={code}
            onChange={(e) => handleCodeChange(e.target.value)}
            placeholder="000000"
            aria-label="6-значный код 2FA"
            className="h-11 w-full rounded-[4px] border border-[var(--border-active)] bg-[var(--bg-surface)] px-3 text-center font-mono text-[20px] font-semibold tracking-[0.45em] text-[var(--text-primary)] tabular-nums outline-none focus:border-[var(--color-primary)] disabled:opacity-50"
          />
        </div>

        {displayError ? (
          <div
            key={`err-${shakeKey}`}
            className="ht-shake flex items-center gap-2 rounded-[4px] border border-[var(--color-loss)] bg-[var(--bg-flash-down)] px-2.5 py-2 text-[11px] text-[var(--color-loss)]"
          >
            <ShieldAlert className="size-3.5 shrink-0" />
            <span>{displayError}</span>
          </div>
        ) : null}
      </form>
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
