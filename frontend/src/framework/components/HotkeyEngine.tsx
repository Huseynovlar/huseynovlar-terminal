import { useEffect, useState } from "react";

import { useLocation, useNavigate } from "@tanstack/react-router";
import { ArrowRight, History } from "lucide-react";

import { TerminalModal } from "@/components/core";
import { notify } from "@/components/ui/toast";
import { apiRequest } from "@/framework/api-client";
import {
  formatHotkeyLabel,
  getEffectiveCombo,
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
    let awaitingGo = false;
    let goTimer: number | undefined;

    const onKeyDown = (e: KeyboardEvent) => {
      // NEVER intercept macOS system shortcuts (⌘Q, ⌘W, ⌘H, ⌘M, ⌘Space)
      if (isMacSystemEvent(e)) return;

      const target = e.target as HTMLElement | null;
      const inInput = Boolean(
        target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable),
      );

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

      // Ctrl+Tab -> Recent Switcher (instant toggle or list)
      if (e.ctrlKey && e.key === "Tab" && !e.metaKey && !e.altKey) {
        e.preventDefault();
        if (recentScreens.length >= 2) {
          if (e.shiftKey) {
            setSwitcherIdx(1);
            setSwitcherOpen(true);
          } else {
            setSwitcherIdx(1);
            setSwitcherOpen(true);
          }
        }
        return;
      }

      // Intercept browser habits: Mod+S (Save), Mod+P (PDF exportFile), Mod+F (Local search focus)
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
        if (path.startsWith("/diversification")) {
          window.dispatchEvent(new CustomEvent("ht:export-pdf"));
          return;
        }
        if (path.startsWith("/briefs")) {
          window.dispatchEvent(new CustomEvent("ht:export-pdf"));
          return;
        }
        // Generic PDF / report snapshot export via exportFile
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

      // Context page actions: Mod+N, Mod+E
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

      // Mod+, -> Settings (macOS standard)
      if (matchesHotkey(e, getEffectiveCombo("nav.settings", customHotkeys))) {
        e.preventDefault();
        void navigate({ to: "/settings" as never });
        return;
      }

      // History Back / Forward: Mod+[ / Mod+] (macOS) or Alt+Left / Alt+Right (Win)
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

      // Sidebar toggle: Mod+\ or Mod+B
      const modKey = isMacOS() ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
      if (modKey && !e.altKey && !e.shiftKey && (e.key === "\\" || e.key.toLowerCase() === "b")) {
        e.preventDefault();
        const trigger = document.querySelector<HTMLButtonElement>('[data-sidebar="trigger"]');
        trigger?.click();
        return;
      }

      // Header Bookmarks: Mod+1..9
      if (modKey && !e.altKey && !e.shiftKey && /^[1-9]$/.test(e.key)) {
        e.preventDefault();
        window.dispatchEvent(new CustomEvent("ht:switch-bookmark", { detail: { index: Number(e.key) - 1 } }));
        return;
      }

      // Lock Screen: Mod+Shift+L
      if (matchesHotkey(e, getEffectiveCombo("screen.lock", customHotkeys))) {
        e.preventDefault();
        setScreenLocked(true);
        return;
      }

      // Actions & Interface (Alt/Option shortcuts, safe on macOS & Win)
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

      // Single-key shortcuts NEVER fire inside input/textarea
      if (inInput || e.ctrlKey || e.metaKey || e.altKey) return;

      const lower = e.key.toLowerCase();

      // Chart TF 1..7 and R / Z / V
      if (/^[1-7]$/.test(e.key)) {
        const tfMap: Record<string, string> = {
          "1": "M1",
          "2": "M5",
          "3": "M15",
          "4": "H1",
          "5": "H4",
          "6": "D1",
          "7": "W1",
        };
        window.dispatchEvent(new CustomEvent("ht:chart-tf", { detail: { tf: tfMap[e.key] } }));
        return;
      }
      if (lower === "r") {
        window.dispatchEvent(new CustomEvent("ht:chart-reset"));
        return;
      }
      if (lower === "z") {
        window.dispatchEvent(new CustomEvent("ht:chart-toggle-zones"));
        return;
      }
      if (lower === "v" && !awaitingGo) {
        window.dispatchEvent(new CustomEvent("ht:chart-toggle-vwap"));
        return;
      }

      // G-chords navigation: G -> D / P / M / N / S / B / V
      if (lower === "g" && !awaitingGo) {
        awaitingGo = true;
        window.clearTimeout(goTimer);
        goTimer = window.setTimeout(() => {
          awaitingGo = false;
        }, 900);
        return;
      }

      if (awaitingGo) {
        awaitingGo = false;
        window.clearTimeout(goTimer);
        const routeMap: Record<string, string> = {
          d: "/dashboard",
          p: "/portfolio",
          m: "/multichart",
          n: "/news",
          s: "/stat-arb",
          b: "/bmap",
          v: "/diversification",
          i: "/dividends",
          u: "/valuation",
          c: "/commodities",
          k: "/calculators",
          t: "/console",
        };
        const dest = routeMap[lower];
        if (dest) {
          e.preventDefault();
          void navigate({ to: dest as never });
        }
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
      <div className="divide-y divide-[var(--border-subtle)] rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)]">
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
                ? "bg-[var(--accent-blue)] text-white"
                : "text-[var(--text-primary)] hover:bg-[var(--bg-elevated)]"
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
