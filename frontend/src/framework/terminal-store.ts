import { create } from "zustand";
import { persist } from "zustand/middleware";

import { apiRequest, getAccessToken, isProtectedRoutePath } from "@/framework/api-client";
import { soundEngine } from "@/framework/sound-engine";

export type CurrencyMode = "USD" | "USC";
export type TimezoneMode = "UTC" | "Asia/Baku" | "America/New_York" | "Europe/London" | "Asia/Tokyo" | "Europe/Istanbul" | "Asia/Dubai";
export type LanguageMode = "ru" | "en" | "az";
export type DensityMode = "compact";
export type TickerSpeed = "slow" | "normal" | "fast";

export type TimeFormatMode = "24h" | "12h";

export interface CustomMenuLink {
  id: string;
  title: string;
  url: string;
  newTab?: boolean;
}

export interface LivePortfolioSnapshot {
  observed_at_ms?: number;
  receivedPerfMs?: number;
  portfolio_cursor?: number;
  total_balance_usd: number;
  total_equity_usd: number;
  total_floating_pnl_usd: number;
  pnl_today_usd?: number;
  accounts_count: number;
  open_positions_count: number;
  active_robots_count: number;
}

export interface WsTelemetryState {
  marketSubscribed: boolean;
  marketActiveCount: number;
  newsConnected: boolean;
  bridgeOnline: number;
  bridgeTotal: number;
}

export type EnvMode = "live" | "demo" | "all";

export interface CachedTerminalUser {
  readonly id: string;
  readonly username?: string;
  readonly name: string;
  readonly email: string;
  readonly avatar: string;
  readonly role: string;
}

export interface AiDrawerContextPayload {
  pageRoute: string;
  entityLabel?: string;
  symbol?: string;
  initialQuestion?: string;
  autoRun?: boolean;
  includePriceForecast?: boolean;
  pageContext?: Record<string, unknown>;
}

export interface AiContextAction {
  id: string;
  label: string;
  description?: string;
  disabled?: boolean;
  onSelect: () => void;
}

export interface TerminalPreferencesState {
  currencyMode: CurrencyMode;
  privacyMode: boolean;
  timezone: TimezoneMode;
  timeFormat: TimeFormatMode;
  language: LanguageMode;
  density: DensityMode;
  tickerEnabled: boolean;
  tickerSpeed: TickerSpeed;
  soundEnabled: boolean;
  hiddenPageIds: string[];
  sidebarOrder: string[];
  customMenuLinks: CustomMenuLink[];
  pinnedAssetCodes: string[];
  customHotkeys: Record<string, string>;
  vaultTargetUsd: number;
  analyticsFilters: Record<string, unknown>;
  treemapFilters: Record<string, unknown>;
  screenLocked: boolean;
  serverHydrated: boolean;
  profileAvatarUrl: string | null;
  livePortfolio: LivePortfolioSnapshot | null;
  wsTelemetry: WsTelemetryState;
  // Persisted UI panel states (Part 0: survive route transitions without flashing)
  sidebarOpen: boolean;
  dockOpen: boolean;
  dockTab: "watchlist" | "alerts";
  focusMode: boolean;
  envMode: EnvMode;
  // Runtime-only session & AI drawer state (survives layout transitions in memory)
  cachedUser: CachedTerminalUser | null;
  aiDrawerOpen: boolean;
  aiDrawerTab: "chat" | "history";
  aiDrawerContext: AiDrawerContextPayload | null;
  aiContextActions: AiContextAction[];

