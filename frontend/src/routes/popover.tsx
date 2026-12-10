import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { createFileRoute } from "@tanstack/react-router";
import { Lock, Plus, Power, RefreshCw, Settings, Sun, Trash2, Volume2, VolumeX, X } from "lucide-react";

import { AppLogo } from "@/components/app-logo";
import { AssetIcon, DropSelect } from "@/components/core";
import { apiRequest, getAccessToken } from "@/framework/api-client";
import { useMarketListStream } from "@/framework/use-market-list-stream";
import { formatAccountWithBroker } from "@/lib/account-label";
import { formatUsd } from "@/lib/format-currency";
import { desktopTransportCoordinator } from "@/services/desktopTransportCoordinator";
import {
  isTauriDesktop,
  listenTauriEvent,
  lockDesktopSession,
  syncTrayState,
  type TraySyncState,
} from "@/services/tauriBridge";
import { usePreferencesStore } from "@/stores/preferences/preferences-provider";

export const Route = createFileRoute("/popover")({
  component: MenuBarPopoverPage,
});

export type PopoverMetricKey =
  | "balance"
  | "equity"
  | "pnl_today"
  | "daily_dd"
  | "floating_pnl"
  | "open_positions";

export interface PopoverConfig {
  mode: string; // "live" | "demo" | "all" | "account:<id>"
  symbols: string[]; // up to 6
  metrics: PopoverMetricKey[]; // up to 3
}

export const DEFAULT_POPOVER_CONFIG: PopoverConfig = {
  mode: "live",
  symbols: ["XAUUSD", "USTEC", "USOIL", "BTCUSD"],
  metrics: ["balance", "pnl_today", "daily_dd"],
};

const POPOVER_METRIC_OPTIONS: Array<{ id: PopoverMetricKey; label: string }> = [
  { id: "balance", label: "Баланс" },
  { id: "equity", label: "Эквити" },
  { id: "pnl_today", label: "PnL сегодня" },
  { id: "daily_dd", label: "Daily DD" },
  { id: "floating_pnl", label: "Плавающий PnL" },
  { id: "open_positions", label: "Позиции" },
];

const POPULAR_POPOVER_TICKERS = [
  { value: "XAUUSD", label: "XAUUSD · Золото", description: "Металлы" },
  { value: "XAGUSD", label: "XAGUSD · Серебро", description: "Металлы" },
  { value: "USTEC", label: "USTEC · Nasdaq 100", description: "Индексы" },
  { value: "US500", label: "US500 · S&P 500", description: "Индексы" },
  { value: "USOIL", label: "USOIL · WTI Crude", description: "Сырьё" },
  { value: "UKOIL", label: "UKOIL · Brent Crude", description: "Сырьё" },
  { value: "BTCUSD", label: "BTCUSD · Bitcoin", description: "Крипто" },
  { value: "ETHUSD", label: "ETHUSD · Ethereum", description: "Крипто" },
  { value: "SOLUSD", label: "SOLUSD · Solana", description: "Крипто" },
  { value: "EURUSD", label: "EURUSD · Euro / USD", description: "Форекс" },
  { value: "GBPUSD", label: "GBPUSD · Pound / USD", description: "Форекс" },
  { value: "USDJPY", label: "USDJPY · USD / JPY", description: "Форекс" },
  { value: "DXY", label: "DXY · Индекс доллара", description: "Индексы" },
  { value: "SPY", label: "SPY · SPDR S&P 500 ETF", description: "ETF" },
  { value: "QQQ", label: "QQQ · Invesco QQQ", description: "ETF" },
  { value: "NVDA", label: "NVDA · NVIDIA Corp", description: "Акции" },
  { value: "AAPL", label: "AAPL · Apple Inc", description: "Акции" },
];

const CATALOG_CACHE_KEY = "ht_popover_catalog_cache_v1";
const CATALOG_CACHE_TTL_MS = 30 * 60 * 1000;
let memoryCatalogCache: { ts: number; items: Array<{ value: string; label: string; description?: string }> } | null =
  null;

