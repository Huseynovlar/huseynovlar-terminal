import { type CSSProperties, Suspense, useCallback, useEffect, useRef, useState } from "react";

import { Outlet, useRouterState } from "@tanstack/react-router";
import { cn } from "cn";
import { Bot, ChevronDown, Link2, PanelRight, Sun } from "lucide-react";

import { KpiGridSkeleton, RouteSkeleton, TerminalSkeleton } from "@/components/core";
import { DesktopRuntimeBridge } from "@/components/desktop/DesktopRuntimeBridge";
import { AiInspectorDrawer } from "@/components/pro/AiInspectorDrawer";
import { TerminalCommandBar } from "@/components/pro/TerminalCommandBar";
import { DesktopUpdateBanner } from "@/components/pro/DesktopUpdateBanner";
import { HotkeysHelpModal } from "@/components/pro/HotkeysHelpModal";
import { Mt5RiskCalcModal } from "@/components/pro/Mt5RiskCalcModal";
import { ResearchNotesModal } from "@/components/pro/ResearchNotesModal";
import { VpnPreFlightGate } from "@/components/pro/VpnPreFlightGate";
import { WatchlistAlertsDock } from "@/components/pro/WatchlistAlertsDock";
import { WorkspacesBar } from "@/components/pro/WorkspacesBar";
import { Button } from "@/components/ui/button";
import { Separator } from "@/components/ui/separator";
import { SidebarInset, SidebarProvider, SidebarTrigger } from "@/components/ui/sidebar";
import { notify } from "@/components/ui/toast";
import { apiRequest, authApi, clearAccessToken, getAccessToken } from "@/framework/api-client";
import { TerminalTickerTape } from "@/framework/components/TerminalTickerTape";
import { HotkeyEngine } from "@/framework/components/HotkeyEngine";
import { LockScreenOverlay } from "@/framework/components/LockScreenOverlay";
import { HeaderUtcClock, TerminalHeaderControls } from "@/framework/components/TerminalHeaderControls";
import { queueServerPreferenceSync, useTerminalStore } from "@/framework/terminal-store";
import { getActiveAiPageContext } from "@/framework/use-ai-page-context";
import { trackRouteTransition } from "@/hooks/usePersistedRouteFilters";
import { AccountSwitcher } from "@/routes/(main)/dashboard/-components/header/account-switcher";
import { AppSidebar, type CurrentTerminalUser } from "@/routes/(main)/dashboard/-components/sidebar/app-sidebar";
import {
  getCachedBiometricEnrolled,
  getDesktopSessionState,
  isTauriDesktop,
  setNativeKeepAwake,
  syncNativeWindowTheme,
  unlockDesktopSession,
} from "@/services/tauriBridge";
import { usePreferencesStore } from "@/stores/preferences/preferences-provider";
import { registerPreferencesServerSync } from "@/stores/preferences/preferences-store";

export interface TerminalShellLoaderData {
  defaultOpen: boolean;
  variant: "sidebar" | "floating" | "inset";
  collapsible: "icon" | "offcanvas";
}

function BootShellSkeleton() {
  return (
    <div className="flex min-h-dvh w-full bg-[var(--bg-workspace)]" aria-hidden="true">
      <div className="hidden w-64 shrink-0 flex-col gap-3 border-r border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 md:flex">
        <TerminalSkeleton className="h-7 w-40" />
        <div className="space-y-2 pt-2">
          {Array.from({ length: 12 }).map((_, i) => (
            <TerminalSkeleton key={i} className="h-6 w-full" />
          ))}
        </div>
      </div>
      <div className="flex min-w-0 flex-1 flex-col">
        <div className="flex h-[50px] items-center justify-between border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4">
          <TerminalSkeleton className="h-8 w-72" />
          <div className="flex items-center gap-2">
            <TerminalSkeleton className="h-8 w-24" />
            <TerminalSkeleton className="size-8" />
          </div>
        </div>
        <div className="flex-1 space-y-3 p-3">
          <KpiGridSkeleton count={4} />
          <div className="grid grid-cols-1 gap-2 lg:grid-cols-12">
            <TerminalSkeleton className="h-72 lg:col-span-8" />
            <TerminalSkeleton className="h-72 lg:col-span-4" />
          </div>
        </div>
      </div>
    </div>
  );
}

