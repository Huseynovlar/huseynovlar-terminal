import { useCallback, useEffect, useMemo, useState } from "react";

import {
  ArrowDown,
  ArrowUp,
  Check,
  GripVertical,
  Plus,
  RotateCcw,
  Search,
  Settings,
  SlidersHorizontal,
  Undo2,
  X,
} from "lucide-react";

import { AssetIcon, DropSelect, TerminalModal, TerminalSkeleton } from "@/components/core";
import { notify } from "@/components/ui/toast";
import { apiRequest } from "@/framework/api-client";

export type WidgetCategory = "portfolio" | "market" | "news_macro";

export interface DashboardWidgetInstance {
  instance_id: string;
  widget_type: string;
  x: number;
  y: number;
  w: number;
  h: number;
  config: Record<string, string>;
}

export interface DashboardLayoutPreset {
  id: string;
  name: string;
  is_default: boolean;
  is_active: boolean;
  grid_version: number;
  layout_json: DashboardWidgetInstance[];
}

export interface WidgetCatalogEntry {
  type: string;
  title: string;
  description: string;
  category: WidgetCategory;
  defaultW: number;
  defaultH: number;
  minW: number;
  minH: number;
  supportsSymbol?: boolean;
  supportsPeriod?: boolean;
}

export const WIDGET_CATALOG: WidgetCatalogEntry[] = [
  {
    type: "open_apis_strip",
    title: "Макро-пульс (FedWatch / Cleveland / VIX / BMAP)",
    description: "Живая полоса открытых институциональных API: FedWatch, Cleveland Fed, Cboe VIX и BMAP",
    category: "news_macro",
    defaultW: 12,
    defaultH: 3,
    minW: 6,
    minH: 2,
  },
  {
    type: "kpi_strip",
    title: "KPI-полоса (Баланс / Эквити / PnL / Винрейт / Роботы)",
    description: "Компактная 6-ячеечная сводка портфеля, плавающего/дневного PnL, Win Rate и статуса роботов",
    category: "portfolio",
    defaultW: 12,
    defaultH: 2,
    minW: 6,
    minH: 2,
  },
  {
    type: "sessions_timeline",
    title: "Торговые сессии (24ч UTC)",
    description: "Таймлайн мировых торговых сессий (Азия / Лондон / Нью-Йорк) с текущим временем UTC",
    category: "market",
    defaultW: 4,
    defaultH: 3,
    minW: 3,
    minH: 3,
  },
  {
    type: "macro_events",
    title: "Макро-события (Топ-3)",
    description: "Ближайшие 3 макро-события с прогнозом, прошлым значением и обратным отсчётом",
    category: "news_macro",
    defaultW: 4,
    defaultH: 4,
    minW: 3,
    minH: 4,
  },
  {
    type: "net_worth_dd",
    title: "Совокупный капитал + Daily DD Guard",
    description: "MT5 + Ончейн-кошельки ($ USD) и шкала дневного лимита просадки",
    category: "portfolio",
    defaultW: 3,
    defaultH: 4,
    minW: 3,
    minH: 4,
  },
  {
    type: "open_risk_guard",
    title: "Концентрация риска (Open Risk Guard)",
    description: "Открытые позиции, плавающий PnL и текущий риск портфеля",
    category: "portfolio",
    defaultW: 3,
    defaultH: 4,
    minW: 3,
    minH: 4,
  },
  {
    type: "equity_curve",
    title: "Кривая доходности (Equity / PnL)",
    description: "Динамика капитала с выбором периода и валютой $",
    category: "portfolio",
    defaultW: 8,
    defaultH: 7,
    minW: 4,
    minH: 6,
    supportsPeriod: true,
  },
  {
    type: "accounts_pulse",
    title: "Пульс счетов MT5 и Роботов",
    description: "Живые балансы, эквити, плавающий PnL и статусы подключения счетов и роботов",
    category: "portfolio",
    defaultW: 4,
    defaultH: 7,
    minW: 4,
    minH: 6,
  },
  {
    type: "robots_pulse",
    title: "Сводка роботов и мостов (Live HUD)",
    description: "Активные роботы EA, режимы рынка и задержка heartbeat",
    category: "portfolio",
    defaultW: 6,
    defaultH: 6,
    minW: 4,
    minH: 5,
  },
  {
    type: "diversification_score",
    title: "Диверсификация и Концентрация (Score + Top Exposure)",
    description: "Интегральный индекс диверсификации (0–100), HHI, Effective N и топ-экспозиции ETF",
    category: "portfolio",
    defaultW: 4,
    defaultH: 5,
    minW: 3,
    minH: 5,
  },
  {
    type: "hot_signals",
    title: "Горячие сигналы сейчас (Z-Score + Импульс)",
    description: "Лучшие пары |Z-Score| ≥ 2.0 и аномалии рынка",
    category: "market",
    defaultW: 3,
    defaultH: 4,
    minW: 3,
    minH: 4,
  },
  {
    type: "market_treemap",
    title: "Карта рынка (Treemap)",
    description: "Сектора США и Крипто Топ без белых вспышек на тёмной теме",
    category: "market",
    defaultW: 4,
    defaultH: 7,
    minW: 4,
    minH: 6,
  },
  {
    type: "ticker_kpi",
    title: "KPI-плитка актива (Цена + 24ч %)",
    description: "Компактная плитка по выбранному тикеру со статусом сессии",
    category: "market",
    defaultW: 3,
    defaultH: 3,
    minW: 2,
    minH: 3,
    supportsSymbol: true,
  },
  {
    type: "high_impact_timer",
    title: "Таймер ближайших High-Impact событий",
    description: "Обратный отсчёт до макро-релизов CPI / FOMC / NFP",
    category: "news_macro",
    defaultW: 3,
    defaultH: 4,
    minW: 3,
    minH: 4,
  },
  {
    type: "breaking_news",
    title: "Срочные новости (Live Feed)",
    description: "Живой поток новостей по /ws/news с фильтром",
    category: "news_macro",
    defaultW: 4,
    defaultH: 7,
    minW: 4,
    minH: 6,
  },
  {
    type: "dividend_income",
    title: "Дивидендный доход (Месяц / Год / Ближайший Ex-Date)",
    description: "Прогноз пассивного дохода в $ и ближайшие даты отсечки (/dividends)",
    category: "portfolio",
    defaultW: 4,
    defaultH: 4,
    minW: 3,
    minH: 4,
  },
  {
    type: "commodities_pulse",
    title: "Сырьевой пульс (COMEX + EIA + AGSI+ + GVZ/OVX)",
    description: "Хранилища COMEX, нефть/газ США и ЕС и индексы волатильности (/commodities)",
    category: "news_macro",
    defaultW: 4,
    defaultH: 5,
    minW: 4,
    minH: 5,
  },
  {
    type: "quick_mt5_risk_calc",
    title: "Быстрый калькулятор риска MT5",
    description: "Мгновенный расчёт лота, маржи и R:R с учётом USC ÷ 100 (/calculators)",
    category: "portfolio",
    defaultW: 3,
    defaultH: 5,
    minW: 3,
    minH: 5,
    supportsSymbol: true,
  },
  {
    type: "sec_valuation_risk",
    title: "Оценка и Риски SEC (DCF / FTD / EFTS)",
    description: "Справедливая цена DCF, Short Squeeze FTD и свежие алерты EFTS (/valuation)",
    category: "market",
    defaultW: 4,
    defaultH: 5,
    minW: 4,
    minH: 5,
    supportsSymbol: true,
  },
  {
    type: "mini_console",
    title: "Мини-консоль (Быстрый запуск команд и макросов)",
    description: "Интерактивный ввод команд и кнопок макросов MORNING / DIVTOP (/console)",
    category: "market",
    defaultW: 4,
    defaultH: 4,
    minW: 4,
    minH: 4,
  },
  {
    type: "fear_greed_gauge",
    title: "Крипто-сентимент Fear & Greed (0–100)",
    description: "Спидометр индекса страха и жадности и 7-дневный тренд (/onchain)",
    category: "market",
    defaultW: 3,
    defaultH: 4,
    minW: 3,
    minH: 4,
  },
  {
    type: "bmap_chokepoints",
    title: "BMAP Морские проливы и штормы NOAA",
    description: "Статус ключевых проливов (Ормуз, Суэц, Малакка, Панама) и предупреждения NOAA (/bmap)",
    category: "news_macro",
    defaultW: 4,
    defaultH: 4,
    minW: 3,
    minH: 4,
  },
  {
    type: "external_net_worth",
    title: "Сводка всех счетов (MT5 + Внешние API)",
    description: "Общий капитал и разбивка по счетам MT5, IBKR, Alpaca, Binance, Bybit, OKX (/accounts)",
    category: "portfolio",
    defaultW: 4,
    defaultH: 4,
    minW: 3,
    minH: 4,
  },
  {
    type: "active_alerts",
    title: "Активные алерты и последние срабатывания",
    description: "Ближайшие ценовые алерты и последние 3 срабатывания (/alerts)",
    category: "portfolio",
    defaultW: 4,
    defaultH: 4,
    minW: 3,
    minH: 4,
  },
  {
    type: "mt5_health",
    title: "Здоровье MT5-мостов и Docker Host",
    description: "Статус MT5-мостов, активные роботы EA и загрузка CPU/RAM Docker (/infrastructure)",
    category: "portfolio",
    defaultW: 4,
    defaultH: 4,
    minW: 3,
    minH: 4,
  },
];