function readCachedCatalog(): Array<{ value: string; label: string; description?: string }> | null {
  const now = Date.now();
  if (memoryCatalogCache && now - memoryCatalogCache.ts < CATALOG_CACHE_TTL_MS) {
    return memoryCatalogCache.items;
  }
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(CATALOG_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as {
      ts?: number;
      items?: Array<{ value: string; label: string; description?: string }>;
    };
    if (parsed?.ts && now - parsed.ts < CATALOG_CACHE_TTL_MS && Array.isArray(parsed.items)) {
      memoryCatalogCache = { ts: parsed.ts, items: parsed.items };
      return parsed.items;
    }
  } catch {
    // ignore
  }
  return null;
}

interface AccountSummaryResponse {
  total_balance_usd: number;
  total_equity_usd: number;
  floating_pnl_usd: number;
  pnl_today_usd: number | null;
  daily_dd_pct: number | null;
  bridge_connected: boolean;
  open_positions_count: number;
  active_robots_count: number;
  accounts?: Array<{
    id: string;
    name: string;
    mt5_login?: string;
    broker_name?: string;
    display_label?: string;
    is_demo?: boolean;
    terminal_connected?: boolean;
  }>;
}

function formatQuotePrice(symbol: string, px: number | undefined): string {
  if (!px || !Number.isFinite(px)) return "—";
  if (px >= 1000) return px.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  if (px >= 10) return px.toFixed(2);
  if (symbol.includes("JPY")) return px.toFixed(3);
  return px.toFixed(4);
}

