import { type FormEvent, useEffect, useState } from "react";

import { Fingerprint, KeyRound, Lock, LogOut, ShieldAlert } from "lucide-react";

import { AsyncButton } from "@/components/ui/async-button";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { notify } from "@/components/ui/toast";
import { apiRequest, authApi, setAccessToken } from "@/framework/api-client";
import { AuthShowcasePanel } from "@/framework/components/AuthShowcasePanel";
import { useI18n } from "@/framework/i18n";
import { soundEngine } from "@/framework/sound-engine";
import { useTerminalStore } from "@/framework/terminal-store";
import { formatTerminalClock, useUtcClock } from "@/framework/use-utc-clock";
import { prepareRequestOptions, serializeCredential } from "@/framework/webauthn";
import {
  biometricGetDeviceId,
  biometricHasKey,
  biometricSignChallenge,
  isTauriDesktop,
  triggerHaptic,
} from "@/services/tauriBridge";

export interface LockScreenUser {
  id: string;
  username?: string;
  name: string;
  email: string;
  avatar?: string;
}

/**
 * Full-screen split-layout Lock Screen matching `/auth/v2/login` (fix-chunk-6 §1.3).
 * Primary unlock in Tauri Desktop: Touch ID / Windows Hello (Ed25519 in OS Keychain).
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
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [passkeyLoading, setPasskeyLoading] = useState(false);
  const [hasDesktopBio, setHasDesktopBio] = useState(false);

  useEffect(() => {
    if (!screenLocked || !isTauriDesktop()) return;
    void biometricHasKey().then(setHasDesktopBio);
  }, [screenLocked]);

  if (!screenLocked) return null;

  const loginIdentifier = user.username || user.email || user.name;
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

  async function handlePasswordUnlock(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setLoading(true);
    try {
      const res = await authApi.login({
        username: loginIdentifier,
        password,
        totp_code: totpCode || undefined,
      });
      setAccessToken(res.access_token);
      logLockEvent("unlocked", totpCode ? "2FA TOTP" : "Password");
      setPassword("");
      setTotpCode("");
      setScreenLocked(false);
      soundEngine.play("authSuccess");
      void triggerHaptic("alignment");
      notify.success(t.auth.unlockedSuccess);
    } catch (err) {
      const msg = err instanceof Error ? err.message : t.common.errorTitle;
      if (msg.toLowerCase().includes("totp")) {
        setNeedTotp(true);
      }
      logLockEvent("failed", totpCode ? "2FA TOTP" : "Password", msg);
      setError(msg);
      soundEngine.play("authError");
      notify.error(t.common.errorTitle, msg);
    } finally {
      setLoading(false);
    }
  }

  async function handleBiometricUnlock() {
    setError(null);
    setPasskeyLoading(true);
    let attemptedMethod = "Passkey";
    try {
      // 1. Native Tauri Desktop Touch ID / Windows Hello (Ed25519 in Keychain)
      if (isTauriDesktop() && hasDesktopBio) {
        const deviceId = await biometricGetDeviceId();
        if (deviceId) {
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
          setAccessToken(res.access_token);
          logLockEvent("unlocked", "Touch ID");
          setScreenLocked(false);
          soundEngine.play("authSuccess");
          void triggerHaptic("alignment");
          notify.success(t.auth.unlockedSuccess);
          return;
        }
      }

      // 2. WebAuthn / FIDO2 Passkey fallback
      if (!window.PublicKeyCredential) {
        setError("Touch ID / Windows Hello ещё не привязан на этом устройстве. Войдите по паролю.");
        return;
      }
      const { challenge_key, options } = await authApi.webauthnLoginOptions(loginIdentifier);
      const publicKey = prepareRequestOptions(options);
      const cred = (await navigator.credentials.get({ publicKey })) as PublicKeyCredential | null;
      if (!cred) throw new Error("Аутентификация отменена");
      const res = await authApi.webauthnLoginVerify(challenge_key, serializeCredential(cred));
      setAccessToken(res.access_token);
      logLockEvent("unlocked", "Passkey");
      setScreenLocked(false);
      soundEngine.play("authSuccess");
      notify.success(t.auth.unlockedSuccess);
    } catch (err) {
      const msg = err instanceof Error ? err.message : t.common.errorTitle;
      logLockEvent("failed", attemptedMethod, msg);
      setError(msg);
      soundEngine.play("authError");
      notify.error(t.common.errorTitle, msg);
    } finally {
      setPasskeyLoading(false);
    }
  }

  async function handleSignOut() {
    try {
      await authApi.logout();
    } catch {
      // ignore
    }
    setScreenLocked(false);
    window.location.replace("/auth/v2/login");
  }

  return (
    <div className="fixed inset-0 z-[9990] grid h-dvh bg-[var(--bg-canvas)] p-2 text-[var(--text-primary)] lg:grid-cols-2">
      <AuthShowcasePanel footerRight={`${clock.time} ${clock.label}`} />

      <div className="relative order-1 flex h-full items-center justify-center rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-6">
        <div className="w-full max-w-sm space-y-5">
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2 text-xs font-medium text-[var(--text-muted)]">
                <Lock className="size-3.5 text-[var(--accent-blue)]" />
                <span>{t.auth.lockTitle}</span>
              </div>
              <span className="font-mono text-xs tabular-nums text-[var(--text-muted)]">
                {clock.time} {clock.label}
              </span>
            </div>

            <div className="flex items-center gap-3 pt-1">
              <div className="flex size-10 shrink-0 items-center justify-center overflow-hidden rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] font-mono text-[13px] font-semibold text-[var(--text-primary)]">
                {user.avatar ? (
                  <img src={user.avatar} alt={user.name} className="size-full object-cover" />
                ) : (
                  initials
                )}
              </div>
              <div className="min-w-0">
                <h2 className="truncate text-[18px] font-semibold tracking-tight text-[var(--text-primary)]">
                  {user.name}
                </h2>
                <p className="truncate font-mono text-[11px] text-[var(--text-muted)]">{loginIdentifier}</p>
              </div>
            </div>
          </div>

          <AsyncButton
            type="button"
            className="w-full gap-2 rounded-[4px] bg-[var(--accent-blue)] text-white hover:opacity-90"
            loading={passkeyLoading}
            loadingText={t.auth.passkeyLoading}
            onClick={() => void handleBiometricUnlock()}
          >
            <Fingerprint className="size-4" />
            <span>Войти по Touch ID / Windows Hello</span>
          </AsyncButton>

          <div className="flex items-center gap-2 text-[10px] uppercase tracking-wider text-[var(--text-muted)]">
            <div className="h-px flex-1 bg-[var(--border-subtle)]" />
            <span>или пароль</span>
            <div className="h-px flex-1 bg-[var(--border-subtle)]" />
          </div>

          <form onSubmit={(e) => void handlePasswordUnlock(e)} className="space-y-3">
            <div className="space-y-1.5">
              <Label htmlFor="lock-password">{t.auth.password}</Label>
              <Input
                id="lock-password"
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                autoComplete="current-password"
                required
              />
            </div>

            {needTotp ? (
              <div className="space-y-1.5">
                <Label htmlFor="lock-totp">{t.auth.totpCode}</Label>
                <Input
                  id="lock-totp"
                  inputMode="numeric"
                  maxLength={6}
                  placeholder="000000"
                  value={totpCode}
                  onChange={(e) => setTotpCode(e.target.value)}
                  required
                />
              </div>
            ) : null}

            {error ? (
              <div className="flex items-center gap-2 rounded-[4px] border border-[var(--bear)] bg-[var(--bear-bg)] px-3 py-2 text-xs text-[var(--bear)]">
                <ShieldAlert className="size-4 shrink-0" />
                <span>{error}</span>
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
              {t.auth.unlock}
            </AsyncButton>
          </form>

          <div className="border-t border-[var(--border-subtle)] pt-3 text-center">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="gap-1.5 text-xs text-[var(--text-muted)]"
              onClick={() => void handleSignOut()}
            >
              <LogOut className="size-3.5" />
              {t.auth.switchAccount}
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}
