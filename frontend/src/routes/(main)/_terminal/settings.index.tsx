import { useCallback, useEffect, useState } from "react";

import { createFileRoute, useNavigate, useRouterState } from "@tanstack/react-router";
import {
  AlertTriangle,
  Bell,
  Bot,
  ChevronRight,
  Database,
  Download,
  Info,
  KeyRound,
  Keyboard,
  Play,
  Radio,
  RefreshCw,
  Save,
  Send,
  ShieldCheck,
  Sliders,
  User,
  Volume2,
  VolumeX,
} from "lucide-react";

import { DropSelect, PageHeader } from "@/components/core";
import { DesktopDownloadPanel } from "@/components/pro/DesktopDownloadPanel";
import { HotkeysCustomizerPanel } from "@/components/pro/HotkeysCustomizerPanel";
import { AppearanceSettingsCard } from "@/components/settings/AppearanceSettingsCard";
import { WindowSyncAndPopoverSettingsCard } from "@/components/settings/WindowSyncAndPopoverSettingsCard";
import { SettingsSecurityPanels } from "@/components/pro/SettingsSecurityPanels";
import { AsyncButton } from "@/components/ui/async-button";
import { notify } from "@/components/ui/toast";
import { APP_CONFIG } from "@/config/app-config";
import { apiRequest } from "@/framework/api-client";
import { type SoundCategory, type SoundConfig, soundEngine } from "@/framework/sound-engine";
import { useTerminalStore } from "@/framework/terminal-store";
import { setHapticsEnabled, triggerHaptic } from "@/services/tauriBridge";

export const Route = createFileRoute("/(main)/_terminal/settings/")({
  component: SettingsHubPage,
});

type SettingsSection = "profile" | "ui_sound" | "hotkeys" | "market_keys" | "telegram" | "desktop";

export type TickerTapeMode = "mixed" | "prices" | "news";
export type TickerTapeSpeed = "static" | "slow" | "medium" | "fast";
export type TickerTapePreset = "portfolio" | "macro" | "crypto" | "custom";

export interface TickerTapeConfig {
  mode: TickerTapeMode;
  preset: TickerTapePreset;
  customSymbols: string[];
  speed: TickerTapeSpeed;
}

export const TICKER_TAPE_STORAGE_KEY = "ht_ticker_tape_config_v2";

export const DEFAULT_TICKER_TAPE_CONFIG: TickerTapeConfig = {
  mode: "mixed",
  preset: "portfolio",
  customSymbols: ["XAUUSD", "USTEC", "BTCUSD", "ETHUSD", "EURUSD", "USOIL", "DXY"],
  speed: "slow",
};

export function loadTickerTapeConfig(): TickerTapeConfig {
  if (typeof window === "undefined") return DEFAULT_TICKER_TAPE_CONFIG;
  try {
    const raw = window.localStorage.getItem(TICKER_TAPE_STORAGE_KEY);
    if (!raw) return DEFAULT_TICKER_TAPE_CONFIG;
    const parsed = JSON.parse(raw) as Partial<TickerTapeConfig>;
    return {
      mode: parsed.mode === "prices" || parsed.mode === "news" ? parsed.mode : "mixed",
      preset:
        parsed.preset === "macro" || parsed.preset === "crypto" || parsed.preset === "custom"
          ? parsed.preset
          : "portfolio",
      customSymbols:
        Array.isArray(parsed.customSymbols) && parsed.customSymbols.length > 0
          ? parsed.customSymbols
          : DEFAULT_TICKER_TAPE_CONFIG.customSymbols,
      speed:
        parsed.speed === "static" || parsed.speed === "medium" || parsed.speed === "fast" ? parsed.speed : "slow",
    };
  } catch {
    return DEFAULT_TICKER_TAPE_CONFIG;
  }
}

export function saveTickerTapeConfig(cfg: TickerTapeConfig) {
  try {
    window.localStorage.setItem(TICKER_TAPE_STORAGE_KEY, JSON.stringify(cfg));
    window.dispatchEvent(new CustomEvent("ht:ticker-tape-config", { detail: cfg }));
  } catch {
    // ignore
  }
}

interface AiSettingsDto {
  provider: "openai" | "anthropic" | "gemini" | "custom_openai";
  base_url: string;
  model_name: string;
  timeout_sec: number;
  api_key_configured: boolean;
  api_key_masked: string;
}

interface MarketKeyItem {
  id: string;
  label: string;
  category?: string;
  configured: boolean;
  connected?: boolean;
  status: string;
  status_reason?: string;
  provider_status?: string;
  last_message_at?: number | null;
  reconnect_count?: number;
  source: string;
  masked: string;
  latency_ms?: number | null;
  active_symbols_count?: number;
  dom_mode?: string;
  instrument_type?: string;
}

interface TelegramSettingsDto {
  internal_url: string;
  docker_network: string;
  secret_configured: boolean;
  secret_masked: string;
  notify_mt5_trades: boolean;
  notify_high_impact_news: boolean;
  notify_bridge_disconnect: boolean;
  notify_price_alerts: boolean;
}

interface SettingsMenuItem {
  id: SettingsSection | "my_profile" | "security_2fa" | "errors" | "about";
  title: string;
  meta: string;
  icon: typeof ShieldCheck;
  routeTo?: string;
}

