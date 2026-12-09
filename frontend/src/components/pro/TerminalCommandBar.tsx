import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { useNavigate } from "@tanstack/react-router";
import { CornerDownLeft, Terminal } from "lucide-react";

import { TerminalSkeleton } from "@/components/core";
import { notify } from "@/components/ui/toast";
import { apiRequest, apiRequestPaged } from "@/framework/api-client";
import { canonicalMarketSymbol } from "@/framework/open-market-ws";
import { soundEngine } from "@/framework/sound-engine";
import { useTerminalStore } from "@/framework/terminal-store";
import { useMarketListStream } from "@/framework/use-market-list-stream";
import { useAnimatedPresence } from "@/lib/motion";
import {
  COMMAND_HINTS,
  loadCommandHistory,
  parseTerminalCommand,
  pushCommandHistory,
} from "@/services/commandParser";
import { usePreferencesStore } from "@/stores/preferences/preferences-provider";

const AUTOCOMPLETE_TICKERS = [
  { symbol: "XAUUSD", name: "Золото / USD" },
  { symbol: "XAGUSD", name: "Серебро / USD" },
  { symbol: "USTEC", name: "Nasdaq 100" },
  { symbol: "US500", name: "S&P 500" },
  { symbol: "US30", name: "Dow Jones 30" },
  { symbol: "BTCUSD", name: "Bitcoin / USD" },
  { symbol: "ETHUSD", name: "Ethereum / USD" },
  { symbol: "SOLUSD", name: "Solana / USD" },
  { symbol: "BNBUSD", name: "BNB / USD" },
  { symbol: "EURUSD", name: "Евро / USD" },
  { symbol: "GBPUSD", name: "Фунт / USD" },
  { symbol: "USDJPY", name: "USD / JPY" },
  { symbol: "USOIL", name: "Нефть WTI" },
  { symbol: "DXY", name: "Индекс доллара США" },
];

interface EntitySuggestion {
  kind: "ticker" | "command" | "history" | "account" | "robot" | "news";
  code: string;
  label: string;
  badge: string;
  price?: number | null;
  changePct?: number | null;
  online?: boolean;
  path?: string;
}

interface TerminalCommandBarProps {
  onOpenCalc: (symbol?: string) => void;
  onOpenAlerts: () => void;
  onOpenHelp: () => void;
  onAlertCreated: () => void;
  onToggleAwake: (enabled: boolean) => void;
}

