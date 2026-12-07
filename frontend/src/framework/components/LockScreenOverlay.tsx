import { type FormEvent, useCallback, useEffect, useRef, useState } from "react";

import { Fingerprint, KeyRound, Lock, LogOut, ShieldAlert } from "lucide-react";

import { AppLogo } from "@/components/app-logo";
import { AsyncButton } from "@/components/ui/async-button";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { notify } from "@/components/ui/toast";
import { apiRequest, authApi, setAccessToken } from "@/framework/api-client";
import { useI18n } from "@/framework/i18n";
import { soundEngine } from "@/framework/sound-engine";
import { useTerminalStore } from "@/framework/terminal-store";
import { formatTerminalClock, useUtcClock } from "@/framework/use-utc-clock";
import { prepareRequestOptions, serializeCredential } from "@/framework/webauthn";
import { isReducedMotionEnabled } from "@/lib/motion";
import {
  biometricGetDeviceId,
  biometricSignChallenge,
  biometricStatus,
  clearDesktopSession,
  isTauriDesktop,
  setAppLockState,
  triggerHaptic,
  unlockDesktopSession,
  updateTouchBar,
} from "@/services/tauriBridge";

export interface LockScreenUser {
  id: string;
  username?: string;
  name: string;
  email: string;
  avatar?: string;
}

/**
 * Unified minimalist centered Lock Screen matching `/login` (Post-Fix 3 §5):
 * - max-width: 400px, flat var(--bg-panel), 1px solid var(--border-subtle), radius 4px, 0 shadows/blur/gradients
 * - Native macOS Touch ID ONLY via LAContext (never navigator.credentials in desktop WebView)
 * - Touch ID button completely hidden unless biometricStatus().enrolled === true
 * - Auto-triggers Touch ID once on mount (single-shot ref guard) when enrolled
 */