  setSidebarOpen: (open: boolean) => void;
  toggleCurrencyMode: () => void;
  togglePrivacyMode: () => void;
  setPrivacyMode: (enabled: boolean) => void;
  toggleSound: () => void;
  setSoundEnabled: (enabled: boolean) => void;
  setTimezone: (tz: TimezoneMode) => void;
  setTimeFormat: (fmt: TimeFormatMode) => void;
  cycleTimezone: () => void;
  cycleLanguage: () => void;
  setLanguage: (lang: LanguageMode) => void;
  setDensity: (_density?: string) => void;
  setTickerEnabled: (enabled: boolean) => void;
  setTickerSpeed: (speed: TickerSpeed) => void;
  toggleHiddenPage: (pageId: string) => void;
  setSidebarOrder: (order: string[]) => void;
  addCustomMenuLink: (link: Omit<CustomMenuLink, "id">) => void;
  removeCustomMenuLink: (id: string) => void;
  togglePinnedAsset: (code: string) => void;
  setHotkey: (actionId: string, combo: string) => void;
  resetHotkeys: () => void;
  setVaultTargetUsd: (amount: number) => void;
  setAnalyticsFilters: (filters: Record<string, unknown>) => void;
  setTreemapFilters: (filters: Record<string, unknown>) => void;
  setScreenLocked: (locked: boolean) => void;
  setProfileAvatarUrl: (url: string | null) => void;
  setLivePortfolio: (portfolio: LivePortfolioSnapshot | null) => void;
  setWsTelemetry: (patch: Partial<WsTelemetryState>) => void;
  setDockOpen: (open: boolean) => void;
  setDockTab: (tab: "watchlist" | "alerts") => void;
  setFocusMode: (enabled: boolean) => void;
  setEnvMode: (mode: EnvMode) => void;
  setCachedUser: (user: CachedTerminalUser | null) => void;
  openAiDrawer: (ctx?: Partial<AiDrawerContextPayload>, tab?: "chat" | "history") => void;
  closeAiDrawer: () => void;
  setAiDrawerTab: (tab: "chat" | "history") => void;
  setAiContextActions: (actions: AiContextAction[]) => void;
  hydrateFromServer: (prefs: Record<string, unknown>) => void;
}

export const DEFAULT_HOTKEYS: Record<string, string> = {
  "command.palette": "Mod+K",
  "privacy.toggle": "Alt+Shift+P",
  "sound.toggle": "Alt+M",
  "screen.lock": "Mod+Shift+L",
  "hotkeys.help": "Alt+Shift+?",
};

const TZ_ORDER: TimezoneMode[] = ["UTC", "Asia/Baku", "America/New_York", "Europe/London"];
const LANG_ORDER: LanguageMode[] = ["ru", "en", "az"];

let pendingPatch: Record<string, unknown> = {};
let syncTimer: number | undefined;

export function queueServerPreferenceSync(patch: Record<string, unknown>) {
  if (typeof window === "undefined") return;
  if (!getAccessToken() && !isProtectedRoutePath(window.location.pathname)) return;

  pendingPatch = { ...pendingPatch, ...patch };
  if (syncTimer !== undefined) {
    window.clearTimeout(syncTimer);
  }
  syncTimer = window.setTimeout(() => {
    const payload = { ...pendingPatch };
    pendingPatch = {};
    syncTimer = undefined;
    void apiRequest("/profile/preferences", {
      method: "PATCH",
      body: JSON.stringify({ preferences: payload }),
    }).catch(() => {
      // Ignore transient offline sync errors; local persist retains state.
    });
  }, 300);
}

