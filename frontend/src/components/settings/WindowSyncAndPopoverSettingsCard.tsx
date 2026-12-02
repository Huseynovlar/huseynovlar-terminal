import { useCallback, useEffect, useState } from "react";

import { Link2, Plus, Trash2 } from "lucide-react";

import { AssetIcon, DropSelect } from "@/components/core";
import { notify } from "@/components/ui/toast";
import { apiRequest } from "@/framework/api-client";
import { formatAccountWithBroker } from "@/lib/account-label";
import { DEFAULT_POPOVER_CONFIG, type PopoverConfig, type PopoverMetricKey } from "@/routes/popover";

const SYNC_GROUPS: Array<{ id: "none" | "blue" | "green" | "amber" | "purple"; label: string; color: string }> = [
  { id: "none", label: "Нет", color: "var(--text-muted)" },
  { id: "blue", label: "Синий", color: "var(--accent-blue)" },
  { id: "green", label: "Зелёный", color: "var(--bull)" },
  { id: "amber", label: "Оранжевый", color: "var(--accent-amber)" },
  { id: "purple", label: "Фиолетовый", color: "#8B5CF6" },
];

const METRIC_LABELS: Array<{ id: PopoverMetricKey; label: string }> = [
  { id: "balance", label: "Баланс" },
  { id: "equity", label: "Эквити" },
  { id: "pnl_today", label: "PnL сегодня" },
  { id: "daily_dd", label: "Daily DD" },
  { id: "floating_pnl", label: "Плавающий PnL" },
  { id: "open_positions", label: "Позиции" },
];

const DEFAULT_TICKERS = [
  { value: "XAUUSD", label: "XAUUSD · Золото" },
  { value: "XAGUSD", label: "XAGUSD · Серебро" },
  { value: "USTEC", label: "USTEC · Nasdaq 100" },
  { value: "US500", label: "US500 · S&P 500" },
  { value: "USOIL", label: "USOIL · WTI Crude" },
  { value: "UKOIL", label: "UKOIL · Brent Crude" },
  { value: "BTCUSD", label: "BTCUSD · Bitcoin" },
  { value: "ETHUSD", label: "ETHUSD · Ethereum" },
  { value: "EURUSD", label: "EURUSD · Euro / USD" },
  { value: "DXY", label: "DXY · Индекс доллара" },
  { value: "SPY", label: "SPY · SPDR S&P 500 ETF" },
  { value: "NVDA", label: "NVDA · NVIDIA Corp" },
];

