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
  const [loading, setLoading] = useState(false);
  const [passkeyLoading, setPasskeyLoading] = useState(false);

  // Section 3.3: Auto-detect OS system theme before login unless user explicitly set a manual theme cookie
  useEffect(() => {
    if (typeof document === "undefined") return;
    const hasManualTheme = document.cookie.split("; ").some((c) => c.startsWith("theme_mode=dark") || c.startsWith("theme_mode=light"));
    if (!hasManualTheme) {
      applyThemeMode("system");
      return subscribeToSystemTheme(() => {
        applyThemeMode("system");
      });
    }
    return undefined;
  }, []);

  // Section 3.3: Auto-detect navigator.language if no saved preference
  useEffect(() => {
    if (typeof window === "undefined") return;
    const manualLang = window.localStorage.getItem("ht_login_lang_manual");
    if (!manualLang) {
      setLanguage(detectBrowserLanguage());
    }
  }, [setLanguage]);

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
        // Section 6: Unified 2FA completion step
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
      notify.error(t.common.errorTitle, msg);
    } finally {
      setLoading(false);
    }
  }

  async function handlePasskeyLogin() {
    setError(null);
    if (!window.PublicKeyCredential) {
      const msg = "WebAuthn / FIDO2 is not supported in this browser";
      soundEngine.play("authError");
      setError(msg);
      notify.error(t.common.errorTitle, msg);
      return;
    }
    setPasskeyLoading(true);
    try {
      const { challenge_key, options } = await authApi.webauthnLoginOptions(username || undefined);
      const publicKey = prepareRequestOptions(options);
      const cred = (await navigator.credentials.get({ publicKey })) as PublicKeyCredential | null;
      if (!cred) throw new Error("Passkey authentication cancelled");
      const res = await authApi.webauthnLoginVerify(challenge_key, serializeCredential(cred));
      setAccessToken(res.access_token);
      soundEngine.play("authSuccess");
      notify.success(t.auth.loginSuccess);
      await navigate({ to: "/dashboard" });
    } catch (err) {
      const msg = err instanceof Error ? err.message : t.common.errorTitle;
      soundEngine.play("authError");
      setError(msg);
      notify.error(t.common.errorTitle, msg);
    } finally {
      setPasskeyLoading(false);
    }
  }

  return (
    <>
      <div className="relative mx-auto flex w-full max-w-[380px] flex-col justify-center space-y-5 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-6">
        {/* Compact language switcher in card corner (Section 3.3) */}
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="absolute top-3 right-3 h-7 gap-1 rounded-[4px] border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2 font-mono text-[10.5px] uppercase"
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
          <AppLogo className="size-16" />
          <h1 className="text-lg font-semibold tracking-tight text-[var(--text-primary)]">
            {initialized ? t.auth.loginTitle : t.auth.bootstrapTitle}
          </h1>
          <p className="text-xs text-[var(--text-muted)]">
            {initialized ? t.auth.loginSubtitle : t.auth.bootstrapSubtitle}
          </p>
        </div>

        <div className="space-y-4">
          {initialized && !needTotp ? (
            <>
              <AsyncButton
                type="button"
                variant="outline"
                className="w-full gap-2 rounded-[4px]"
                onClick={() => void handlePasskeyLogin()}
                loading={passkeyLoading}
                loadingText={t.auth.passkeyLoading}
                disabled={loading}
              >
                <Fingerprint className="size-4 text-[var(--bull)]" />
                {t.auth.signInPasskey}
              </AsyncButton>
              <div className="after:border-border relative text-center text-xs after:absolute after:inset-0 after:top-1/2 after:z-0 after:flex after:items-center after:border-t">
                <span className="relative z-10 bg-[var(--bg-panel)] px-2 text-[var(--text-muted)]">•</span>
              </div>
            </>
          ) : null}

          <form onSubmit={(e) => void handleSubmit(e)} className="space-y-3.5">
            {!needTotp ? (
              <>
                <div className="space-y-1.5">
                  <Label htmlFor="username">{t.auth.username}</Label>
                  <Input
                    id="username"
                    value={username}
                    onChange={(e) => setUsername(e.target.value)}
                    autoComplete="username"
                    required
                  />
                </div>

                {!initialized ? (
                  <>
                    <div className="space-y-1.5">
                      <Label htmlFor="displayName">{t.auth.displayName}</Label>
                      <Input
                        id="displayName"
                        value={displayName}
                        onChange={(e) => setDisplayName(e.target.value)}
                        required
                      />
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor="email">{t.auth.email}</Label>
                      <Input
                        id="email"
                        type="email"
                        value={email}
                        onChange={(e) => setEmail(e.target.value)}
                        required
                      />
                    </div>
                  </>
                ) : null}

                <div className="space-y-1.5">
                  <Label htmlFor="password">{t.auth.password}</Label>
                  <Input
                    id="password"
                    type="password"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    autoComplete={initialized ? "current-password" : "new-password"}
                    required
                  />
                </div>
              </>
            ) : (
              <div className="space-y-2 rounded-[4px] border border-[var(--accent-blue)]/40 bg-[var(--bg-canvas)] p-3">
                <div className="text-xs font-semibold text-[var(--text-primary)]">Двухфакторная проверка (2FA TOTP)</div>
                <div className="text-[11px] text-[var(--text-muted)]">
                  Введите 6-значный код из приложения-аутентификатора или резервный код.
                </div>
                <Input
                  id="totp"
                  inputMode="numeric"
                  maxLength={12}
                  placeholder="000000"
                  value={totpCode}
                  onChange={(e) => setTotpCode(e.target.value)}
                  className="font-mono tracking-widest"
                  autoFocus
                  required
                />
              </div>
            )}

            {error ? (
              <div className="flex items-center gap-2 rounded-[4px] border border-[var(--bear)]/50 bg-[var(--bear-bg)] px-3 py-2 text-xs text-[var(--bear)]">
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
        <div className="text-xs text-[var(--text-muted)]">{APP_CONFIG.copyright}</div>
        <div className="flex items-center gap-1.5 font-mono text-xs tabular-nums text-[var(--text-muted)]">
          <Clock className="size-3.5" />
          <span>{clock.time}</span>
          <span>{clock.label}</span>
        </div>
      </div>
    </>
  );
}
