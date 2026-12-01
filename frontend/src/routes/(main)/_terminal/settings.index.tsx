import { useCallback, useEffect, useState } from "react";

import { createFileRoute, useNavigate } from "@tanstack/react-router";
import {
  AlertTriangle,
  Bell,
  Bot,
  ChevronRight,
  Database,
  Download,
  Info,
  Play,
  Radio,
  Save,
  Send,
  ShieldCheck,
  Sliders,
  Volume2,
  VolumeX,
} from "lucide-react";

import { DropSelect, PageHeader } from "@/components/core";
import { DesktopDownloadPanel } from "@/components/pro/DesktopDownloadPanel";
import { SettingsSecurityPanels } from "@/components/pro/SettingsSecurityPanels";
import { AsyncButton } from "@/components/ui/async-button";
import { notify } from "@/components/ui/toast";
import { apiRequest } from "@/framework/api-client";
import { type SoundCategory, type SoundConfig, soundEngine } from "@/framework/sound-engine";
import { setHapticsEnabled, triggerHaptic } from "@/services/tauriBridge";

export const Route = createFileRoute("/(main)/_terminal/settings/")({
  component: SettingsHubPage,
});

type SettingsSection = "profile" | "ui_sound" | "ai" | "market_keys" | "telegram" | "desktop";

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
  configured: boolean;
  status: string;
  source: string;
  masked: string;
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

const HUB_CARDS: Array<{
  id: SettingsSection | "about" | "errors";
  title: string;
  meta: string;
  icon: typeof ShieldCheck;
}> = [
  { id: "profile", title: "Профиль и безопасность", meta: "Пароль, 2FA (TOTP), активные сессии, RBAC, аудит", icon: ShieldCheck },
  { id: "ui_sound", title: "Интерфейс и звук", meta: "Бегущая строка (Ticker Tape), SoundEngine, Haptics, минимум анимаций", icon: Sliders },
  { id: "ai", title: "AI-провайдеры (LLM Adapter)", meta: "OpenAI, Anthropic, Gemini, Custom OpenAI-Compatible", icon: Bot },
  { id: "market_keys", title: "Источники рыночных данных", meta: "Статус провайдеров котировок, макро и новостей (/etc)", icon: Database },
  { id: "telegram", title: "Уведомления и Telegram Bot", meta: "Внутренний webhook и подписки на события", icon: Bell },
  { id: "desktop", title: "Десктоп-клиент (Скачать)", meta: "Фирменный мастер-установщик (.pkg / NSIS) и Tauri v2", icon: Download },
  { id: "errors", title: "Журнал ошибок и диагностика", meta: "UI Crash, API 4xx/5xx, 6 WSS, Tauri Rust, экспорт .json/.txt", icon: AlertTriangle },
  { id: "about", title: "О приложении", meta: "Huseynovlar Terminal, версия, Changelog (RU/EN/AZ), обновления", icon: Info },
];

const SOUND_CATEGORIES: Array<{ id: SoundCategory; label: string; desc: string }> = [
  { id: "charts", label: "Графики и алерты", desc: "Price Alert, Зоны MT5, |Z-Score|, клики уровней, ликвидации" },
  { id: "trades", label: "Сделки и счёт", desc: "Открытие ордера, закрытие в +/-, предупреждение маржи и Daily DD" },
  { id: "news", label: "High-Impact новости", desc: "Выход CPI / FOMC / NFP и срочные новости" },
  { id: "infrastructure", label: "Инфраструктура и сеть", desc: "VPN (NetBird), 6 WSS-каналов и MT5 Мосты" },
];