const LOCAL_CACHE_KEY = "ht_dashboard_layout_cache_v4";

export const FALLBACK_DEFAULT_WIDGETS: DashboardWidgetInstance[] = [
  { instance_id: "w_kpi_strip", widget_type: "kpi_strip", x: 0, y: 0, w: 12, h: 2, config: {} },
  { instance_id: "w_net_worth", widget_type: "net_worth_dd", x: 0, y: 2, w: 4, h: 4, config: {} },
  { instance_id: "w_open_risk", widget_type: "open_risk_guard", x: 4, y: 2, w: 4, h: 4, config: {} },
  { instance_id: "w_accounts", widget_type: "accounts_pulse", x: 8, y: 2, w: 4, h: 6, config: {} },
  { instance_id: "w_equity", widget_type: "equity_curve", x: 0, y: 6, w: 8, h: 7, config: { period: "30d" } },
  { instance_id: "w_robots", widget_type: "robots_pulse", x: 8, y: 8, w: 4, h: 5, config: {} },
  { instance_id: "w_open_apis", widget_type: "open_apis_strip", x: 0, y: 13, w: 12, h: 3, config: {} },
  { instance_id: "w_sessions", widget_type: "sessions_timeline", x: 0, y: 16, w: 4, h: 6, config: {} },
  { instance_id: "w_macro_events", widget_type: "macro_events", x: 4, y: 16, w: 4, h: 6, config: {} },
  { instance_id: "w_news", widget_type: "breaking_news", x: 8, y: 16, w: 4, h: 6, config: {} },
  { instance_id: "w_treemap", widget_type: "market_treemap", x: 0, y: 22, w: 6, h: 6, config: { segment: "us" } },
  { instance_id: "w_hot_signals", widget_type: "hot_signals", x: 6, y: 22, w: 6, h: 6, config: {} },
  { instance_id: "w_mt5_health", widget_type: "mt5_health", x: 0, y: 28, w: 4, h: 4, config: {} },
  { instance_id: "w_fear_greed", widget_type: "fear_greed_gauge", x: 4, y: 28, w: 4, h: 4, config: {} },
  { instance_id: "w_high_impact", widget_type: "high_impact_timer", x: 8, y: 28, w: 4, h: 4, config: {} },
  { instance_id: "w_commodities", widget_type: "commodities_pulse", x: 0, y: 32, w: 4, h: 5, config: {} },
  { instance_id: "w_bmap_straits", widget_type: "bmap_chokepoints", x: 4, y: 32, w: 4, h: 5, config: {} },
  { instance_id: "w_dividends", widget_type: "dividend_income", x: 8, y: 32, w: 4, h: 5, config: {} },
  { instance_id: "w_ext_net_worth", widget_type: "external_net_worth", x: 0, y: 37, w: 4, h: 4, config: {} },
  { instance_id: "w_active_alerts", widget_type: "active_alerts", x: 4, y: 37, w: 4, h: 4, config: {} },
  { instance_id: "w_mini_console", widget_type: "mini_console", x: 8, y: 37, w: 4, h: 4, config: {} },
  { instance_id: "w_mt5_calc", widget_type: "quick_mt5_risk_calc", x: 0, y: 41, w: 6, h: 5, config: {} },
  { instance_id: "w_sec_val", widget_type: "sec_valuation_risk", x: 6, y: 41, w: 6, h: 5, config: {} },
];

