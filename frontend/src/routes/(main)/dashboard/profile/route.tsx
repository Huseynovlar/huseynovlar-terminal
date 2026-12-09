import { type FormEvent, useCallback, useEffect, useRef, useState } from "react";

import { createFileRoute, Link } from "@tanstack/react-router";
import {
  Activity,
  Fingerprint,
  Globe,
  History,
  KeyRound,
  Keyboard,
  Save,
  ShieldCheck,
  Trash2,
  Upload,
} from "lucide-react";

import { DropSelect, PageHeader, TerminalSkeleton } from "@/components/core";
import { AsyncButton } from "@/components/ui/async-button";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { notify } from "@/components/ui/toast";
import { apiRequest, apiRequestPaged } from "@/framework/api-client";
import { useI18n } from "@/framework/i18n";
import { type LanguageMode, type TimezoneMode, useTerminalStore } from "@/framework/terminal-store";
import { useAuthImage } from "@/framework/use-auth-image";
import { formatTerminalDateTime } from "@/framework/use-utc-clock";
import { getInitials } from "@/lib/utils";
import { isTauriDesktop } from "@/services/tauriBridge";

export const Route = createFileRoute("/(main)/dashboard/profile")({
  component: PersonalProfilePage,
});

interface ProfileData {
  id?: string;
  username?: string;
  role?: string;
  display_name?: string;
  email?: string;
  bio?: string;
  avatar_url?: string;
  totp_enabled?: boolean;
  last_login_at?: string | null;
  created_at?: string;
}

interface RecentLoginEvent {
  id: string;
  action: string;
  action_label?: Record<string, string>;
  verification_method?: string;
  client_type?: string;
  status?: string;
  ip_address?: string;
  created_at?: string;
}

interface SessionSummary {
  id: string;
  ip_address?: string;
  is_current?: boolean;
}

const TZ_OPTIONS = [
  { value: "UTC", label: "UTC (Координированное время)" },
  { value: "Asia/Baku", label: "Asia/Baku (UTC+4)" },
  { value: "America/New_York", label: "America/New_York (EST/EDT)" },
  { value: "Europe/London", label: "Europe/London (GMT/BST)" },
];

const LANG_OPTIONS = [
  { value: "ru", label: "Русский (RU)" },
  { value: "en", label: "English (EN)" },
  { value: "az", label: "Azərbaycan (AZ)" },
];

