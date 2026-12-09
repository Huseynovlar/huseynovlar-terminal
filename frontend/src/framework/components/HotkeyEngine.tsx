import { useEffect, useState } from "react";

import { useLocation, useNavigate } from "@tanstack/react-router";
import { ArrowRight, History } from "lucide-react";

import { TerminalModal } from "@/components/core";
import { notify } from "@/components/ui/toast";
import { apiRequest } from "@/framework/api-client";
import {
  formatHotkeyLabel,
  getEffectiveCombo,
  isEditableTarget,
  isMacOS,
  isMacSystemEvent,
  matchesHotkey,
} from "@/framework/hotkeys";
import { soundEngine } from "@/framework/sound-engine";
import { useTerminalStore } from "@/framework/terminal-store";
import { exportFile } from "@/lib/export-file";
import { usePreferencesStore } from "@/stores/preferences/preferences-provider";

interface RecentScreen {
  path: string;
  label: string;
  visitedAt: number;
}

const ROUTE_LABELS: Record<string, string> = {
  "/dashboard": "Dashboard",
  "/portfolio": "Мой портфель",
  "/accounts": "Счета и Брокеры",
  "/robots": "Торговые роботы",
  "/journal": "Журнал сделок",
  "/treasury": "Ончейн-казна",
  "/analytics": "Аналитика и риски",
  "/alerts": "Центр алертов",
  "/markets": "Справочник рынков",
  "/multichart": "Мультиграфик",
  "/heatmap": "Тепловая карта (Treemap)",
  "/stat-arb": "Стат. арбитраж",
  "/onchain": "Деривативы и Ончейн",
  "/macro": "Макро и Облигации",
  "/ownership": "Владение и Фонды",
  "/bmap": "Глобальная карта (BMAP)",
  "/calendars": "Календари",
  "/news": "Лента новостей",
  "/infrastructure": "Инфраструктура MT5",
  "/settings": "Настройки",
  "/diversification": "Диверсификация и ETF",
  "/briefs": "Отчёты дня (EOD Briefs)",
  "/seasonality": "Сезонность и COMP",
  "/dividends": "Дивиденды и Пассивный доход",
  "/valuation": "Оценка акций и Отчёты SEC",
  "/commodities": "Сырьё и Физические рынки",
  "/calculators": "Центр калькуляторов",
  "/console": "Командная консоль",
};

function labelForPath(pathname: string): string {
  if (ROUTE_LABELS[pathname]) return ROUTE_LABELS[pathname];
  if (pathname.startsWith("/markets/")) return `График ${pathname.replace("/markets/", "")}`;
  if (pathname.startsWith("/portfolio/")) return `Портфель ${pathname.replace("/portfolio/", "")}`;
  return pathname;
}

/**
 * Global macOS-safe Desktop Hotkey Engine + Recent Switcher (Ctrl+Tab) for Huseynovlar Terminal (Chunk 7 Part 2).
 */