function MenuBarPopoverPage() {
  const setPreference = usePreferencesStore((s) => s.setPreference);
  const [config, setConfig] = useState<PopoverConfig>(DEFAULT_POPOVER_CONFIG);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [tickerToAdd, setTickerToAdd] = useState("");
  const [saving, setSaving] = useState(false);
  const [catalogOptions, setCatalogOptions] = useState<Array<{ value: string; label: string; description?: string }>>(
    () => readCachedCatalog() ?? POPULAR_POPOVER_TICKERS,
  );
  const catalogFetchedRef = useRef(false);

  const [summary, setSummary] = useState<AccountSummaryResponse>({
    total_balance_usd: 0,
    total_equity_usd: 0,
    floating_pnl_usd: 0,
    pnl_today_usd: 0,
    daily_dd_pct: 0,
    bridge_connected: false,
    open_positions_count: 0,
    active_robots_count: 0,
    accounts: [],
  });

  const [trayState, setTrayState] = useState<TraySyncState>({
    keep_awake: false,
    sound_enabled: true,
    privacy_mode: false,
    theme_mode: "system",
    env_mode: "real",
    pip_open: false,
  });

  // Live quotes via marketWsHub -> DesktopTransportCoordinator (zero duplicate /ws/market in desktop mode)
  const liveQuotes = useMarketListStream(config.symbols);

  // Load persisted popover_config from PostgreSQL (/profile/preferences)
  useEffect(() => {
    let active = true;
    void apiRequest<{ preferences?: { popover_config?: Partial<PopoverConfig> } }>("/profile/preferences")
      .then((res) => {
        if (!active) return;
        const pc = res.preferences?.popover_config;
        if (pc && typeof pc === "object") {
          setConfig({
            mode: typeof pc.mode === "string" && pc.mode ? pc.mode : DEFAULT_POPOVER_CONFIG.mode,
            symbols:
              Array.isArray(pc.symbols) && pc.symbols.length > 0
                ? pc.symbols.slice(0, 6).map((s) => String(s).toUpperCase())
                : DEFAULT_POPOVER_CONFIG.symbols,
            metrics:
              Array.isArray(pc.metrics) && pc.metrics.length > 0
                ? (pc.metrics.slice(0, 3) as PopoverMetricKey[])
                : DEFAULT_POPOVER_CONFIG.metrics,
          });
        }
      })
      .catch(() => {});

    return () => {
      active = false;
    };
  }, []);

  // Lazy-load searchable asset catalog ONLY when user opens settings and cache is stale
  useEffect(() => {
    if (!settingsOpen || catalogFetchedRef.current) return;
    const cached = readCachedCatalog();
    if (cached) {
      setCatalogOptions(cached);
      catalogFetchedRef.current = true;
      return;
    }
    catalogFetchedRef.current = true;
    let active = true;
    void apiRequest<{ items?: Array<{ symbol?: string; code?: string; name?: string; asset_class?: string }> }>(
      "/assets/tickers?limit=150",
    )
      .then((res) => {
        if (!active || !Array.isArray(res.items) || res.items.length === 0) return;
        const merged = new Map<string, { value: string; label: string; description?: string }>();
        for (const p of POPULAR_POPOVER_TICKERS) merged.set(p.value, p);
        for (const it of res.items) {
          const sym = String(it.symbol || it.code || "").toUpperCase();
          if (!sym || merged.has(sym)) continue;
          merged.set(sym, {
            value: sym,
            label: it.name ? `${sym} · ${it.name}` : sym,
            description: it.asset_class || undefined,
          });
        }
        const list = Array.from(merged.values());
        memoryCatalogCache = { ts: Date.now(), items: list };
        try {
          window.localStorage.setItem(CATALOG_CACHE_KEY, JSON.stringify(memoryCatalogCache));
        } catch {
          // ignore
        }
        setCatalogOptions(list);
      })
      .catch(() => {
        catalogFetchedRef.current = false;
      });
    return () => {
      active = false;
    };
  }, [settingsOpen]);

  const summaryRequest = useRef(0);
  const recentFields = useRef<Partial<AccountSummaryResponse>>({});
  const [loadedMode, setLoadedMode] = useState<string | null>(null);
  const fetchSummary = useCallback(async (mode: string) => {
    const request = ++summaryRequest.current;
    recentFields.current = {};
    const qs = mode.startsWith("account:")
      ? `?account_id=${encodeURIComponent(mode.slice("account:".length))}`
      : `?env=${encodeURIComponent(mode === "demo" || mode === "all" ? mode : "live")}`;
    try {
      const res = await apiRequest<AccountSummaryResponse>(`/accounts/summary${qs}`);
      if (request !== summaryRequest.current) return;
      setLoadedMode(mode);
      setSummary((prev) => ({
        ...prev,
        ...res,
        ...recentFields.current,
        accounts: res.accounts ?? prev.accounts ?? [],
      }));
    } catch {
      // keep last known snapshot
    }
  }, []);

  useEffect(() => {
    void fetchSummary(config.mode);
  }, [config.mode, fetchSummary]);

  // Live account updates:
  // - In Tauri Desktop: consume lossless relayed frames from DesktopTransportCoordinator (ZERO duplicate /ws/account)
  // - In Web Browser: preserve direct /ws/account fallback
  useEffect(() => {
    if (typeof window === "undefined") return;
    let closed = false;
    const unlisteners: Array<() => void> = [];

    let portfolioRevision = 0;
    const accountRevisions = new Map<string, number>();
    const updateFields = (incoming: Record<string, unknown>) => {
      const fields: Partial<AccountSummaryResponse> = {};
      for (const [key, value] of Object.entries(incoming)) {
        if ((key === "pnl_today_usd" && value === null) || (typeof value === "number" && Number.isFinite(value))) Object.assign(fields, { [key]: value });
      }
      Object.assign(recentFields.current, fields);
      setSummary((prev) => ({ ...prev, ...fields }));
    };
    const applyLiveAccountPayload = (msg: {
      type?: string;
      data?: Record<string, unknown>;
      portfolio?: Record<string, unknown>;
    }) => {
      const p = msg.portfolio ?? (msg.data?.portfolio as Record<string, unknown> | undefined);
      if (msg.type === "robot_telemetry" || msg.type === "robot_state" || msg.type === "ea_telemetry_update") {
        setSummary((prev) => (prev.bridge_connected ? prev : { ...prev, bridge_connected: true }));
        return;
      }
      if ((msg.type === "account_update" || msg.type === "snapshot") && (msg.data || p)) {
        const d = msg.data ?? {};
        const incomingConnected =
          typeof d.terminal_connected === "boolean" ? d.terminal_connected : true;
        if (config.mode === "live" && p) {
          if (typeof p.portfolio_cursor === "number") {
            if (p.portfolio_cursor <= portfolioRevision) return;
            portfolioRevision = p.portfolio_cursor;
          }
          setSummary((prev) => ({ ...prev, bridge_connected: incomingConnected }));
          updateFields({
            total_balance_usd: p.total_balance_usd,
            total_equity_usd: p.total_equity_usd,
            floating_pnl_usd: p.total_floating_pnl_usd ?? p.floating_pnl_usd,
            pnl_today_usd: p.pnl_today_usd,
            open_positions_count: p.open_positions_count,
          });
        } else if (config.mode === `account:${String(d.account_id ?? "")}`) {
          if (typeof d.financial_cursor === "number") {
            const id = String(d.account_id);
            if (d.financial_cursor <= (accountRevisions.get(id) ?? 0)) return;
            accountRevisions.set(id, d.financial_cursor);
          }
          setSummary((prev) => ({ ...prev, bridge_connected: incomingConnected }));
          updateFields({
            total_balance_usd: d.balance_usd,
            total_equity_usd: d.equity_usd,
            floating_pnl_usd: d.floating_pnl_usd,
          });
        } else if (incomingConnected) {
          setSummary((prev) => (prev.bridge_connected ? prev : { ...prev, bridge_connected: true }));
        }
      } else if (msg.type === "welcome" || msg.type === "trade_event" || msg.type === "entity.changed") {
        void fetchSummary(config.mode);
      }
    };

    if (isTauriDesktop()) {
      void desktopTransportCoordinator.init().then(() => {
        if (!closed) desktopTransportCoordinator.requestSnapshot(config.symbols);
      });

      unlisteners.push(
        desktopTransportCoordinator.onRelayedLiveEvent((raw) => {
          if (!closed) {
            applyLiveAccountPayload(
              raw as { type?: string; data?: Record<string, unknown>; portfolio?: Record<string, unknown> },
            );
          }
        }),
      );

      unlisteners.push(
        desktopTransportCoordinator.onRelayedSnapshot((snap) => {
          if (closed || !snap?.livePortfolio || config.mode !== "live") return;
          applyLiveAccountPayload({ type: "snapshot", portfolio: { ...snap.livePortfolio },
            data: { terminal_connected: snap.connected } });
        }),
      );

      unlisteners.push(
        desktopTransportCoordinator.onVisibilityChange((visible) => {
          if (!closed && visible) {
            desktopTransportCoordinator.requestSnapshot(config.symbols);
            void fetchSummary(config.mode);
          }
        }),
      );

      void listenTauriEvent<TraySyncState>("tray:state-sync", (st) => {
        if (closed || !st) return;
        setTrayState(st);
        if (st.theme_mode === "light" || st.theme_mode === "dark" || st.theme_mode === "system") {
          setPreference("theme_mode", st.theme_mode);
        }
      }).then((u) => {
        if (closed) u();
        else unlisteners.push(u);
      });

      return () => {
        closed = true;
        for (const u of unlisteners) u();
      };
    }

    // Web browser fallback: keep direct /ws/account working 100%
    const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
    const token = getAccessToken();
    const wsUrl = `${proto}//${window.location.host}/api/v1/ws/account${token ? `?token=${encodeURIComponent(token)}` : ""}`;
    let ws: WebSocket | null = null;
    let retryTimer: number | null = null;

    const connect = () => {
      if (closed) return;
      try {
        ws = new WebSocket(wsUrl);
        ws.onmessage = (ev) => {
          try {
            const msg = JSON.parse(String(ev.data)) as {
              type?: string;
              data?: Record<string, unknown>;
              portfolio?: Record<string, unknown>;
            };
            applyLiveAccountPayload(msg);
          } catch {
            // ignore non-json
          }
        };
        ws.onclose = () => {
          if (!closed) {
            retryTimer = window.setTimeout(connect, 4000);
          }
        };
      } catch {
        // ignore ws errors
      }
    };
    connect();

    return () => {
      closed = true;
      if (retryTimer) window.clearTimeout(retryTimer);
      try {
        ws?.close();
      } catch {
        // ignore
      }
    };
  }, [config.mode, config.symbols, fetchSummary, setPreference]);

  const persistConfig = useCallback(async (next: PopoverConfig) => {
    setConfig(next);
    setSaving(true);
    try {
      await apiRequest("/profile/preferences", {
        method: "PATCH",
        body: JSON.stringify({ preferences: { popover_config: next } }),
      });
    } catch {
      // ignore offline save error
    } finally {
      setSaving(false);
    }
  }, []);

  const updateTray = (patch: Partial<TraySyncState>) => {
    const next = { ...trayState, ...patch };
    setTrayState(next);
    void syncTrayState(next);
  };

  useEffect(() => {
    const invoke = getTauriInvoke();
    if (!invoke) return;
    void invoke<TraySyncState>("get_tray_state")
      .then((st) => {
        if (st) setTrayState(st);
      })
      .catch(() => {});
  }, []);

  const getTauriInvoke = () =>
    (
      window as unknown as {
        __TAURI_INTERNALS__?: { invoke?: <T>(c: string, a?: Record<string, unknown>) => Promise<T> };
      }
    ).__TAURI_INTERNALS__?.invoke;

  const closePopover = () => {
    const invoke = getTauriInvoke();
    if (invoke) {
      void invoke("close_menubar_popover").catch(() => {
        void invoke("plugin:window|hide", { label: "menubar-popover" }).catch(() => {
          void invoke("plugin:window|close", { label: "menubar-popover" }).catch(() => {});
        });
      });
    } else if (window.history.length > 1) {
      window.history.back();
    } else {
      window.location.href = "/dashboard";
    }
  };

  const openAssetInMain = (symbol: string) => {
    const invoke = getTauriInvoke();
    const targetRoute = `/asset/${encodeURIComponent(symbol)}`;
    if (invoke) {
      void invoke("plugin:window|show", { label: "main" }).catch(() => {});
      void invoke("plugin:window|set_focus", { label: "main" }).catch(() => {});
      void invoke("plugin:event|emit", {
        event: "desktop:menu-nav",
        payload: { route: targetRoute },
      }).catch(() => {});
      void invoke("close_menubar_popover").catch(() => {});
    } else {
      window.open(targetRoute, "_blank", "noopener");
    }
  };

  const invokeMenuAction = (cmd: string) => {
    const invoke = getTauriInvoke();
    if (!invoke) {
      if (cmd === "show") window.location.href = "/dashboard";
      return;
    }
    if (cmd === "show") {
      void invoke("plugin:window|show", { label: "main" }).catch(() => {});
      void invoke("plugin:window|set_focus", { label: "main" }).catch(() => {});
      void invoke("close_menubar_popover").catch(() => {});
    } else if (cmd === "lock") {
      void lockDesktopSession().catch(() => {});
      void invoke("close_menubar_popover").catch(() => {});
    } else if (cmd === "updates") {
      void invoke("plugin:event|emit", { event: "desktop:menu-action", payload: { action: "check_updates" } }).catch(
        () => {},
      );
    }
  };

  const modeOptions = useMemo(() => {
    const opts = [
      { value: "live", label: "Все LIVE счета" },
      { value: "demo", label: "Все DEMO счета" },
      { value: "all", label: "Все счета (LIVE + DEMO)" },
    ];
    for (const acc of summary.accounts ?? []) {
      opts.push({
        value: `account:${acc.id}`,
        label: acc.display_label || formatAccountWithBroker(acc),
      });
    }
    return opts;
  }, [summary.accounts]);

  const renderMetricCard = (key: PopoverMetricKey) => {
    const metricValue = (value: string) => {
      if (trayState.privacy_mode) return "••••";
      return loadedMode === config.mode ? value : "—";
    };
    switch (key) {
      case "balance":
        return (
          <div key={key} className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2">
            <div className="text-[9.5px] text-[var(--text-secondary)]">Баланс</div>
            <div className="font-mono text-[12px] font-semibold tabular-nums">
              {metricValue(formatUsd(summary.total_balance_usd))}
            </div>
          </div>
        );
      case "equity":
        return (
          <div key={key} className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2">
            <div className="text-[9.5px] text-[var(--text-secondary)]">Эквити</div>
            <div className="font-mono text-[12px] font-semibold tabular-nums">
              {metricValue(formatUsd(summary.total_equity_usd))}
            </div>
          </div>
        );
      case "pnl_today": {
        const pos = summary.pnl_today_usd != null && summary.pnl_today_usd >= 0;
        return (
          <div key={key} className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2">
            <div className="text-[9.5px] text-[var(--text-secondary)]">PnL сегодня</div>
            <div
              className={`font-mono text-[12px] font-semibold tabular-nums ${
                pos ? "text-[var(--color-profit)]" : "text-[var(--color-loss)]"
              }`}
            >
              {metricValue(`${pos ? "+" : ""}${formatUsd(summary.pnl_today_usd)}`)}
            </div>
          </div>
        );
      }
      case "floating_pnl": {
        const pos = summary.floating_pnl_usd >= 0;
        return (
          <div key={key} className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2">
            <div className="text-[9.5px] text-[var(--text-secondary)]">Плавающий PnL</div>
            <div
              className={`font-mono text-[12px] font-semibold tabular-nums ${
                pos ? "text-[var(--color-profit)]" : "text-[var(--color-loss)]"
              }`}
            >
              {metricValue(`${pos ? "+" : ""}${formatUsd(summary.floating_pnl_usd)}`)}
            </div>
          </div>
        );
      }
      case "open_positions":
        return (
          <div key={key} className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2">
            <div className="text-[9.5px] text-[var(--text-secondary)]">Позиции</div>
            <div className="font-mono text-[12px] font-semibold text-[var(--color-primary)] tabular-nums">
              {summary.open_positions_count}
            </div>
          </div>
        );
      case "daily_dd":
      default:
        return (
          <div key={key} className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2">
            <div className="text-[9.5px] text-[var(--text-secondary)]">Daily DD</div>
            <div className="font-mono text-[12px] font-semibold text-[var(--color-warning)] tabular-nums">
              {metricValue(summary.daily_dd_pct == null ? "—" : `${summary.daily_dd_pct.toFixed(2)}%`)}
            </div>
          </div>
        );
    }
  };

  return (
    <div className="ht-window-reveal flex h-dvh w-full flex-col justify-between bg-[var(--bg-surface)] p-3 text-[var(--text-primary)] select-none">
      <div className="min-h-0 flex-1 space-y-2.5 overflow-y-auto pro-scroll">
        <div className="flex items-center justify-between border-b border-[var(--border-subtle)] pb-2">
          <div data-tauri-drag-region className="flex min-w-0 flex-1 cursor-grab items-center gap-2 pr-2">
            <AppLogo className="size-5 shrink-0 pointer-events-none" />
            <span className="truncate text-[12px] font-semibold pointer-events-none">Huseynovlar Terminal</span>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            {(() => {
              const mt5Online =
                summary.bridge_connected ||
                (summary.accounts?.some((a) => a.terminal_connected) ?? false) ||
                Object.values(liveQuotes).some((q) => (q.source || "").toLowerCase().includes("mt5"));
              return (
                <span
                  className={`inline-flex items-center gap-1 font-mono text-[10px] font-semibold transition-colors duration-[var(--motion-fast)] ${
                    mt5Online ? "text-[var(--color-profit)]" : "text-[var(--color-loss)]"
                  }`}
                  title={mt5Online ? "MT5 поток активен" : "MT5 не подключён"}
                >
                  <span
                    className={`size-1.5 rounded-full transition-colors duration-[var(--motion-fast)] ${
                      mt5Online ? "bg-[var(--color-profit)]" : "bg-[var(--color-loss)]"
                    }`}
                  />
                  MT5
                </span>
              );
            })()}
            <button
              type="button"
              onClick={() => setSettingsOpen((v) => !v)}
              title="Настроить поповер"
              className={`ht-pressable inline-flex size-6 items-center justify-center rounded-[4px] border text-[var(--text-secondary)] ${
                settingsOpen
                  ? "border-[var(--color-primary)] bg-[var(--bg-toolbar)] text-[var(--color-primary)]"
                  : "border-[var(--border-subtle)] bg-[var(--bg-workspace)] hover:text-[var(--text-primary)]"
              }`}
            >
              <Settings className="size-3.5" />
            </button>
            <button
              type="button"
              onClick={closePopover}
              title="Закрыть поповер"
              className="ht-pressable inline-flex size-6 items-center justify-center rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] text-[var(--text-secondary)] hover:border-[var(--color-loss)] hover:text-[var(--color-loss)]"
            >
              <X className="size-3.5" />
            </button>
          </div>
        </div>

        {settingsOpen ? (
          <div className="ht-dropdown-enter space-y-2.5 rounded-[4px] border border-[var(--border-active)] bg-[var(--bg-workspace)] p-2.5 text-[11px]">
            <div className="flex items-center justify-between">
              <span className="font-semibold text-[var(--text-primary)]">Настройка поповера</span>
              {saving ? <span className="font-mono text-[10px] text-[var(--color-primary)]">Сохранение...</span> : null}
            </div>

            <div className="space-y-1">
              <div className="text-[10px] text-[var(--text-secondary)]">Счёт / Режим</div>
              <DropSelect
                value={config.mode}
                onValueChange={(val) => void persistConfig({ ...config, mode: val })}
                options={modeOptions}
                className="h-[var(--control-sm)] text-[11px]"
              />
            </div>

            <div className="space-y-1">
              <div className="text-[10px] text-[var(--text-secondary)]">Верхние метрики (до 3)</div>
              <div className="flex flex-wrap gap-1">
                {POPOVER_METRIC_OPTIONS.map((m) => {
                  const active = config.metrics.includes(m.id);
                  return (
                    <button
                      key={m.id}
                      type="button"
                      onClick={() => {
                        const nextMetrics = active
                          ? config.metrics.filter((x) => x !== m.id)
                          : [...config.metrics, m.id].slice(-3);
                        if (nextMetrics.length === 0) return;
                        void persistConfig({ ...config, metrics: nextMetrics });
                      }}
                      className={`rounded-[2px] border px-1.5 py-0.5 text-[10px] font-medium ${
                        active
                          ? "border-[var(--color-primary)] bg-[var(--color-primary)] text-white"
                          : "border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)]"
                      }`}
                    >
                      {m.label}
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="space-y-1">
              <div className="text-[10px] text-[var(--text-secondary)]">Тикеры ({config.symbols.length}/6)</div>
              <div className="flex items-center gap-1">
                <div className="min-w-0 flex-1">
                  <DropSelect
                    value={tickerToAdd}
                    onValueChange={(val) => setTickerToAdd(val)}
                    options={catalogOptions.filter((o) => !config.symbols.includes(o.value))}
                    placeholder="Добавить тикер..."
                    searchable
                    className="h-[var(--control-sm)] text-[11px]"
                  />
                </div>
                <button
                  type="button"
                  disabled={!tickerToAdd || config.symbols.length >= 6}
                  onClick={() => {
                    if (!tickerToAdd || config.symbols.length >= 6) return;
                    const sym = tickerToAdd.toUpperCase();
                    if (!config.symbols.includes(sym)) {
                      void persistConfig({ ...config, symbols: [...config.symbols, sym].slice(0, 6) });
                    }
                    setTickerToAdd("");
                  }}
                  className="ht-pressable inline-flex h-[var(--control-sm)] items-center justify-center rounded-[4px] border border-[var(--color-primary)] bg-[var(--color-primary)] px-2 text-[10.5px] font-medium text-white disabled:opacity-40"
                >
                  <Plus className="size-3.5" />
                </button>
              </div>
              <div className="flex flex-wrap gap-1 pt-1">
                {config.symbols.map((sym) => (
                  <span
                    key={sym}
                    className="inline-flex items-center gap-1 rounded-[2px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-0.5 font-mono text-[10px]"
                  >
                    <AssetIcon symbol={sym} size={12} />
                    <span>{sym}</span>
                    <button
                      type="button"
                      onClick={() => {
                        if (config.symbols.length <= 1) return;
                        void persistConfig({ ...config, symbols: config.symbols.filter((s) => s !== sym) });
                      }}
                      className="text-[var(--text-secondary)] hover:text-[var(--color-loss)]"
                    >
                      <Trash2 className="size-2.5" />
                    </button>
                  </span>
                ))}
              </div>
            </div>
          </div>
        ) : (
          <>
            <div className="grid grid-cols-3 gap-1.5">
              {config.metrics.slice(0, 3).map((m) => renderMetricCard(m))}
            </div>

            <div className="divide-y divide-[var(--border-subtle)] rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)]">
              {config.symbols.slice(0, 6).map((sym, idx) => {
                const q = liveQuotes[sym];
                const chg = q?.changePct ?? 0;
                const pos = chg >= 0;
                return (
                  <button
                    key={sym}
                    type="button"
                    onClick={() => openAssetInMain(sym)}
                    style={{ animationDelay: `${idx * 25}ms` }}
                    className={`ht-list-item-enter ht-pressable flex w-full items-center justify-between px-2.5 py-1.5 text-left font-mono text-[11px] transition-colors duration-[var(--motion-fast)] ease-[var(--ease-standard)] hover:bg-[var(--bg-toolbar)] ${
                      q?.flash === "bull"
                        ? "ht-flash-bull bg-[var(--bg-flash-up)]"
                        : q?.flash === "bear"
                          ? "ht-flash-bear bg-[var(--bg-flash-down)]"
                          : ""
                    }`}
                  >
                    <span className="flex items-center gap-1.5 font-semibold text-[var(--text-primary)]">
                      <AssetIcon symbol={sym} size={15} />
                      <span>{sym}</span>
                    </span>
                    <span className="tabular-nums text-[var(--text-secondary)] transition-colors duration-[var(--motion-micro)]">
                      {formatQuotePrice(sym, q?.price)}
                    </span>
                    <span
                      className={`tabular-nums transition-colors duration-[var(--motion-micro)] ${
                        pos ? "text-[var(--color-profit)]" : "text-[var(--color-loss)]"
                      }`}
                    >
                      {pos ? "+" : ""}
                      {chg.toFixed(2)}%
                    </span>
                  </button>
                );
              })}
            </div>
          </>
        )}
      </div>

      <div className="mt-2 space-y-1.5 border-t border-[var(--border-subtle)] pt-2">
        <div className="grid grid-cols-2 gap-1.5">
          <button
            type="button"
            onClick={() => updateTray({ keep_awake: !trayState.keep_awake })}
            className={`ht-pressable inline-flex h-[var(--control-sm)] items-center justify-center gap-1.5 rounded-[4px] border text-[11px] font-medium ${
              trayState.keep_awake
                ? "border-[var(--color-warning)] bg-[var(--bg-toolbar)] text-[var(--color-warning)]"
                : "border-[var(--border-subtle)] bg-[var(--bg-workspace)] text-[var(--text-secondary)]"
            }`}
          >
            <Sun className="size-3.5" />
            <span>Не гасить</span>
          </button>
          <button
            type="button"
            onClick={() => updateTray({ sound_enabled: !trayState.sound_enabled })}
            className="ht-pressable inline-flex h-[var(--control-sm)] items-center justify-center gap-1.5 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] text-[11px] font-medium text-[var(--text-secondary)]"
          >
            {trayState.sound_enabled ? (
              <Volume2 className="size-3.5 text-[var(--color-profit)]" />
            ) : (
              <VolumeX className="size-3.5 text-[var(--color-loss)]" />
            )}
            <span>{trayState.sound_enabled ? "Звук Вкл" : "Mute"}</span>
          </button>
        </div>
        <div className="grid grid-cols-3 gap-1.5">
          <button
            type="button"
            onClick={() => invokeMenuAction("show")}
            className="ht-pressable h-[var(--control-sm)] rounded-[4px] border border-[var(--color-primary)] bg-[var(--color-primary)] text-[11px] font-medium text-white"
          >
            Открыть
          </button>
          <button
            type="button"
            onClick={() => invokeMenuAction("lock")}
            className="ht-pressable inline-flex h-[var(--control-sm)] items-center justify-center gap-1 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] text-[11px] text-[var(--text-primary)]"
          >
            <Lock className="size-3" />
            <span>Блок</span>
          </button>
          <button
            type="button"
            onClick={() => invokeMenuAction("updates")}
            className="ht-pressable inline-flex h-[var(--control-sm)] items-center justify-center gap-1 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] text-[11px] text-[var(--text-primary)]"
            title="Проверить обновления"
          >
            <RefreshCw className="size-3" />
            <Power className="size-3 text-[var(--color-loss)]" />
          </button>
        </div>
      </div>
    </div>
  );
}