/**
 * Shared institutional shell for all authenticated terminal routes (clean root routes & legacy /dashboard/*).
 * Implements fix-chunk-1 §3.1 (48-52px Header, Screen Bookmarks +, User DropMenu, compact WS dot),
 * §7.1 (zero footer), §10.1 (Focus Mode Alt+Z), and §10.3 (Lock Screen Cmd/Ctrl+Shift+L).
 */
export function TerminalShellLayout({ loaderData }: { loaderData: TerminalShellLoaderData }) {
  const { defaultOpen, collapsible } = loaderData;
  const routeLoc = useRouterState({
    select: (s) => ({ pathname: s.location.pathname, searchStr: s.location.searchStr }),
  });
  useEffect(() => {
    trackRouteTransition(routeLoc.pathname, routeLoc.searchStr);
  }, [routeLoc.pathname, routeLoc.searchStr]);
  const cachedUser = useTerminalStore((s) => s.cachedUser);
  const setCachedUser = useTerminalStore((s) => s.setCachedUser);
  const [tokenReady, setTokenReady] = useState<boolean>(() => Boolean(getAccessToken()) || Boolean(cachedUser));
  const currentUser = cachedUser;
  const setCurrentUser = useCallback(
    (updater: CurrentTerminalUser | null | ((prev: CurrentTerminalUser | null) => CurrentTerminalUser | null)) => {
      if (typeof updater === "function") {
        setCachedUser(updater(useTerminalStore.getState().cachedUser));
      } else {
        setCachedUser(updater);
      }
    },
    [setCachedUser],
  );
  const hydrateTerminal = useTerminalStore((s) => s.hydrateFromServer);
  const hydratePreferences = usePreferencesStore((s) => s.hydrateFromServer);
  const resolvedThemeMode = usePreferencesStore((s) => s.resolvedThemeMode);

  const sidebarOpen = useTerminalStore((s) => s.sidebarOpen);
  const setSidebarOpen = useTerminalStore((s) => s.setSidebarOpen);
  const dockOpen = useTerminalStore((s) => s.dockOpen);
  const setDockOpen = useTerminalStore((s) => s.setDockOpen);
  const dockTab = useTerminalStore((s) => s.dockTab);
  const setDockTab = useTerminalStore((s) => s.setDockTab);
  const focusMode = useTerminalStore((s) => s.focusMode);
  const setFocusMode = useTerminalStore((s) => s.setFocusMode);
  const setScreenLocked = useTerminalStore((s) => s.setScreenLocked);
  const [alertsRefresh, setAlertsRefresh] = useState(0);
  const [calcOpen, setCalcOpen] = useState(false);
  const [calcSymbol, setCalcSymbol] = useState<string | undefined>(undefined);
  const [helpOpen, setHelpOpen] = useState(false);
  const [keepAwake, setKeepAwake] = useState<boolean>(() => {
    if (typeof window === "undefined") return false;
    return window.localStorage.getItem("ht_keep_awake_v1") === "1";
  });
  const wakeLockRef = useRef<{ release: () => Promise<void> } | null>(null);

  useEffect(() => {
    void syncNativeWindowTheme(resolvedThemeMode === "light" ? "light" : "dark");
  }, [resolvedThemeMode]);

  useEffect(() => {
    if (keepAwake) {
      void setNativeKeepAwake(true);
    }
  }, []);

  const handleToggleAwake = useCallback(async (nextState: boolean) => {
    setKeepAwake(nextState);
    try {
      window.localStorage.setItem("ht_keep_awake_v1", nextState ? "1" : "0");
    } catch {
      // ignore
    }
    if (isTauriDesktop()) {
      await setNativeKeepAwake(nextState);
    } else {
      try {
        const nav = navigator as Navigator & {
          wakeLock?: { request: (type: "screen") => Promise<{ release: () => Promise<void> }> };
        };
        if (nextState && nav.wakeLock) {
          wakeLockRef.current = await nav.wakeLock.request("screen");
        } else if (!nextState && wakeLockRef.current) {
          await wakeLockRef.current.release();
          wakeLockRef.current = null;
        }
      } catch {
        // fallback state only
      }
    }
    notify.info(
      "Режим «Не гасить экран»",
      nextState ? "Keep-Awake включён (экран активен)" : "Keep-Awake выключен",
    );
  }, []);

  // Live profile updates from /profile edit or /ws/account entity.changed (Zero-Reload)
  useEffect(() => {
    const onProfileUpdated = (e: Event) => {
      const patch = (e as CustomEvent<Partial<CurrentTerminalUser>>).detail;
      if (!patch) return;
      setCurrentUser((prev) => (prev ? { ...prev, ...patch } : prev));
    };
    window.addEventListener("ht:profile-updated", onProfileUpdated);
    return () => window.removeEventListener("ht:profile-updated", onProfileUpdated);
  }, []);

  // Shell modal escape & '?' help + custom event bridge from HotkeyEngine & ContextMenu (macOS-safe, never intercepts ⌘M)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const inInput =
        target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable);

      if (e.key === "Escape") {
        if (calcOpen) {
          setCalcOpen(false);
          return;
        }
        if (helpOpen) {
          setHelpOpen(false);
          return;
        }
        if (focusMode) {
          setFocusMode(false);
          return;
        }
        return;
      }

      if (e.key === "?" && !e.metaKey && !e.ctrlKey && !e.altKey && !inInput) {
        e.preventDefault();
        setHelpOpen((o) => !o);
      }
    };

    const onOpenCalc = (e: Event) => {
      const det = (e as CustomEvent<{ symbol?: string }>).detail;
      if (det?.symbol) setCalcSymbol(det.symbol);
      setCalcOpen(true);
    };
    const onOpenAlert = () => {
      setDockTab("alerts");
      setDockOpen(true);
    };
    const onToggleAwake = () => {
      void handleToggleAwake(!keepAwake);
    };

    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("ht:open-calc", onOpenCalc);
    window.addEventListener("ht:open-alert", onOpenAlert);
    window.addEventListener("ht:toggle-awake", onToggleAwake);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("ht:open-calc", onOpenCalc);
      window.removeEventListener("ht:open-alert", onOpenAlert);
      window.removeEventListener("ht:toggle-awake", onToggleAwake);
    };
  }, [calcOpen, helpOpen, focusMode, keepAwake, handleToggleAwake, setDockOpen, setDockTab, setFocusMode]);

  useEffect(() => {
    registerPreferencesServerSync((patch) => {
      queueServerPreferenceSync(patch as Record<string, unknown>);
    });
    return () => {
      registerPreferencesServerSync(null);
    };
  }, []);

  useEffect(() => {
    if (tokenReady) return;
    let cancelled = false;
    authApi
      .refresh()
      .then(async (tok) => {
        if (cancelled) return;
        if (!tok) {
          clearAccessToken();
          window.location.replace("/auth/v2/login");
          return;
        }
        // On desktop cold-start restore, register token in Rust AppState first, then lock if enabled
        if (isTauriDesktop()) {
          const desktopState = await getDesktopSessionState().catch(() => null);
          if (!desktopState?.authenticated) {
            const { syncDesktopToken, setAppLockState } = await import("@/services/tauriBridge");
            await syncDesktopToken(tok).catch(() => {});
            const lockEnabled =
              getCachedBiometricEnrolled() ||
              (typeof window !== "undefined" && window.localStorage.getItem("ht_lock_on_startup") === "1");
            if (lockEnabled) {
              setScreenLocked(true);
              await setAppLockState(true).catch(() => {});
            }
          }
        }
        if (!cancelled) {
          setTokenReady(true);
        }
      })
      .catch(() => {
        clearAccessToken();
        if (!cancelled) {
          window.location.replace("/auth/v2/login");
        }
      });
    return () => {
      cancelled = true;
    };
  }, [tokenReady, setScreenLocked]);

  const [syncingColdBoot, setSyncingColdBoot] = useState<boolean>(() => Boolean(cachedUser));
  const [tickerGroup, setTickerGroup] = useState<"none" | "blue" | "green" | "amber" | "purple">(() => {
    if (typeof window === "undefined") return "none";
    const saved = window.sessionStorage.getItem("ht_window_link_group_v1");
    if (saved === "blue" || saved === "green" || saved === "amber" || saved === "purple") return saved;
    return "none";
  });
  const [linkMenuOpen, setLinkMenuOpen] = useState(false);
  const [openWindowsCount, setOpenWindowsCount] = useState<number>(1);

  const applyWindowLinkGroup = (next: "none" | "blue" | "green" | "amber" | "purple") => {
    setTickerGroup(next);
    setLinkMenuOpen(false);
    try {
      window.sessionStorage.setItem("ht_window_link_group_v1", next);
    } catch {
      // ignore
    }
    if (isTauriDesktop()) {
      void import("@/services/tauriBridge").then((b) => b.setWindowLinkGroup(next));
    }
    window.dispatchEvent(new CustomEvent("ht:ticker-group-changed", { detail: { group: next } }));
  };

  useEffect(() => {
    if (isTauriDesktop()) {
      void import("@/services/tauriBridge")
        .then((b) => b.getWindowLinkGroup())
        .then((grp) => {
          if (grp && grp !== "none") {
            setTickerGroup(grp);
            try {
              window.sessionStorage.setItem("ht_window_link_group_v1", grp);
            } catch {
              // ignore
            }
          }
        })
        .catch(() => {});
    }
    const onGroupChange = (e: Event) => {
      const grp = (e as CustomEvent<{ group?: "none" | "blue" | "green" | "amber" | "purple" }>).detail?.group;
      if (grp) {
        setTickerGroup(grp);
        try {
          window.sessionStorage.setItem("ht_window_link_group_v1", grp);
        } catch {
          // ignore
        }
      }
    };
    const onWinCount = (e: Event) => {
      const cnt = (e as CustomEvent<{ count?: number }>).detail?.count;
      if (typeof cnt === "number" && cnt >= 1) setOpenWindowsCount(cnt);
    };
    window.addEventListener("ht:ticker-group-changed", onGroupChange);
    window.addEventListener("ht:window-count-changed", onWinCount);

    let pollTimer: number | null = null;
    if (isTauriDesktop()) {
      const checkWindows = async () => {
        try {
          const invoke = (
            window as unknown as {
              __TAURI_INTERNALS__?: { invoke?: <T>(c: string, a?: Record<string, unknown>) => Promise<T> };
            }
          ).__TAURI_INTERNALS__?.invoke;
          if (!invoke) return;
          const wins = await invoke<Array<{ label?: string }>>("plugin:window|get_all_windows").catch(() => null);
          if (Array.isArray(wins)) {
            const mainWins = wins.filter((w) => w.label !== "popover" && w.label !== "pip");
            setOpenWindowsCount(Math.max(1, mainWins.length));
          }
        } catch {
          // ignore
        }
      };
      void checkWindows();
      pollTimer = window.setInterval(() => {
        if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
        void checkWindows();
      }, 5000);
    }

    return () => {
      window.removeEventListener("ht:ticker-group-changed", onGroupChange);
      window.removeEventListener("ht:window-count-changed", onWinCount);
      if (pollTimer) window.clearInterval(pollTimer);
    };
  }, []);

  const CYCLE_GROUPS: Array<"none" | "blue" | "green" | "amber" | "purple"> = [
    "none",
    "blue",
    "green",
    "amber",
    "purple",
  ];
  const GROUP_COLORS: Record<"none" | "blue" | "green" | "amber" | "purple", string> = {
    none: "var(--text-secondary)",
    blue: "var(--color-primary)",
    green: "var(--color-profit)",
    amber: "var(--color-warning)",
    purple: "#8B5CF6",
  };
  const GROUP_LABELS: Record<"none" | "blue" | "green" | "amber" | "purple", string> = {
    none: "Отвязано",
    blue: "Синий",
    green: "Зелёный",
    amber: "Оранжевый",
    purple: "Фиолетовый",
  };

  useEffect(() => {
    if (!tokenReady) return;
    let cancelled = false;
    async function verifySession() {
      try {
        const profile = await apiRequest<{
          id: string;
          username: string;
          email: string;
          display_name: string;
          avatar_url: string;
          role: string;
          preferences?: Record<string, unknown>;
        }>("/profile/me");

        let serverPrefs = profile.preferences;
        if (!serverPrefs) {
          try {
            const res = await apiRequest<{ preferences?: Record<string, unknown> }>("/profile/preferences");
            serverPrefs = res.preferences;
          } catch {
            // optional fallback
          }
        }

        if (!cancelled) {
          if (isTauriDesktop()) {
            const desktopState = await getDesktopSessionState().catch(() => null);
            const verifiedToken = getAccessToken();
            if (desktopState && !desktopState.authenticated && verifiedToken) {
              await unlockDesktopSession(verifiedToken);
            }
          }
          if (serverPrefs && typeof serverPrefs === "object") {
            hydrateTerminal(serverPrefs);
            hydratePreferences(serverPrefs as Record<string, string | null | undefined>);
          }
          try {
            window.localStorage.setItem("ht_last_user_id_v1", profile.id);
          } catch {
            // ignore
          }
          setCurrentUser({
            id: profile.id,
            username: profile.username,
            name: profile.display_name || profile.username,
            email: profile.email || "",
            avatar: profile.avatar_url || "",
            role: profile.role || "ADMIN",
          });
          setSyncingColdBoot(false);
        }
      } catch {
        clearAccessToken();
        void import("@/services/tauriBridge")
          .then(({ clearDesktopSession }) => clearDesktopSession())
          .catch(() => {});
        if (!cancelled) {
          window.location.replace("/auth/v2/login");
        }
      }
    }
    void verifySession();
    return () => {
      cancelled = true;
    };
  }, [tokenReady, hydrateTerminal, hydratePreferences]);

  useEffect(() => {
    if (tokenReady && typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent("ht:auth-ready"));
    }
  }, [tokenReady]);

  if (!tokenReady || !currentUser) {
    return <BootShellSkeleton />;
  }

  return (
    <SidebarProvider
        defaultOpen={defaultOpen}
        open={sidebarOpen}
        onOpenChange={setSidebarOpen}
        className="h-dvh max-h-dvh overflow-hidden"
        style={
          {
            "--sidebar-width": "216px",
            "--sidebar-width-icon": "48px",
          } as CSSProperties
        }
      >
        <HotkeyEngine />
        <DesktopRuntimeBridge
          keepAwake={keepAwake}
          onToggleKeepAwake={(next) => void handleToggleAwake(next)}
          onOpenCalc={() => {
            setCalcSymbol(undefined);
            setCalcOpen(true);
          }}
          onOpenHelp={() => setHelpOpen(true)}
          onTickerGroupChange={(g) => setTickerGroup(g)}
        />
        <VpnPreFlightGate />
        <LockScreenOverlay user={currentUser} />
        <Mt5RiskCalcModal
          open={calcOpen}
          initialSymbol={calcSymbol}
          onClose={() => setCalcOpen(false)}
        />
        <HotkeysHelpModal
          open={helpOpen}
          onClose={() => setHelpOpen(false)}
          onRunCommand={(cmd) => {
            window.dispatchEvent(new CustomEvent("ht:run-command", { detail: { command: cmd } }));
          }}
        />
        {!focusMode ? (
          <AppSidebar
            variant="sidebar"
            collapsible={collapsible ?? "icon"}
            currentUser={currentUser}
          />
        ) : null}
        <SidebarInset
          className={cn(
            "[html[data-content-layout=centered]_&>*]:mx-auto",
            "[html[data-content-layout=centered]_&>*]:w-full",
            "[html[data-content-layout=centered]_&>*]:max-w-screen-2xl",
            "peer-data-[variant=inset]:border",
            "[--dashboard-header-height:44px]",
            "h-dvh max-h-dvh min-h-0 min-w-0 overflow-hidden bg-[var(--bg-workspace)]",
          )}
        >
          {!focusMode ? <TerminalTickerTape /> : null}
          <header
            data-tauri-drag-region
            data-ds-surface="true"
            onDoubleClick={(e) => {
              if (!isTauriDesktop()) return;
              if ((e.target as HTMLElement)?.closest("button, input, a")) return;
              const invoke = (
                window as unknown as {
                  __TAURI_INTERNALS__?: { invoke?: <T>(cmd: string, args?: Record<string, unknown>) => Promise<T> };
                }
              ).__TAURI_INTERNALS__?.invoke;
              if (invoke) {
                void invoke("plugin:window|toggle_maximize", { label: "main" }).catch(() => {});
              }
            }}
            className={cn(
              "flex h-[var(--topbar-height)] shrink-0 items-center border-b border-[var(--border-default)] bg-[var(--bg-surface)]",
              "[html[data-navbar-style=sticky]_&]:sticky [html[data-navbar-style=sticky]_&]:top-0 [html[data-navbar-style=sticky]_&]:z-50 [html[data-navbar-style=sticky]_&]:overflow-hidden",
            )}
          >
            <div className="flex w-full items-center justify-between gap-2 px-3">
              <div className="flex min-w-0 flex-1 items-center gap-2.5">
                {!focusMode ? (
                  <SidebarTrigger
                    className="relative z-10 -ml-1 shrink-0"
                    style={{ WebkitAppRegion: "no-drag" } as CSSProperties}
                  />
                ) : null}
                <Separator
                  orientation="vertical"
                  className="shrink-0 data-[orientation=vertical]:h-4 data-[orientation=vertical]:self-center"
                />
                <TerminalCommandBar
                  onOpenCalc={(sym) => {
                    setCalcSymbol(sym);
                    setCalcOpen(true);
                  }}
                  onOpenAlerts={() => {
                    setDockTab("alerts");
                    setDockOpen(true);
                  }}
                  onOpenHelp={() => setHelpOpen(true)}
                  onAlertCreated={() => setAlertsRefresh((n) => n + 1)}
                  onToggleAwake={(en) => void handleToggleAwake(en)}
                />
                <WorkspacesBar dockOpen={dockOpen} onSetDockOpen={setDockOpen} />
              </div>

              <div className="flex shrink-0 items-center gap-2">
                {syncingColdBoot ? (
                  <span className="font-mono text-[10px] text-[var(--text-secondary)]">Синхронизация…</span>
                ) : null}
                <DesktopUpdateBanner />
                {isTauriDesktop() && openWindowsCount >= 1 ? (
                  <div className="relative">
                    <button
                      type="button"
                      onClick={() => setLinkMenuOpen((v) => !v)}
                      title={`Синхронизирует выбранный актив между окнами одного цвета (${GROUP_LABELS[tickerGroup]})`}
                      className="ht-pressable inline-flex h-[var(--control-sm)] items-center gap-1.5 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2 text-[11px] text-[var(--text-secondary)] hover:border-[var(--border-active)] hover:text-[var(--text-primary)]"
                    >
                      <Link2 className="size-3.5" />
                      <span
                        className="size-2 rounded-full"
                        style={{ backgroundColor: GROUP_COLORS[tickerGroup] }}
                      />
                    </button>
                    {linkMenuOpen ? (
                      <div className="ht-menu-enter absolute right-0 top-8 z-[9999] w-56 rounded-[4px] border border-[var(--border-active)] bg-[var(--bg-surface)] p-1.5">
                        <div className="border-b border-[var(--border-subtle)] px-2 pb-1.5 text-[10.5px] leading-snug text-[var(--text-secondary)]">
                          Синхронизирует выбранный актив между окнами одного цвета
                        </div>
                        <div className="mt-1 flex flex-col gap-0.5">
                          {CYCLE_GROUPS.map((grp) => (
                            <button
                              key={grp}
                              type="button"
                              onClick={() => applyWindowLinkGroup(grp)}
                              className={`flex items-center justify-between rounded-[3px] px-2 py-1 text-left text-[11.5px] transition-colors ${
                                tickerGroup === grp
                                  ? "bg-[var(--bg-toolbar)] font-semibold text-[var(--text-primary)]"
                                  : "text-[var(--text-secondary)] hover:bg-[var(--bg-toolbar)] hover:text-[var(--text-primary)]"
                              }`}
                            >
                              <span className="inline-flex items-center gap-2">
                                <span
                                  className="size-2.5 rounded-full"
                                  style={{ backgroundColor: GROUP_COLORS[grp] }}
                                />
                                <span>{GROUP_LABELS[grp]}</span>
                              </span>
                              {tickerGroup === grp ? (
                                <span className="font-mono text-[10px] text-[var(--color-primary)]">✓</span>
                              ) : null}
                            </button>
                          ))}
                        </div>
                      </div>
                    ) : null}
                  </div>
                ) : null}
                {focusMode ? (
                  <button
                    type="button"
                    onClick={() => setFocusMode(false)}
                    className="h-8 rounded-[4px] border border-[var(--color-primary)] bg-[var(--bg-toolbar)] px-2 text-[11px] font-medium text-[var(--color-primary)]"
                  >
                    Выйти из фокуса (Esc)
                  </button>
                ) : null}
                <Button
                  type="button"
                  variant={keepAwake ? "secondary" : "ghost"}
                  size="sm"
                  onClick={() => void handleToggleAwake(!keepAwake)}
                  title="Не гасить экран (Cmd/Ctrl+Shift+A)"
                  className={`h-[var(--control-sm)] gap-1 rounded-[var(--radius-control)] px-2 text-[12px] font-medium ${
                    keepAwake ? "border border-[var(--color-warning)]/40 bg-[var(--bg-toolbar)] text-[var(--color-warning)]" : ""
                  }`}
                >
                  <Sun className="size-3.5" />
                </Button>
                <TopbarAiEntrypoint routePathname={routeLoc.pathname} />
                <Button
                  type="button"
                  variant={dockOpen ? "secondary" : "ghost"}
                  size="sm"
                  className="h-[var(--control-sm)] rounded-[var(--radius-control)] px-2 text-[12px]"
                  onClick={() => setDockOpen(!dockOpen)}
                  title="Правый док (Watchlist и Алерты)"
                >
                  <PanelRight className="size-3.5" />
                </Button>
                <TerminalHeaderControls />
                <HeaderUtcClock />
                <AccountSwitcher user={currentUser} />
              </div>
            </div>
          </header>
          <div className="flex min-h-0 min-w-0 flex-1 overflow-hidden">
            <div className="pro-scroll flex min-h-0 min-w-0 flex-1 flex-col overflow-x-hidden overflow-y-auto p-[var(--page-padding)] has-data-[content-padding=false]:overflow-hidden has-data-[content-padding=false]:p-0 has-data-[layout-kind]:overflow-hidden">
              <Suspense fallback={<RouteSkeleton pathname={routeLoc.pathname} />}>
                <div key={routeLoc.pathname} className="ht-page-enter flex min-h-0 flex-1 flex-col">
                  <Outlet />
                </div>
              </Suspense>
            </div>
            {!focusMode ? (
              <WatchlistAlertsDock
                open={dockOpen}
                activeTab={dockTab}
                onTabChange={setDockTab}
                onClose={() => setDockOpen(false)}
                refreshSignal={alertsRefresh}
              />
            ) : null}
            <AiInspectorDrawer />
          </div>
          <ResearchNotesModal />
        </SidebarInset>
      </SidebarProvider>
  );
}