export function HotkeyEngine() {
  const navigate = useNavigate();
  const location = useLocation();
  const togglePrivacyMode = useTerminalStore((s) => s.togglePrivacyMode);
  const toggleSound = useTerminalStore((s) => s.toggleSound);
  const setScreenLocked = useTerminalStore((s) => s.setScreenLocked);
  const dockOpen = useTerminalStore((s) => s.dockOpen);
  const setDockOpen = useTerminalStore((s) => s.setDockOpen);
  const focusMode = useTerminalStore((s) => s.focusMode);
  const setFocusMode = useTerminalStore((s) => s.setFocusMode);
  const customHotkeys = useTerminalStore((s) => s.customHotkeys);
  const setPreference = usePreferencesStore((s) => s.setPreference);
  const resolvedThemeMode = usePreferencesStore((s) => s.resolvedThemeMode);

  const [recentScreens, setRecentScreens] = useState<RecentScreen[]>([]);
  const [switcherOpen, setSwitcherOpen] = useState(false);
  const [switcherIdx, setSwitcherIdx] = useState(1);

  // Track last 10 visited screens for Recent Switcher (Ctrl+Tab)
  useEffect(() => {
    const path = location.pathname;
    if (!path || path.startsWith("/auth")) return;
    setRecentScreens((prev) => {
      const next: RecentScreen = { path, label: labelForPath(path), visitedAt: Date.now() };
      const filtered = prev.filter((item) => item.path !== path);
      return [next, ...filtered].slice(0, 10);
    });
  }, [location.pathname]);

  useEffect(() => {
    let goTimer: number | undefined;

    const onKeyDown = (e: KeyboardEvent) => {
      // NEVER intercept system shortcuts (⌘Q/W/H/M/P/C/V/X/A/Z/R/T/Space)
      if (isMacSystemEvent(e)) return;
      // NEVER trigger history.back() on Backspace/Delete
      if (e.key === "Backspace" || e.key === "Delete") return;

      const inInput = isEditableTarget(e);

      // Recent Switcher navigation when open
      if (switcherOpen) {
        if (e.key === "Escape") {
          e.preventDefault();
          setSwitcherOpen(false);
          return;
        }
        if (e.key === "Tab" && e.ctrlKey) {
          e.preventDefault();
          setSwitcherIdx((i) => (recentScreens.length ? (i + 1) % recentScreens.length : 0));
          return;
        }
        if (e.key === "ArrowDown") {
          e.preventDefault();
          setSwitcherIdx((i) => (recentScreens.length ? (i + 1) % recentScreens.length : 0));
          return;
        }
        if (e.key === "ArrowUp") {
          e.preventDefault();
          setSwitcherIdx((i) => (recentScreens.length ? (i - 1 + recentScreens.length) % recentScreens.length : 0));
          return;
        }
        if (e.key === "Enter") {
          e.preventDefault();
          const chosen = recentScreens[switcherIdx];
          setSwitcherOpen(false);
          if (chosen) void navigate({ to: chosen.path as never });
          return;
        }
      }

      // Hard input protection: inside any editable field, block all bare keys, Shift+<letter>, and Alt+<key>
      if (inInput) {
        const modOnly = isMacOS() ? e.metaKey : e.ctrlKey;
        if (!modOnly) return;
      }

      // Ctrl+Tab -> Recent Switcher
      if (e.ctrlKey && e.key === "Tab" && !e.metaKey && !e.altKey) {
        e.preventDefault();
        if (recentScreens.length >= 2) {
          setSwitcherIdx(1);
          setSwitcherOpen(true);
        }
        return;
      }

      if (matchesHotkey(e, getEffectiveCombo("form.save", customHotkeys))) {
        e.preventDefault();
        soundEngine.play("levelClick");
        window.dispatchEvent(new CustomEvent("ht:save-current"));
        notify.info("Сохранено", "Текущие настройки / форма сохранены");
        return;
      }

      if (matchesHotkey(e, getEffectiveCombo("page.export_pdf", customHotkeys))) {
        e.preventDefault();
        soundEngine.play("levelClick");
        const path = location.pathname;
        if (path.startsWith("/diversification") || path.startsWith("/briefs")) {
          window.dispatchEvent(new CustomEvent("ht:export-pdf"));
          return;
        }
        void (async () => {
          try {
            const resp = await apiRequest<Blob>("/pro-analytics/diversification/pdf?funds=SPY,QQQ,GLD", {
              responseType: "blob",
            } as never);
            if (resp instanceof Blob) {
              await exportFile(resp, `huseynovlar-${path.replace(/\W+/g, "-") || "report"}.pdf`, "application/pdf");
              notify.success("PDF экспортирован", "Отчёт сохранён через exportFile");
            }
          } catch {
            const text = `Huseynovlar Terminal Report\nPage: ${path}\nGenerated: ${new Date().toISOString()}\n`;
            await exportFile(text, `huseynovlar-${path.replace(/\W+/g, "-") || "report"}.txt`, "text/plain");
            notify.success("Отчёт экспортирован", path);
          }
        })();
        return;
      }

      if (matchesHotkey(e, getEffectiveCombo("page.find", customHotkeys))) {
        e.preventDefault();
        const searchEl = document.querySelector<HTMLInputElement>(
          'input[type="search"], input[data-local-search="true"], input[placeholder*="Поиск"], input[placeholder*="Фильтр"]',
        );
        if (searchEl) {
          searchEl.focus();
          searchEl.select();
        }
        return;
      }

      if (matchesHotkey(e, getEffectiveCombo("page.new", customHotkeys))) {
        e.preventDefault();
        window.dispatchEvent(new CustomEvent("ht:page-new", { detail: { path: location.pathname } }));
        return;
      }
      if (matchesHotkey(e, getEffectiveCombo("page.edit", customHotkeys))) {
        e.preventDefault();
        window.dispatchEvent(new CustomEvent("ht:page-edit", { detail: { path: location.pathname } }));
        return;
      }

      if (matchesHotkey(e, getEffectiveCombo("nav.settings", customHotkeys))) {
        e.preventDefault();
        void navigate({ to: "/settings" as never });
        return;
      }

      if (matchesHotkey(e, getEffectiveCombo("nav.back", customHotkeys))) {
        e.preventDefault();
        window.history.back();
        return;
      }
      if (matchesHotkey(e, getEffectiveCombo("nav.forward", customHotkeys))) {
        e.preventDefault();
        window.history.forward();
        return;
      }

      const modKey = isMacOS() ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
      if (
        matchesHotkey(e, getEffectiveCombo("ui.toggle_sidebar", customHotkeys)) ||
        (modKey && !e.altKey && !e.shiftKey && (e.key === "\\" || e.key.toLowerCase() === "b"))
      ) {
        if (getEffectiveCombo("ui.toggle_sidebar", customHotkeys)) {
          e.preventDefault();
          const trigger = document.querySelector<HTMLButtonElement>('[data-sidebar="trigger"]');
          trigger?.click();
          return;
        }
      }

      if (modKey && !e.altKey && !e.shiftKey && /^[1-9]$/.test(e.key)) {
        e.preventDefault();
        window.dispatchEvent(new CustomEvent("ht:switch-bookmark", { detail: { index: Number(e.key) - 1 } }));
        return;
      }

      if (
        matchesHotkey(e, getEffectiveCombo("screen.lock", customHotkeys)) ||
        (modKey && e.shiftKey && !e.altKey && e.key.toLowerCase() === "l")
      ) {
        e.preventDefault();
        setScreenLocked(true);
        void apiRequest("/auth/lock-screen/event", {
          method: "POST",
          body: JSON.stringify({ event: "locked", method: "Hotkey" }),
        }).catch(() => undefined);
        return;
      }

      if (matchesHotkey(e, getEffectiveCombo("bookmark.toggle", customHotkeys))) {
        e.preventDefault();
        const pathMatch = location.pathname.match(/\/(?:portfolio|markets)\/([A-Za-z0-9._-]+)$/);
        const sym = pathMatch?.[1]?.toUpperCase();
        if (sym) {
          useTerminalStore.getState().togglePinnedAsset(sym);
          window.dispatchEvent(new CustomEvent("ht:bookmark-toggled", { detail: { symbol: sym } }));
        } else {
          window.dispatchEvent(new CustomEvent("ht:toggle-bookmark"));
        }
        return;
      }

      if (matchesHotkey(e, getEffectiveCombo("ai.open", customHotkeys))) {
        e.preventDefault();
        const pathMatch = location.pathname.match(/\/(?:portfolio|markets)\/([A-Za-z0-9._-]+)$/);
        useTerminalStore.getState().openAiDrawer(
          {
            pageRoute: location.pathname,
            symbol: pathMatch?.[1]?.toUpperCase(),
            autoRun: true,
          },
          "chat",
        );
        return;
      }

      if (matchesHotkey(e, getEffectiveCombo("env.toggle", customHotkeys))) {
        e.preventDefault();
        const curEnv = useTerminalStore.getState().envMode;
        useTerminalStore.getState().setEnvMode(curEnv === "live" ? "demo" : "live");
        return;
      }

      if (matchesHotkey(e, getEffectiveCombo("window.new", customHotkeys))) {
        e.preventDefault();
        const invoke = (
          window as unknown as {
            __TAURI_INTERNALS__?: { invoke?: <T>(c: string, a?: Record<string, unknown>) => Promise<T> };
          }
        ).__TAURI_INTERNALS__?.invoke;
        if (invoke) {
          void invoke("open_detached_window", {
            route: location.pathname + window.location.search,
            title: "Huseynovlar Terminal",
          }).catch(() => {
            window.open(window.location.href, "_blank", "noopener");
          });
        } else {
          window.open(window.location.href, "_blank", "noopener");
        }
        return;
      }

      if (matchesHotkey(e, getEffectiveCombo("action.new_alert", customHotkeys))) {
        e.preventDefault();
        window.dispatchEvent(new CustomEvent("ht:open-alert"));
        return;
      }
      if (matchesHotkey(e, getEffectiveCombo("action.calc", customHotkeys))) {
        e.preventDefault();
        window.dispatchEvent(new CustomEvent("ht:open-calc"));
        return;
      }
      if (matchesHotkey(e, getEffectiveCombo("action.snapshot", customHotkeys))) {
        e.preventDefault();
        window.dispatchEvent(new CustomEvent("ht:chart-snapshot"));
        return;
      }
      if (matchesHotkey(e, getEffectiveCombo("sound.toggle", customHotkeys))) {
        e.preventDefault();
        toggleSound();
        return;
      }
      if (matchesHotkey(e, getEffectiveCombo("privacy.toggle", customHotkeys))) {
        e.preventDefault();
        togglePrivacyMode();
        return;
      }
      if (matchesHotkey(e, getEffectiveCombo("theme.toggle", customHotkeys))) {
        e.preventDefault();
        setPreference("theme_mode", resolvedThemeMode === "dark" ? "light" : "dark");
        return;
      }
      if (matchesHotkey(e, getEffectiveCombo("dock.toggle", customHotkeys))) {
        e.preventDefault();
        setDockOpen(!dockOpen);
        return;
      }
      if (matchesHotkey(e, getEffectiveCombo("ui.focus_mode", customHotkeys))) {
        e.preventDefault();
        setFocusMode(!focusMode);
        return;
      }
      if (matchesHotkey(e, getEffectiveCombo("tauri.keep_awake", customHotkeys))) {
        e.preventDefault();
        window.dispatchEvent(new CustomEvent("ht:toggle-awake"));
        return;
      }
      if (matchesHotkey(e, getEffectiveCombo("chart.reset", customHotkeys))) {
        e.preventDefault();
        window.dispatchEvent(new CustomEvent("ht:chart-reset"));
        return;
      }
      if (matchesHotkey(e, getEffectiveCombo("chart.zones", customHotkeys))) {
        e.preventDefault();
        window.dispatchEvent(new CustomEvent("ht:chart-toggle-zones"));
        return;
      }
      if (matchesHotkey(e, getEffectiveCombo("chart.vwap", customHotkeys))) {
        e.preventDefault();
        window.dispatchEvent(new CustomEvent("ht:chart-toggle-vwap"));
        return;
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.clearTimeout(goTimer);
    };
  }, [
    customHotkeys,
    dockOpen,
    focusMode,
    location.pathname,
    navigate,
    recentScreens,
    resolvedThemeMode,
    setDockOpen,
    setFocusMode,
    setPreference,
    setScreenLocked,
    switcherIdx,
    switcherOpen,
    togglePrivacyMode,
    toggleSound,
  ]);

  return (
    <TerminalModal
      open={switcherOpen}
      onClose={() => setSwitcherOpen(false)}
      size="sm"
      title="Последние экраны (Recent Switcher)"
      icon={<History className="size-4" />}
      badge={formatHotkeyLabel("Ctrl+Tab")}
    >
      <div className="divide-y divide-[var(--border-subtle)] rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)]">
        {recentScreens.map((sc, idx) => (
          <button
            key={sc.path}
            type="button"
            onClick={() => {
              setSwitcherOpen(false);
              void navigate({ to: sc.path as never });
            }}
            className={`flex w-full items-center justify-between px-3 py-2 text-left text-[12px] transition-colors ${
              idx === switcherIdx
                ? "bg-[var(--color-primary)] text-white"
                : "text-[var(--text-primary)] hover:bg-[var(--bg-toolbar)]"
            }`}
          >
            <span className="truncate font-medium">{sc.label}</span>
            <span className="flex items-center gap-1.5 font-mono text-[10px] opacity-80">
              <span>{sc.path}</span>
              <ArrowRight className="size-3" />
            </span>
          </button>
        ))}
      </div>
    </TerminalModal>
  );
}
