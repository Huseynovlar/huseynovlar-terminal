import { type FormEvent, useCallback, useEffect, useState } from "react";

import { createFileRoute } from "@tanstack/react-router";
import {
  Copy,
  Fingerprint,
  KeyRound,
  Laptop,
  LogOut,
  MonitorSmartphone,
  QrCode,
  ShieldCheck,
  ShieldOff,
  Trash2,
} from "lucide-react";

import { DataTable, PageHeader, TerminalSkeleton, useRequire2FA } from "@/components/core";
import { PersonalApiTokensPanel } from "@/components/pro/PersonalApiTokensPanel";
import { AsyncButton } from "@/components/ui/async-button";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { notify } from "@/components/ui/toast";
import { apiRequest, authApi } from "@/framework/api-client";
import { useI18n } from "@/framework/i18n";
import { formatTerminalDateTime } from "@/framework/use-utc-clock";
import { prepareCreationOptions, serializeCredential } from "@/framework/webauthn";
import {
  biometricDeleteKey,
  biometricGetDeviceId,
  biometricHasKey,
  biometricRegisterDevice,
  isTauriDesktop,
} from "@/services/tauriBridge";

export const Route = createFileRoute("/(main)/dashboard/security/")({
  component: SecurityPage,
});

interface PasskeyItem {
  id: string;
  device_name: string;
  sign_count?: number;
  transports?: string[];
  created_at?: string;
  last_used_at?: string | null;
}

interface SecuritySessionItem {
  id: string;
  ip_address?: string;
  user_agent?: string;
  created_at?: string;
  last_seen_at?: string;
  is_current?: boolean;
}

interface TotpSetupState {
  secret: string;
  provisioning_uri: string;
  qr_svg: string;
}