export function readCachedDashboardWidgets(): DashboardWidgetInstance[] {
  if (typeof window === "undefined") return FALLBACK_DEFAULT_WIDGETS;
  try {
    const raw = window.localStorage.getItem(LOCAL_CACHE_KEY);
    if (!raw) return FALLBACK_DEFAULT_WIDGETS;
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) && parsed.length > 0 ? (parsed as DashboardWidgetInstance[]) : FALLBACK_DEFAULT_WIDGETS;
  } catch {
    return FALLBACK_DEFAULT_WIDGETS;
  }
}

function cacheDashboardWidgets(widgets: DashboardWidgetInstance[]) {
  try {
    window.localStorage.setItem(LOCAL_CACHE_KEY, JSON.stringify(widgets));
  } catch {
    // ignore
  }
}

/** Dynamic CLS=0 skeleton generated strictly from the user's cached layout_json widths! */
export function DynamicDashboardSkeleton() {
  const cached = readCachedDashboardWidgets();
  return (
    <div className="space-y-2" aria-hidden="true">
      <TerminalSkeleton className="h-9 w-full" />
      <div className="grid grid-cols-12 gap-2">
        {cached.map((w) => (
          <div
            key={w.instance_id}
            style={{ gridColumn: `span ${Math.max(2, Math.min(12, w.w))} / span ${Math.max(2, Math.min(12, w.w))}` }}
            className="col-span-12 lg:col-auto"
          >
            <TerminalSkeleton height={Math.max(110, w.h * 34)} className="w-full" />
          </div>
        ))}
      </div>
    </div>
  );
}