function PersonalProfilePage() {
  const { t, language: activeLang } = useI18n();
  const setProfileAvatarUrl = useTerminalStore((s) => s.setProfileAvatarUrl);
  const timezone = useTerminalStore((s) => s.timezone);
  const setTimezone = useTerminalStore((s) => s.setTimezone);
  const language = useTerminalStore((s) => s.language);
  const setLanguage = useTerminalStore((s) => s.setLanguage);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [profile, setProfile] = useState<ProfileData | null>(null);
  const [displayName, setDisplayName] = useState("");
  const [email, setEmail] = useState("");
  const [bio, setBio] = useState("");
  const [avatarUrl, setAvatarUrl] = useState("");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [uploading, setUploading] = useState(false);

  const [sessionsCount, setSessionsCount] = useState(0);
  const [lastIp, setLastIp] = useState<string>("—");
  const [passkeysCount, setPasskeysCount] = useState(0);
  const [biometricCount, setBiometricCount] = useState(0);
  const [recentEvents, setRecentEvents] = useState<RecentLoginEvent[]>([]);

  const avatarSrc = useAuthImage(avatarUrl);

  const loadAccountSummary = useCallback(async () => {
    try {
      const [sessRes, histRes, pkRes, bioRes] = await Promise.allSettled([
        apiRequestPaged<SessionSummary>("/auth/sessions", 1, 50),
        apiRequestPaged<RecentLoginEvent>("/auth/login-history", 1, 5),
        apiRequestPaged<{ id: string }>("/auth/webauthn/credentials", 1, 20),
        apiRequest<{ devices?: unknown[] }>("/auth/biometric/devices"),
      ]);
      if (sessRes.status === "fulfilled") {
        setSessionsCount(sessRes.value.items.length);
        const cur = sessRes.value.items.find((s) => s.is_current) ?? sessRes.value.items[0];
        if (cur?.ip_address) setLastIp(cur.ip_address);
      }
      if (histRes.status === "fulfilled") {
        setRecentEvents(histRes.value.items.slice(0, 5));
        if (histRes.value.items[0]?.ip_address) {
          setLastIp((prev) => (prev === "—" ? histRes.value.items[0].ip_address || "—" : prev));
        }
      }
      if (pkRes.status === "fulfilled") {
        setPasskeysCount(pkRes.value.items.length);
      }
      if (bioRes.status === "fulfilled") {
        setBiometricCount(Array.isArray(bioRes.value?.devices) ? bioRes.value.devices.length : 0);
      }
    } catch {
      // ignore non-critical summary errors
    }
  }, []);

  useEffect(() => {
    apiRequest<ProfileData>("/profile/me")
      .then((res) => {
        setProfile(res);
        setDisplayName(res.display_name || "");
        setEmail(res.email || "");
        setBio(res.bio || "");
        const nextUrl = res.avatar_url || "";
        setAvatarUrl(nextUrl);
        setProfileAvatarUrl(nextUrl);
      })
      .catch((err) => notify.error(t.common.errorTitle, err instanceof Error ? err.message : String(err)))
      .finally(() => setLoading(false));
    void loadAccountSummary();
  }, [loadAccountSummary, setProfileAvatarUrl, t.common.errorTitle]);

  // Live refresh of recent login/confirmation events over /ws/account
  useEffect(() => {
    const onEntityChanged = (ev: Event) => {
      const detail = (ev as CustomEvent<{ domain?: string }>).detail;
      if (!detail?.domain || detail.domain === "login_history" || detail.domain === "auth") {
        void loadAccountSummary();
      }
    };
    window.addEventListener("ht:entity-changed", onEntityChanged);
    return () => window.removeEventListener("ht:entity-changed", onEntityChanged);
  }, [loadAccountSummary]);

  async function handleAvatarFile(file: File | undefined) {
    if (!file) return;
    setUploading(true);
    try {
      const fd = new FormData();
      fd.append("file", file);
      const res = await apiRequest<{ avatar_url?: string }>("/profile/avatar", { method: "POST", body: fd });
      const nextUrl = res.avatar_url || "";
      setAvatarUrl(nextUrl);
      setProfileAvatarUrl(nextUrl);
      notify.success(t.common.savedSuccess);
    } catch (err) {
      notify.error(t.common.errorTitle, err instanceof Error ? err.message : String(err));
    } finally {
      setUploading(false);
    }
  }

  async function handleAvatarRemove() {
    setUploading(true);
    try {
      await apiRequest("/profile/avatar", { method: "DELETE" });
      setAvatarUrl("");
      setProfileAvatarUrl("");
      notify.success(t.common.savedSuccess);
    } catch (err) {
      notify.error(t.common.errorTitle, err instanceof Error ? err.message : String(err));
    } finally {
      setUploading(false);
    }
  }

  async function handleSave(e: FormEvent) {
    e.preventDefault();
    setSaving(true);
    try {
      const updated = await apiRequest<ProfileData>("/profile/me", {
        method: "PATCH",
        body: JSON.stringify({
          display_name: displayName.trim(),
          email: email.trim(),
          bio: bio.trim(),
        }),
      });
      setProfile(updated);
      notify.success(t.common.savedSuccess);
    } catch (err) {
      notify.error(t.common.errorTitle, err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }

  if (loading) {
    return (
      <div className="space-y-3">
        <TerminalSkeleton className="h-10 w-full" />
        <div className="grid grid-cols-1 gap-3 lg:grid-cols-12">
          <TerminalSkeleton className="h-[420px] lg:col-span-7" />
          <TerminalSkeleton className="h-[420px] lg:col-span-5" />
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-3">
      <PageHeader
        showBack
        backTo="/settings"
        backLabel="Назад"
        title="Мой профиль"
        badge={profile?.role || "OPERATOR"}
        actions={
          <div className="flex items-center gap-1.5">
            <Link
              to="/dashboard/security"
              className="ht-pressable inline-flex h-8 items-center gap-1.5 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2.5 text-[11px] font-medium text-[var(--text-primary)] hover:border-[var(--color-primary)]"
            >
              <ShieldCheck className="size-3.5 text-[var(--color-primary)]" />
              <span>Безопасность и 2FA</span>
            </Link>
            <Link
              to="/dashboard/login-history"
              className="ht-pressable inline-flex h-8 items-center gap-1.5 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2.5 text-[11px] font-medium text-[var(--text-primary)] hover:border-[var(--color-primary)]"
            >
              <History className="size-3.5 text-[var(--text-secondary)]" />
              <span>История входов</span>
            </Link>
          </div>
        }
      />

      <div className="grid w-full grid-cols-1 gap-3 lg:grid-cols-12">
        {/* Left column: Avatar + Profile Form */}
        <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 lg:col-span-7">
          {/* Custom Terminal Avatar Uploader */}
          <div className="flex flex-wrap items-center justify-between gap-4 border-b border-[var(--border-subtle)] pb-4">
            <div className="flex items-center gap-3.5">
              <Avatar className="size-16 rounded-[4px] border border-[var(--border-active)]">
                <AvatarImage src={avatarSrc} alt={displayName || profile?.username || "User"} />
                <AvatarFallback className="rounded-[4px] bg-[var(--bg-toolbar)] font-mono text-base font-semibold text-[var(--text-primary)]">
                  {getInitials(displayName || profile?.username || "U")}
                </AvatarFallback>
              </Avatar>
              <div className="space-y-0.5">
                <div className="flex items-center gap-2">
                  <span className="text-[14px] font-semibold text-[var(--text-primary)]">
                    {displayName || profile?.username}
                  </span>
                  <span className="rounded-[2px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-1.5 py-0.5 font-mono text-[10px] font-semibold text-[var(--color-primary)]">
                    {profile?.role || "ADMIN"}
                  </span>
                </div>
                <div className="font-mono text-[11px] text-[var(--text-secondary)]">@{profile?.username}</div>
                <div className="text-[10.5px] text-[var(--text-secondary)]">PNG, JPG, WebP или GIF · до 2 МБ</div>
              </div>
            </div>

            <div className="flex items-center gap-2">
              <input
                ref={fileInputRef}
                type="file"
                accept="image/png,image/jpeg,image/gif,image/webp"
                className="hidden"
                disabled={uploading}
                onChange={(e) => {
                  void handleAvatarFile(e.target.files?.[0]);
                  e.target.value = "";
                }}
              />
              <button
                type="button"
                disabled={uploading}
                onClick={() => fileInputRef.current?.click()}
                className="ht-pressable inline-flex h-8 items-center gap-1.5 rounded-[4px] border border-[var(--color-primary)] bg-[var(--color-primary)] px-3 text-[11.5px] font-medium text-white disabled:opacity-50"
              >
                <Upload className="size-3.5" />
                <span>{uploading ? "Загрузка…" : "Загрузить фото"}</span>
              </button>
              {avatarUrl ? (
                <button
                  type="button"
                  disabled={uploading}
                  onClick={() => void handleAvatarRemove()}
                  className="ht-pressable inline-flex h-8 items-center gap-1.5 rounded-[4px] border border-[var(--color-loss)]/40 bg-[var(--bg-flash-down)] px-2.5 text-[11.5px] font-medium text-[var(--color-loss)] disabled:opacity-50"
                >
                  <Trash2 className="size-3.5" />
                  <span>Удалить</span>
                </button>
              ) : null}
            </div>
          </div>

          <form onSubmit={(e) => void handleSave(e)} className="mt-4 space-y-3.5 text-[12px]">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1">
                <label htmlFor="prof-display" className="text-[11px] font-medium text-[var(--text-secondary)]">
                  Отображаемое имя
                </label>
                <input
                  id="prof-display"
                  type="text"
                  required
                  value={displayName}
                  onChange={(e) => setDisplayName(e.target.value)}
                  className="h-8 w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--color-primary)]"
                />
              </div>
              <div className="space-y-1">
                <label htmlFor="prof-username" className="text-[11px] font-medium text-[var(--text-secondary)]">
                  Логин (@username)
                </label>
                <input
                  id="prof-username"
                  type="text"
                  readOnly
                  value={`@${profile?.username || ""}`}
                  className="h-8 w-full cursor-not-allowed rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-2.5 font-mono text-[12px] text-[var(--text-secondary)] outline-none"
                />
              </div>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              <div className="space-y-1 sm:col-span-1">
                <label htmlFor="prof-email" className="text-[11px] font-medium text-[var(--text-secondary)]">
                  Электронная почта
                </label>
                <input
                  id="prof-email"
                  type="email"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  className="h-8 w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--color-primary)]"
                />
              </div>
              <div className="space-y-1">
                <div className="text-[11px] font-medium text-[var(--text-secondary)]">Часовой пояс</div>
                <DropSelect
                  value={timezone}
                  onValueChange={(val) => setTimezone(val as TimezoneMode)}
                  options={TZ_OPTIONS}
                />
              </div>
              <div className="space-y-1">
                <div className="text-[11px] font-medium text-[var(--text-secondary)]">Язык интерфейса</div>
                <DropSelect
                  value={language}
                  onValueChange={(val) => setLanguage(val as LanguageMode)}
                  options={LANG_OPTIONS}
                />
              </div>
            </div>

            <div className="space-y-1">
              <label htmlFor="prof-bio" className="text-[11px] font-medium text-[var(--text-secondary)]">
                О себе / специализация
              </label>
              <textarea
                id="prof-bio"
                rows={4}
                value={bio}
                onChange={(e) => setBio(e.target.value)}
                placeholder="Например: Quantitative FX / Gold Desk, системная торговля MT5..."
                className="w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5 text-[12px] text-[var(--text-primary)] placeholder:text-[var(--text-secondary)] outline-none focus:border-[var(--color-primary)]"
              />
            </div>

            <div className="flex items-center justify-end border-t border-[var(--border-subtle)] pt-3">
              <AsyncButton type="submit" loading={saving} loadingText={t.common.saving} className="h-8 rounded-[4px] px-3 text-xs">
                <Save className="mr-1.5 size-3.5" />
                Сохранить профиль
              </AsyncButton>
            </div>
          </form>
        </div>

        {/* Right column: Account Summary, Quick Actions, Live Recent Auth Events */}
        <div className="flex flex-col gap-3 lg:col-span-5">
          {/* Account Summary */}
          <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
            <div className="mb-3 flex items-center justify-between border-b border-[var(--border-subtle)] pb-2">
              <span className="text-[11px] font-semibold uppercase tracking-[0.06em] text-[var(--text-secondary)]">
                Сводка аккаунта и защиты
              </span>
              <span className="font-mono text-[10px] text-[var(--text-secondary)]">ID: {(profile?.id || "—").slice(0, 12)}</span>
            </div>

            <div className="grid grid-cols-2 gap-2 text-[11.5px]">
              <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2.5">
                <div className="text-[10px] text-[var(--text-secondary)]">2FA (TOTP)</div>
                <div
                  className="mt-0.5 font-mono text-[12px] font-semibold"
                  style={{ color: profile?.totp_enabled ? "var(--color-profit)" : "var(--color-warning)" }}
                >
                  {profile?.totp_enabled ? "Включена" : "Отключена"}
                </div>
              </div>
              <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2.5">
                <div className="text-[10px] text-[var(--text-secondary)]">
                  {isTauriDesktop() ? "Touch ID / Биометрия" : "Touch ID / Passkeys"}
                </div>
                <div className="mt-0.5 flex items-center gap-1.5 font-mono text-[12px] font-semibold text-[var(--text-primary)] tabular-nums">
                  <Fingerprint className="size-3.5 text-[var(--color-primary)]" />
                  <span>
                    {isTauriDesktop()
                      ? `${biometricCount} био`
                      : `${biometricCount} био / ${passkeysCount} passkey`}
                  </span>
                </div>
              </div>
              <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2.5">
                <div className="text-[10px] text-[var(--text-secondary)]">Активные сессии</div>
                <div className="mt-0.5 font-mono text-[12px] font-semibold text-[var(--text-primary)] tabular-nums">
                  {sessionsCount}
                </div>
              </div>
              <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2.5">
                <div className="text-[10px] text-[var(--text-secondary)]">Последний вход и IP</div>
                <div className="mt-0.5 truncate font-mono text-[11px] font-medium text-[var(--text-primary)] tabular-nums">
                  {lastIp}
                </div>
                <div className="font-mono text-[10px] text-[var(--text-secondary)] tabular-nums">
                  {profile?.last_login_at ? formatTerminalDateTime(profile.last_login_at) : "—"}
                </div>
              </div>
            </div>

            <div className="mt-3 grid grid-cols-1 gap-1.5 sm:grid-cols-2 lg:grid-cols-3">
              <Link
                to="/dashboard/security"
                className="ht-pressable flex items-center justify-center gap-1.5 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2.5 py-2 text-[11px] font-medium text-[var(--text-primary)] hover:border-[var(--color-primary)]"
              >
                <KeyRound className="size-3.5 text-[var(--color-primary)]" />
                <span>Безопасность и 2FA</span>
              </Link>
              <Link
                to="/dashboard/sessions"
                className="ht-pressable flex items-center justify-center gap-1.5 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2.5 py-2 text-[11px] font-medium text-[var(--text-primary)] hover:border-[var(--color-primary)]"
              >
                <ShieldCheck className="size-3.5 text-[var(--color-primary)]" />
                <span>Активные устройства</span>
              </Link>
              <Link
                to="/dashboard/audit"
                className="ht-pressable flex items-center justify-center gap-1.5 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2.5 py-2 text-[11px] font-medium text-[var(--text-primary)] hover:border-[var(--color-primary)]"
              >
                <Activity className="size-3.5 text-[var(--color-primary)]" />
                <span>Все логи</span>
              </Link>
              <Link
                to="/dashboard/login-history"
                className="ht-pressable flex items-center justify-center gap-1.5 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2.5 py-2 text-[11px] font-medium text-[var(--text-primary)] hover:border-[var(--color-primary)]"
              >
                <History className="size-3.5 text-[var(--color-primary)]" />
                <span>История входов</span>
              </Link>
              <Link
                to="/settings"
                search={{ section: "hotkeys" } as never}
                className="ht-pressable flex items-center justify-center gap-1.5 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2.5 py-2 text-[11px] font-medium text-[var(--text-primary)] hover:border-[var(--color-primary)]"
              >
                <Keyboard className="size-3.5 text-[var(--color-primary)]" />
                <span>Горячие клавиши</span>
              </Link>
            </div>
          </div>

          {/* Live Recent 5 Login / Confirmation Events */}
          <div className="flex-1 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
            <div className="mb-2.5 flex items-center justify-between border-b border-[var(--border-subtle)] pb-2">
              <span className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-[0.06em] text-[var(--text-secondary)]">
                <Activity className="size-3.5 text-[var(--color-primary)]" />
                Последние события входа и подтверждений
              </span>
              <Link to="/dashboard/login-history" className="text-[11px] text-[var(--color-primary)] hover:underline">
                Все →
              </Link>
            </div>

            {recentEvents.length === 0 ? (
              <div className="py-6 text-center text-[11px] text-[var(--text-secondary)]">
                Нет событий входа.
              </div>
            ) : (
              <div className="divide-y divide-[var(--border-subtle)]">
                {recentEvents.map((ev) => {
                  const label = ev.action_label?.[activeLang] || ev.action_label?.ru || ev.action;
                  const denied = ev.status === "Отклонено" || ev.action.includes("fail");
                  return (
                    <div key={ev.id} className="flex items-center justify-between gap-2 py-2 text-[11px]">
                      <div className="min-w-0">
                        <div className="truncate font-medium text-[var(--text-primary)]">{label}</div>
                        <div className="flex items-center gap-2 font-mono text-[10px] text-[var(--text-secondary)] tabular-nums">
                          <span>{ev.verification_method || "Password"}</span>
                          <span>·</span>
                          <span className="inline-flex items-center gap-1">
                            <Globe className="size-2.5" />
                            {ev.ip_address || "—"}
                          </span>
                          <span>·</span>
                          <span>{ev.created_at ? formatTerminalDateTime(ev.created_at) : "—"}</span>
                        </div>
                      </div>
                      <span
                        className="shrink-0 whitespace-nowrap rounded-[2px] px-1.5 py-0.5 font-mono text-[10px] font-semibold"
                        style={{
                          color: denied ? "var(--color-loss)" : "var(--color-profit)",
                          backgroundColor: denied ? "var(--bg-flash-down)" : "var(--bg-flash-up)",
                        }}
                      >
                        {denied ? "Отклонено" : "Успешно"}
                      </span>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