function SecurityPage() {
  const { t } = useI18n();
  const inDesktop = isTauriDesktop();
  const { require2FA, twoFactorModal } = useRequire2FA();

  const [loading, setLoading] = useState(true);
  const [totpEnabled, setTotpEnabled] = useState(false);
  const [passkeys, setPasskeys] = useState<PasskeyItem[]>([]);
  const [sessions, setSessions] = useState<SecuritySessionItem[]>([]);

  // Native Desktop Touch ID / Windows Hello (Tauri v2)
  const [bioConnected, setBioConnected] = useState(false);
  const [bioDeviceId, setBioDeviceId] = useState<string | null>(null);
  const [bioDeviceName, setBioDeviceName] = useState("");
  const [bioBusy, setBioBusy] = useState(false);

  // Password change (no upfront 2FA input — triggers <TwoFactorChallenge /> on submit)
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [revokeOthers, setRevokeOthers] = useState(true);
  const [pwSaving, setPwSaving] = useState(false);

  // 2FA TOTP (no upfront 2FA code input in disable form — triggers <TwoFactorChallenge /> on click)
  const [totpSetup, setTotpSetup] = useState<TotpSetupState | null>(null);
  const [totpVerifyCode, setTotpVerifyCode] = useState("");
  const [backupCodes, setBackupCodes] = useState<string[]>([]);
  const [disablePw, setDisablePw] = useState("");
  const [totpBusy, setTotpBusy] = useState(false);

  // Browser Passkeys (WebAuthn / FIDO2)
  const [deviceName, setDeviceName] = useState("");
  const [pkBusy, setPkBusy] = useState(false);

  const loadAll = useCallback(async () => {
    setLoading(true);
    try {
      const [me, creds, sessRes] = await Promise.all([
        apiRequest<{ totp_enabled?: boolean }>("/profile/me"),
        inDesktop
          ? Promise.resolve([] as PasskeyItem[])
          : apiRequest<PasskeyItem[]>("/auth/webauthn/credentials").catch(() => [] as PasskeyItem[]),
        apiRequest<{ items?: SecuritySessionItem[] } | SecuritySessionItem[]>("/auth/sessions").catch(() => []),
      ]);
      setTotpEnabled(Boolean(me.totp_enabled));
      setPasskeys(Array.isArray(creds) ? creds : []);
      setSessions(Array.isArray(sessRes) ? sessRes : sessRes?.items ?? []);

      if (inDesktop) {
        const [{ biometricStatus, setCachedBiometricEnrolled }, srvRes] = await Promise.all([
          import("@/services/tauriBridge"),
          apiRequest<{ devices?: Array<{ device_id?: string }> }>("/auth/biometric/devices").catch(() => ({
            devices: [],
          })),
        ]);
        const st = await biometricStatus();
        const serverDevices = Array.isArray(srvRes?.devices) ? srvRes.devices : [];
        const enrolled = Boolean(st.enrolled || serverDevices.length > 0);
        setCachedBiometricEnrolled(enrolled);
        setBioConnected(enrolled);
        setBioDeviceId(st.device_id || serverDevices[0]?.device_id || (await biometricGetDeviceId()));
      }
    } catch (err) {
      notify.error(t.common.errorTitle, err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [inDesktop, t.common.errorTitle]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  async function handleEnableNativeBiometric(e: FormEvent) {
    e.preventDefault();
    if (totpEnabled) {
      const challenge = await require2FA({
        title: "Подключить Touch ID / Windows Hello",
        description: "Введите 6-значный код 2FA для привязки аппаратного ключа устройства.",
        allowBiometric: false,
      });
      if (!challenge) return;
    }
    setBioBusy(true);
    try {
      const reg = await biometricRegisterDevice(bioDeviceName.trim() || undefined);
      await authApi.biometricRegister({
        device_id: reg.device_id,
        public_key_b64: reg.public_key_b64,
        platform: reg.platform,
        device_name: reg.device_name,
      });
      setBioConnected(true);
      setBioDeviceId(reg.device_id);
      setBioDeviceName("");
      notify.success("Биометрия подключена", `${reg.device_name} (${reg.platform})`);
    } catch (err) {
      notify.error(t.common.errorTitle, err instanceof Error ? err.message : String(err));
    } finally {
      setBioBusy(false);
    }
  }

  async function handleDisableNativeBiometric() {
    setBioBusy(true);
    try {
      const devId = bioDeviceId ?? (await biometricGetDeviceId());
      await biometricDeleteKey();
      if (devId) {
        await authApi.biometricUnregister(devId).catch(() => {});
      }
      setBioConnected(false);
      setBioDeviceId(null);
      notify.info("Биометрия отключена", "Ключ устройства удалён из системного Keychain");
    } catch (err) {
      notify.error(t.common.errorTitle, err instanceof Error ? err.message : String(err));
    } finally {
      setBioBusy(false);
    }
  }

  async function handleChangePassword(e: FormEvent) {
    e.preventDefault();
    if (newPassword !== confirmPassword) {
      notify.error(t.common.errorTitle, t.security.passwordMismatch);
      return;
    }
    const strong =
      newPassword.length >= 8 &&
      /[A-Z]/.test(newPassword) &&
      /[a-z]/.test(newPassword) &&
      /\d/.test(newPassword) &&
      /[^A-Za-z0-9]/.test(newPassword);
    if (!strong) {
      notify.error(
        t.common.errorTitle,
        "Пароль должен быть не короче 8 символов и содержать заглавную, строчную букву, цифру и спецсимвол",
      );
      return;
    }

    let totpCode: string | undefined;
    if (totpEnabled) {
      const res = await require2FA({
        title: "Подтверждение смены пароля",
        description: "Введите 6-значный код 2FA или подтвердите через Touch ID / Windows Hello.",
      });
      if (!res) return;
      totpCode = res.code || undefined;
    }

    setPwSaving(true);
    try {
      await apiRequest("/auth/change-password", {
        method: "POST",
        body: JSON.stringify({
          current_password: currentPassword,
          new_password: newPassword,
          totp_code: totpCode,
          revoke_other_sessions: revokeOthers,
        }),
      });
      setCurrentPassword("");
      setNewPassword("");
      setConfirmPassword("");
      notify.success(t.common.savedSuccess);
    } catch (err) {
      notify.error(t.common.errorTitle, err instanceof Error ? err.message : String(err));
    } finally {
      setPwSaving(false);
    }
  }

  async function handleStart2fa() {
    setTotpBusy(true);
    try {
      const res = await apiRequest<TotpSetupState>("/auth/2fa/setup", { method: "POST" });
      setTotpSetup(res);
      setBackupCodes([]);
    } catch (err) {
      notify.error(t.common.errorTitle, err instanceof Error ? err.message : String(err));
    } finally {
      setTotpBusy(false);
    }
  }

  async function handleVerify2fa(e: FormEvent) {
    e.preventDefault();
    setTotpBusy(true);
    try {
      const res = await apiRequest<{ ok: boolean; totp_enabled: boolean; backup_codes?: string[] }>("/auth/2fa/verify", {
        method: "POST",
        body: JSON.stringify({ code: totpVerifyCode.trim() }),
      });
      setTotpEnabled(Boolean(res.totp_enabled));
      setBackupCodes(res.backup_codes ?? []);
      setTotpSetup(null);
      setTotpVerifyCode("");
      notify.success(t.security.totpEnabled);
    } catch (err) {
      notify.error(t.common.errorTitle, err instanceof Error ? err.message : String(err));
    } finally {
      setTotpBusy(false);
    }
  }

  async function handleDisable2fa(e: FormEvent) {
    e.preventDefault();
    if (!disablePw.trim()) {
      notify.error(t.common.errorTitle, "Введите текущий пароль");
      return;
    }
    const res = await require2FA({
      title: "Отключить двухфакторную аутентификацию (2FA)",
      description: "Подтвердите отключение 2FA кодом 2FA из аутентификатора.",
    });
    if (!res) return;

    setTotpBusy(true);
    try {
      await apiRequest("/auth/2fa/disable", {
        method: "POST",
        body: JSON.stringify({ password: disablePw, code: (res.code || "").trim() }),
      });
      setTotpEnabled(false);
      setDisablePw("");
      notify.info(t.security.totpDisabled);
    } catch (err) {
      notify.error(t.common.errorTitle, err instanceof Error ? err.message : String(err));
    } finally {
      setTotpBusy(false);
    }
  }

  async function handleRegisterPasskey(e: FormEvent) {
    e.preventDefault();
    if (inDesktop) {
      await handleEnableNativeBiometric(e);
      return;
    }
    if (!window.PublicKeyCredential) {
      notify.error(t.common.errorTitle, "WebAuthn / FIDO2 не поддерживается в этом окружении");
      return;
    }
    setPkBusy(true);
    try {
      const options = await apiRequest<Record<string, unknown>>("/auth/webauthn/register/options", {
        method: "POST",
      });
      const publicKey = prepareCreationOptions(options);
      const cred = (await navigator.credentials.create({ publicKey })) as PublicKeyCredential | null;
      if (!cred) throw new Error("Регистрация Passkey отменена");
      await apiRequest("/auth/webauthn/register/verify", {
        method: "POST",
        body: JSON.stringify({
          device_name: deviceName.trim() || "Hardware Passkey",
          credential: serializeCredential(cred),
        }),
      });
      setDeviceName("");
      notify.success(t.common.createdSuccess, "Passkey");
      await loadAll();
    } catch (err) {
      notify.error(t.common.errorTitle, err instanceof Error ? err.message : String(err));
    } finally {
      setPkBusy(false);
    }
  }

  async function handleDeletePasskey(pk: PasskeyItem) {
    let totpCode = "";
    if (totpEnabled) {
      const res = await require2FA({
        title: `Удалить Passkey «${pk.device_name}»`,
        description: t.security.totpPromptDesc,
      });
      if (!res) return;
      totpCode = res.code || "";
    }
    try {
      const qs = totpCode ? `?totp_code=${encodeURIComponent(totpCode)}` : "";
      await apiRequest(`/auth/webauthn/credentials/${encodeURIComponent(pk.id)}${qs}`, {
        method: "DELETE",
      });
      notify.success(t.common.deletedSuccess, pk.device_name);
      await loadAll();
    } catch (err) {
      notify.error(t.common.errorTitle, err instanceof Error ? err.message : String(err));
    }
  }

  if (loading) {
    return (
      <div className="min-w-0 w-full space-y-2 overflow-x-hidden p-2">
        <TerminalSkeleton className="h-11 w-full" />
        <div className="grid grid-cols-1 gap-2 lg:grid-cols-2">
          <TerminalSkeleton className="h-64 w-full" />
          <TerminalSkeleton className="h-64 w-full" />
        </div>
        <TerminalSkeleton className="h-44 w-full" />
      </div>
    );
  }

  return (
    <div className="min-w-0 w-full space-y-3 overflow-x-hidden p-2">
      {twoFactorModal}

      <PageHeader
        showBack
        backTo="/settings"
        backLabel="Назад"
        title={t.security.title}
        aiEntityLabel="Безопасность, 2FA и Токены"
      />

      {/* Native Desktop Touch ID / Windows Hello (Tauri v2 only) */}
      {inDesktop ? (
        <section className="min-w-0 w-full space-y-3 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-4">
          <div className="flex min-w-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] pb-2.5">
            <div className="flex min-w-0 items-center gap-2">
              <Laptop className="size-4 shrink-0 text-[var(--accent-blue)]" />
              <div className="min-w-0">
                <h2 className="text-[13px] font-semibold text-[var(--text-primary)]">
                  Нативный Touch ID / Windows Hello (Tauri Keychain)
                </h2>
                <p className="text-[11px] text-[var(--text-muted)]">
                  Аппаратный ключ Ed25519 в системном хранилище для мгновенного входа, Lock Screen (⌘⇧L) и подтверждения 2FA
                </p>
              </div>
            </div>
            <span
              className={`shrink-0 whitespace-nowrap rounded-[2px] border px-2 py-0.5 font-mono text-[10.5px] font-semibold ${
                bioConnected
                  ? "border-[var(--bull)]/40 bg-[var(--bull-bg)] text-[var(--bull)]"
                  : "border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-muted)]"
              }`}
            >
              {bioConnected ? "Подключён" : "Не подключён"}
            </span>
          </div>

          {bioConnected ? (
            <div className="flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 py-2.5">
              <div className="min-w-0 space-y-0.5">
                <div className="flex items-center gap-1.5 text-[12px] font-semibold text-[var(--text-primary)]">
                  <Fingerprint className="size-4 shrink-0 text-[var(--bull)]" />
                  <span>Биометрия активна на этом устройстве</span>
                </div>
                {bioDeviceId ? (
                  <div className="truncate font-mono text-[10.5px] text-[var(--text-muted)]">
                    Устройство: {bioDeviceId}
                  </div>
                ) : null}
              </div>
              <AsyncButton
                type="button"
                variant="destructive"
                size="sm"
                loading={bioBusy}
                onClick={() => void handleDisableNativeBiometric()}
                className="shrink-0 whitespace-nowrap"
              >
                <ShieldOff className="mr-1.5 size-3.5" />
                Отключить Touch ID
              </AsyncButton>
            </div>
          ) : (
            <form onSubmit={(e) => void handleEnableNativeBiometric(e)} className="flex min-w-0 flex-wrap items-center gap-2">
              <Input
                value={bioDeviceName}
                onChange={(e) => setBioDeviceName(e.target.value)}
                placeholder="Название устройства (например: MacBook Pro M4)"
                className="min-w-0 flex-1 basis-56"
              />
              <AsyncButton type="submit" loading={bioBusy} className="shrink-0 whitespace-nowrap">
                <Fingerprint className="mr-1.5 size-4" />
                Подключить Touch ID на этом Mac
              </AsyncButton>
            </form>
          )}
        </section>
      ) : null}

      <div className="grid min-w-0 w-full grid-cols-1 gap-3 lg:grid-cols-2">
        {/* Password Change */}
        <section className="min-w-0 w-full space-y-3 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-4">
          <div className="flex min-w-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] pb-2">
            <h2 className="flex min-w-0 items-center gap-2 text-[13px] font-semibold text-[var(--text-primary)]">
              <KeyRound className="size-4 shrink-0 text-[var(--accent-blue)]" />
              <span className="truncate">{t.security.passwordSection}</span>
            </h2>
          </div>

          <form onSubmit={(e) => void handleChangePassword(e)} className="min-w-0 space-y-3">
            <div className="space-y-1">
              <Label htmlFor="sec-cur-pw">{t.security.currentPassword}</Label>
              <Input
                id="sec-cur-pw"
                type="password"
                value={currentPassword}
                onChange={(e) => setCurrentPassword(e.target.value)}
                required
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="sec-new-pw">{t.security.newPassword}</Label>
              <Input
                id="sec-new-pw"
                type="password"
                value={newPassword}
                onChange={(e) => setNewPassword(e.target.value)}
                minLength={8}
                required
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="sec-cnf-pw">{t.security.confirmPassword}</Label>
              <Input
                id="sec-cnf-pw"
                type="password"
                value={confirmPassword}
                onChange={(e) => setConfirmPassword(e.target.value)}
                minLength={8}
                required
              />
            </div>
            <p className="font-mono text-[11px] text-[var(--text-muted)]">8+ · A-Z · a-z · 0-9 · !@#</p>
            <div className="flex items-center gap-2">
              <Checkbox
                id="sec-revoke-others"
                checked={revokeOthers}
                onCheckedChange={(v) => setRevokeOthers(Boolean(v))}
              />
              <Label htmlFor="sec-revoke-others" className="text-xs">
                {t.security.revokeOthersOnChange}
              </Label>
            </div>
            <AsyncButton type="submit" loading={pwSaving} loadingText={t.common.saving} className="whitespace-nowrap">
              {t.security.changePasswordBtn}
            </AsyncButton>
          </form>
        </section>

        {/* 2FA TOTP */}
        <section className="min-w-0 w-full space-y-3 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-4">
          <div className="flex min-w-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] pb-2">
            <h2 className="flex min-w-0 items-center gap-2 text-[13px] font-semibold text-[var(--text-primary)]">
              <QrCode className="size-4 shrink-0 text-[var(--accent-blue)]" />
              <span className="truncate">{t.security.totpSection}</span>
            </h2>
            <Badge variant={totpEnabled ? "default" : "secondary"} className="shrink-0 whitespace-nowrap">
              {totpEnabled ? t.security.totpEnabled : t.security.totpDisabled}
            </Badge>
          </div>

          <div className="min-w-0 space-y-4">
            {!totpEnabled && !totpSetup ? (
              <AsyncButton loading={totpBusy} onClick={() => void handleStart2fa()} className="whitespace-nowrap">
                <ShieldCheck className="mr-1.5 size-4" />
                {t.security.setup2faBtn}
              </AsyncButton>
            ) : null}

            {totpSetup ? (
              <div className="min-w-0 space-y-3">
                {totpSetup.qr_svg ? (
                  <div
                    className="mx-auto aspect-square w-52 max-w-full rounded-[4px] border border-[var(--border-subtle)] bg-white p-3 [&>svg]:block [&>svg]:size-full"
                    dangerouslySetInnerHTML={{ __html: totpSetup.qr_svg }}
                  />
                ) : null}
                <div className="flex min-w-0 items-center gap-2">
                  <code className="min-w-0 flex-1 truncate rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2 py-1 font-mono text-xs">
                    {totpSetup.secret}
                  </code>
                  <Button
                    size="xs"
                    variant="outline"
                    className="shrink-0"
                    onClick={() => {
                      void navigator.clipboard.writeText(totpSetup.secret);
                      notify.success(t.common.copied);
                    }}
                  >
                    <Copy className="size-3.5" />
                  </Button>
                </div>
                <form onSubmit={(e) => void handleVerify2fa(e)} className="flex min-w-0 flex-wrap gap-2">
                  <Input
                    inputMode="numeric"
                    maxLength={6}
                    placeholder="000000"
                    value={totpVerifyCode}
                    onChange={(e) => setTotpVerifyCode(e.target.value)}
                    className="min-w-0 flex-1 font-mono"
                    required
                  />
                  <AsyncButton type="submit" loading={totpBusy} loadingText={t.common.processing} className="shrink-0 whitespace-nowrap">
                    {t.security.verify2faBtn}
                  </AsyncButton>
                </form>
              </div>
            ) : null}

            {backupCodes.length > 0 ? (
              <div className="space-y-2 rounded-[4px] border border-[var(--accent-amber)]/40 bg-[var(--bg-elevated)] p-3">
                <div className="text-xs font-semibold text-[var(--accent-amber)]">{t.security.backupCodesTitle}</div>
                <div className="grid grid-cols-2 gap-1.5 font-mono text-xs">
                  {backupCodes.map((code) => (
                    <div key={code} className="rounded-[2px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2 py-1 text-center">
                      {code}
                    </div>
                  ))}
                </div>
                <Button
                  size="xs"
                  variant="outline"
                  onClick={() => {
                    void navigator.clipboard.writeText(backupCodes.join("\n"));
                    notify.success(t.common.copied);
                  }}
                >
                  <Copy className="mr-1 size-3" />
                  {t.common.copy}
                </Button>
              </div>
            ) : null}

            {totpEnabled ? (
              <form onSubmit={(e) => void handleDisable2fa(e)} className="min-w-0 space-y-2.5 border-t border-[var(--border-subtle)] pt-3">
                <div className="text-[11px] text-[var(--text-muted)]">
                  Введите текущий пароль — после нажатия откроется окно подтверждения 2FA.
                </div>
                <div className="flex min-w-0 flex-wrap items-center gap-2">
                  <Input
                    type="password"
                    placeholder={t.auth.password}
                    value={disablePw}
                    onChange={(e) => setDisablePw(e.target.value)}
                    className="min-w-0 flex-1 basis-44"
                    required
                  />
                  <AsyncButton
                    type="submit"
                    variant="destructive"
                    size="sm"
                    loading={totpBusy}
                    className="shrink-0 whitespace-nowrap"
                  >
                    <ShieldOff className="mr-1.5 size-3.5" />
                    {t.security.disable2faBtn}
                  </AsyncButton>
                </div>
              </form>
            ) : null}
          </div>
        </section>
      </div>

      {/* WebAuthn / FIDO2 Passkeys — strictly Web only (hidden in Tauri Desktop where native Touch ID is used) */}
      {!inDesktop ? (
        <section className="min-w-0 w-full space-y-3 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-4">
          <div className="border-b border-[var(--border-subtle)] pb-2">
            <h2 className="flex items-center gap-2 text-[13px] font-semibold text-[var(--text-primary)]">
              <Fingerprint className="size-4 shrink-0 text-[var(--bull)]" />
              <span>{t.security.passkeysSection}</span>
            </h2>
            <p className="text-[11px] text-[var(--text-muted)]">WebAuthn / FIDO2 · Аппаратные ключи YubiKey · Браузерный Passkey</p>
          </div>

          <form onSubmit={(e) => void handleRegisterPasskey(e)} className="flex min-w-0 flex-wrap items-center gap-2">
            <Input
              className="min-w-0 flex-1 basis-56"
              placeholder={t.security.deviceName}
              value={deviceName}
              onChange={(e) => setDeviceName(e.target.value)}
            />
            <AsyncButton type="submit" loading={pkBusy} loadingText={t.auth.passkeyLoading} className="shrink-0 whitespace-nowrap">
              <Fingerprint className="mr-1.5 size-4" />
              {t.security.registerPasskeyBtn}
            </AsyncButton>
          </form>

          <div className="min-w-0 divide-y divide-[var(--border-subtle)] rounded-[4px] border border-[var(--border-subtle)]">
            {passkeys.length === 0 ? (
              <div className="py-5 text-center text-xs text-[var(--text-muted)]">{t.common.noData}</div>
            ) : (
              passkeys.map((pk) => (
                <div key={pk.id} className="flex min-w-0 items-center justify-between gap-3 px-3 py-2.5 text-xs">
                  <div className="min-w-0 space-y-0.5">
                    <div className="truncate font-semibold text-[var(--text-primary)]">{pk.device_name}</div>
                    <div className="flex flex-wrap gap-3 font-mono text-[11px] text-[var(--text-muted)]">
                      <span>
                        {t.security.signCount}: {pk.sign_count ?? 0}
                      </span>
                      {pk.last_used_at ? (
                        <span>
                          {t.security.lastUsed}: {formatTerminalDateTime(pk.last_used_at)}
                        </span>
                      ) : null}
                    </div>
                  </div>
                  <Button
                    size="xs"
                    variant="ghost"
                    className="shrink-0 text-[var(--bear)] hover:text-[var(--bear)]"
                    onClick={() => void handleDeletePasskey(pk)}
                  >
                    <Trash2 className="size-3.5" />
                  </Button>
                </div>
              ))
            )}
          </div>
        </section>
      ) : null}

      {/* Active Sessions (100% width DataTable + Logout All Devices) */}
      <section className="min-w-0 w-full space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="flex items-center gap-2 text-[13px] font-semibold text-[var(--text-primary)]">
            <MonitorSmartphone className="size-4 text-[var(--accent-blue)]" />
            <span>Активные сессии ({sessions.length})</span>
          </h2>
          <button
            type="button"
            onClick={async () => {
              const others = sessions.filter((s) => !s.is_current);
              if (others.length === 0) {
                notify.info("Нет других активных устройств");
                return;
              }
              try {
                await Promise.all(
                  others.map((s) => apiRequest(`/auth/sessions/${encodeURIComponent(s.id)}`, { method: "DELETE" })),
                );
                setSessions((prev) => prev.filter((s) => s.is_current));
                notify.success("Выполнен выход со всех остальных устройств");
              } catch (err) {
                notify.error(t.common.errorTitle, err instanceof Error ? err.message : String(err));
              }
            }}
            className="ht-pressable inline-flex h-7 items-center gap-1.5 rounded-[4px] border border-[var(--bear)]/50 bg-[var(--bear-bg)] px-2.5 text-[11px] font-semibold text-[var(--bear)] hover:opacity-90"
          >
            <LogOut className="size-3.5" />
            Выйти со всех устройств
          </button>
        </div>

        <DataTable
          tableId="security-active-sessions-v1"
          data={sessions}
          loading={loading}
          getRowId={(s) => s.id}
          selectable={false}
          searchable
          searchPlaceholder="Поиск по IP или устройству…"
          enableColumnManager={false}
          enableExport={false}
          columns={[
            {
              id: "ip_address",
              header: "IP-адрес",
              sortable: true,
              accessor: (s) => s.ip_address || "",
              render: (s) => <span className="font-mono text-[11px]">{s.ip_address || "—"}</span>,
            },
            {
              id: "user_agent",
              header: "Устройство / Клиент",
              sortable: true,
              accessor: (s) => s.user_agent || "",
              render: (s) => (
                <span className="block max-w-[340px] truncate text-[11px] text-[var(--text-secondary)]" title={s.user_agent}>
                  {s.user_agent || "—"}
                </span>
              ),
            },
            {
              id: "created_at",
              header: "Вход (UTC)",
              sortable: true,
              accessor: (s) => s.created_at || "",
              render: (s) => (
                <span className="font-mono text-[10.5px] tabular-nums text-[var(--text-muted)]">
                  {s.created_at ? formatTerminalDateTime(s.created_at) : "—"}
                </span>
              ),
            },
            {
              id: "status",
              header: "Статус",
              align: "right",
              render: (s) =>
                s.is_current ? (
                  <span className="rounded-[2px] bg-[var(--bull-bg)] px-1.5 py-0.5 font-mono text-[10px] font-semibold text-[var(--bull)]">
                    Текущая сессия
                  </span>
                ) : (
                  <button
                    type="button"
                    onClick={async (e) => {
                      e.stopPropagation();
                      try {
                        await apiRequest(`/auth/sessions/${encodeURIComponent(s.id)}`, { method: "DELETE" });
                        setSessions((prev) => prev.filter((x) => x.id !== s.id));
                        notify.success("Сессия завершена");
                      } catch (err) {
                        notify.error(t.common.errorTitle, err instanceof Error ? err.message : String(err));
                      }
                    }}
                    className="inline-flex items-center gap-1 rounded-[4px] border border-[var(--bear)]/40 bg-[var(--bear-bg)] px-2 py-0.5 text-[10px] font-semibold text-[var(--bear)] hover:opacity-90"
                  >
                    <Trash2 className="size-3" /> Завершить
                  </button>
                ),
            },
          ]}
        />
      </section>

      <PersonalApiTokensPanel />
    </div>
  );
}
