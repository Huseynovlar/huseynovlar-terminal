import { type FormEvent, useEffect, useState } from "react";

import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { Clock, Fingerprint, KeyRound, Languages, ShieldAlert } from "lucide-react";

import { AppLogo } from "@/components/app-logo";
import { AsyncButton } from "@/components/ui/async-button";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { notify } from "@/components/ui/toast";
import { APP_CONFIG } from "@/config/app-config";
import { apiRequest, authApi, setAccessToken } from "@/framework/api-client";
import { useI18n } from "@/framework/i18n";
import { soundEngine } from "@/framework/sound-engine";
import { type LanguageMode, useTerminalStore } from "@/framework/terminal-store";
import { formatTerminalClock, useUtcClock } from "@/framework/use-utc-clock";
import { prepareRequestOptions, serializeCredential } from "@/framework/webauthn";
import { applyThemeMode, subscribeToSystemTheme } from "@/lib/preferences/theme-utils";
import {
  biometricGetDeviceId,
  biometricSignChallenge,
  biometricStatus,
  isTauriDesktop,
  unlockDesktopSession,
  syncTrayState,
  triggerHaptic,
  updateTouchBar,
} from "@/services/tauriBridge";

export const Route = createFileRoute("/(main)/auth/v2/login")({
  component: LoginV2,
});

function detectBrowserLanguage(): LanguageMode {
  if (typeof navigator === "undefined") return "en";
  const raw = (navigator.language || "en").toLowerCase();
  if (raw.startsWith("ru")) return "ru";
  if (raw.startsWith("az")) return "az";
  if (raw.startsWith("tr")) return "az";
  if (raw.startsWith("en")) return "en";
  return "en";
}