const SETTINGS_MENU: SettingsMenuItem[] = [
  { id: "my_profile", title: "Мой профиль", meta: "Аватар, имя, специализация и часовой пояс", icon: User, routeTo: "/dashboard/profile" },
  { id: "security_2fa", title: "Безопасность и 2FA", meta: "Пароль, двухфакторная защита, Touch ID и ключи доступа", icon: KeyRound, routeTo: "/dashboard/security" },
  { id: "profile", title: "Пользователи, сессии и аудит", meta: "Права доступа, активные устройства, история входов и аудит", icon: ShieldCheck },
  { id: "hotkeys", title: "Горячие клавиши", meta: "Просмотр, переназначение и отключение сочетаний клавиш", icon: Keyboard },
  { id: "ui_sound", title: "Интерфейс, звук и тактильный отклик", meta: "Бегущая строка, звук, тактильный отклик и уведомления системы", icon: Sliders },
  { id: "market_keys", title: "Источники данных и AI", meta: "Статус поставщиков котировок, макроданных и ИИ-помощника", icon: Database },
  { id: "telegram", title: "Уведомления и Telegram", meta: "События MT5, срочные новости, алерты и уведомления ОС", icon: Bell },
  { id: "desktop", title: "Приложение для компьютера", meta: "Установщик для macOS, Windows и Linux, автообновления", icon: Download },
  { id: "errors", title: "Журнал ошибок и диагностика", meta: "Техническая диагностика, ошибки интерфейса, API и экспорт логов", icon: AlertTriangle, routeTo: "/settings/errors" },
  { id: "about", title: "О приложении", meta: "Версия, история изменений и проверка обновлений", icon: Info, routeTo: "/settings/about" },
];

const SOUND_CATEGORIES: Array<{ id: SoundCategory; label: string; desc: string }> = [
  { id: "charts", label: "Графики и алерты", desc: "Price Alert, Зоны MT5, |Z-Score|, клики уровней, ликвидации" },
  { id: "trades", label: "Сделки и счёт", desc: "Открытие ордера, закрытие в +/-, предупреждение маржи и Daily DD" },
  { id: "news", label: "High-Impact новости", desc: "Выход CPI / FOMC / NFP и срочные новости" },
  { id: "infrastructure", label: "Инфраструктура и сеть", desc: "VPN (NetBird), 6 WSS-каналов и MT5 Мосты" },
];

function parseSectionFromSearch(searchStr: string): SettingsSection | null {
  const params = new URLSearchParams(searchStr || "");
  const s = params.get("section") || params.get("tab");
  if (s === "profile" || s === "ui_sound" || s === "hotkeys" || s === "market_keys" || s === "telegram" || s === "desktop") {
    return s;
  }
  if (s === "ai") return "market_keys";
  return null;
}