export function useDashboardLayouts() {
  const [presets, setPresets] = useState<DashboardLayoutPreset[]>([]);
  const [activePresetId, setActivePresetId] = useState<string | null>(null);
  const [widgets, setWidgets] = useState<DashboardWidgetInstance[]>(() => readCachedDashboardWidgets());
  const [draftWidgets, setDraftWidgets] = useState<DashboardWidgetInstance[] | null>(null);
  const [editMode, setEditMode] = useState(false);
  const [undoItem, setUndoItem] = useState<{ widget: DashboardWidgetInstance; index: number } | null>(null);

  const loadPresets = useCallback(async () => {
    try {
      const res = await apiRequest<{ items: DashboardLayoutPreset[] }>("/dashboard/layouts");
      const items = res.items ?? [];
      setPresets(items);
      const active = items.find((p) => p.is_active) ?? items[0];
      if (active) {
        setActivePresetId(active.id);
        let list = active.layout_json?.length ? [...active.layout_json] : FALLBACK_DEFAULT_WIDGETS;
        // Seamless migration for legacy default layouts: keep trading KPIs, risk, and accounts above macro strip
        if (active.is_default) {
          if (!list.some((w) => w.widget_type === "kpi_strip")) {
            const existingTypes = new Set(list.map((w) => w.widget_type));
            const prefix = FALLBACK_DEFAULT_WIDGETS.filter(
              (w) =>
                ["kpi_strip", "net_worth_dd", "open_risk_guard", "accounts_pulse"].includes(w.widget_type) &&
                !existingTypes.has(w.widget_type),
            );
            list = [...prefix, ...list];
          } else if (list[0]?.widget_type === "open_apis_strip") {
            const macroStrip = list[0];
            const rest = list.slice(1);
            const insertAt = Math.min(rest.length, 4);
            list = [...rest.slice(0, insertAt), macroStrip, ...rest.slice(insertAt)];
          }
        }
        setWidgets(list);
        cacheDashboardWidgets(list);
      }
    } catch {
      // keep cached fallback
    }
  }, []);

  useEffect(() => {
    void loadPresets();
  }, [loadPresets]);

  // Listen for Zero-Reload entity.changed + Command Bar events (`EDIT DASHBOARD`, `LAYOUT <name>`)
  useEffect(() => {
    const onEditCmd = () => {
      setDraftWidgets(widgets);
      setEditMode(true);
    };
    const onEntity = (e: Event) => {
      const detail = (e as CustomEvent<{ domain?: string }>).detail;
      if (detail?.domain === "dashboard_layout") {
        void loadPresets();
      }
    };
    window.addEventListener("ht:dashboard-edit-mode", onEditCmd);
    window.addEventListener("ht:entity-changed", onEntity);
    return () => {
      window.removeEventListener("ht:dashboard-edit-mode", onEditCmd);
      window.removeEventListener("ht:entity-changed", onEntity);
    };
  }, [widgets, loadPresets]);

  // Cmd/Ctrl+Z undo deleted widget in Edit Mode
  useEffect(() => {
    if (!editMode || !undoItem) return;
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "z") {
        e.preventDefault();
        setDraftWidgets((prev) => {
          if (!prev) return prev;
          const next = [...prev];
          next.splice(Math.min(undoItem.index, next.length), 0, undoItem.widget);
          return next;
        });
        setUndoItem(null);
      }
    };
    window.addEventListener("keydown", onKey);
    const timer = window.setTimeout(() => setUndoItem(null), 5000);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.clearTimeout(timer);
    };
  }, [editMode, undoItem]);

  const enterEditMode = () => {
    setDraftWidgets(widgets);
    setEditMode(true);
  };

  const cancelEditMode = () => {
    setDraftWidgets(null);
    setEditMode(false);
    setUndoItem(null);
  };

  const saveEditMode = async () => {
    if (!draftWidgets) return;
    setWidgets(draftWidgets);
    cacheDashboardWidgets(draftWidgets);
    setEditMode(false);
    setDraftWidgets(null);
    setUndoItem(null);
    if (activePresetId) {
      try {
        await apiRequest(`/dashboard/layouts/${activePresetId}`, {
          method: "PATCH",
          body: JSON.stringify({ layout_json: draftWidgets }),
        });
        notify.success("Раскладка Dashboard сохранена");
      } catch {
        notify.info("Сохранено локально");
      }
    }
  };

  const resetDefault = async () => {
    try {
      const res = await apiRequest<DashboardLayoutPreset>("/dashboard/layouts/reset-default", { method: "POST" });
      setWidgets(res.layout_json);
      setDraftWidgets(res.layout_json);
      cacheDashboardWidgets(res.layout_json);
      setActivePresetId(res.id);
      notify.success("Раскладка сброшена по умолчанию");
    } catch {
      setWidgets(FALLBACK_DEFAULT_WIDGETS);
      setDraftWidgets(FALLBACK_DEFAULT_WIDGETS);
      cacheDashboardWidgets(FALLBACK_DEFAULT_WIDGETS);
    }
  };

  const activatePreset = async (id: string) => {
    try {
      const res = await apiRequest<DashboardLayoutPreset>(`/dashboard/layouts/${id}/activate`, { method: "POST" });
      setActivePresetId(res.id);
      setWidgets(res.layout_json);
      if (editMode) setDraftWidgets(res.layout_json);
      cacheDashboardWidgets(res.layout_json);
    } catch {
      // ignore
    }
  };

  const createPreset = async (name: string) => {
    const current = draftWidgets ?? widgets;
    const res = await apiRequest<DashboardLayoutPreset>("/dashboard/layouts", {
      method: "POST",
      body: JSON.stringify({ name, layout_json: current, is_active: true }),
    });
    setPresets((prev) => [...prev, res]);
    setActivePresetId(res.id);
    notify.success("Пресет создан", name);
  };

  const currentList = editMode && draftWidgets ? draftWidgets : widgets;

  const addWidget = (entry: WidgetCatalogEntry) => {
    if (currentList.length >= 30) {
      notify.error("Лимит виджетов", "Максимум 30 виджетов на одной раскладке.");
      return;
    }
    const next: DashboardWidgetInstance = {
      instance_id: `w_${entry.type}_${Date.now()}`,
      widget_type: entry.type,
      x: 0,
      y: 99,
      w: entry.defaultW,
      h: entry.defaultH,
      config: entry.supportsSymbol ? { symbol: "XAUUSD" } : {},
    };
    setDraftWidgets([...currentList, next]);
  };

  const removeWidget = (instanceId: string) => {
    const idx = currentList.findIndex((w) => w.instance_id === instanceId);
    if (idx === -1) return;
    const removed = currentList[idx];
    setUndoItem({ widget: removed, index: idx });
    setDraftWidgets(currentList.filter((w) => w.instance_id !== instanceId));
  };

  const moveWidget = (instanceId: string, delta: -1 | 1) => {
    const idx = currentList.findIndex((w) => w.instance_id === instanceId);
    const target = idx + delta;
    if (idx === -1 || target < 0 || target >= currentList.length) return;
    const next = [...currentList];
    [next[idx], next[target]] = [next[target], next[idx]];
    setDraftWidgets(next);
  };

  const resizeWidgetWidth = (instanceId: string, w: number) => {
    setDraftWidgets(currentList.map((item) => (item.instance_id === instanceId ? { ...item, w } : item)));
  };

  const updateWidgetConfig = (instanceId: string, config: Record<string, string>) => {
    setDraftWidgets(currentList.map((item) => (item.instance_id === instanceId ? { ...item, config } : item)));
  };

  return {
    presets,
    activePresetId,
    widgets: currentList,
    editMode,
    undoItem,
    restoreUndo: () => {
      if (!undoItem || !draftWidgets) return;
      const next = [...draftWidgets];
      next.splice(Math.min(undoItem.index, next.length), 0, undoItem.widget);
      setDraftWidgets(next);
      setUndoItem(null);
    },
    enterEditMode,
    cancelEditMode,
    saveEditMode,
    resetDefault,
    activatePreset,
    createPreset,
    addWidget,
    removeWidget,
    moveWidget,
    resizeWidgetWidth,
    updateWidgetConfig,
  };
}