function LoginV2() {
  const { t, language } = useI18n();
  const cycleLanguage = useTerminalStore((s) => s.cycleLanguage);
  const setLanguage = useTerminalStore((s) => s.setLanguage);
  const timezone = useTerminalStore((s) => s.timezone);
  const now = useUtcClock(1000);
  const clock = formatTerminalClock(now, timezone);

  const navigate = useNavigate();
  const [initialized, setInitialized] = useState<boolean>(true);
  const [username, setUsername] = useState("");
  const [email, setEmail] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [password, setPassword] = useState("");
  const [totpCode, setTotpCode] = useState("");
  const [challengeToken, setChallengeToken] = useState<string | null>(null);
  const [needTotp, setNeedTotp] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [shakeKey, setShakeKey] = useState(0);
  const [loading, setLoading] = useState(false);
  const [passkeyLoading, setPasskeyLoading] = useState(false);
  const [desktopBioEnrolled, setDesktopBioEnrolled] = useState(false);

  const inDesktop = isTauriDesktop();

  // Auto-detect OS system theme before login unless user explicitly set a manual theme cookie
  useEffect(() => {
    if (typeof document === "undefined") return;
    const hasManualTheme = document.cookie
      .split("; ")
      .some((c) => c.startsWith("theme_mode=dark") || c.startsWith("theme_mode=light"));
    if (!hasManualTheme) {
      applyThemeMode("system");
      return subscribeToSystemTheme(() => {
        applyThemeMode("system");
      });
    }
    return undefined;
  }, []);

  // Auto-detect navigator.language if no saved preference
  useEffect(() => {
    if (typeof window === "undefined") return;
    const manualLang = window.localStorage.getItem("ht_login_lang_manual");
    if (!manualLang) {
      setLanguage(detectBrowserLanguage());
    }
  }, [setLanguage]);

  // Check native Touch ID enrollment & auth-gate Tray/Menu/Touch Bar on /login
  useEffect(() => {
    if (!inDesktop) return;
    void (async () => {
      const bridge = await import("@/services/tauriBridge");
      if (bridge.getCachedBiometricEnrolled()) {
        setDesktopBioEnrolled(true);
      }
      const st = await biometricStatus().catch(() => ({ enrolled: false }));
      setDesktopBioEnrolled(Boolean(st.enrolled || bridge.getCachedBiometricEnrolled()));
    })();

    void updateTouchBar({
      symbol: "",
      price: "",
      change_pct: 0,
      timeframe: "H1",
      muted: false,
      locked: true,
      is_authenticated: false,
    });
    void syncTrayState({
      is_authenticated: false,
      keep_awake: false,
      sound_enabled: !soundEngine.getConfig().muted,
      privacy_mode: false,
      theme_mode: "system",
      env_mode: "real",
      pip_open: false,
    });
  }, [inDesktop]);

  useEffect(() => {
    authApi
      .status()
      .then((res) => setInitialized(res.initialized))
      .catch(() => {
        setInitialized(true);
      });
  }, []);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setLoading(true);
    try {
      let res: { access_token?: string; status?: string; challenge_token?: string };
      if (initialized && needTotp && challengeToken) {
        res = await apiRequest<{ access_token: string }>("/auth/2fa/complete", {
          method: "POST",
          body: JSON.stringify({ challenge_token: challengeToken, totp_code: totpCode.trim() }),
        });
      } else {
        res = initialized
          ? await authApi.login({ username, password, totp_code: totpCode || undefined })
          : await authApi.bootstrap({ username, email, password, display_name: displayName || username });
      }

      if (res?.status === "2fa_required") {
        setChallengeToken(res.challenge_token || null);
        setNeedTotp(true);
        setError(null);
        return;
      }

      if (res.access_token) {
        await unlockDesktopSession(res.access_token);
        setAccessToken(res.access_token);
      }
      soundEngine.play("authSuccess");
      notify.success(t.auth.loginSuccess);
      await navigate({ to: "/dashboard" });
    } catch (err) {
      const msg = err instanceof Error ? err.message : t.common.errorTitle;
      if (msg.toLowerCase().includes("totp") && !needTotp) {
        setNeedTotp(true);
        setError(null);
        return;
      }
      soundEngine.play("authError");
      setError(msg);
      setShakeKey((k) => k + 1);
      notify.error(t.common.errorTitle, msg);
    } finally {
      setLoading(false);
    }
  }

  async function handleBiometricOrPasskeyLogin() {
    setError(null);
    setPasskeyLoading(true);
    try {
      // Strictly native macOS LAContext inside Tauri Desktop — NEVER call navigator.credentials in WebView!
      if (inDesktop) {
        if (!desktopBioEnrolled) {
          throw new Error("Touch ID не подключён на этом устройстве.");
        }
        const deviceId = await biometricGetDeviceId();
        if (!deviceId) {
          throw new Error("Ключ устройства не найден в Keychain.");
        }
        const { challenge_key, challenge } = await authApi.biometricChallenge(deviceId);
        const signature_b64 = await biometricSignChallenge(challenge, "Вход в Huseynovlar Terminal");
        const res = await authApi.biometricVerify({
          device_id: deviceId,
          challenge_key,
          signature_b64,
        });
        await unlockDesktopSession(res.access_token);
        setAccessToken(res.access_token);
        soundEngine.play("authSuccess");
        void triggerHaptic("alignment");
        notify.success(t.auth.loginSuccess);
        await navigate({ to: "/dashboard" });
        return;
      }

      // Standard web browser Passkey (WebAuthn)
      if (!window.PublicKeyCredential) {
        throw new Error("WebAuthn / FIDO2 не поддерживается в этом браузере");
      }
      const { challenge_key, options } = await authApi.webauthnLoginOptions(username || undefined);
      const publicKey = prepareRequestOptions(options);
      const cred = (await navigator.credentials.get({ publicKey })) as PublicKeyCredential | null;
      if (!cred) throw new Error("Аутентификация отменена");
      const res = await authApi.webauthnLoginVerify(challenge_key, serializeCredential(cred));
      await unlockDesktopSession(res.access_token);
      setAccessToken(res.access_token);
      soundEngine.play("authSuccess");
      notify.success(t.auth.loginSuccess);
      await navigate({ to: "/dashboard" });
    } catch (err) {
      const msg = err instanceof Error ? err.message : t.common.errorTitle;
      soundEngine.play("authError");
      setError(msg);
      setShakeKey((k) => k + 1);
      notify.error(t.common.errorTitle, msg);
    } finally {
      setPasskeyLoading(false);
    }
  }

  const showBiometricLogin =
    initialized &&
    !needTotp &&
    (inDesktop ? desktopBioEnrolled : typeof window !== "undefined" && Boolean(window.PublicKeyCredential));

  return (
    <>
      <div className="ht-auth-card-enter relative mx-auto flex w-full max-w-[400px] flex-col justify-center space-y-5 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-6">
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="absolute top-3 right-3 h-[var(--control-sm)] gap-1 rounded-[4px] border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2 font-mono text-[10.5px] uppercase"
          onClick={() => {
            try {
              window.localStorage.setItem("ht_login_lang_manual", "1");
            } catch {
              // ignore
            }
            cycleLanguage();
          }}
        >
          <Languages className="size-3" />
          {language}
        </Button>

        <div className="flex flex-col items-center space-y-2 pt-2 text-center">
          <AppLogo className="size-14" />
          <h1 className="text-lg font-semibold tracking-tight text-[var(--text-primary)]">
            {initialized ? "Вход в терминал" : t.auth.bootstrapTitle}
          </h1>
        </div>

        <div className="space-y-4">
          {showBiometricLogin ? (
            <>
              <AsyncButton
                type="button"
                variant="outline"
                className={`w-full gap-2 rounded-[4px] ${passkeyLoading ? "ht-touchid-scanning border-[var(--color-primary)]" : ""}`}
                onClick={() => void handleBiometricOrPasskeyLogin()}
                loading={passkeyLoading}
                loadingText={t.auth.passkeyLoading}
                disabled={loading}
              >
                <Fingerprint className="size-4 text-[var(--color-profit)]" />
                {inDesktop ? "Войти через Touch ID" : t.auth.signInPasskey}
              </AsyncButton>
              <div className="flex items-center gap-2 text-[10px] uppercase tracking-wider text-[var(--text-secondary)]">
                <div className="h-px flex-1 bg-[var(--border-subtle)]" />
                <span>или пароль</span>
                <div className="h-px flex-1 bg-[var(--border-subtle)]" />
              </div>
            </>
          ) : null}

          <form onSubmit={(e) => void handleSubmit(e)} className="space-y-3.5" method="post">
            {!needTotp ? (
              <>
                <div className="space-y-1.5">
                  <Label htmlFor="username">{t.auth.username}</Label>
                  <Input
                    id="username"
                    name="username"
                    type="text"
                    value={username}
                    onChange={(e) => setUsername(e.target.value)}
                    autoComplete="username webauthn"
                    required
                  />
                </div>

                {!initialized ? (
                  <>
                    <div className="space-y-1.5">
                      <Label htmlFor="displayName">{t.auth.displayName}</Label>
                      <Input
                        id="displayName"
                        name="name"
                        value={displayName}
                        onChange={(e) => setDisplayName(e.target.value)}
                        autoComplete="name"
                        required
                      />
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor="email">{t.auth.email}</Label>
                      <Input
                        id="email"
                        name="email"
                        type="email"
                        value={email}
                        onChange={(e) => setEmail(e.target.value)}
                        autoComplete="email"
                        required
                      />
                    </div>
                  </>
                ) : null}

                <div className="space-y-1.5">
                  <Label htmlFor="password">{t.auth.password}</Label>
                  <Input
                    id="password"
                    name="password"
                    type="password"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    autoComplete={initialized ? "current-password" : "new-password"}
                    required
                  />
                </div>
              </>
            ) : (
              <div className="ht-auth-step-enter space-y-2 rounded-[4px] border border-[var(--color-primary)]/40 bg-[var(--bg-workspace)] p-3">
                {/* Visually hidden semantic username field for Apple Passwords / Safari 2FA AutoFill */}
                <input
                  type="email"
                  name="username"
                  autoComplete="username"
                  value={username}
                  readOnly
                  tabIndex={-1}
                  className="sr-only"
                />
                <div className="text-xs font-semibold text-[var(--text-primary)]">Двухфакторная проверка (2FA TOTP)</div>
                <div className="text-[11px] text-[var(--text-secondary)]">
                  Введите 6-значный код из приложения-аутентификатора или Apple Passwords.
                </div>
                <Input
                  id="totp"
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
                  autoFocus
                  required
                />
              </div>
            )}

            {error ? (
              <div
                key={shakeKey}
                className="ht-shake flex items-center gap-2 rounded-[4px] border border-[var(--color-loss)]/50 bg-[var(--bg-flash-down)] px-3 py-2 text-xs text-[var(--color-loss)]"
              >
                <ShieldAlert className="size-4 shrink-0" />
                <span>{error}</span>
              </div>
            ) : null}

            <AsyncButton
              type="submit"
              className="w-full gap-2 rounded-[4px]"
              loading={loading}
              loadingText={t.common.authenticating}
              disabled={passkeyLoading}
            >
              <KeyRound className="size-4" />
              {needTotp ? "Подтвердить 2FA" : initialized ? t.auth.signIn : t.auth.createAdmin}
            </AsyncButton>
          </form>
        </div>
      </div>

      <div className="absolute bottom-5 flex w-full items-center justify-between px-8">
        <div className="text-xs text-[var(--text-secondary)]">{APP_CONFIG.copyright}</div>
        <div className="flex items-center gap-1.5 font-mono text-xs tabular-nums text-[var(--text-secondary)]">
          <Clock className="size-3.5" />
          <span>{clock.time}</span>
          <span>{clock.label}</span>
        </div>
      </div>
    </>
  );
}