function SettingsHubPage() {
  const navigate = useNavigate();
  const locationSearch = useRouterState({ select: (s) => s.location.searchStr });
  const section = parseSectionFromSearch(locationSearch);

  const selectSection = (next: SettingsSection | null) => {
    void navigate({
      to: "/settings" as never,
      search: (next ? { section: next } : {}) as never,
    });
  };

  // UI, Sound, Ticker Tape, Reduced Motion & Native Notifications state (localStorage = instant boot cache, PostgreSQL = source of truth)
  const [soundCfg, setSoundCfg] = useState<SoundConfig>(() => soundEngine.getConfig());
  const [timezone, setTimezone] = useState<string>(() => localStorage.getItem("ht_tz") || "UTC");
  const [tickerCfg, setTickerCfg] = useState<TickerTapeConfig>(() => loadTickerTapeConfig());
  const [customTickersText, setCustomTickersText] = useState(() => loadTickerTapeConfig().customSymbols.join(", "));
  const [reducedMotion, setReducedMotion] = useState<boolean>(() => {
    if (typeof window === "undefined") return false;
    return window.localStorage.getItem("ht_reduced_motion") === "1";
  });
  const [hapticsEnabled, setHapticsEnabledState] = useState<boolean>(() => {
    if (typeof window === "undefined") return true;
    return window.localStorage.getItem("ht_macos_haptics_v1") !== "0";
  });
  const [nativeNotifEnabled, setNativeNotifEnabled] = useState<boolean>(() => {
    if (typeof window === "undefined") return true;
    return window.localStorage.getItem("ht_native_notifications_v1") !== "0";
  });

  // Hydrate all UI/system toggles from PostgreSQL on mount
  useEffect(() => {
    let active = true;
    void apiRequest<{
      preferences?: {
        timezone?: string;
        reduced_motion?: boolean;
        haptics_enabled?: boolean;
        native_notifications?: boolean;
        ticker_tape_config?: Partial<TickerTapeConfig>;
      };
    }>("/profile/preferences")
      .then((res) => {
        if (!active || !res?.preferences) return;
        const p = res.preferences;
        if (typeof p.timezone === "string" && p.timezone) {
          setTimezone(p.timezone);
          try {
            window.localStorage.setItem("ht_tz", p.timezone);
          } catch {
            // ignore
          }
        }
        if (typeof p.reduced_motion === "boolean") {
          setReducedMotion(p.reduced_motion);
          try {
            window.localStorage.setItem("ht_reduced_motion", p.reduced_motion ? "1" : "0");
          } catch {
            // ignore
          }
          if (p.reduced_motion) {
            document.documentElement.setAttribute("data-reduced-motion", "true");
            document.documentElement.classList.add("reduced-motion");
          } else {
            document.documentElement.removeAttribute("data-reduced-motion");
            document.documentElement.classList.remove("reduced-motion");
          }
        }
        if (typeof p.haptics_enabled === "boolean") {
          setHapticsEnabledState(p.haptics_enabled);
          try {
            window.localStorage.setItem("ht_macos_haptics_v1", p.haptics_enabled ? "1" : "0");
          } catch {
            // ignore
          }
        }
        if (typeof p.native_notifications === "boolean") {
          setNativeNotifEnabled(p.native_notifications);
          try {
            window.localStorage.setItem("ht_native_notifications_v1", p.native_notifications ? "1" : "0");
          } catch {
            // ignore
          }
        }
        if (p.ticker_tape_config && typeof p.ticker_tape_config === "object") {
          const merged: TickerTapeConfig = {
            ...loadTickerTapeConfig(),
            ...p.ticker_tape_config,
          };
          setTickerCfg(merged);
          setCustomTickersText(merged.customSymbols.join(", "));
          saveTickerTapeConfig(merged);
        }
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, []);

  // Backend Settings
  const [aiCfg, setAiCfg] = useState<AiSettingsDto>({
    provider: "gemini",
    base_url: "",
    model_name: "gemini-2.5-flash",
    timeout_sec: 60,
    api_key_configured: false,
    api_key_masked: "",
  });
  const [testingAi, setTestingAi] = useState(false);
  const [marketKeys, setMarketKeys] = useState<MarketKeyItem[]>([]);
  const [loadingMarketKeys, setLoadingMarketKeys] = useState(true);
  const [refreshingSources, setRefreshingSources] = useState(false);
  const [tgCfg, setTgCfg] = useState<TelegramSettingsDto>({
    internal_url: "",
    docker_network: "huseynovlar_webhooks",
    secret_configured: false,
    secret_masked: "",
    notify_mt5_trades: true,
    notify_high_impact_news: true,
    notify_bridge_disconnect: true,
    notify_price_alerts: true,
  });
  const [savingTg, setSavingTg] = useState(false);
  const [testingTg, setTestingTg] = useState(false);

  useEffect(() => {
    return soundEngine.subscribe(() => setSoundCfg(soundEngine.getConfig()));
  }, []);

  const loadBackendSettings = useCallback(async () => {
    setLoadingMarketKeys(true);
    try {
      const [ai, mk, tg] = await Promise.all([
        apiRequest<AiSettingsDto>("/ops/settings/ai"),
        apiRequest<{ items: MarketKeyItem[] }>("/ops/settings/market-keys"),
        apiRequest<TelegramSettingsDto>("/ops/settings/telegram"),
      ]);
      if (ai) setAiCfg(ai);
      if (mk?.items) {
        setMarketKeys(mk.items.filter((item) => item.id !== "exness" && !item.label.toLowerCase().includes("exness")));
      }
      if (tg) setTgCfg(tg);
    } catch {
      // ignore if non-operator
    } finally {
      setLoadingMarketKeys(false);
    }
  }, []);

  const handleRefreshMarketSources = useCallback(async () => {
    setRefreshingSources(true);
    try {
      const mk = await apiRequest<{ items: MarketKeyItem[] }>("/ops/settings/market-keys?refresh=true");
      if (mk?.items) {
        const filtered = mk.items.filter((item) => item.id !== "exness" && !item.label.toLowerCase().includes("exness"));
        setMarketKeys(filtered);
        const okCount = filtered.filter((item) => item.connected).length;
        notify.info("Проверка источников", `Связь активна: ${okCount} из ${filtered.length}`);
      }
    } catch {
      notify.error("Ошибка проверки", "Не удалось выполнить проверку источников данных");
    } finally {
      setRefreshingSources(false);
    }
  }, []);

  useEffect(() => {
    if (section === "market_keys" || section === "telegram") {
      void loadBackendSettings();
    }
  }, [section, loadBackendSettings]);

  const persistPref = useCallback((patch: Record<string, unknown>) => {
    void apiRequest("/profile/preferences", {
      method: "PATCH",
      body: JSON.stringify({ preferences: patch }),
    }).catch(() => undefined);
  }, []);

  const updateTicker = (patch: Partial<TickerTapeConfig>) => {
    const next = { ...tickerCfg, ...patch };
    setTickerCfg(next);
    saveTickerTapeConfig(next);
    persistPref({ ticker_tape_config: next });
  };

  const toggleReducedMotion = (next: boolean) => {
    setReducedMotion(next);
    try {
      window.localStorage.setItem("ht_reduced_motion", next ? "1" : "0");
    } catch {
      // ignore
    }
    if (next) {
      document.documentElement.setAttribute("data-reduced-motion", "true");
      document.documentElement.classList.add("reduced-motion");
    } else {
      document.documentElement.removeAttribute("data-reduced-motion");
      document.documentElement.classList.remove("reduced-motion");
    }
    persistPref({ reduced_motion: next });
  };

  const toggleNativeNotifications = async (next: boolean) => {
    setNativeNotifEnabled(next);
    try {
      window.localStorage.setItem("ht_native_notifications_v1", next ? "1" : "0");
    } catch {
      // ignore
    }
    if (next && typeof Notification !== "undefined" && Notification.permission === "default") {
      try {
        await Notification.requestPermission();
      } catch {
        // ignore
      }
    }
    persistPref({ native_notifications: next });
    notify.info(
      "Нативные уведомления",
      next ? "Включены уведомления macOS / Системы" : "Нативные уведомления системы отключены",
    );
  };

  async function handleTestAi() {
    setTestingAi(true);
    try {
      const res = await apiRequest<{ ok: boolean; detail: string; latency_ms: number }>("/ops/settings/ai/test", {
        method: "POST",
      });
      if (res.ok) notify.success("AI-шлюз подключён", `${res.latency_ms} ms`);
      else notify.error("Ошибка AI", res.detail);
    } catch (err) {
      notify.error("Ошибка теста AI", err instanceof Error ? err.message : String(err));
    } finally {
      setTestingAi(false);
    }
  }

  async function handleSaveTelegram() {
    setSavingTg(true);
    try {
      const res = await apiRequest<TelegramSettingsDto>("/ops/settings/telegram", {
        method: "PUT",
        body: JSON.stringify({
          notify_mt5_trades: tgCfg.notify_mt5_trades,
          notify_high_impact_news: tgCfg.notify_high_impact_news,
          notify_bridge_disconnect: tgCfg.notify_bridge_disconnect,
          notify_price_alerts: tgCfg.notify_price_alerts,
        }),
      });
      setTgCfg(res);
      notify.success("Настройки уведомлений сохранены");
    } catch (err) {
      notify.error("Ошибка", err instanceof Error ? err.message : String(err));
    } finally {
      setSavingTg(false);
    }
  }

  async function handleTestTelegram() {
    setTestingTg(true);
    try {
      await apiRequest("/ops/settings/telegram/test", { method: "POST" });
      notify.success("Тестовое сообщение отправлено в Telegram");
    } catch (err) {
      notify.error("Ошибка Telegram", err instanceof Error ? err.message : String(err));
    } finally {
      setTestingTg(false);
    }
  }

  const customHotkeys = useTerminalStore((s) => s.customHotkeys);
  const [twoFaEnabled, setTwoFaEnabled] = useState<boolean | null>(null);

  useEffect(() => {
    let active = true;
    void apiRequest<{ totp_enabled?: boolean; two_factor_enabled?: boolean }>("/auth/me")
      .then((res) => {
        if (!active || !res) return;
        const enabled = Boolean(res.totp_enabled ?? res.two_factor_enabled);
        setTwoFaEnabled(enabled);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, []);

  const currentItem = SETTINGS_MENU.find((c) => c.id === section);
  const appVer = APP_CONFIG.version.replace(/^v/i, "");
  const customHotkeysCount = Object.keys(customHotkeys || {}).length;

  const getRowSummary = (id: SettingsMenuItem["id"]): string => {
    switch (id) {
      case "my_profile":
        return `Часовой пояс: ${timezone}`;
      case "security_2fa":
        return twoFaEnabled === null ? "2FA и ключи" : `2FA: ${twoFaEnabled ? "Включена" : "Не настроена"}`;
      case "profile":
        return "Роли и сессии";
      case "hotkeys":
        return customHotkeysCount > 0 ? `Изменено: ${customHotkeysCount}` : "По умолчанию";
      case "ui_sound":
        return soundCfg.muted ? "Звук выкл." : `Звук: ${Math.round(soundCfg.volume)}%`;
      case "market_keys":
        return marketKeys.length > 0
          ? `Активно: ${marketKeys.filter((m) => m.connected).length}/${marketKeys.length}`
          : "Котировки и ИИ";
      case "telegram":
        return `Уведомления ОС: ${nativeNotifEnabled ? "Вкл" : "Выкл"}`;
      case "desktop":
        return `Версия: ${appVer}`;
      case "errors":
        return "Диагностика";
      case "about":
        return `Версия: ${appVer}`;
      default:
        return "";
    }
  };

  const SETTINGS_GROUPS: Array<{ label: string; ids: Array<SettingsMenuItem["id"]> }> = [
    { label: "Аккаунт и безопасность", ids: ["my_profile", "security_2fa", "profile"] },
    { label: "Терминал и интерфейс", ids: ["ui_sound", "hotkeys", "telegram"] },
    { label: "Система и данные", ids: ["market_keys", "desktop", "errors", "about"] },
  ];

  return (
    <div className="w-full space-y-3">
      <PageHeader
        showBack={section !== null}
        backLabel="Назад"
        backTo="/settings"
        title={currentItem?.title ?? "Настройки"}
        showAiButton={false}
      />

      {section === null ? (
        <div className="w-full space-y-3.5">
          {SETTINGS_GROUPS.map((grp) => {
            const grpCards = grp.ids
              .map((id) => SETTINGS_MENU.find((m) => m.id === id))
              .filter((m): m is SettingsMenuItem => Boolean(m));
            return (
              <div key={grp.label} className="space-y-1">
                <div className="px-0.5 text-[10.5px] font-semibold uppercase tracking-[0.06em] text-[var(--text-secondary)]">
                  {grp.label}
                </div>
                <div className="divide-y divide-[var(--border-subtle)] overflow-hidden rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
                  {grpCards.map((card) => {
                    const Icon = card.icon;
                    const summary = getRowSummary(card.id);
                    return (
                      <div
                        key={card.id}
                        role="button"
                        tabIndex={0}
                        onClick={() => {
                          if (card.routeTo) void navigate({ to: card.routeTo as never });
                          else selectSection(card.id as SettingsSection);
                        }}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" || e.key === " ") {
                            e.preventDefault();
                            if (card.routeTo) void navigate({ to: card.routeTo as never });
                            else selectSection(card.id as SettingsSection);
                          }
                        }}
                        className="ht-pressable group flex cursor-pointer items-center justify-between gap-3 px-3.5 py-2.5 transition-colors hover:bg-[var(--bg-toolbar)]"
                      >
                        <div className="flex min-w-0 items-center gap-3">
                          <div className="flex size-7 shrink-0 items-center justify-center rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] text-[var(--color-primary)]">
                            <Icon className="size-3.5" />
                          </div>
                          <div className="min-w-0">
                            <div className="text-[12.5px] font-semibold text-[var(--text-primary)]">{card.title}</div>
                            <p className="truncate text-[11px] text-[var(--text-secondary)]">{card.meta}</p>
                          </div>
                        </div>
                        <div className="flex shrink-0 items-center gap-2.5">
                          {summary ? (
                            <span className="hidden rounded-[2px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-2 py-0.5 font-mono text-[10.5px] text-[var(--text-secondary)] tabular-nums sm:inline-block">
                              {summary}
                            </span>
                          ) : null}
                          <ChevronRight className="size-4 text-[var(--text-secondary)] transition-colors group-hover:text-[var(--text-primary)]" />
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            );
          })}
        </div>
      ) : (
        <div className="w-full min-w-0">
          {section === "profile" ? <SettingsSecurityPanels /> : null}

          {section === "hotkeys" ? (
            <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
              <HotkeysCustomizerPanel />
            </div>
          ) : null}

          {section === "ui_sound" ? (
            <div className="grid grid-cols-1 gap-3 lg:grid-cols-12">
              <div className="lg:col-span-12">
                <AppearanceSettingsCard />
              </div>
              {/* Ticker Tape & Accessibility */}
              <div className="space-y-3 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 lg:col-span-6">
                <div className="flex items-center gap-2 border-b border-[var(--border-subtle)] pb-2">
                  <Radio className="size-4 text-[var(--color-primary)]" />
                  <h3 className="text-[12px] font-semibold uppercase tracking-wider text-[var(--text-primary)]">
                    Бегущая строка и Интерфейс
                  </h3>
                </div>

                <div className="space-y-3 text-[12px]">
                  <div className="space-y-1">
                    <span className="text-[11px] text-[var(--text-secondary)]">Режим бегущей строки</span>
                    <DropSelect
                      value={tickerCfg.mode}
                      onValueChange={(val) => updateTicker({ mode: val as TickerTapeMode })}
                      options={[
                        { value: "mixed", label: "Цены + Срочные новости (HIGH IMPACT)" },
                        { value: "prices", label: "Только котировки (/ws/market)" },
                        { value: "news", label: "Только новости (/ws/news)" },
                      ]}
                    />
                  </div>

                  <div className="space-y-1">
                    <span className="text-[11px] text-[var(--text-secondary)]">Набор активов</span>
                    <DropSelect
                      value={tickerCfg.preset}
                      onValueChange={(val) => updateTicker({ preset: val as TickerTapePreset })}
                      options={[
                        { value: "portfolio", label: "Мой портфель" },
                        { value: "macro", label: "Макро (DXY, VIX, Нефть, Золото, Индексы)" },
                        { value: "crypto", label: "Крипто (BTC, ETH, SOL, BNB...)" },
                        { value: "custom", label: "Свой список тикеров" },
                      ]}
                    />
                  </div>

                  {tickerCfg.preset === "custom" ? (
                    <div className="space-y-1">
                      <span className="text-[11px] text-[var(--text-secondary)]">Тикеры через запятую</span>
                      <div className="flex gap-1.5">
                        <input
                          type="text"
                          value={customTickersText}
                          onChange={(e) => setCustomTickersText(e.target.value)}
                          className="h-8 flex-1 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 font-mono text-[11px] text-[var(--text-primary)] outline-none focus:border-[var(--color-primary)]"
                        />
                        <button
                          type="button"
                          onClick={() => {
                            const list = customTickersText
                              .split(/[,\s]+/)
                              .map((s) => s.trim().toUpperCase())
                              .filter(Boolean);
                            if (list.length > 0) {
                              updateTicker({ customSymbols: list });
                              notify.success("Список тикеров обновлён");
                            }
                          }}
                          className="ht-pressable h-8 rounded-[4px] border border-[var(--color-primary)] bg-[var(--color-primary)] px-2.5 text-[11px] font-medium text-white"
                        >
                          Применить
                        </button>
                      </div>
                    </div>
                  ) : null}

                  <div className="space-y-1">
                    <span className="text-[11px] text-[var(--text-secondary)]">Скорость движения</span>
                    <DropSelect
                      value={tickerCfg.speed}
                      onValueChange={(val) => updateTicker({ speed: val as TickerTapeSpeed })}
                      options={[
                        { value: "static", label: "Статичная (без прокрутки)" },
                        { value: "slow", label: "Медленная (~28 px/s)" },
                        { value: "medium", label: "Средняя (~50 px/s)" },
                        { value: "fast", label: "Быстрая (~85 px/s)" },
                      ]}
                    />
                  </div>

                  <div className="space-y-1">
                    <span className="text-[11px] text-[var(--text-secondary)]">Часовой пояс отображения</span>
                    <DropSelect
                      value={timezone}
                      onValueChange={(val) => {
                        setTimezone(val);
                        try {
                          localStorage.setItem("ht_tz", val);
                        } catch {
                          // ignore
                        }
                        persistPref({ timezone: val });
                      }}
                      options={[
                        { value: "UTC", label: "UTC" },
                        { value: "Asia/Baku", label: "Asia/Baku (UTC+4)" },
                        { value: "America/New_York", label: "America/New_York" },
                        { value: "Europe/London", label: "Europe/London" },
                      ]}
                    />
                  </div>

                  <div className="flex items-center justify-between rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-3 py-2">
                    <div>
                      <div className="text-[12px] font-medium text-[var(--text-primary)]">
                        Нативные уведомления macOS / Системы
                      </div>
                      <div className="text-[11px] text-[var(--text-secondary)]">
                        Системные пуш-уведомления ОС для алертов, сделок и High-Impact новостей
                      </div>
                    </div>
                    <input
                      type="checkbox"
                      checked={nativeNotifEnabled}
                      onChange={(e) => void toggleNativeNotifications(e.target.checked)}
                      className="size-4 cursor-pointer accent-[var(--color-primary)]"
                    />
                  </div>

                  <div className="flex items-center justify-between rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-3 py-2">
                    <div>
                      <div className="text-[12px] font-medium text-[var(--text-primary)]">Минимум анимаций</div>
                      <div className="text-[11px] text-[var(--text-secondary)]">
                        Отключить тиковые вспышки и микро-анимации интерфейса
                      </div>
                    </div>
                    <input
                      type="checkbox"
                      checked={reducedMotion}
                      onChange={(e) => toggleReducedMotion(e.target.checked)}
                      className="size-4 cursor-pointer accent-[var(--color-primary)]"
                    />
                  </div>

                  <div className="flex items-center justify-between rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-3 py-2">
                    <div>
                      <div className="text-[12px] font-medium text-[var(--text-primary)]">
                        Тактильный отклик трекпада (macOS)
                      </div>
                      <div className="text-[11px] text-[var(--text-secondary)]">
                        Мягкий отклик при привязке алертов, снимке графика, смене ТФ и воспроизведении баров
                      </div>
                    </div>
                    <input
                      type="checkbox"
                      checked={hapticsEnabled}
                      onChange={(e) => {
                        const next = e.target.checked;
                        setHapticsEnabledState(next);
                        try {
                          window.localStorage.setItem("ht_macos_haptics_v1", next ? "1" : "0");
                        } catch {
                          // ignore
                        }
                        persistPref({ haptics_enabled: next });
                        void setHapticsEnabled(next);
                        if (next) void triggerHaptic("alignment");
                      }}
                      className="size-4 cursor-pointer accent-[var(--color-primary)]"
                    />
                  </div>
                </div>
              </div>

              {/* Sound & Haptics */}
              <div className="space-y-3 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 lg:col-span-6">
                <div className="flex items-center justify-between border-b border-[var(--border-subtle)] pb-2">
                  <div className="flex items-center gap-2">
                    {soundCfg.muted ? (
                      <VolumeX className="size-4 text-[var(--text-secondary)]" />
                    ) : (
                      <Volume2 className="size-4 text-[var(--color-profit)]" />
                    )}
                    <h3 className="text-[12px] font-semibold uppercase tracking-wider text-[var(--text-primary)]">
                      Звук и тактильный отклик
                    </h3>
                  </div>
                  <button
                    type="button"
                    onClick={() => soundEngine.toggleMute()}
                    className="ht-pressable h-[var(--control-sm)] rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2.5 text-[11px] font-medium text-[var(--text-primary)]"
                  >
                    {soundCfg.muted ? "Включить звук" : "Выключить звук"}
                  </button>
                </div>

                <div className="space-y-1.5">
                  <div className="flex items-center justify-between text-[11px]">
                    <span className="text-[var(--text-secondary)]">Общая громкость</span>
                    <span className="font-mono font-semibold tabular-nums">{Math.round(soundCfg.volume)}%</span>
                  </div>
                  <input
                    type="range"
                    min={0}
                    max={100}
                    value={Math.round(soundCfg.volume)}
                    onChange={(e) => soundEngine.setVolume(Number(e.target.value))}
                    className="w-full accent-[var(--color-primary)]"
                  />
                </div>

                <div className="divide-y divide-[var(--border-subtle)] rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)]">
                  {SOUND_CATEGORIES.map((cat) => {
                    const enabled = soundCfg.categories[cat.id];
                    return (
                      <div key={cat.id} className="flex items-center justify-between gap-2 px-3 py-2">
                        <label className="flex cursor-pointer items-start gap-2">
                          <input
                            type="checkbox"
                            checked={enabled}
                            onChange={(e) => soundEngine.setCategoryEnabled(cat.id, e.target.checked)}
                            className="mt-0.5 size-3.5 accent-[var(--color-primary)]"
                          />
                          <div>
                            <div className="text-[12px] font-medium text-[var(--text-primary)]">{cat.label}</div>
                            <div className="text-[11px] text-[var(--text-secondary)]">{cat.desc}</div>
                          </div>
                        </label>
                        <button
                          type="button"
                          onClick={() => soundEngine.testCategory(cat.id)}
                          className="ht-pressable inline-flex h-[var(--control-sm)] shrink-0 items-center gap-1 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                        >
                          <Play className="size-3" />
                          <span>Тест</span>
                        </button>
                      </div>
                    );
                  })}
                </div>
              </div>

              <WindowSyncAndPopoverSettingsCard />
            </div>
          ) : null}

          {section === "market_keys" ? (
            <div className="space-y-3">
              {/* Compact AI-Gateway (FreeLLMAPI) Status Block inside Data Sources */}
              <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 text-[12px]">
                <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] pb-2">
                  <div className="flex items-center gap-2">
                    <Bot className="size-4 text-[var(--color-primary)]" />
                    <span className="text-[12px] font-semibold uppercase tracking-wider text-[var(--text-primary)]">
                      AI-шлюз (FreeLLMAPI)
                    </span>
                  </div>
                  <AsyncButton
                    variant="outline"
                    loading={testingAi}
                    onClick={handleTestAi}
                    className="h-[var(--control-sm)] gap-1.5 rounded-[4px] px-2.5 text-[11px]"
                  >
                    <Play className="size-3" />
                    Проверить соединение
                  </AsyncButton>
                </div>
                <div className="grid grid-cols-1 gap-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-3 font-mono text-[11px] sm:grid-cols-3">
                  <div>
                    <div className="text-[10px] text-[var(--text-secondary)]">Шлюз (/etc)</div>
                    <div className="font-semibold text-[var(--text-primary)]">http://freellmapi:3001/v1</div>
                  </div>
                  <div>
                    <div className="text-[10px] text-[var(--text-secondary)]">Активная модель</div>
                    <div className="font-semibold text-[var(--text-primary)]">{aiCfg.model_name || "auto (FreeLLMAPI)"}</div>
                  </div>
                  <div>
                    <div className="text-[10px] text-[var(--text-secondary)]">Статус</div>
                    <div className="font-semibold text-[var(--color-profit)]">Активен (/ws/ai)</div>
                  </div>
                </div>
              </div>

              {/* Market Data Sources */}
              <div className="space-y-3 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] pb-2.5">
                  <div>
                    <div className="text-[12px] font-semibold uppercase tracking-wider text-[var(--text-primary)]">
                      Источники рыночных и макроданных
                      {!loadingMarketKeys && marketKeys.length > 0 ? ` (${marketKeys.length})` : ""}
                    </div>
                    <p className="mt-0.5 text-[11px] text-[var(--text-secondary)]">
                      Ключи хранятся на сервере в `/etc/huseynovlar/config.env`. Статус связи проверяется живыми запросами.
                    </p>
                  </div>
                  <AsyncButton
                    variant="outline"
                    loading={refreshingSources}
                    onClick={handleRefreshMarketSources}
                    className="h-[var(--control-sm)] gap-1.5 rounded-[4px] px-2.5 text-[11px]"
                  >
                    <RefreshCw className="size-3" />
                    Проверить связь
                  </AsyncButton>
                </div>

                {/* Exact 1-to-1 Grouped Table Skeleton while loading providers (CLS = 0) */}
                {loadingMarketKeys && marketKeys.length === 0 ? (
                  <div className="space-y-3" aria-hidden="true">
                    {/* Summary strip matching loaded Live Connectivity Summary Strip */}
                    <div className="flex flex-wrap items-center gap-3 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-3 py-2">
                      <div className="h-3 w-24 rounded-[2px] bg-[var(--bg-toolbar)] ht-shimmer-bar" />
                      <div className="h-3 w-24 rounded-[2px] bg-[var(--bg-toolbar)] ht-shimmer-bar" />
                      <div className="h-3 w-32 rounded-[2px] bg-[var(--bg-toolbar)] ht-shimmer-bar" />
                    </div>
                    {[
                      { id: "sk-crypto", rows: 3, titleW: "w-52" },
                      { id: "sk-market", rows: 4, titleW: "w-48" },
                      { id: "sk-macro", rows: 4, titleW: "w-56" },
                    ].map((grp) => (
                      <div key={grp.id} className="space-y-1.5">
                        <div className={`h-3 ${grp.titleW} rounded-[2px] bg-[var(--bg-toolbar)] ht-shimmer-bar`} />
                        <div className="divide-y divide-[var(--border-subtle)] rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)]">
                          {Array.from({ length: grp.rows }).map((_, idx) => (
                            <div key={idx} className="flex items-center justify-between gap-2 px-3 py-2">
                              <div className="flex min-w-0 items-center gap-2.5">
                                <div className="size-2 shrink-0 rounded-full bg-[var(--bg-toolbar)] ht-shimmer-bar" />
                                <div className="space-y-1">
                                  <div className="flex items-center gap-1.5">
                                    <div className="h-3.5 w-32 rounded-[2px] bg-[var(--bg-toolbar)] ht-shimmer-bar" />
                                    <div className="h-3.5 w-14 rounded-[2px] bg-[var(--bg-toolbar)] ht-shimmer-bar" />
                                  </div>
                                  <div className="h-2.5 w-52 rounded-[2px] bg-[var(--bg-toolbar)] ht-shimmer-bar" />
                                </div>
                              </div>
                              <div className="h-5 w-20 shrink-0 rounded-[2px] bg-[var(--bg-toolbar)] ht-shimmer-bar" />
                            </div>
                          ))}
                        </div>
                      </div>
                    ))}
                  </div>
                ) : null}

                {/* Live Connectivity Summary Strip */}
                {!loadingMarketKeys && marketKeys.length > 0 ? (
                  <div className="flex flex-wrap items-center gap-3 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-3 py-2 font-mono text-[11px] tabular-nums">
                    <span className="flex items-center gap-1.5 text-[var(--color-profit)]">
                      <span className="inline-block size-2 rounded-full bg-[var(--color-profit)]" />
                      Работает: {marketKeys.filter((mk) => mk.connected === true).length}
                    </span>
                    <span className="flex items-center gap-1.5 text-[var(--color-loss)]">
                      <span className="inline-block size-2 rounded-full bg-[var(--color-loss)]" />
                      Нет связи:{" "}
                      {
                        marketKeys.filter(
                          (mk) =>
                            mk.connected === false &&
                            mk.provider_status !== "unconfigured" &&
                            mk.provider_status !== "disabled" &&
                            mk.provider_status !== "rate_limited" &&
                            mk.provider_status !== "waiting",
                        ).length
                      }
                    </span>
                    {marketKeys.some((mk) => mk.provider_status === "waiting") ? (
                      <span className="flex items-center gap-1.5 text-[#d97706]">
                        <span className="inline-block size-2 rounded-full bg-[#d97706]" />
                        Ожидание: {marketKeys.filter((mk) => mk.provider_status === "waiting").length}
                      </span>
                    ) : null}
                    {marketKeys.some((mk) => mk.provider_status === "rate_limited") ? (
                      <span className="flex items-center gap-1.5 text-[#d97706]">
                        <span className="inline-block size-2 rounded-full bg-[#d97706]" />
                        Лимит: {marketKeys.filter((mk) => mk.provider_status === "rate_limited").length}
                      </span>
                    ) : null}
                    <span className="flex items-center gap-1.5 text-[var(--text-secondary)]">
                      <span className="inline-block size-2 rounded-full bg-[var(--text-secondary)]" />
                      Не задано / откл.:{" "}
                      {
                        marketKeys.filter(
                          (mk) => mk.provider_status === "unconfigured" || mk.provider_status === "disabled",
                        ).length
                      }
                    </span>
                  </div>
                ) : null}

                {(
                  [
                    { id: "crypto_options", title: "Крипто и Опционы (Публичные)" },
                    { id: "market_keys", title: "Рынки, ETF и Опционы США" },
                    { id: "macro_intel", title: "Макро, Геополитика и Морской AIS" },
                  ] as const
                ).map((group) => {
                  const groupItems = marketKeys.filter((mk) => (mk.category || "market_keys") === group.id);
                  if (groupItems.length === 0) return null;
                  return (
                    <div key={group.id} className="space-y-1.5">
                      <div className="font-mono text-[10px] font-semibold uppercase tracking-wider text-[var(--text-secondary)]">
                        {group.title} ({groupItems.filter((mk) => mk.connected).length}/{groupItems.length})
                      </div>
                      <div className="divide-y divide-[var(--border-subtle)] rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] text-[12px]">
                        {groupItems.map((mk) => {
                          const isConnected = mk.connected === true;
                          const isRateLimited = mk.provider_status === "rate_limited";
                          const isWaiting = mk.provider_status === "waiting";
                          const isDisabledOrUnset =
                            mk.provider_status === "unconfigured" || mk.provider_status === "disabled";
                          const dotColor = isConnected
                            ? "var(--color-profit)"
                            : isRateLimited || isWaiting
                              ? "#d97706"
                              : isDisabledOrUnset
                                ? "var(--text-secondary)"
                                : "var(--color-loss)";
                          const badgeColor = dotColor;
                          const badgeBg = isConnected
                            ? "var(--bg-flash-up)"
                            : isRateLimited || isWaiting
                              ? "rgba(217, 119, 6, 0.14)"
                              : isDisabledOrUnset
                                ? "var(--bg-toolbar)"
                                : "var(--bg-flash-down)";

                          return (
                            <div key={mk.id} className="flex items-center justify-between gap-2 px-3 py-2">
                              <div className="flex min-w-0 items-center gap-2.5">
                                <span
                                  className="inline-block size-2 shrink-0 rounded-full"
                                  style={{ backgroundColor: dotColor }}
                                  title={mk.status}
                                />
                                <div className="min-w-0">
                                  <div className="flex flex-wrap items-center gap-1.5 font-medium text-[var(--text-primary)]">
                                    <span className="truncate">{mk.label}</span>
                                    {mk.instrument_type ? (
                                      <span className="rounded-[2px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-1.5 py-0.5 font-mono text-[9px] uppercase text-[var(--text-secondary)]">
                                        {mk.instrument_type}
                                      </span>
                                    ) : null}
                                    {mk.dom_mode && mk.dom_mode !== "none" ? (
                                      <span className="rounded-[2px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-1.5 py-0.5 font-mono text-[9px] uppercase text-[var(--text-secondary)]">
                                        DOM {mk.dom_mode}
                                      </span>
                                    ) : null}
                                    {mk.masked ? (
                                      <span className="rounded-[2px] bg-[var(--bg-toolbar)] px-1.5 py-0.5 font-mono text-[9px] text-[var(--text-secondary)]">
                                        {mk.masked}
                                      </span>
                                    ) : null}
                                  </div>
                                  <div className="font-mono text-[10px] tabular-nums text-[var(--text-secondary)]">
                                    {mk.source}
                                    {mk.status_reason ? ` · ${mk.status_reason}` : ""}
                                    {typeof mk.latency_ms === "number" ? ` · ${mk.latency_ms} ms` : ""}
                                    {typeof mk.reconnect_count === "number" && mk.reconnect_count > 0
                                      ? ` · reconn ${mk.reconnect_count}`
                                      : ""}
                                    {typeof mk.last_message_at === "number" && mk.last_message_at > 0
                                      ? ` · msg ${new Date(mk.last_message_at).toISOString().slice(11, 19)} UTC`
                                      : ""}
                                  </div>
                                </div>
                              </div>
                              <span
                                className="shrink-0 rounded-[2px] px-2 py-0.5 font-mono text-[10px] font-semibold"
                                style={{
                                  color: badgeColor,
                                  backgroundColor: badgeBg,
                                }}
                              >
                                {mk.status || (isConnected ? "Доступен" : "Не настроен")}
                              </span>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          ) : null}

          {section === "telegram" ? (
            <div className="space-y-3 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 text-[12px]">
              <div className="flex items-center justify-between rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-3 py-2.5">
                <div>
                  <div className="text-[12px] font-semibold text-[var(--text-primary)]">
                    Нативные уведомления macOS / Системы
                  </div>
                  <div className="text-[11px] text-[var(--text-secondary)]">
                    Показывать системные уведомления macOS / Windows при срабатывании алертов и High-Impact новостей
                  </div>
                </div>
                <input
                  type="checkbox"
                  checked={nativeNotifEnabled}
                  onChange={(e) => void toggleNativeNotifications(e.target.checked)}
                  className="size-4 cursor-pointer accent-[var(--color-primary)]"
                />
              </div>

              <div className="space-y-2">
                {[
                  { key: "notify_mt5_trades" as const, label: "Сделки и позиции MT5 (Реальные)" },
                  { key: "notify_high_impact_news" as const, label: "Срочные новости (High Impact)" },
                  { key: "notify_bridge_disconnect" as const, label: "Разрыв связи MT5 Bridge / Watchdog Auto-Heal" },
                  { key: "notify_price_alerts" as const, label: "Ценовые, Z-Score и [ДЕМО] алерты" },
                ].map((item) => (
                  <label
                    key={item.key}
                    className="flex cursor-pointer items-center justify-between rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-3 py-2"
                  >
                    <span>{item.label}</span>
                    <input
                      type="checkbox"
                      checked={tgCfg[item.key]}
                      onChange={(e) => setTgCfg((prev) => ({ ...prev, [item.key]: e.target.checked }))}
                      className="size-4 accent-[var(--color-primary)]"
                    />
                  </label>
                ))}
              </div>
              <div className="flex items-center gap-2">
                <AsyncButton loading={savingTg} onClick={handleSaveTelegram} className="h-8 gap-1.5 rounded-[4px] text-xs">
                  <Save className="size-3.5" />
                  Сохранить
                </AsyncButton>
                <AsyncButton
                  variant="outline"
                  loading={testingTg}
                  onClick={handleTestTelegram}
                  className="h-8 gap-1.5 rounded-[4px] text-xs"
                >
                  <Send className="size-3.5" />
                  Тест Telegram
                </AsyncButton>
              </div>
            </div>
          ) : null}

          {section === "desktop" ? <DesktopDownloadPanel /> : null}
        </div>
      )}
    </div>
  );
}