export function DashboardEditToolbar({
  editMode,
  presets,
  activePresetId,
  activeWidgets = [],
  undoItem,
  onEnterEdit,
  onCancel,
  onSave,
  onReset,
  onActivatePreset,
  onCreatePreset,
  onAddWidget,
  onRestoreUndo,
}: {
  editMode: boolean;
  presets: DashboardLayoutPreset[];
  activePresetId: string | null;
  activeWidgets?: DashboardWidgetInstance[];
  undoItem: { widget: DashboardWidgetInstance; index: number } | null;
  onEnterEdit: () => void;
  onCancel: () => void;
  onSave: () => void;
  onReset: () => void;
  onActivatePreset: (id: string) => void;
  onCreatePreset: (name: string) => Promise<void>;
  onAddWidget: (entry: WidgetCatalogEntry) => void;
  onRestoreUndo: () => void;
}) {
  const [catalogOpen, setCatalogOpen] = useState(false);
  const [catalogSearch, setCatalogSearch] = useState("");
  const [catalogCat, setCatalogCat] = useState<"all" | WidgetCategory>("all");
  const [presetModalOpen, setPresetModalOpen] = useState(false);
  const [presetName, setPresetName] = useState("");

  const widgetCounts = useMemo(() => {
    const map: Record<string, number> = {};
    for (const w of activeWidgets) {
      map[w.widget_type] = (map[w.widget_type] ?? 0) + 1;
    }
    return map;
  }, [activeWidgets]);

  const filteredCatalog = useMemo(() => {
    const q = catalogSearch.trim().toLowerCase();
    return WIDGET_CATALOG.filter((item) => {
      if (catalogCat !== "all" && item.category !== catalogCat) return false;
      if (!q) return true;
      return item.title.toLowerCase().includes(q) || item.description.toLowerCase().includes(q);
    });
  }, [catalogSearch, catalogCat]);

  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5">
        <div className="flex flex-wrap items-center gap-1.5">
          {presets.length > 0 ? (
            <div className="flex items-center gap-1">
              {presets
                .filter((p, idx, arr) => {
                  const norm = p.name.trim().toLowerCase();
                  if (norm === "home" && arr.some((other) => other.name.trim().toLowerCase() === "основной")) {
                    return p.id === activePresetId;
                  }
                  return arr.findIndex((o) => o.name.trim().toLowerCase() === norm) === idx;
                })
                .map((p) => {
                  const displayName = p.name.trim().toUpperCase() === "HOME" ? "Торговый экран" : p.name;
                  return (
                    <button
                      key={p.id}
                      type="button"
                      onClick={() => onActivatePreset(p.id)}
                      className={`h-8 rounded-[4px] border px-3 text-[12px] font-medium transition-colors ${
                        p.id === activePresetId
                          ? "border-[var(--color-primary)] bg-[var(--color-primary)] text-white"
                          : "border-[var(--border-subtle)] bg-[var(--bg-toolbar)] text-[var(--text-secondary)] hover:border-[var(--border-active)] hover:text-[var(--text-primary)]"
                      }`}
                    >
                      {displayName}
                    </button>
                  );
                })}
            </div>
          ) : null}

          {editMode ? (
            <>
              <button
                type="button"
                onClick={() => setCatalogOpen(true)}
                className="ht-pressable inline-flex h-8 items-center gap-1.5 rounded-[4px] border border-[var(--color-primary)] bg-[var(--color-primary)] px-3 text-[12px] font-medium text-white"
              >
                <Plus className="size-3.5" />
                Добавить виджет
              </button>
              <button
                type="button"
                onClick={() => setPresetModalOpen(true)}
                className="ht-pressable inline-flex h-8 items-center gap-1.5 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-3 text-[12px] font-medium text-[var(--text-primary)] hover:border-[var(--border-active)]"
              >
                + Новый пресет
              </button>
              <button
                type="button"
                onClick={onReset}
                className="ht-pressable inline-flex h-8 items-center gap-1.5 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-3 text-[12px] font-medium text-[var(--text-secondary)] hover:border-[var(--border-active)] hover:text-[var(--text-primary)]"
              >
                <RotateCcw className="size-3.5" />
                Сбросить
              </button>
            </>
          ) : null}
        </div>

        <div className="flex items-center gap-1.5">
          {editMode && undoItem ? (
            <button
              type="button"
              onClick={onRestoreUndo}
              className="ht-feed-enter inline-flex h-8 items-center gap-1.5 rounded-[4px] border border-[var(--color-warning)] bg-[var(--bg-toolbar)] px-3 text-[12px] font-medium text-[var(--color-warning)]"
            >
              <Undo2 className="size-3.5" />
              Отменить удаление (⌘Z)
            </button>
          ) : null}

          {editMode ? (
            <>
              <button
                type="button"
                onClick={onCancel}
                className="ht-pressable h-8 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 text-[12px] font-medium text-[var(--text-secondary)] hover:border-[var(--border-active)] hover:text-[var(--text-primary)]"
              >
                Отмена
              </button>
              <button
                type="button"
                onClick={onSave}
                className="ht-pressable inline-flex h-8 items-center gap-1.5 rounded-[4px] border border-[var(--color-profit)] bg-[var(--color-profit)] px-3 text-[12px] font-medium text-white"
              >
                <Check className="size-3.5" />
                Сохранить
              </button>
            </>
          ) : (
            <button
              type="button"
              onClick={onEnterEdit}
              className="ht-pressable inline-flex h-8 items-center gap-1.5 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-3 text-[12px] font-medium text-[var(--text-secondary)] hover:border-[var(--border-active)] hover:text-[var(--text-primary)]"
            >
              <SlidersHorizontal className="size-3.5" />
              Настроить
            </button>
          )}
        </div>
      </div>

      {/* Widget Catalog Modal */}
      <TerminalModal
        open={catalogOpen}
        onClose={() => setCatalogOpen(false)}
        size="lg"
        title="Каталог виджетов Dashboard"
        icon={<Plus className="size-4" />}
      >
        <div className="space-y-3">
          <div className="flex flex-wrap items-center gap-2">
            <div className="flex min-w-[200px] flex-1 items-center gap-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5">
              <Search className="size-3.5 text-[var(--text-secondary)]" />
              <input
                type="text"
                value={catalogSearch}
                onChange={(e) => setCatalogSearch(e.target.value)}
                placeholder="Поиск виджета…"
                className="w-full bg-transparent text-[12px] outline-none"
              />
            </div>
            <div className="flex gap-1">
              {[
                { id: "all", label: "Все" },
                { id: "portfolio", label: "Портфель и Риски" },
                { id: "market", label: "Графики и Рынок" },
                { id: "news_macro", label: "Новости и Макро" },
              ].map((cat) => (
                <button
                  key={cat.id}
                  type="button"
                  onClick={() => setCatalogCat(cat.id as "all" | WidgetCategory)}
                  className={`h-[var(--control-sm)] rounded-[4px] border px-2 text-[11px] font-medium ${
                    catalogCat === cat.id
                      ? "border-[var(--color-primary)] bg-[var(--color-primary)] text-white"
                      : "border-[var(--border-subtle)] bg-[var(--bg-toolbar)] text-[var(--text-secondary)]"
                  }`}
                >
                  {cat.label}
                </button>
              ))}
            </div>
          </div>

          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            {filteredCatalog.map((item) => {
              const count = widgetCounts[item.type] ?? 0;
              return (
                <div
                  key={item.type}
                  className="flex items-start justify-between gap-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-3"
                >
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-[12px] font-semibold text-[var(--text-primary)]">{item.title}</span>
                      {count > 0 ? (
                        <span className="rounded-[2px] border border-[var(--color-profit)]/40 bg-[var(--bg-flash-up)] px-1.5 py-0.5 font-mono text-[9.5px] font-semibold text-[var(--color-profit)]">
                          Добавлено ({count})
                        </span>
                      ) : null}
                    </div>
                    <div className="mt-0.5 text-[11px] text-[var(--text-secondary)]">{item.description}</div>
                    <div className="mt-1 font-mono text-[10px] text-[var(--text-secondary)]">
                      Ширина: {item.defaultW}/12
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      onAddWidget(item);
                      setCatalogOpen(false);
                    }}
                    className="ht-pressable shrink-0 rounded-[4px] border border-[var(--color-primary)] bg-[var(--color-primary)] px-2.5 py-1 text-[11px] font-medium text-white"
                  >
                    + Добавить
                  </button>
                </div>
              );
            })}
          </div>
        </div>
      </TerminalModal>

      {/* New Preset Modal */}
      <TerminalModal
        open={presetModalOpen}
        onClose={() => setPresetModalOpen(false)}
        size="sm"
        title="Новый пресет раскладки"
        footer={
          <>
            <button
              type="button"
              onClick={() => setPresetModalOpen(false)}
              className="h-8 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 text-[12px]"
            >
              Отмена
            </button>
            <button
              type="button"
              disabled={!presetName.trim()}
              onClick={() => {
                void onCreatePreset(presetName.trim()).then(() => {
                  setPresetName("");
                  setPresetModalOpen(false);
                });
              }}
              className="h-8 rounded-[4px] border border-[var(--color-primary)] bg-[var(--color-primary)] px-3 text-[12px] font-medium text-white disabled:opacity-45"
            >
              Создать
            </button>
          </>
        }
      >
        <input
          type="text"
          value={presetName}
          onChange={(e) => setPresetName(e.target.value)}
          placeholder="Например: Скальпинг XAU/USTEC"
          className="h-8 w-full rounded-[4px] border border-[var(--border-active)] bg-[var(--bg-surface)] px-2.5 text-[12px] outline-none focus:border-[var(--color-primary)]"
        />
      </TerminalModal>
    </>
  );
}

