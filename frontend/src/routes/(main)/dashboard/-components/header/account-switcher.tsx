import { Link } from "@tanstack/react-router";
import {
  BadgeCheck,
  Eye,
  EyeOff,
  Languages,
  Lock,
  LogOut,
  Monitor,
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
import { isLiveDataFresh, SegmentedControl } from "@/design-system";
import { authApi } from "@/framework/api-client";
import { useI18n } from "@/framework/i18n";
import { useTerminalStore } from "@/framework/terminal-store";
import { useAuthImage } from "@/framework/use-auth-image";
import { useLiveSocket } from "@/framework/use-live-socket";
import { formatSignedUsd, formatUsd } from "@/lib/format-currency";
import type { ThemeMode } from "@/lib/preferences/theme";
import { getInitials } from "@/lib/utils";
import { usePreferencesStore } from "@/stores/preferences/preferences-provider";

import type { CurrentTerminalUser } from "../sidebar/app-sidebar";

/**
 * User DropMenu (fix-chunk-1 §3.1, theme_light.md §1.2, chunk-3 Part 0):
 * Single place for Privacy ("Глаз"), Sound (Mute), Language (RU/EN/AZ),
 * Theme (Системная | Тёмная | Светлая), and Online status.
 */
export function AccountSwitcher({ user }: { readonly user: CurrentTerminalUser }) {
  const { t, language } = useI18n();
  const { status: wsStatus, rttMs, lastHeartbeatAt } = useLiveSocket();
  const profileAvatarUrl = useTerminalStore((s) => s.profileAvatarUrl);
  const livePortfolio = useTerminalStore((s) => s.livePortfolio);
  const privacyMode = useTerminalStore((s) => s.privacyMode);
  const soundEnabled = useTerminalStore((s) => s.soundEnabled);
  const togglePrivacyMode = useTerminalStore((s) => s.togglePrivacyMode);
  const toggleSound = useTerminalStore((s) => s.toggleSound);
  const cycleLanguage = useTerminalStore((s) => s.cycleLanguage);
  const setScreenLocked = useTerminalStore((s) => s.setScreenLocked);

  const themeMode = usePreferencesStore((s) => s.values.theme_mode);
  const setPreference = usePreferencesStore((s) => s.setPreference);

  const avatarSrc = useAuthImage(profileAvatarUrl !== null ? profileAvatarUrl : user.avatar);
  const isFreshLive = isLiveDataFresh({
    connected: wsStatus === "live",
    lastUpdatedAt: lastHeartbeatAt,
    maxAgeMs: 45_000,
  });

  async function handleLogout() {
    try {
      await authApi.logout();
      notify.info(t.header.loggedOut);
    } catch {
      // authApi.logout() already clears client token in finally
    }
    window.location.replace("/auth/v2/login");
  }

  function handleSelectTheme(mode: ThemeMode) {
    setPreference("theme_mode", mode);
  }

  function handleToggleSound() {
    toggleSound();
  }

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        nativeButton={false}
        render={<Avatar className="size-7 cursor-pointer rounded-full border border-[var(--border-default)]" />}
      >
        <AvatarImage src={avatarSrc} alt={user.name} />
        <AvatarFallback className="rounded-full text-[11px] font-semibold">{getInitials(user.name)}</AvatarFallback>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        data-ds-surface="true"
        style={{ boxShadow: "var(--shadow-overlay)" }}
        className="w-[var(--profile-width)] space-y-1 rounded-[var(--radius-profile)] border border-[var(--border-default)] bg-[var(--bg-surface)] p-2 text-[var(--text-primary)]"
        side="bottom"
        align="end"
        sideOffset={6}
      >
        <div className="flex min-h-10 items-center gap-2.5 px-1.5 py-1">
          <Avatar className="size-9 rounded-full border border-[var(--border-default)]">
            <AvatarImage src={avatarSrc} alt={user.name} />
            <AvatarFallback className="rounded-full text-xs font-semibold">{getInitials(user.name)}</AvatarFallback>
          </Avatar>
          <div className="grid min-w-0 flex-1 text-left text-[12px] leading-tight">
            <span className="truncate font-semibold text-[var(--text-primary)]">{user.name}</span>
            <span className="truncate text-[11px] text-[var(--text-secondary)]">{user.email}</span>
          </div>
          <span
            className="inline-flex h-5 shrink-0 self-center items-center gap-1 whitespace-nowrap rounded-[var(--radius-control)] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-1.5 text-[10px] font-medium leading-none financial-number"
            style={{ color: isFreshLive ? "var(--color-status-live)" : "var(--color-status-delayed)" }}
          >
            <span
              className="size-[var(--status-dot-size)] rounded-full"
              style={{ backgroundColor: isFreshLive ? "var(--color-status-live)" : "var(--color-status-delayed)" }}
            />
            {isFreshLive ? (rttMs !== null ? `${rttMs} ms` : "LIVE") : wsStatus === "offline" ? "OFFLINE" : "STALE"}
          </span>
        </div>

        {livePortfolio ? (
          <div className="rounded-[var(--radius-control)] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2.5 py-2 text-[12px]">
            <div className="mb-1 flex items-center justify-between text-[11px] font-medium text-[var(--text-secondary)]">
              <span>{t.home.balance} (USD)</span>
              <span className="financial-number text-[var(--text-primary)]">
                Eq: {formatUsd(livePortfolio.total_equity_usd, 2, privacyMode)}
              </span>
            </div>
            <div className="flex items-baseline justify-between gap-2 financial-number">
              <span className="text-[14px] font-semibold text-[var(--text-primary)]">
                {formatUsd(livePortfolio.total_balance_usd, 2, privacyMode)}
              </span>
              <span
                className="text-[12px] font-semibold"
                style={{
                  color:
                    livePortfolio.total_floating_pnl_usd > 0.004
                      ? "var(--color-profit)"
                      : livePortfolio.total_floating_pnl_usd < -0.004
                        ? "var(--color-loss)"
                        : "var(--text-secondary)",
                }}
              >
                {formatSignedUsd(livePortfolio.total_floating_pnl_usd, 2, privacyMode)}
              </span>
            </div>
            {livePortfolio.pnl_today_usd !== undefined ? (
              <div className="mt-1.5 flex justify-between border-t border-[var(--border-subtle)] pt-1.5 text-[11px] financial-number">
                <span className="text-[var(--text-secondary)]">Today P&L (UTC)</span>
                <span
                  className="font-medium"
                  style={{
                    color:
                      livePortfolio.pnl_today_usd > 0.004
                        ? "var(--color-profit)"
                        : livePortfolio.pnl_today_usd < -0.004
                          ? "var(--color-loss)"
                          : "var(--text-secondary)",
                  }}
                >
                  {formatSignedUsd(livePortfolio.pnl_today_usd, 2, privacyMode)}
                </span>
              </div>
            ) : null}
          </div>
        ) : null}

        <DropdownMenuSeparator />

        {/* 3-mode Theme Selector: Системная | Тёмная | Светлая (v1.4 SegmentedControl) */}
        <div className="px-1.5 py-1">
          <div className="mb-1 text-[11px] font-medium text-[var(--text-secondary)]">
            Тема оформления
          </div>
          <SegmentedControl<ThemeMode>
            size="sm"
            aria-label="Тема оформления"
            value={themeMode}
            onChange={handleSelectTheme}
            className="grid w-full grid-cols-3"
            items={[
              { id: "system", label: "Системная", icon: <Monitor className="size-3" /> },
              { id: "dark", label: "Тёмная", icon: <Moon className="size-3" /> },
              { id: "light", label: "Светлая", icon: <Sun className="size-3" /> },
            ]}
          />
        </div>

        {/* Quick Controls consolidated into DropMenu (32px rows) */}
        <DropdownMenuGroup>
          <DropdownMenuItem className="h-[var(--control-sm)]" onClick={togglePrivacyMode}>
            {privacyMode ? <EyeOff className="size-3.5 text-[var(--color-warning)]" /> : <Eye className="size-3.5" />}
            <span>Приватность</span>
            <span className="ml-auto text-[11px] text-[var(--text-secondary)]">
              {privacyMode ? "Скрыто" : "Видно"}
            </span>
          </DropdownMenuItem>
          <DropdownMenuItem className="h-[var(--control-sm)]" onClick={handleToggleSound}>
            {soundEnabled ? (
              <Volume2 className="size-3.5 text-[var(--color-profit)]" />
            ) : (
              <VolumeX className="size-3.5 text-[var(--text-secondary)]" />
            )}
            <span>Звук</span>
            <span className="ml-auto text-[11px] text-[var(--text-secondary)]">
              {soundEnabled ? "Вкл" : "Выкл"}
            </span>
          </DropdownMenuItem>
          <DropdownMenuItem className="h-[var(--control-sm)]" onClick={cycleLanguage}>
            <Languages className="size-3.5" />
            <span>Язык интерфейса</span>
            <span className="ml-auto text-[11px] uppercase text-[var(--text-secondary)]">{language}</span>
          </DropdownMenuItem>
        </DropdownMenuGroup>

        <DropdownMenuSeparator />

        <DropdownMenuGroup>
          <DropdownMenuItem className="h-[var(--control-sm)]" render={<Link to="/dashboard/profile" />}>
            <BadgeCheck className="size-3.5" />
            <span>{t.nav.profile}</span>
          </DropdownMenuItem>
          <DropdownMenuItem className="h-[var(--control-sm)]" render={<Link to="/dashboard/security" />}>
            <Lock className="size-3.5" />
            <span>Безопасность и 2FA</span>
          </DropdownMenuItem>
          <DropdownMenuItem className="h-[var(--control-sm)]" render={<Link to="/settings" />}>
            <Settings className="size-3.5" />
            <span>Настройки</span>
          </DropdownMenuItem>
        </DropdownMenuGroup>

        <DropdownMenuSeparator />

        <DropdownMenuItem onClick={() => setScreenLocked(true)}>
          <Lock className="size-3.5" />
          <span>{t.header.lockScreen}</span>
          <span className="ml-auto font-mono text-[10px] text-[var(--text-secondary)]">⌘⇧L</span>
        </DropdownMenuItem>
        <DropdownMenuItem onClick={() => void handleLogout()}>
          <LogOut className="size-3.5" />
          <span>{t.header.logout}</span>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