function fmtLivePrice(v?: number | null): string {
  if (!v || !Number.isFinite(v)) return "—";
  if (v >= 1000) return `$${v.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  if (v >= 10) return `$${v.toFixed(2)}`;
  return `$${v.toFixed(4)}`;
}

export function TerminalCommandBar({
  onOpenCalc,
  onOpenAlerts: _onOpenAlerts,
  onOpenHelp,
  onAlertCreated,
  onToggleAwake,
}: TerminalCommandBarProps) {
  const navigate = useNavigate();
  const setSoundEnabled = useTerminalStore((s) => s.setSoundEnabled);
  const toggleSound = useTerminalStore((s) => s.toggleSound);
  const togglePrivacyMode = useTerminalStore((s) => s.togglePrivacyMode);
  const setScreenLocked = useTerminalStore((s) => s.setScreenLocked);
  const resolvedThemeMode = usePreferencesStore((s) => s.resolvedThemeMode);
  const setPreference = usePreferencesStore((s) => s.setPreference);

  const inputRef = useRef<HTMLInputElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);

  const [value, setValue] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [searching, setSearching] = useState(false);
  const [remoteEntities, setRemoteEntities] = useState<EntitySuggestion[]>([]);
  const [focused, setFocused] = useState(false);
  const [history, setHistory] = useState<string[]>(() => loadCommandHistory());
  const [activeIdx, setActiveIdx] = useState(0);
  const [dropdownRect, setDropdownRect] = useState<{ top: number; left: number; width: number } | null>(null);

  const streamSymbols = useMemo(() => (focused ? AUTOCOMPLETE_TICKERS.map((t) => t.symbol) : []), [focused]);
  const liveQuotes = useMarketListStream(streamSymbols);

  // 150ms debounce for universal entity search
  useEffect(() => {
    const q = value.trim();
    if (!q || q.length < 2) {
      setDebouncedQuery("");
      setRemoteEntities([]);
      setSearching(false);
      return;
    }
    setSearching(true);
    const timer = window.setTimeout(() => {
      setDebouncedQuery(q);
    }, 150);
    return () => window.clearTimeout(timer);
  }, [value]);

  // Fetch matching accounts / robots / news when debouncedQuery changes
  useEffect(() => {
    if (!focused || !debouncedQuery || debouncedQuery.length < 2) {
      setSearching(false);
      return;
    }
    let cancelled = false;
    const ql = debouncedQuery.toLowerCase();

    Promise.allSettled([
      apiRequestPaged<{ id: string; name: string; mt5_login?: string; broker?: string }>("/accounts", 1, 20),
      apiRequestPaged<{ id: string; name: string; magic_number?: number }>("/robots", 1, 20),
      apiRequestPaged<{ id: string; title: string }>(`/news?q=${encodeURIComponent(debouncedQuery)}`, 1, 15),
    ])
      .then(([accRes, robRes, newsRes]) => {
        if (cancelled) return;
        const found: EntitySuggestion[] = [];

        if (accRes.status === "fulfilled") {
          for (const a of accRes.value.items ?? []) {
            const hay = `${a.name} ${a.mt5_login ?? ""} ${a.broker ?? ""}`.toLowerCase();
            if (hay.includes(ql)) {
              found.push({
                kind: "account",
                code: a.mt5_login ? `#${a.mt5_login}` : a.name,
                label: a.name,
                badge: "Счёт",
                path: "/accounts",
              });
            }
          }
        }
        if (robRes.status === "fulfilled") {
          for (const r of robRes.value.items ?? []) {
            const hay = `${r.name} ${r.magic_number ?? ""}`.toLowerCase();
            if (hay.includes(ql)) {
              found.push({
                kind: "robot",
                code: r.magic_number ? `#${r.magic_number}` : r.name,
                label: r.name,
                badge: "Робот",
                path: "/robots",
              });
            }
          }
        }
        if (newsRes.status === "fulfilled") {
          for (const n of (newsRes.value.items ?? []).slice(0, 3)) {
            found.push({
              kind: "news",
              code: n.title.slice(0, 44),
              label: n.title,
              badge: "Новость",
              path: "/news",
            });
          }
        }

        setRemoteEntities(found.slice(0, 6));
      })
      .finally(() => {
        if (!cancelled) setSearching(false);
      });

    return () => {
      cancelled = true;
    };
  }, [focused, debouncedQuery]);

  // Portal positioning
  useEffect(() => {
    if (!focused) {
      setDropdownRect(null);
      return;
    }
    const updateRect = () => {
      const el = containerRef.current;
      if (!el) return;
      const r = el.getBoundingClientRect();
      setDropdownRect({
        top: r.bottom + 4,
        left: Math.max(8, Math.min(r.left, window.innerWidth - 460)),
        width: Math.max(r.width, 440),
      });
    };
    updateRect();
    window.addEventListener("resize", updateRect);
    window.addEventListener("scroll", updateRect, true);
    return () => {
      window.removeEventListener("resize", updateRect);
      window.removeEventListener("scroll", updateRect, true);
    };
  }, [focused]);

  // Global "/" and "Cmd/Ctrl + K" focus shortcut
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const inInput =
        target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable);

      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        inputRef.current?.focus();
        inputRef.current?.select();
        return;
      }
      if (e.key === "/" && !e.metaKey && !e.ctrlKey && !e.altKey && !inInput) {
        e.preventDefault();
        inputRef.current?.focus();
        inputRef.current?.select();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const suggestions = useMemo<EntitySuggestion[]>(() => {
    const q = value.trim().toLowerCase();
    if (!q) {
      const histItems: EntitySuggestion[] = history.slice(0, 4).map((cmd) => ({
        kind: "history",
        code: cmd,
        label: "Недавняя команда",
        badge: "История",
      }));
      const quickCmds: EntitySuggestion[] = COMMAND_HINTS.slice(0, 6).map((h) => ({
        kind: "command",
        code: h.code,
        label: h.description,
        badge: h.category,
      }));
      return [...histItems, ...quickCmds];
    }

    const tickerMatches: EntitySuggestion[] = AUTOCOMPLETE_TICKERS.filter(
      (t) => t.symbol.toLowerCase().includes(q) || t.name.toLowerCase().includes(q),
    )
      .slice(0, 5)
      .map((t) => {
        const quote = liveQuotes[canonicalMarketSymbol(t.symbol)];
        return {
          kind: "ticker",
          code: t.symbol,
          label: t.name,
          badge: "Актив",
          price: quote?.price ?? null,
          changePct: quote?.changePct ?? null,
          online: Boolean(quote?.price && quote.price > 0),
        };
      });

    const cmdMatches: EntitySuggestion[] = COMMAND_HINTS.filter(
      (h) =>
        h.code.toLowerCase().includes(q) ||
        h.syntax.toLowerCase().includes(q) ||
        h.description.toLowerCase().includes(q),
    )
      .slice(0, 6)
      .map((h) => ({
        kind: "command",
        code: h.code,
        label: h.description,
        badge: h.category,
      }));

    return [...tickerMatches, ...cmdMatches, ...remoteEntities].slice(0, 12);
  }, [value, history, liveQuotes, remoteEntities]);

  useEffect(() => {
    setActiveIdx(0);
  }, [suggestions.length, value]);

  const executeCommand = useCallback(
    async (raw: string, openInNewTab = false) => {
      const trimmed = raw.trim();
      if (!trimmed) return;

      const upper = trimmed.toUpperCase();
      if (upper === "AI" || upper === "AI BRIEF" || upper === "AI SUMMARY") {
        setHistory(pushCommandHistory(trimmed));
        setValue("");
        setFocused(false);
        inputRef.current?.blur();
        useTerminalStore.getState().openAiDrawer(undefined, "chat");
        return;
      }
      if (upper === "AI HISTORY" || upper === "AI ИСТОРИЯ") {
        setHistory(pushCommandHistory(trimmed));
        setValue("");
        setFocused(false);
        inputRef.current?.blur();
        useTerminalStore.getState().openAiDrawer(undefined, "history");
        return;
      }

      const parsed = parseTerminalCommand(trimmed);
      setHistory(pushCommandHistory(trimmed));
      setValue("");
      setFocused(false);
      inputRef.current?.blur();

      const go = (path: string, search?: Record<string, string>) => {
        if (openInNewTab) {
          const qs = search ? `?${new URLSearchParams(search).toString()}` : "";
          window.open(`${path}${qs}`, "_blank", "noopener,noreferrer");
        } else {
          void navigate({ to: path as never, search: search as never });
        }
      };

      switch (parsed.kind) {
        case "help":
          onOpenHelp();
          return;
        case "calc":
          onOpenCalc(parsed.symbol);
          return;
        case "alerts_open":
          go("/alerts");
          return;
        case "scanner":
          go("/markets", { tab: "screener" });
          return;
        case "theme": {
          const nextMode = parsed.mode ?? (resolvedThemeMode === "light" ? "dark" : "light");
          setPreference("theme_mode", nextMode);
          notify.info("Тема переключена", nextMode === "dark" ? "Тёмная тема" : "Светлая тема");
          return;
        }
        case "mute": {
          if (parsed.muted === undefined) {
            toggleSound();
            soundEngine.toggleMute();
          } else {
            setSoundEnabled(!parsed.muted);
            soundEngine.setMuted(parsed.muted);
          }
          return;
        }
        case "privacy":
          togglePrivacyMode();
          return;
        case "lock":
          setScreenLocked(true);
          return;
        case "edit_dashboard":
          go("/dashboard", { edit: "1" });
          window.dispatchEvent(new CustomEvent("ht:dashboard-edit-mode", { detail: { edit: true } }));
          return;
        case "layout":
          go("/dashboard", { layout: parsed.name });
          window.dispatchEvent(new CustomEvent("ht:dashboard-select-layout", { detail: { name: parsed.name } }));
          return;
        case "awake":
          onToggleAwake(parsed.enabled);
          return;
        case "route":
          if (parsed.path === "/robots" && parsed.search?.action === "kill-switch") {
            go("/robots");
            window.setTimeout(() => {
              window.dispatchEvent(new CustomEvent("ht:open-kill-switch"));
            }, 120);
            return;
          }
          go(parsed.path, parsed.search);
          return;
        case "news":
          go("/news", parsed.query ? { q: parsed.query } : undefined);
          return;
        case "stat_arb":
          go(
            "/stat-arb",
            parsed.symA && parsed.symB ? { a: parsed.symA, b: parsed.symB } : parsed.symA ? { a: parsed.symA } : undefined,
          );
          return;
        case "multi": {
          const s: Record<string, string> = {};
          if (parsed.symbols?.length) s.symbols = parsed.symbols.join(",");
          if (parsed.timeframes?.length) s.tfs = parsed.timeframes.join(",");
          go("/multichart", Object.keys(s).length ? s : undefined);
          return;
        }
        case "ticker": {
          const path =
            parsed.mode === "portfolio"
              ? `/portfolio/${encodeURIComponent(parsed.symbol)}`
              : `/markets/${encodeURIComponent(parsed.symbol)}`;
          go(path, parsed.timeframe ? { tf: parsed.timeframe } : undefined);
          return;
        }
        case "alert_price":
          try {
            await apiRequest("/pro/alerts", {
              method: "POST",
              body: JSON.stringify({
                alert_type: "price_cross",
                symbol: parsed.symbol,
                condition: "above",
                threshold: parsed.price,
                channel_sound: true,
                channel_telegram: true,
              }),
            });
            onAlertCreated();
            notify.success("Ценовой алерт создан", `${parsed.symbol} @ $${parsed.price}`);
          } catch (err) {
            notify.error("Ошибка создания алерта", err instanceof Error ? err.message : String(err));
          }
          return;
        case "alert_arb":
          try {
            await apiRequest("/pro/alerts", {
              method: "POST",
              body: JSON.stringify({
                alert_type: "stat_arb_z",
                symbol: parsed.symA,
                pair_symbol: parsed.symB,
                condition: "abs_gte",
                threshold: parsed.zScore,
                channel_sound: true,
                channel_telegram: true,
              }),
            });
            onAlertCreated();
            notify.success("Алерт стат-арбитража создан", `${parsed.symA}/${parsed.symB} |Z| ≥ ${parsed.zScore}`);
          } catch (err) {
            notify.error("Ошибка создания алерта", err instanceof Error ? err.message : String(err));
          }
          return;
        case "note":
          try {
            if (parsed.text && parsed.text.trim()) {
              await apiRequest("/pro-analytics/research-notes", {
                method: "POST",
                body: JSON.stringify({
                  symbol: parsed.symbol,
                  title: `Заметка по ${parsed.symbol}`,
                  body_markdown: parsed.text.trim(),
                }),
              });
              notify.success("Заметка сохранена", `${parsed.symbol}: ${parsed.text}`);
            }
            window.dispatchEvent(new CustomEvent("ht:open-research-note", { detail: { symbol: parsed.symbol } }));
          } catch (err) {
            notify.error("Ошибка сохранения заметки", err instanceof Error ? err.message : String(err));
          }
          return;
        case "unknown":
          notify.info("Команда не распознана", `Введите «?» для списка команд (запрос: ${parsed.raw})`);
          return;
      }
    },
    [
      navigate,
      onOpenCalc,
      onOpenHelp,
      onAlertCreated,
      onToggleAwake,
      resolvedThemeMode,
      setPreference,
      setSoundEnabled,
      toggleSound,
      togglePrivacyMode,
      setScreenLocked,
    ],
  );

  // Allow HotkeysHelpModal or Console to execute commands via event bus
  useEffect(() => {
    const handler = (e: Event) => {
      const cmd = (e as CustomEvent<{ command?: string }>).detail?.command;
      if (cmd) void executeCommand(cmd);
    };
    window.addEventListener("ht:run-command", handler);
    return () => window.removeEventListener("ht:run-command", handler);
  }, [executeCommand]);

  const handleSelectSuggestion = (item: EntitySuggestion, newTab = false) => {
    if (item.path) {
      setValue("");
      setFocused(false);
      if (newTab) {
        window.open(item.path, "_blank", "noopener,noreferrer");
      } else {
        void navigate({ to: item.path as never });
      }
      return;
    }
    void executeCommand(item.code, newTab);
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Escape") {
      e.preventDefault();
      setFocused(false);
      inputRef.current?.blur();
      return;
    }
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActiveIdx((idx) => (suggestions.length > 0 ? (idx + 1) % suggestions.length : 0));
      return;
    }
    if (e.key === "ArrowUp") {
      e.preventDefault();
      setActiveIdx((idx) => (suggestions.length > 0 ? (idx - 1 + suggestions.length) % suggestions.length : 0));
      return;
    }
    if (e.key === "Tab" && suggestions[activeIdx]) {
      e.preventDefault();
      setValue(`${suggestions[activeIdx].code} `);
      return;
    }
    if (e.key === "Enter") {
      e.preventDefault();
      const trimmed = value.trim();
      if (!trimmed && suggestions[activeIdx]) {
        handleSelectSuggestion(suggestions[activeIdx], e.shiftKey);
        return;
      }
      const parsed = parseTerminalCommand(trimmed);
      if (parsed.kind !== "unknown") {
        void executeCommand(trimmed, e.shiftKey);
      } else if (suggestions[activeIdx]) {
        handleSelectSuggestion(suggestions[activeIdx], e.shiftKey);
      } else {
        void executeCommand(trimmed, e.shiftKey);
      }
    }
  };

  const lastRectRef = useRef<{ top: number; left: number; width: number } | null>(null);
  if (dropdownRect) lastRectRef.current = dropdownRect;
  const activeRect = dropdownRect ?? lastRectRef.current;
  const { mounted: barMounted, exiting: barExiting } = useAnimatedPresence(Boolean(focused && dropdownRect), 140);

  return (
    <div ref={containerRef} className="relative min-w-[260px] max-w-[420px] flex-1">
      <div
        className={`flex h-[var(--control-sm)] items-center gap-1.5 rounded-[4px] border px-2.5 transition-colors duration-[var(--motion-micro)] ease-[var(--ease-standard)] ${
          focused
            ? "border-[var(--color-primary)] bg-[var(--bg-surface)]"
            : "border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:border-[var(--border-active)]"
        }`}
      >
        <Terminal className="size-3.5 shrink-0 text-[var(--color-primary)]" />
        <input
          ref={inputRef}
          type="text"
          value={value}
          onChange={(e) => setValue(e.target.value)}
          onFocus={() => setFocused(true)}
          onBlur={() => window.setTimeout(() => setFocused(false), 160)}
          onKeyDown={handleKeyDown}
          placeholder="Команда или тикер: XAUUSD M5 · DCF AAPL · ALERTS · ?"
          aria-label="Huseynovlar Terminal Command Bar"
          className="h-full w-full bg-transparent font-mono text-[11.5px] text-[var(--text-primary)] placeholder:text-[var(--text-secondary)] focus:outline-none"
        />
        <kbd className="hidden shrink-0 rounded-[2px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-1 py-0.5 font-mono text-[9px] text-[var(--text-secondary)] sm:inline-block">
          ⌘K
        </kbd>
      </div>

      {barMounted &&
        activeRect &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            style={{ top: activeRect.top, left: activeRect.left, width: activeRect.width }}
            className={`${
              barExiting ? "ht-menu-exit" : "ht-menu-enter"
            } fixed z-[9995] overflow-hidden rounded-[4px] border border-[var(--border-active)] bg-[var(--bg-surface)] text-[var(--text-primary)]`}
          >
            <div className="flex items-center justify-between border-b border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2.5 py-1.5 text-[10px] text-[var(--text-secondary)]">
              <span className="font-semibold uppercase tracking-[0.06em]">
                Huseynovlar Terminal Command Bar
              </span>
              <span className="font-mono">Tab автодополнение · Enter запуск · ↑↓ выбор</span>
            </div>

            {searching ? (
              <div className="space-y-1.5 p-2.5">
                <TerminalSkeleton className="h-6 w-full" />
                <TerminalSkeleton className="h-6 w-5/6" />
                <TerminalSkeleton className="h-6 w-4/6" />
              </div>
            ) : (
              <div className="pro-scroll max-h-[340px] divide-y divide-[var(--border-subtle)] overflow-y-auto">
                {suggestions.map((item, idx) => {
                  const isActive = idx === activeIdx;
                  return (
                    <button
                      key={`${item.kind}-${item.code}-${idx}`}
                      type="button"
                      onMouseEnter={() => setActiveIdx(idx)}
                      onMouseDown={(e) => {
                        e.preventDefault();
                        handleSelectSuggestion(item, e.shiftKey);
                      }}
                      className={`flex w-full items-center justify-between gap-2 px-2.5 py-1.5 text-left text-[11.5px] transition-colors ${
                        isActive ? "bg-[var(--bg-toolbar)]" : "hover:bg-[var(--bg-toolbar)]"
                      }`}
                    >
                      <div className="flex min-w-0 items-center gap-2">
                        <span className="shrink-0 rounded-[2px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-1.5 py-0.5 text-[9.5px] font-semibold uppercase text-[var(--text-secondary)]">
                          {item.badge}
                        </span>
                        <span className="shrink-0 font-mono font-semibold text-[var(--text-primary)]">
                          {item.code}
                        </span>
                        <span className="truncate text-[11px] text-[var(--text-secondary)]">{item.label}</span>
                      </div>

                      <div className="flex shrink-0 items-center gap-2">
                        {item.kind === "ticker" ? (
                          <>
                            <span className="font-mono text-[11px] font-semibold tabular-nums text-[var(--text-primary)]">
                              {fmtLivePrice(item.price)}
                            </span>
                            <span
                              className="rounded-[2px] px-1 py-0.5 font-mono text-[9.5px]"
                              style={{
                                color: item.online ? "var(--color-profit)" : "var(--text-secondary)",
                                backgroundColor: item.online ? "var(--bg-flash-up)" : "var(--bg-toolbar)",
                              }}
                            >
                              {item.online ? "Открыт" : "Закрыт"}
                            </span>
                          </>
                        ) : (
                          <CornerDownLeft className="size-3 text-[var(--text-secondary)]" />
                        )}
                      </div>
                    </button>
                  );
                })}
              </div>
            )}
          </div>,
          document.body,
        )}
    </div>
  );
}