/** Edit-mode chrome wrapper around each widget */
export function EditableWidgetFrame({
  widget,
  editMode,
  isFirst,
  isLast,
  onMove,
  onResizeW,
  onUpdateConfig,
  onRemove,
  children,
}: {
  widget: DashboardWidgetInstance;
  editMode: boolean;
  isFirst: boolean;
  isLast: boolean;
  onMove: (delta: -1 | 1) => void;
  onResizeW: (w: number) => void;
  onUpdateConfig: (config: Record<string, string>) => void;
  onRemove: () => void;
  children: React.ReactNode;
}) {
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [symbolDraft, setSymbolDraft] = useState(widget.config.symbol ?? "XAUUSD");
  const [titleDraft, setTitleDraft] = useState(widget.config.customTitle ?? "");
  const [catalogOptions, setCatalogOptions] = useState<Array<{ value: string; label: string; group?: string }>>([
    { value: "XAUUSD", label: "XAUUSD · Золото", group: "Металлы" },
    { value: "XAGUSD", label: "XAGUSD · Серебро", group: "Металлы" },
    { value: "USTEC", label: "USTEC · Nasdaq 100", group: "Индексы" },
    { value: "US500", label: "US500 · S&P 500", group: "Индексы" },
    { value: "USOIL", label: "USOIL · WTI Crude", group: "Сырьё" },
    { value: "UKOIL", label: "UKOIL · Brent Crude", group: "Сырьё" },
    { value: "NG", label: "NG · Природный газ", group: "Сырьё" },
    { value: "BTCUSD", label: "BTCUSD · Bitcoin", group: "Крипто" },
    { value: "ETHUSD", label: "ETHUSD · Ethereum", group: "Крипто" },
    { value: "SOLUSD", label: "SOLUSD · Solana", group: "Крипто" },
    { value: "EURUSD", label: "EURUSD · Euro / USD", group: "Форекс" },
    { value: "GBPUSD", label: "GBPUSD · Pound / USD", group: "Форекс" },
    { value: "DXY", label: "DXY · Индекс доллара", group: "Индексы" },
    { value: "NVDA", label: "NVDA · NVIDIA Corp", group: "Акции" },
    { value: "AAPL", label: "AAPL · Apple Inc", group: "Акции" },
    { value: "SPY", label: "SPY · SPDR S&P 500 ETF", group: "ETF" },
    { value: "QQQ", label: "QQQ · Invesco QQQ", group: "ETF" },
  ]);
  const meta = WIDGET_CATALOG.find((c) => c.type === widget.widget_type);

  useEffect(() => {
    if (!settingsOpen || !meta?.supportsSymbol) return;
    let active = true;
    void apiRequest<{ items?: Array<{ symbol?: string; code?: string; name?: string; asset_class?: string }> }>(
      "/assets/tickers?limit=200",
    )
      .then((res) => {
        if (!active || !Array.isArray(res.items) || res.items.length === 0) return;
        setCatalogOptions((prev) => {
          const map = new Map(prev.map((o) => [o.value, o]));
          for (const it of res.items ?? []) {
            const sym = String(it.symbol || it.code || "").toUpperCase();
            if (!sym || map.has(sym)) continue;
            map.set(sym, {
              value: sym,
              label: it.name ? `${sym} · ${it.name}` : sym,
              group: it.asset_class || undefined,
            });
          }
          return Array.from(map.values());
        });
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [settingsOpen, meta?.supportsSymbol]);

  if (!editMode) {
    return <div className="h-full">{children}</div>;
  }

  return (
    <>
      <div className="flex h-full flex-col rounded-[4px] border border-dashed border-[var(--color-primary)] bg-[var(--bg-surface)]">
        <div className="flex items-center justify-between gap-1 border-b border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2 py-1 text-[10px]">
          <div className="flex min-w-0 items-center gap-1 text-[var(--text-secondary)]">
            <GripVertical className="size-3 shrink-0" />
            <span className="truncate font-semibold">{widget.config.customTitle || meta?.title || widget.widget_type}</span>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            <div className="w-20">
              <DropSelect
                value={String(widget.w)}
                onValueChange={(v) => onResizeW(Number(v))}
                options={[
                  { value: "3", label: "3/12" },
                  { value: "4", label: "4/12" },
                  { value: "6", label: "6/12" },
                  { value: "8", label: "8/12" },
                  { value: "12", label: "12/12" },
                ]}
                className="h-6 px-1.5 text-[10px]"
              />
            </div>
            <button
              type="button"
              disabled={isFirst}
              onClick={() => onMove(-1)}
              className="inline-flex size-6 items-center justify-center rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] disabled:opacity-30"
              title="Выше"
            >
              <ArrowUp className="size-3" />
            </button>
            <button
              type="button"
              disabled={isLast}
              onClick={() => onMove(1)}
              className="inline-flex size-6 items-center justify-center rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] disabled:opacity-30"
              title="Ниже"
            >
              <ArrowDown className="size-3" />
            </button>
            <button
              type="button"
              onClick={() => setSettingsOpen(true)}
              className="inline-flex size-6 items-center justify-center rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)]"
              title="Настройки виджета"
            >
              <Settings className="size-3" />
            </button>
            <button
              type="button"
              onClick={onRemove}
              className="inline-flex size-6 items-center justify-center rounded-[4px] border border-[var(--color-loss)]/50 bg-[var(--bg-flash-down)] text-[var(--color-loss)]"
              title="Удалить виджет"
            >
              <X className="size-3" />
            </button>
          </div>
        </div>
        <div className="min-h-0 flex-1">{children}</div>
      </div>

      <TerminalModal
        open={settingsOpen}
        onClose={() => setSettingsOpen(false)}
        size="sm"
        title="Настройки виджета"
        footer={
          <>
            <button
              type="button"
              onClick={() => setSettingsOpen(false)}
              className="h-8 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 text-[12px]"
            >
              Отмена
            </button>
            <button
              type="button"
              onClick={() => {
                onUpdateConfig({ ...widget.config, symbol: symbolDraft.toUpperCase(), customTitle: titleDraft.trim() });
                setSettingsOpen(false);
              }}
              className="h-8 rounded-[4px] border border-[var(--color-primary)] bg-[var(--color-primary)] px-3 text-[12px] font-medium text-white"
            >
              Применить
            </button>
          </>
        }
      >
        <div className="space-y-3 text-[12px]">
          <div>
            <label className="mb-1 block text-[10px] font-semibold uppercase text-[var(--text-secondary)]">
              Заголовок виджета
            </label>
            <input
              type="text"
              value={titleDraft}
              onChange={(e) => setTitleDraft(e.target.value)}
              placeholder={meta?.title}
              className="h-8 w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 text-[12px]"
            />
          </div>
          {meta?.supportsSymbol ? (
            <div>
              <label className="mb-1 flex items-center gap-1.5 text-[10px] font-semibold uppercase text-[var(--text-secondary)]">
                <AssetIcon symbol={symbolDraft} size={14} />
                <span>Актив / Тикер (поиск по каталогу)</span>
              </label>
              <DropSelect
                value={symbolDraft}
                onValueChange={(v) => setSymbolDraft(v.toUpperCase())}
                options={catalogOptions}
                searchable
                searchPlaceholder="Поиск тикера (XAUUSD, BTC, NVDA...)"
                placeholder="Выберите тикер"
              />
            </div>
          ) : null}
        </div>
      </TerminalModal>
    </>
  );
}