export const useTerminalStore = create<TerminalPreferencesState>()(
  persist(
    (set, get) => ({
      currencyMode: "USD",
      privacyMode: false,
      timezone: "UTC",
      timeFormat: "24h",
      language: "ru",
      density: "compact",
      tickerEnabled: true,
      tickerSpeed: "normal",
      soundEnabled: true,
      hiddenPageIds: [],
      sidebarOrder: [],
      customMenuLinks: [],
      pinnedAssetCodes: ["XAUUSD", "USTEC", "SPX", "BTCUSD"],
      customHotkeys: { ...DEFAULT_HOTKEYS },
      vaultTargetUsd: 100000,
      analyticsFilters: {},
      treemapFilters: {},
      screenLocked: false,
      serverHydrated: false,
      profileAvatarUrl: null,
      livePortfolio: null,
      wsTelemetry: {
        marketSubscribed: false,
        marketActiveCount: 0,
        newsConnected: false,
        bridgeOnline: 0,
        bridgeTotal: 0,
      },
      sidebarOpen:
        typeof document !== "undefined" && typeof document.cookie === "string" && document.cookie.includes("sidebar_state=false")
          ? false
          : true,
      dockOpen: false,
      dockTab: "watchlist",
      focusMode: false,
      envMode: "live",
      cachedUser: null,
      aiDrawerOpen: false,
      aiDrawerTab: "chat",
      aiDrawerContext: null,
      aiContextActions: [],

      setProfileAvatarUrl: (profileAvatarUrl) => set({ profileAvatarUrl }),
      setLivePortfolio: (livePortfolio) => set({ livePortfolio }),
      setWsTelemetry: (patch) =>
        set((s) => ({ wsTelemetry: { ...s.wsTelemetry, ...patch } })),
      setDockOpen: (dockOpen) => set({ dockOpen }),
      setDockTab: (dockTab) => set({ dockTab }),
      setFocusMode: (focusMode) => set({ focusMode }),
      setEnvMode: (envMode) => set({ envMode }),
      setCachedUser: (cachedUser) => set({ cachedUser }),
      openAiDrawer: (ctx, tab = "chat") =>
        set({
          aiDrawerOpen: true,
          aiDrawerTab: tab,
          aiDrawerContext: {
            pageRoute:
              ctx?.pageRoute ??
              (typeof window !== "undefined" ? window.location.pathname : "/dashboard"),
            entityLabel: ctx?.entityLabel,
            symbol: ctx?.symbol,
            initialQuestion: ctx?.initialQuestion,
            autoRun: ctx?.autoRun ?? (tab === "chat"),
            includePriceForecast: ctx?.includePriceForecast,
            pageContext: ctx?.pageContext,
          },
        }),
      closeAiDrawer: () => set({ aiDrawerOpen: false }),
      setAiDrawerTab: (aiDrawerTab) => set({ aiDrawerTab }),
      setAiContextActions: (aiContextActions) => set({ aiContextActions }),

      setTimeFormat: (timeFormat) => {
        set({ timeFormat });
        queueServerPreferenceSync({ time_format: timeFormat });
      },

      addCustomMenuLink: (link) => {
        const next: CustomMenuLink[] = [
          ...get().customMenuLinks,
          {
            id: `custom-${Date.now().toString(36)}`,
            title: link.title.trim(),
            url: link.url.trim(),
            newTab: link.newTab,
          },
        ];
        set({ customMenuLinks: next });
        queueServerPreferenceSync({ custom_menu_links: next });
      },

      removeCustomMenuLink: (id) => {
        const next = get().customMenuLinks.filter((l) => l.id !== id);
        set({ customMenuLinks: next });
        queueServerPreferenceSync({ custom_menu_links: next });
      },

      togglePinnedAsset: (code) => {
        const normalized = code.trim().toUpperCase();
        if (!normalized) return;
        const current = get().pinnedAssetCodes;
        const next = current.includes(normalized)
          ? current.filter((c) => c !== normalized)
          : [...current, normalized];
        set({ pinnedAssetCodes: next });
        queueServerPreferenceSync({ pinned_asset_codes: next });
      },

      toggleCurrencyMode: () => {
        const next = get().currencyMode === "USD" ? "USC" : "USD";
        set({ currencyMode: next });
        queueServerPreferenceSync({ currency_mode: next });
      },

      togglePrivacyMode: () => {
        const next = !get().privacyMode;
        set({ privacyMode: next });
        queueServerPreferenceSync({ privacy_mode: next });
        if (typeof window !== "undefined") {
          void import("@/services/tauriBridge").then(({ syncDesktopPrivacy }) => syncDesktopPrivacy(next)).catch(() => {});
        }
      },

      setPrivacyMode: (privacyMode) => {
        set({ privacyMode });
        queueServerPreferenceSync({ privacy_mode: privacyMode });
        if (typeof window !== "undefined") {
          void import("@/services/tauriBridge").then(({ syncDesktopPrivacy }) => syncDesktopPrivacy(privacyMode)).catch(() => {});
        }
      },

      toggleSound: () => {
        const next = !get().soundEnabled;
        set({ soundEnabled: next });
        soundEngine.setMuted(!next);
        if (next) {
          soundEngine.confirmEnable(true);
        }
        queueServerPreferenceSync({ sound_enabled: next });
      },

      setSoundEnabled: (enabled) => {
        set({ soundEnabled: enabled });
        soundEngine.setMuted(!enabled);
        if (enabled) {
          soundEngine.confirmEnable(true);
        }
        queueServerPreferenceSync({ sound_enabled: enabled });
      },

      setTimezone: (timezone) => {
        set({ timezone });
        queueServerPreferenceSync({ timezone });
      },

      cycleTimezone: () => {
        const current = get().timezone;
        const idx = TZ_ORDER.indexOf(current);
        const next = TZ_ORDER[(idx + 1) % TZ_ORDER.length] ?? "UTC";
        set({ timezone: next });
        queueServerPreferenceSync({ timezone: next });
      },

      cycleLanguage: () => {
        const current = get().language;
        const idx = LANG_ORDER.indexOf(current);
        const next = LANG_ORDER[(idx + 1) % LANG_ORDER.length] ?? "ru";
        set({ language: next });
        if (typeof document !== "undefined") {
          document.documentElement.lang = next;
        }
        queueServerPreferenceSync({ language: next });
      },

      setLanguage: (language) => {
        set({ language });
        if (typeof document !== "undefined") {
          document.documentElement.lang = language;
        }
        queueServerPreferenceSync({ language });
      },

      // Compact institutional density (F03) — normalize any legacy value to "compact"
      setDensity: () => {
        set({ density: "compact" });
        queueServerPreferenceSync({ density: "compact" });
      },

      setTickerEnabled: (tickerEnabled) => {
        set({ tickerEnabled });
        queueServerPreferenceSync({ ticker_enabled: tickerEnabled });
      },

      setTickerSpeed: (tickerSpeed) => {
        set({ tickerSpeed });
        queueServerPreferenceSync({ ticker_speed: tickerSpeed });
      },

      toggleHiddenPage: (pageId) => {
        const current = get().hiddenPageIds;
        const next = current.includes(pageId)
          ? current.filter((id) => id !== pageId)
          : [...current, pageId];
        set({ hiddenPageIds: next });
        queueServerPreferenceSync({ hidden_page_ids: next });
      },

      setSidebarOrder: (sidebarOrder) => {
        set({ sidebarOrder });
        queueServerPreferenceSync({ sidebar_order: sidebarOrder });
      },

      setHotkey: (actionId, combo) => {
        const next = { ...get().customHotkeys, [actionId]: combo };
        set({ customHotkeys: next });
        queueServerPreferenceSync({ custom_hotkeys: next });
      },

      resetHotkeys: () => {
        const next = { ...DEFAULT_HOTKEYS };
        set({ customHotkeys: next });
        queueServerPreferenceSync({ custom_hotkeys: next });
      },

      setVaultTargetUsd: (vaultTargetUsd) => {
        set({ vaultTargetUsd });
        queueServerPreferenceSync({ vault_target_usd: vaultTargetUsd });
      },

      setAnalyticsFilters: (analyticsFilters) => {
        set({ analyticsFilters });
        queueServerPreferenceSync({ analytics_filters: analyticsFilters });
      },

      setTreemapFilters: (treemapFilters) => {
        set({ treemapFilters });
        queueServerPreferenceSync({ treemap_filters: treemapFilters });
      },

      setScreenLocked: (screenLocked) => {
        if (get().screenLocked === screenLocked) return;
        set({ screenLocked });
        if (screenLocked && typeof window !== "undefined") {
          void import("@/services/tauriBridge").then(({ lockDesktopSession }) => lockDesktopSession()).catch(() => {});
        }
      },

      hydrateFromServer: (prefs) => {
        if (!prefs || typeof prefs !== "object") return;
        const patch: Partial<TerminalPreferencesState> = {
          density: "compact",
          serverHydrated: true,
        };
        if (prefs.currency_mode === "USD" || prefs.currency_mode === "USC") {
          patch.currencyMode = prefs.currency_mode;
        }
        if (typeof prefs.privacy_mode === "boolean") patch.privacyMode = prefs.privacy_mode;
        if (typeof prefs.reduced_motion === "boolean" && typeof document !== "undefined") {
          try {
            window.localStorage.setItem("ht_reduced_motion", prefs.reduced_motion ? "1" : "0");
          } catch {
            // ignore
          }
          if (prefs.reduced_motion) {
            document.documentElement.setAttribute("data-reduced-motion", "true");
            document.documentElement.classList.add("reduced-motion");
          } else {
            document.documentElement.removeAttribute("data-reduced-motion");
            document.documentElement.classList.remove("reduced-motion");
          }
        }
        if (typeof prefs.timezone === "string" && prefs.timezone) {
          patch.timezone = (prefs.timezone === "Exness" ? "UTC" : prefs.timezone) as TimezoneMode;
        }
        if (prefs.language === "ru" || prefs.language === "en" || prefs.language === "az") {
          patch.language = prefs.language;
          if (typeof document !== "undefined") {
            document.documentElement.lang = prefs.language;
          }
        }
        if (prefs.time_format === "24h" || prefs.time_format === "12h") {
          patch.timeFormat = prefs.time_format;
        }
        if (Array.isArray(prefs.custom_menu_links)) {
          patch.customMenuLinks = (prefs.custom_menu_links as CustomMenuLink[]).filter(
            (l) => l && typeof l.id === "string" && typeof l.title === "string" && typeof l.url === "string",
          );
        }
        if (typeof prefs.ticker_enabled === "boolean") patch.tickerEnabled = prefs.ticker_enabled;
        if (prefs.ticker_speed === "slow" || prefs.ticker_speed === "normal" || prefs.ticker_speed === "fast") {
          patch.tickerSpeed = prefs.ticker_speed;
        }
        if (typeof prefs.sound_enabled === "boolean") patch.soundEnabled = prefs.sound_enabled;
        if (Array.isArray(prefs.hidden_page_ids)) {
          patch.hiddenPageIds = prefs.hidden_page_ids.map(String);
        }
        if (Array.isArray(prefs.sidebar_order)) {
          patch.sidebarOrder = prefs.sidebar_order.map(String);
        }
        if (Array.isArray(prefs.pinned_asset_codes)) {
          patch.pinnedAssetCodes = prefs.pinned_asset_codes.map(String);
        }
        if (prefs.custom_hotkeys && typeof prefs.custom_hotkeys === "object") {
          patch.customHotkeys = {
            ...DEFAULT_HOTKEYS,
            ...(prefs.custom_hotkeys as Record<string, string>),
          };
        }
        if (typeof prefs.vault_target_usd === "number" && Number.isFinite(prefs.vault_target_usd)) {
          patch.vaultTargetUsd = prefs.vault_target_usd;
        }
        if (prefs.analytics_filters && typeof prefs.analytics_filters === "object") {
          patch.analyticsFilters = prefs.analytics_filters as Record<string, unknown>;
        }
        if (prefs.treemap_filters && typeof prefs.treemap_filters === "object") {
          patch.treemapFilters = prefs.treemap_filters as Record<string, unknown>;
        }
        set(patch);
      },

      setSidebarOpen: (sidebarOpen) => {
        set({ sidebarOpen });
        if (typeof document !== "undefined") {
          document.cookie = `sidebar_state=${sidebarOpen}; path=/; max-age=${60 * 60 * 24 * 7}`;
        }
      },
    }),
    {
      name: "huseynovlar-terminal-prefs-v2",
      partialize: (state) => ({
        currencyMode: state.currencyMode,
        privacyMode: state.privacyMode,
        timezone: state.timezone,
        timeFormat: state.timeFormat,
        language: state.language,
        density: "compact" as DensityMode,
        tickerEnabled: state.tickerEnabled,
        tickerSpeed: state.tickerSpeed,
        soundEnabled: state.soundEnabled,
        hiddenPageIds: state.hiddenPageIds,
        sidebarOrder: state.sidebarOrder,
        customMenuLinks: state.customMenuLinks,
        pinnedAssetCodes: state.pinnedAssetCodes,
        customHotkeys: state.customHotkeys,
        vaultTargetUsd: state.vaultTargetUsd,
        analyticsFilters: state.analyticsFilters,
        treemapFilters: state.treemapFilters,
        sidebarOpen: state.sidebarOpen,
        dockOpen: state.dockOpen,
        dockTab: state.dockTab,
        focusMode: state.focusMode,
        envMode: state.envMode,
      }),
    },
  ),
);