function TopbarAiEntrypoint({ routePathname }: { routePathname: string }) {
  const aiContextActions = useTerminalStore((s) => s.aiContextActions);
  const [menuOpen, setMenuOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!menuOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMenuOpen(false);
    };
    const onOutside = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setMenuOpen(false);
      }
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("mousedown", onOutside);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("mousedown", onOutside);
    };
  }, [menuOpen]);

  const openGlobalSummary = () => {
    setMenuOpen(false);
    const activeCtx = getActiveAiPageContext();
    const fullRoute =
      typeof window !== "undefined" ? `${window.location.pathname}${window.location.search}` : routePathname;
    useTerminalStore.getState().openAiDrawer(
      {
        pageRoute: fullRoute,
        symbol: activeCtx?.symbol,
        entityLabel: activeCtx?.entityLabel,
        autoRun: true,
      },
      "chat",
    );
  };

  if (aiContextActions.length === 0) {
    return (
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className="h-[var(--control-sm)] gap-1.5 rounded-[var(--radius-control)] px-2.5 text-[12px] font-medium"
        onClick={openGlobalSummary}
        title="AI Сводка текущей страницы"
      >
        <Bot className="size-3.5 text-[var(--text-secondary)]" />
        <span className="hidden md:inline">AI Сводка</span>
      </Button>
    );
  }

  return (
    <div ref={wrapRef} className="relative">
      <Button
        type="button"
        variant={menuOpen ? "secondary" : "ghost"}
        size="sm"
        aria-haspopup="menu"
        aria-expanded={menuOpen}
        className="h-[var(--control-sm)] gap-1.5 rounded-[var(--radius-control)] px-2.5 text-[12px] font-medium"
        onClick={() => setMenuOpen((v) => !v)}
        title="AI-инструменты текущей страницы"
      >
        <Bot className="size-3.5 text-[var(--text-secondary)]" />
        <span className="hidden md:inline">AI Сводка</span>
        <ChevronDown className="size-3 text-[var(--text-secondary)]" />
      </Button>
      {menuOpen ? (
        <div
          role="menu"
          style={{ boxShadow: "var(--shadow-overlay)" }}
          className="ht-menu-enter absolute right-0 top-[calc(var(--control-sm)+4px)] z-[var(--z-menu)] w-56 rounded-[var(--radius-menu)] border border-[var(--border-active)] bg-[var(--bg-surface)] p-1"
        >
          <button
            type="button"
            role="menuitem"
            onClick={openGlobalSummary}
            className="flex w-full flex-col items-start rounded-[3px] px-2.5 py-1.5 text-left transition-colors duration-[var(--motion-micro)] hover:bg-[var(--bg-hover)]"
          >
            <span className="text-[12px] font-medium text-[var(--text-primary)]">AI Сводка</span>
            <span className="text-[11px] text-[var(--text-secondary)]">Контекстный анализ и чат по странице</span>
          </button>
          <div className="my-1 h-px bg-[var(--border-subtle)]" />
          {aiContextActions.map((act) => (
            <button
              key={act.id}
              type="button"
              role="menuitem"
              disabled={act.disabled}
              onClick={() => {
                setMenuOpen(false);
                act.onSelect();
              }}
              className="flex w-full flex-col items-start rounded-[3px] px-2.5 py-1.5 text-left transition-colors duration-[var(--motion-micro)] hover:bg-[var(--bg-hover)] disabled:cursor-not-allowed disabled:opacity-50"
            >
              <span className="text-[12px] font-medium text-[var(--text-primary)]">{act.label}</span>
              {act.description ? (
                <span className="text-[11px] text-[var(--text-secondary)]">{act.description}</span>
              ) : null}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}