function SettingsHubPage() {
  const navigate = useNavigate();
  const [section, setSection] = useState<SettingsSection | null>(() => {
    if (typeof window === "undefined") return null;
    const params = new URLSearchParams(window.location.search);
    const s = params.get("section") || params.get("tab");
    if (s === "profile" || s === "ui_sound" || s === "ai" || s === "market_keys" || s === "telegram" || s === "desktop") {
      return s;
    }
    return null;
  });

  // UI, Sound, Ticker Tape & Reduced Motion state (NO Theme block per fix-chunk-1 §3.4)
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
  const [tgCfg, setTgCfg] = useState<TelegramSettingsDto>({
    internal_url: "http://huseynovlar-core:8080/internal/webhooks/trading",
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
    try {
      const [ai, mk, tg] = await Promise.all([
        apiRequest<AiSettingsDto>("/ops/settings/ai"),
        apiRequest<{ items: MarketKeyItem[] }>("/ops/settings/market-keys"),
        apiRequest<TelegramSettingsDto>("/ops/settings/telegram"),
      ]);
      if (ai) setAiCfg(ai);
      if (mk?.items) setMarketKeys(mk.items);
      if (tg) setTgCfg(tg);
    } catch {
      // ignore if non-operator
    }
  }, []);

  useEffect(() => {
    if (section === "ai" || section === "market_keys" || section === "telegram") {
      void loadBackendSettings();
    }
  }, [section, loadBackendSettings]);

  const updateTicker = (patch: Partial<TickerTapeConfig>) => {
    const next = { ...tickerCfg, ...patch };
    setTickerCfg(next);
    saveTickerTapeConfig(next);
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
    } else {
      document.documentElement.removeAttribute("data-reduced-motion");
    }
  };

  async function handleTestAi() {
    setTestingAi(true);
    try {
      const res = await apiRequest<{ ok: boolean; detail: string; latency_ms: number }>("/ops/settings/ai/test", {
        method: "POST",
      });
      if (res.ok) notify.success("AI подключён", `${res.latency_ms} ms`);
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

  // Root GitHub-style div-card hub (zero duplicate top tabs)
  if (section === null) {
    return (
      <div className="space-y-3">
        <PageHeader showBack title="Настройки" />

        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
          {HUB_CARDS.map((card) => {
            const Icon = card.icon;
            return (
              <div
                key={card.id}
                role="button"
                tabIndex={0}
                onClick={() => {
                  if (card.id === "about") {
                    void navigate({ to: "/settings/about" as never });
                  } else if (card.id === "errors") {
                    void navigate({ to: "/settings/errors" as never });
                  } else {
                    setSection(card.id);
                  }
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    if (card.id === "about") void navigate({ to: "/settings/about" as never });
                    else if (card.id === "errors") void navigate({ to: "/settings/errors" as never });
                    else setSection(card.id);
                  }
                }}
                className="ht-pressable group flex cursor-pointer items-start justify-between gap-3 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-3.5 transition-colors hover:border-[var(--border-strong)] hover:bg-[var(--bg-elevated)]"
              >
                <div className="flex min-w-0 items-start gap-2.5">
                  <div className="flex size-8 shrink-0 items-center justify-center rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--accent-blue)]">
                    <Icon className="size-4" />
                  </div>
                  <div className="min-w-0">
                    <div className="text-[13px] font-semibold text-[var(--text-primary)]">{card.title}</div>
                    <p className="mt-0.5 text-[11px] leading-snug text-[var(--text-muted)]">{card.meta}</p>
                  </div>
                </div>
                <ChevronRight className="mt-1 size-4 shrink-0 text-[var(--text-muted)] transition-colors group-hover:text-[var(--text-primary)]" />
              </div>
            );
          })}
        </div>
      </div>
    );
  }

  const currentCard = HUB_CARDS.find((c) => c.id === section);

  return (
    <div className="space-y-3">
      <PageHeader
        showBack
        backLabel="Все настройки"
        onBack={() => setSection(null)}
        title={currentCard?.title ?? "Настройки"}
      />

      {section === "profile" ? <SettingsSecurityPanels /> : null}

      {section === "ui_sound" ? (
        <div className="grid grid-cols-1 gap-3 lg:grid-cols-12">
          {/* Ticker Tape & Accessibility */}
          <div className="space-y-3 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-4 lg:col-span-6">
            <div className="flex items-center gap-2 border-b border-[var(--border-subtle)] pb-2">
              <Radio className="size-4 text-[var(--accent-blue)]" />
              <h3 className="text-[12px] font-semibold uppercase tracking-wider text-[var(--text-primary)]">
                Бегущая строка (Ticker Tape)
              </h3>
            </div>

            <div className="space-y-3 text-[12px]">
              <div>
                <label className="mb-1 block text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                  Режим отображения
                </label>
                <DropSelect
                  value={tickerCfg.mode}
                  onValueChange={(v) => updateTicker({ mode: v as TickerTapeMode })}
                  options={[
                    { value: "mixed", label: "Цены + Срочные новости (по умолчанию)" },
                    { value: "prices", label: "Только цены" },
                    { value: "news", label: "Только новости" },
                  ]}
                />
              </div>

              <div>
                <label className="mb-1 block text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                  Активы в ленте
                </label>
                <DropSelect
                  value={tickerCfg.preset}
                  onValueChange={(v) => updateTicker({ preset: v as TickerTapePreset })}
                  options={[
                    { value: "portfolio", label: "Мой портфель" },
                    { value: "macro", label: "Макро / Индексы (DXY, US10Y, VIX, WTI)" },
                    { value: "crypto", label: "Крипто (BTC, ETH, SOL, BNB, XRP)" },
                    { value: "custom", label: "Пользовательский список тикеров" },
                  ]}
                />
              </div>

              {tickerCfg.preset === "custom" ? (
                <div className="space-y-1.5">
                  <label className="block text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                    Тикеры через запятую
                  </label>
                  <div className="flex gap-2">
                    <input
                      type="text"
                      value={customTickersText}
                      onChange={(e) => setCustomTickersText(e.target.value.toUpperCase())}
                      placeholder="XAUUSD, USTEC, BTCUSD, EURUSD, DXY"
                      className="h-8 flex-1 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2.5 font-mono text-[12px] uppercase outline-none focus:border-[var(--accent-blue)]"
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
                      className="ht-pressable h-8 rounded-[4px] border border-[var(--accent-blue)] bg-[var(--accent-blue)] px-3 text-[11px] font-medium text-white"
                    >
                      Применить
                    </button>
                  </div>
                </div>
              ) : null}

              <div>
                <label className="mb-1 block text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                  Скорость прокрутки (Pause on Hover включён всегда)
                </label>
                <DropSelect
                  value={tickerCfg.speed}
                  onValueChange={(v) => updateTicker({ speed: v as TickerTapeSpeed })}
                  options={[
                    { value: "static", label: "Выкл (Статичная)" },
                    { value: "slow", label: "Медленная (~28 px/сек — комфортная)" },
                    { value: "medium", label: "Средняя (~50 px/сек)" },
                    { value: "fast", label: "Быстрая (~85 px/сек)" },
                  ]}
                />
              </div>

              <div className="border-t border-[var(--border-subtle)] pt-3">
                <label className="mb-1 block text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                  Часовой пояс терминала
                </label>
                <DropSelect
                  value={timezone}
                  onValueChange={(v) => {
                    setTimezone(v);
                    localStorage.setItem("ht_tz", v);
                    notify.success("Часовой пояс сохранён", v);
                  }}
                  options={[
                    { value: "UTC", label: "UTC (Стандарт деска)" },
                    { value: "Asia/Baku", label: "Asia/Baku (UTC+4)" },
                    { value: "Europe/Moscow", label: "Europe/Moscow (UTC+3)" },
                    { value: "Europe/London", label: "Europe/London" },
                    { value: "America/New_York", label: "America/New_York" },
                  ]}
                />
              </div>

              <div className="flex items-center justify-between rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 py-2">
                <div>
                  <div className="text-[12px] font-medium text-[var(--text-primary)]">Минимум анимаций</div>
                  <div className="text-[11px] text-[var(--text-muted)]">
                    Отключить микро-переходы, тиковые вспышки и shimmer
                  </div>
                </div>
                <input
                  type="checkbox"
                  checked={reducedMotion}
                  onChange={(e) => toggleReducedMotion(e.target.checked)}
                  className="size-4 cursor-pointer accent-[var(--accent-blue)]"
                />
              </div>

              <div className="flex items-center justify-between rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 py-2">
                <div>
                  <div className="text-[12px] font-medium text-[var(--text-primary)]">
                    Тактильная отдача трекпада (macOS)
                  </div>
                  <div className="text-[11px] text-[var(--text-muted)]">
                    Force Touch микро-щелчок при привязке алертов, Snapshot, CALC, смене ТФ и Bar Replay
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
                    void setHapticsEnabled(next);
                    if (next) void triggerHaptic("alignment");
                  }}
                  className="size-4 cursor-pointer accent-[var(--accent-blue)]"
                />
              </div>
            </div>
          </div>

          {/* SoundEngine */}
          <div className="space-y-3 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-4 lg:col-span-6">
            <div className="flex items-center justify-between border-b border-[var(--border-subtle)] pb-2">
              <div className="flex items-center gap-2">
                {soundCfg.muted ? (
                  <VolumeX className="size-4 text-[var(--text-muted)]" />
                ) : (
                  <Volume2 className="size-4 text-[var(--bull)]" />
                )}
                <h3 className="text-[12px] font-semibold uppercase tracking-wider text-[var(--text-primary)]">
                  Звуки деска (SoundEngine · Kenney CC0)
                </h3>
              </div>
              <button
                type="button"
                onClick={() => soundEngine.toggleMute()}
                className="ht-pressable h-7 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 text-[11px] font-medium text-[var(--text-primary)]"
              >
                {soundCfg.muted ? "Включить звук" : "Выключить (Mute)"}
              </button>
            </div>

            <div className="space-y-1.5">
              <div className="flex items-center justify-between text-[11px]">
                <span className="text-[var(--text-muted)]">Общая громкость</span>
                <span className="font-mono font-semibold tabular-nums">{Math.round(soundCfg.volume)}%</span>
              </div>
              <input
                type="range"
                min={0}
                max={100}
                value={Math.round(soundCfg.volume)}
                onChange={(e) => soundEngine.setVolume(Number(e.target.value))}
                className="w-full accent-[var(--accent-blue)]"
              />
            </div>

            <div className="divide-y divide-[var(--border-subtle)] rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)]">
              {SOUND_CATEGORIES.map((cat) => {
                const enabled = soundCfg.categories[cat.id];
                return (
                  <div key={cat.id} className="flex items-center justify-between gap-2 px-3 py-2">
                    <label className="flex cursor-pointer items-start gap-2">
                      <input
                        type="checkbox"
                        checked={enabled}
                        onChange={(e) => soundEngine.setCategoryEnabled(cat.id, e.target.checked)}
                        className="mt-0.5 size-3.5 accent-[var(--accent-blue)]"
                      />
                      <div>
                        <div className="text-[12px] font-medium text-[var(--text-primary)]">{cat.label}</div>
                        <div className="text-[11px] text-[var(--text-muted)]">{cat.desc}</div>
                      </div>
                    </label>
                    <button
                      type="button"
                      onClick={() => soundEngine.testCategory(cat.id)}
                      className="ht-pressable inline-flex h-7 shrink-0 items-center gap-1 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-2 text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                    >
                      <Play className="size-3" />
                      <span>Тест</span>
                    </button>
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      ) : null}

      {section === "ai" ? (
        <div className="max-w-2xl space-y-3 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-4 text-[12px]">
          <p className="text-[12px] text-[var(--text-muted)]">
            Все ключи и маршруты ИИ (`FreeLLMAPI` в сети `huseynovlar_webhooks` → `http://freellmapi:3001/v1`, а также
            резервные OpenRouter / Gemini) управляются строго через `/etc/huseynovlar/config.env` на сервере и не
            редактируются из браузера.
          </p>
          <div className="grid grid-cols-1 gap-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3 font-mono text-[11px] sm:grid-cols-2">
            <div>
              <div className="text-[10px] text-[var(--text-muted)]">Основной шлюз</div>
              <div className="font-semibold text-[var(--text-primary)]">http://freellmapi:3001/v1</div>
            </div>
            <div>
              <div className="text-[10px] text-[var(--text-muted)]">Активная модель</div>
              <div className="font-semibold text-[var(--text-primary)]">{aiCfg.model_name || "auto (FreeLLMAPI)"}</div>
            </div>
          </div>
          <div className="flex items-center gap-2 pt-1">
            <AsyncButton
              variant="outline"
              loading={testingAi}
              onClick={handleTestAi}
              className="h-8 gap-1.5 rounded-[4px] text-xs"
            >
              <Play className="size-3.5" />
              Проверить соединение
            </AsyncButton>
          </div>
        </div>
      ) : null}

      {section === "market_keys" ? (
        <div className="space-y-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-4">
          <p className="text-[12px] text-[var(--text-muted)]">
            Все API-ключи провайдеров хранятся строго на сервере в `/etc/huseynovlar/config.env` и не редактируются из
            браузера.
          </p>
          <div className="divide-y divide-[var(--border-subtle)] rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[12px]">
            {marketKeys.map((mk) => (
              <div key={mk.id} className="flex items-center justify-between px-3 py-2">
                <div>
                  <div className="font-medium text-[var(--text-primary)]">{mk.label}</div>
                  <div className="font-mono text-[10px] text-[var(--text-muted)]">{mk.source}</div>
                </div>
                <span
                  className="rounded-[2px] px-2 py-0.5 font-mono text-[10px] font-semibold"
                  style={{
                    color: mk.configured ? "var(--bull)" : "var(--text-muted)",
                    backgroundColor: mk.configured ? "var(--bull-bg)" : "var(--bg-elevated)",
                  }}
                >
                  {mk.configured ? "Подключён" : "Не настроен"}
                </span>
              </div>
            ))}
          </div>
        </div>
      ) : null}

      {section === "telegram" ? (
        <div className="max-w-2xl space-y-3 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-4 text-[12px]">
          <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 py-2 font-mono text-[11px] text-[var(--text-secondary)]">
            Внутренний Webhook (/etc, только чтение): http://huseynovlar-core:8080/internal/webhooks/trading
          </div>
          <div className="space-y-2">
            {[
              { key: "notify_mt5_trades" as const, label: "Сделки и позиции MT5 (Реальные)" },
              { key: "notify_high_impact_news" as const, label: "Срочные новости (High Impact)" },
              { key: "notify_bridge_disconnect" as const, label: "Разрыв связи MT5 Bridge / Watchdog Auto-Heal" },
              { key: "notify_price_alerts" as const, label: "Ценовые, Z-Score и [ДЕМО] алерты" },
            ].map((item) => (
              <label key={item.key} className="flex cursor-pointer items-center justify-between rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 py-2">
                <span>{item.label}</span>
                <input
                  type="checkbox"
                  checked={tgCfg[item.key]}
                  onChange={(e) => setTgCfg((prev) => ({ ...prev, [item.key]: e.target.checked }))}
                  className="size-4 accent-[var(--accent-blue)]"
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
  );
}