export function WindowSyncAndPopoverSettingsCard() {
  const [syncGroup, setSyncGroup] = useState<"none" | "blue" | "green" | "amber" | "purple">("none");
  const [popoverCfg, setPopoverCfg] = useState<PopoverConfig>(DEFAULT_POPOVER_CONFIG);
  const [tickerToAdd, setTickerToAdd] = useState("");
  const [accountOptions, setAccountOptions] = useState<Array<{ value: string; label: string }>>([
    { value: "live", label: "Все LIVE счета" },
    { value: "demo", label: "Все DEMO счета" },
    { value: "all", label: "Все счета (LIVE + DEMO)" },
  ]);

  useEffect(() => {
    let active = true;
    void apiRequest<{
      preferences?: {
        window_sync_group?: string;
        popover_config?: Partial<PopoverConfig>;
      };
    }>("/profile/preferences")
      .then((res) => {
        if (!active) return;
        const grp = res.preferences?.window_sync_group;
        if (grp && ["none", "blue", "green", "amber", "purple"].includes(grp)) {
          setSyncGroup(grp as typeof syncGroup);
        }
        const pc = res.preferences?.popover_config;
        if (pc && typeof pc === "object") {
          setPopoverCfg({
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

    void apiRequest<{
      accounts?: Array<{ id: string; name?: string; mt5_login?: string; broker_name?: string; display_label?: string }>;
    }>("/accounts/summary?env=all")
      .then((res) => {
        if (!active || !Array.isArray(res.accounts)) return;
        setAccountOptions([
          { value: "live", label: "Все LIVE счета" },
          { value: "demo", label: "Все DEMO счета" },
          { value: "all", label: "Все счета (LIVE + DEMO)" },
          ...res.accounts.map((a) => ({
            value: `account:${a.id}`,
            label: a.display_label || formatAccountWithBroker(a),
          })),
        ]);
      })
      .catch(() => {});

    return () => {
      active = false;
    };
  }, []);

  const saveSyncGroup = useCallback(async (grp: "none" | "blue" | "green" | "amber" | "purple") => {
    setSyncGroup(grp);
    window.dispatchEvent(new CustomEvent("ht:ticker-group-changed", { detail: { group: grp } }));
    try {
      await apiRequest("/profile/preferences", {
        method: "PATCH",
        body: JSON.stringify({ preferences: { window_sync_group: grp } }),
      });
      notify.success("Синхронизация окон сохранена");
    } catch {
      // ignore
    }
  }, []);

  const savePopoverCfg = useCallback(async (next: PopoverConfig) => {
    setPopoverCfg(next);
    try {
      await apiRequest("/profile/preferences", {
        method: "PATCH",
        body: JSON.stringify({ preferences: { popover_config: next } }),
      });
      notify.success("Настройки Menu Bar Popover сохранены");
    } catch {
      // ignore
    }
  }, []);

  return (
    <div className="space-y-4 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-4 lg:col-span-12">
      <div className="flex items-center gap-2 border-b border-[var(--border-subtle)] pb-2">
        <Link2 className="size-4 text-[var(--accent-blue)]" />
        <h3 className="text-[12px] font-semibold uppercase tracking-wider text-[var(--text-primary)]">
          Синхронизация окон и Menu Bar Popover (PostgreSQL)
        </h3>
      </div>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        {/* Window Color Sync */}
        <div className="space-y-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3">
          <div className="text-[12px] font-semibold text-[var(--text-primary)]">
            Цветовая синхронизация тикера между окнами
          </div>
          <div className="text-[11px] text-[var(--text-muted)]">
            Иконка в шапке появляется автоматически при открытии 2+ окон терминала (Desktop Tauri).
          </div>
          <div className="flex flex-wrap gap-1.5 pt-1">
            {SYNC_GROUPS.map((g) => (
              <button
                key={g.id}
                type="button"
                onClick={() => void saveSyncGroup(g.id)}
                className={`ht-pressable inline-flex h-7 items-center gap-1.5 rounded-[4px] border px-2.5 text-[11px] font-medium ${
                  syncGroup === g.id
                    ? "border-[var(--accent-blue)] bg-[var(--bg-elevated)] text-[var(--text-primary)]"
                    : "border-[var(--border-subtle)] bg-[var(--bg-panel)] text-[var(--text-secondary)]"
                }`}
              >
                <span className="size-2 rounded-full" style={{ backgroundColor: g.color }} />
                <span>{g.label}</span>
              </button>
            ))}
          </div>
        </div>

        {/* Menu Bar Popover */}
        <div className="space-y-2.5 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3">
          <div className="text-[12px] font-semibold text-[var(--text-primary)]">
            Содержимое Menu Bar Popover (/popover)
          </div>

          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <div>
              <div className="mb-1 text-[10px] uppercase text-[var(--text-muted)]">Счёт / Режим</div>
              <DropSelect
                value={popoverCfg.mode}
                onValueChange={(val) => void savePopoverCfg({ ...popoverCfg, mode: val })}
                options={accountOptions}
                className="h-7 text-[11px]"
              />
            </div>

            <div>
              <div className="mb-1 text-[10px] uppercase text-[var(--text-muted)]">
                Тикеры ({popoverCfg.symbols.length}/6)
              </div>
              <div className="flex items-center gap-1">
                <div className="min-w-0 flex-1">
                  <DropSelect
                    value={tickerToAdd}
                    onValueChange={(val) => setTickerToAdd(val)}
                    options={DEFAULT_TICKERS.filter((o) => !popoverCfg.symbols.includes(o.value))}
                    placeholder="Добавить тикер..."
                    searchable
                    className="h-7 text-[11px]"
                  />
                </div>
                <button
                  type="button"
                  disabled={!tickerToAdd || popoverCfg.symbols.length >= 6}
                  onClick={() => {
                    if (!tickerToAdd || popoverCfg.symbols.length >= 6) return;
                    const sym = tickerToAdd.toUpperCase();
                    if (!popoverCfg.symbols.includes(sym)) {
                      void savePopoverCfg({ ...popoverCfg, symbols: [...popoverCfg.symbols, sym].slice(0, 6) });
                    }
                    setTickerToAdd("");
                  }}
                  className="ht-pressable inline-flex h-7 items-center justify-center rounded-[4px] border border-[var(--accent-blue)] bg-[var(--accent-blue)] px-2 text-white disabled:opacity-40"
                >
                  <Plus className="size-3.5" />
                </button>
              </div>
            </div>
          </div>

          <div className="flex flex-wrap gap-1">
            {popoverCfg.symbols.map((sym) => (
              <span
                key={sym}
                className="inline-flex items-center gap-1 rounded-[2px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-1.5 py-0.5 font-mono text-[10px]"
              >
                <AssetIcon symbol={sym} size={12} />
                <span>{sym}</span>
                <button
                  type="button"
                  onClick={() => {
                    if (popoverCfg.symbols.length <= 1) return;
                    void savePopoverCfg({
                      ...popoverCfg,
                      symbols: popoverCfg.symbols.filter((s) => s !== sym),
                    });
                  }}
                  className="text-[var(--text-muted)] hover:text-[var(--bear)]"
                >
                  <Trash2 className="size-2.5" />
                </button>
              </span>
            ))}
          </div>

          <div className="flex flex-wrap gap-1 pt-0.5">
            {METRIC_LABELS.map((m) => {
              const active = popoverCfg.metrics.includes(m.id);
              return (
                <button
                  key={m.id}
                  type="button"
                  onClick={() => {
                    const next = active
                      ? popoverCfg.metrics.filter((x) => x !== m.id)
                      : [...popoverCfg.metrics, m.id].slice(-3);
                    if (next.length === 0) return;
                    void savePopoverCfg({ ...popoverCfg, metrics: next });
                  }}
                  className={`rounded-[2px] border px-2 py-0.5 text-[10px] font-medium ${
                    active
                      ? "border-[var(--accent-blue)] bg-[var(--accent-blue)] text-white"
                      : "border-[var(--border-subtle)] bg-[var(--bg-panel)] text-[var(--text-secondary)]"
                  }`}
                >
                  {m.label}
                </button>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
}
