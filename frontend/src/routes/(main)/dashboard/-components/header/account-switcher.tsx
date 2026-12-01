import { Link } from "@tanstack/react-router";
import {
  BadgeCheck,
  Eye,
  EyeOff,
  Languages,
  Lock,
  LogOut,
  Moon,
  Settings,
  Sun,
  Volume2,
  VolumeX,
} from "lucide-react";

import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { notify } from "@/components/ui/toast";
import { authApi } from "@/framework/api-client";
import { useI18n } from "@/framework/i18n";
import { soundEngine } from "@/framework/sound-engine";
import { useTerminalStore } from "@/framework/terminal-store";
import { useAuthImage } from "@/framework/use-auth-image";
import { useLiveSocket } from "@/framework/use-live-socket";
import { formatSignedUsd, formatUsd } from "@/lib/format-currency";
import { getInitials } from "@/lib/utils";
import { usePreferencesStore } from "@/stores/preferences/preferences-provider";

import type { CurrentTerminalUser } from "../sidebar/app-sidebar";

/**
 * User DropMenu (fix-chunk-1 §3.1 & theme_light.md §1.2):
 * Single place for Privacy ("Глаз"), Sound (Mute), Language (RU/EN/AZ), Theme (Dark/Light), and Online status.
 */
export function AccountSwitcher({ user }: { readonly user: CurrentTerminalUser }) {
  const { t, language } = useI18n();
  const { status: wsStatus, rttMs } = useLiveSocket();
  const profileAvatarUrl = useTerminalStore((s) => s.profileAvatarUrl);
  const livePortfolio = useTerminalStore((s) => s.livePortfolio);
  const privacyMode = useTerminalStore((s) => s.privacyMode);
  const soundEnabled = useTerminalStore((s) => s.soundEnabled);
  const togglePrivacyMode = useTerminalStore((s) => s.togglePrivacyMode);
  const toggleSound = useTerminalStore((s) => s.toggleSound);
  const cycleLanguage = useTerminalStore((s) => s.cycleLanguage);
  const setScreenLocked = useTerminalStore((s) => s.setScreenLocked);

  const resolvedThemeMode = usePreferencesStore((s) => s.resolvedThemeMode);
  const setPreference = usePreferencesStore((s) => s.setPreference);

  const avatarSrc = useAuthImage(profileAvatarUrl !== null ? profileAvatarUrl : user.avatar);
  const isDark = resolvedThemeMode !== "light";

  async function handleLogout() {
    try {
      await authApi.logout();
      notify.info(t.header.loggedOut);
    } catch {
      // authApi.logout() already clears client token in finally
    }
    window.location.replace("/auth/v2/login");
  }

  function handleToggleTheme() {
    const next = isDark ? "light" : "dark";
    setPreference("theme_mode", next);
  }

  function handleToggleSound() {
    toggleSound();
    soundEngine.toggleMute();
  }

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        nativeButton={false}
        render={<Avatar className="size-8 cursor-pointer rounded-[4px] border border-[var(--border-subtle)]" />}
      >
        <AvatarImage src={avatarSrc} alt={user.name} />
        <AvatarFallback className="rounded-[4px] text-xs font-semibold">{getInitials(user.name)}</AvatarFallback>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        className="min-w-64 space-y-1 rounded-[4px] border border-[var(--border-strong)] bg-[var(--bg-panel)] p-1.5 text-[var(--text-primary)] shadow-none"
        side="bottom"
        align="end"
        sideOffset={6}
      >
        <div className="flex items-center gap-2 px-2 py-1.5">
          <Avatar className="size-8 rounded-[4px] border border-[var(--border-subtle)]">
            <AvatarImage src={avatarSrc} alt={user.name} />
            <AvatarFallback className="rounded-[4px] text-xs">{getInitials(user.name)}</AvatarFallback>
          </Avatar>
          <div className="grid min-w-0 flex-1 text-left text-xs leading-tight">
            <span className="truncate font-semibold text-[var(--text-primary)]">{user.name}</span>
            <span className="truncate text-[11px] text-[var(--text-muted)]">{user.email}</span>
          </div>
          <span
            className="inline-flex items-center gap-1 rounded-[2px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-1.5 py-0.5 font-mono text-[10px] tabular-nums"
            style={{ color: wsStatus === "live" ? "var(--bull)" : "var(--accent-amber)" }}
          >
            <span
              className="size-1.5 rounded-full"
              style={{ backgroundColor: wsStatus === "live" ? "var(--bull)" : "var(--accent-amber)" }}
            />
            {wsStatus === "live" ? (rttMs !== null ? `${rttMs}ms` : "OK") : "…"}
          </span>
        </div>

        {livePortfolio ? (
          <div className="mx-1 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 py-2 text-xs">
            <div className="flex items-center justify-between text-[10px] text-[var(--text-muted)]">
              <span>{t.home.balance}</span>
              <span className="font-mono tabular-nums">
                Eq: {formatUsd(livePortfolio.total_equity_usd, 2, privacyMode)}
              </span>
            </div>
            <div className="mt-0.5 flex items-baseline justify-between gap-2 font-mono tabular-nums">
              <span className="text-sm font-bold text-[var(--text-primary)]">
                {formatUsd(livePortfolio.total_balance_usd, 2, privacyMode)}
              </span>
              <span
                className="text-[11px] font-semibold"
                style={{
                  color: livePortfolio.total_floating_pnl_usd >= 0 ? "var(--bull)" : "var(--bear)",
                }}
              >
                {formatSignedUsd(livePortfolio.total_floating_pnl_usd, 2, privacyMode)}
              </span>
            </div>
          </div>
        ) : null}

        <DropdownMenuSeparator />

        {/* Quick Controls consolidated into DropMenu */}
        <DropdownMenuGroup>
          <DropdownMenuItem onClick={handleToggleTheme}>
            {isDark ? <Sun className="size-3.5" /> : <Moon className="size-3.5" />}
            <span>Тема оформления</span>
            <span className="ml-auto font-mono text-[10px] text-[var(--text-muted)]">
              {isDark ? "Dark" : "Light"}
            </span>
          </DropdownMenuItem>
          <DropdownMenuItem onClick={togglePrivacyMode}>
            {privacyMode ? <EyeOff className="size-3.5 text-[var(--accent-amber)]" /> : <Eye className="size-3.5" />}
            <span>Приватность</span>
            <span className="ml-auto font-mono text-[10px] text-[var(--text-muted)]">
              {privacyMode ? "Скрыто" : "Видно"}
            </span>
          </DropdownMenuItem>
          <DropdownMenuItem onClick={handleToggleSound}>
            {soundEnabled ? (
              <Volume2 className="size-3.5 text-[var(--bull)]" />
            ) : (
              <VolumeX className="size-3.5 text-[var(--text-muted)]" />
            )}
            <span>Звук (SoundEngine)</span>
            <span className="ml-auto font-mono text-[10px] text-[var(--text-muted)]">
              {soundEnabled ? "Вкл" : "Mute"}
            </span>
          </DropdownMenuItem>
          <DropdownMenuItem onClick={cycleLanguage}>
            <Languages className="size-3.5" />
            <span>Язык интерфейса</span>
            <span className="ml-auto font-mono text-[10px] uppercase text-[var(--text-muted)]">{language}</span>
          </DropdownMenuItem>
        </DropdownMenuGroup>

        <DropdownMenuSeparator />

        <DropdownMenuGroup>
          <DropdownMenuItem render={<Link to="/dashboard/profile" />}>
            <BadgeCheck className="size-3.5" />
            <span>{t.nav.profile}</span>
          </DropdownMenuItem>
          <DropdownMenuItem render={<Link to="/settings" />}>
            <Settings className="size-3.5" />
            <span>Настройки</span>
          </DropdownMenuItem>
        </DropdownMenuGroup>

        <DropdownMenuSeparator />

        <DropdownMenuItem onClick={() => setScreenLocked(true)}>
          <Lock className="size-3.5" />
          <span>{t.header.lockScreen}</span>
          <span className="ml-auto font-mono text-[10px] text-[var(--text-muted)]">⌘⇧L</span>
        </DropdownMenuItem>
        <DropdownMenuItem onClick={() => void handleLogout()}>
          <LogOut className="size-3.5" />
          <span>{t.header.logout}</span>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