export function LockScreenOverlay({ user }: { user: LockScreenUser }) {
  const { t } = useI18n();
  const screenLocked = useTerminalStore((s) => s.screenLocked);
  const setScreenLocked = useTerminalStore((s) => s.setScreenLocked);
  const timezone = useTerminalStore((s) => s.timezone);
  const timeFormat = useTerminalStore((s) => s.timeFormat);
  const now = useUtcClock(1000);
  const clock = formatTerminalClock(now, timezone, timeFormat);

  const [password, setPassword] = useState("");
  const [totpCode, setTotpCode] = useState("");
  const [needTotp, setNeedTotp] = useState(false);
  const [passwordError, setPasswordError] = useState<string | null>(null);
  const [biometricError, setBiometricError] = useState<string | null>(null);
  const [shakeKey, setShakeKey] = useState(0);
  const [unlocking, setUnlocking] = useState(false);
  const [loading, setLoading] = useState(false);
  const [passkeyLoading, setPasskeyLoading] = useState(false);
  const [hasDesktopBio, setHasDesktopBio] = useState(false);
  const autoPromptedRef = useRef(false);
  const bioTriggerRef = useRef<(() => Promise<void>) | null>(null);

  const inDesktop = isTauriDesktop();

  const finishUnlockWithFade = useCallback(() => {
    if (isReducedMotionEnabled()) {
      setUnlocking(false);
      setScreenLocked(false);
      return;
    }
    setUnlocking(true);
    window.setTimeout(() => {
      setScreenLocked(false);
      setUnlocking(false);
    }, 160);
  }, [setScreenLocked]);

  useEffect(() => {
    if (!screenLocked) {
      autoPromptedRef.current = false;
      setUnlocking(false);
      return;
    }
    if (!inDesktop) return;
    let cancelled = false;
    void (async () => {
      const bridge = await import("@/services/tauriBridge");
      if (bridge.getCachedBiometricEnrolled() && !cancelled) {
        setHasDesktopBio(true);
      }
      const st = await biometricStatus().catch(() => ({ enrolled: false }));
      if (cancelled) return;
      if (st.enrolled) {
        setHasDesktopBio(true);
        return;
      }
      try {
        const res = await apiRequest<{ devices?: unknown[] }>("/auth/biometric/devices");
        if (cancelled) return;
        const hasServerDev = Array.isArray(res?.devices) && res.devices.length > 0;
        if (hasServerDev) bridge.setCachedBiometricEnrolled(true);
        setHasDesktopBio(hasServerDev);
      } catch {
        if (!cancelled) setHasDesktopBio(bridge.getCachedBiometricEnrolled());
      }
    })();

    // Ensure Touch Bar is immediately in locked mode; native menu/tray gating is handled atomically by Rust AppState.
    void updateTouchBar({
      mode: "locked",
      symbol: "",
      price: "",
      change_pct: 0,
      timeframe: "H1",
      muted: false,
      locked: true,
      is_authenticated: false,
    });

    return () => {
      cancelled = true;
    };
  }, [screenLocked, inDesktop]);

  // Single-shot auto-trigger of macOS Touch ID when Lock Screen mounts
  useEffect(() => {
    if (!screenLocked || !inDesktop || !hasDesktopBio) return;
    if (autoPromptedRef.current) return;
    autoPromptedRef.current = true;
    const timer = window.setTimeout(() => {
      void bioTriggerRef.current?.();
    }, 180);
    return () => window.clearTimeout(timer);
  }, [screenLocked, inDesktop, hasDesktopBio]);

  // Allow MacBook Touch Bar "Touch ID Unlock" button to trigger biometric unlock while locked
  useEffect(() => {
    if (!screenLocked || !inDesktop) return;
    const onTouchBar = (ev: Event) => {
      const detail = (ev as CustomEvent<{ action?: string }>).detail;
      if (detail?.action === "unlock_touch_id") {
        void bioTriggerRef.current?.();
      }
    };
    window.addEventListener("ht:touchbar-action", onTouchBar);
    return () => window.removeEventListener("ht:touchbar-action", onTouchBar);
  }, [screenLocked, inDesktop]);

  const triggerBioUnlock = useCallback(async () => {
    await bioTriggerRef.current?.();
  }, []);
  void triggerBioUnlock;

  if (!screenLocked) return null;

  const loginIdentifier = user.email || user.username || user.name;
  const initials = (user.name || user.username || "HT")
    .split(" ")
    .map((p) => p[0])
    .join("")
    .slice(0, 2)
    .toUpperCase();

  const logLockEvent = (event: "unlocked" | "failed", method: string, reason?: string) => {
    void apiRequest("/auth/lock-screen/event", {
      method: "POST",
      body: JSON.stringify({ event, method, details: reason ? { reason } : {} }),
    }).catch(() => undefined);
  };

  async function completeDesktopUnlock(accessToken: string) {
    await unlockDesktopSession(accessToken);
    await setAppLockState(false);
    setAccessToken(accessToken);
  }

  async function handlePasswordUnlock(e: FormEvent) {
    e.preventDefault();
    setPasswordError(null);
    setBiometricError(null);
    setLoading(true);
    try {
      const res = await authApi.login({
        username: user.username || user.email || user.name,
        password,
        totp_code: totpCode || undefined,
      });
      await completeDesktopUnlock(res.access_token);
      logLockEvent("unlocked", totpCode ? "2FA TOTP" : "Password");
      setPassword("");
      setTotpCode("");
      finishUnlockWithFade();
      soundEngine.play("authSuccess");
      void triggerHaptic("alignment");
      notify.success(t.auth.unlockedSuccess);
    } catch (err) {
      const msg = err instanceof Error ? err.message : t.common.errorTitle;
      if (msg.toLowerCase().includes("totp")) {
        setNeedTotp(true);
      }
      logLockEvent("failed", totpCode ? "2FA TOTP" : "Password", msg);
      setPasswordError(msg);
      setShakeKey((k) => k + 1);
      soundEngine.play("authError");
      notify.error(t.common.errorTitle, msg);
    } finally {
      setLoading(false);
    }
  }

  async function handleBiometricUnlock() {
    setBiometricError(null);
    setPasswordError(null);
    setPasskeyLoading(true);
    let attemptedMethod = inDesktop ? "Touch ID" : "Passkey";
    try {
      // Strictly native macOS LAContext inside Tauri Desktop (ZERO navigator.credentials in WebView)
      if (inDesktop) {
        if (!hasDesktopBio) {
          throw new Error("Touch ID не подключён на этом устройстве.");
        }
        const deviceId = await biometricGetDeviceId();
        if (!deviceId) {
          throw new Error("Ключ устройства не найден в Keychain.");
        }
        attemptedMethod = "Touch ID";
        const { challenge_key, challenge } = await authApi.biometricChallenge(deviceId);
        const signature_b64 = await biometricSignChallenge(
          challenge,
          "Разблокировка Huseynovlar Terminal",
        );
        const res = await authApi.biometricVerify({
          device_id: deviceId,
          challenge_key,
          signature_b64,
        });
        await completeDesktopUnlock(res.access_token);
        logLockEvent("unlocked", "Touch ID");
        finishUnlockWithFade();
        soundEngine.play("authSuccess");
        void triggerHaptic("alignment");
        notify.success(t.auth.unlockedSuccess);
        return;
      }

      // Web browser Passkey (WebAuthn)
      if (!window.PublicKeyCredential) {
        setBiometricError("Passkey не поддерживается в этом браузере. Введите пароль.");
        return;
      }
      const { challenge_key, options } = await authApi.webauthnLoginOptions(user.username || user.email);
      const publicKey = prepareRequestOptions(options);
      const cred = (await navigator.credentials.get({ publicKey })) as PublicKeyCredential | null;
      if (!cred) throw new Error("Аутентификация отменена");
      const res = await authApi.webauthnLoginVerify(challenge_key, serializeCredential(cred));
      await completeDesktopUnlock(res.access_token);
      logLockEvent("unlocked", "Passkey");
      finishUnlockWithFade();
      soundEngine.play("authSuccess");
      notify.success(t.auth.unlockedSuccess);
    } catch (err) {
      const rawMsg = err instanceof Error ? err.message : t.common.errorTitle;
      const lower = rawMsg.toLowerCase();
      const isCancelled =
        lower.includes("cancel") ||
        lower.includes("отмен") ||
        lower.includes("abort") ||
        lower.includes("notallowed") ||
        lower.includes("dismiss");
      const friendlyMsg = isCancelled
        ? inDesktop
          ? "Touch ID отменён. Повторить или ввести пароль"
          : "Passkey отменён. Повторить или ввести пароль"
        : rawMsg;
      logLockEvent("failed", attemptedMethod, rawMsg);
      setBiometricError(friendlyMsg);
      if (!isCancelled) {
        soundEngine.play("authError");
      }
    } finally {
      setPasskeyLoading(false);
    }
  }

  bioTriggerRef.current = handleBiometricUnlock;

  async function handleSignOut() {
    try {
      await authApi.logout();
    } catch {
      // ignore
    } finally {
      await clearDesktopSession().catch(() => {});
    }
    setScreenLocked(false);
    window.location.replace("/auth/v2/login");
  }

  const showBiometricButton = inDesktop ? hasDesktopBio : typeof window !== "undefined" && Boolean(window.PublicKeyCredential);

  return (
    <div
      className={`fixed inset-0 z-[9990] flex h-dvh w-full items-center justify-center bg-[var(--bg-canvas)] p-4 text-[var(--text-primary)] ${
        unlocking ? "ht-lock-exit" : ""
      }`}
    >
      <div className="ht-auth-card-enter w-full max-w-[400px] space-y-5 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-6">
        <div className="flex flex-col items-center space-y-2 text-center">
          <AppLogo className="size-12" />
          <div className="flex items-center gap-1.5 text-[11px] font-medium text-[var(--text-muted)]">
            <Lock className="size-3.5 text-[var(--accent-blue)]" />
            <span>{t.auth.lockTitle}</span>
            <span>·</span>
            <span className="font-mono tabular-nums">
              {clock.time} {clock.label}
            </span>
          </div>
        </div>

        <div className="flex items-center gap-3 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 py-2.5">
          <div className="flex size-9 shrink-0 items-center justify-center overflow-hidden rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] font-mono text-[12px] font-semibold text-[var(--text-primary)]">
            {user.avatar ? (
              <img src={user.avatar} alt={user.name} className="size-full object-cover" />
            ) : (
              initials
            )}
          </div>
          <div className="min-w-0">
            <h2 className="truncate text-[14px] font-semibold tracking-tight text-[var(--text-primary)]">
              {user.name}
            </h2>
            <p className="truncate font-mono text-[11px] text-[var(--text-muted)]">{loginIdentifier}</p>
          </div>
        </div>

        {showBiometricButton ? (
          <div className="space-y-2">
            <AsyncButton
              type="button"
              className={`w-full gap-2 rounded-[4px] bg-[var(--accent-blue)] text-white hover:opacity-90 ${
                passkeyLoading ? "ht-touchid-scanning" : ""
              }`}
              loading={passkeyLoading}
              loadingText={t.auth.passkeyLoading}
              onClick={() => void handleBiometricUnlock()}
            >
              <Fingerprint className="size-4" />
              <span>{inDesktop ? "Разблокировать через Touch ID" : "Разблокировать через Passkey"}</span>
            </AsyncButton>

            {biometricError ? (
              <div className="flex items-center gap-2 rounded-[4px] border border-[var(--accent-amber)]/45 bg-[var(--accent-amber)]/10 px-2.5 py-1.5 text-[11.5px] text-[var(--text-primary)]">
                <Fingerprint className="size-3.5 shrink-0 text-[var(--accent-amber)]" />
                <span>{biometricError}</span>
              </div>
            ) : null}

            <div className="flex items-center gap-2 pt-1 text-[10px] uppercase tracking-wider text-[var(--text-muted)]">
              <div className="h-px flex-1 bg-[var(--border-subtle)]" />
              <span>или пароль</span>
              <div className="h-px flex-1 bg-[var(--border-subtle)]" />
            </div>
          </div>
        ) : null}

        <form onSubmit={(e) => void handlePasswordUnlock(e)} className="space-y-3">
          {/* Hidden semantic username field for Apple Passwords / Keychain AutoFill */}
          <input
            type="email"
            name="username"
            autoComplete="username"
            value={user.email || loginIdentifier}
            readOnly
            tabIndex={-1}
            className="sr-only"
          />

          <div className="space-y-1.5">
            <Label htmlFor="lock-password">{t.auth.password}</Label>
            <Input
              id="lock-password"
              name="password"
              type="password"
              value={password}
              onChange={(e) => {
                setPassword(e.target.value);
                if (passwordError) setPasswordError(null);
              }}
              autoComplete="current-password"
              required
            />
          </div>

          {needTotp ? (
            <div className="ht-auth-step-enter space-y-1.5">
              <Label htmlFor="lock-totp">{t.auth.totpCode}</Label>
              <Input
                id="lock-totp"
                name="otp"
                type="text"
                inputMode="numeric"
                pattern="[0-9]*"
                autoComplete="one-time-code"
                maxLength={6}
                placeholder="000000"
                value={totpCode}
                onChange={(e) => setTotpCode(e.target.value.replace(/\D/g, "").slice(0, 6))}
                className="font-mono tracking-widest tabular-nums"
                required
              />
            </div>
          ) : null}

          {passwordError ? (
            <div
              key={shakeKey}
              className="ht-shake flex items-center gap-2 rounded-[4px] border border-[var(--bear)]/50 bg-[var(--bear-bg)] px-2.5 py-2 text-xs text-[var(--bear)]"
            >
              <ShieldAlert className="size-4 shrink-0" />
              <span>{passwordError}</span>
            </div>
          ) : null}

          <AsyncButton
            type="submit"
            variant="outline"
            className="w-full gap-2 rounded-[4px]"
            loading={loading}
            loadingText={t.common.authenticating}
          >
            <KeyRound className="size-4" />
            <span>{t.auth.unlock}</span>
          </AsyncButton>
        </form>

        <div className="border-t border-[var(--border-subtle)] pt-3 text-center">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => void handleSignOut()}
            className="h-7 gap-1.5 text-[11.5px] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
          >
            <LogOut className="size-3.5" />
            <span>Выйти и сменить аккаунт</span>
          </Button>
        </div>
      </div>
    </div>
  );
}
