import type { ContextMenuItem } from "@/components/core/ContextMenu";
import { notify } from "@/components/ui/toast";
import { formatHotkeyLabel } from "@/framework/hotkeys";
import { soundEngine } from "@/framework/sound-engine";

export function copyTextWithFeedback(text: string, label = "Скопировано") {
  void navigator.clipboard?.writeText(text);
  soundEngine.play("levelClick");
  notify.success(label, text.length > 64 ? `${text.slice(0, 64)}…` : text);
}

export function triggerAiInspector(prompt: string, entityLabel?: string) {
  window.dispatchEvent(
    new CustomEvent("ht:ai-ask", {
      detail: { prompt, entityLabel },
    }),
  );
}

export function triggerOpenCalc(symbol?: string, price?: number) {
  window.dispatchEvent(new CustomEvent("ht:open-calc", { detail: { symbol, price } }));
}

export function triggerNewAlert(symbol?: string, price?: number) {
  window.dispatchEvent(new CustomEvent("ht:open-alert", { detail: { symbol, price } }));
}

export function triggerOpenResearchNote(detail: {
  symbol?: string;
  robotMagic?: number;
  briefDate?: string;
  snapshotDataUrl?: string;
  priceRef?: number;
  timeframe?: string;
}) {
  window.dispatchEvent(new CustomEvent("ht:open-research-note", { detail }));
}

const COMMODITY_SYMBOLS = new Set(["XAUUSD", "XAGUSD", "USOIL", "UKOIL", "NGAS", "COPPER", "WTI", "BRENT", "GLD"]);

/**
 * 4. Context menu for Asset / ETF rows (Portfolio, Markets, Watchlist, Screener, Treemap, Dashboard)
 */
export function buildAssetContextMenu(opts: {
  symbol: string;
  price?: number;
  inPortfolio?: boolean;
  navigate: (to: string, search?: Record<string, unknown>) => void;
  onTogglePortfolio?: () => void;
}): ContextMenuItem[] {
  const sym = opts.symbol.toUpperCase();
  const isCommodity = COMMODITY_SYMBOLS.has(sym);
  const items: ContextMenuItem[] = [
    {
      id: "open-market",
      label: "Открыть график (Market)",
      onSelect: () => opts.navigate(`/markets/${sym}`),
    },
    {
      id: "open-portfolio",
      label: "Открыть в портфеле (Portfolio)",
      onSelect: () => opts.navigate(`/portfolio/${sym}`),
    },
    {
      id: "open-multichart",
      label: "Открыть в Мультиграфике",
      onSelect: () => opts.navigate("/multichart", { symbol: sym }),
    },
    {
      id: "open-dividends",
      label: "Открыть дивиденды и калькулятор (/dividends)",
      separatorBefore: true,
      onSelect: () => opts.navigate("/dividends", { symbol: sym }),
    },
    {
      id: "etf-overlap",
      label: "Проверить Overlap (ETF → /diversification)",
      onSelect: () => opts.navigate("/diversification", { tab: "overlap", funds: `${sym},SPY` }),
    },
    {
      id: "what-if",
      label: "Проверить в What-If (Диверсификация)",
      onSelect: () => opts.navigate("/diversification", { tab: "whatif", add: sym }),
    },
    {
      id: "valuation",
      label: "Открыть оценку DCF (/valuation)",
      onSelect: () => opts.navigate("/valuation", { symbol: sym }),
    },
    {
      id: "ftd-squeeze",
      label: "Проверить FTD / Short Squeeze",
      onSelect: () => opts.navigate("/markets", { tab: "screener", symbol: sym }),
    },
  ];
  if (isCommodity) {
    items.push({
      id: "commodities",
      label: "Открыть в Сырьевом деске (/commodities)",
      onSelect: () => opts.navigate("/commodities", { symbol: sym }),
    });
  }
  items.push(
    {
      id: "comp",
      label: "Сравнить доходность (COMP)",
      separatorBefore: true,
      onSelect: () => opts.navigate("/seasonality", { tab: "comp", symbols: `${sym},SPY,XAUUSD` }),
    },
    {
      id: "stat-arb",
      label: "Подобрать пару (Стат-арбитраж)",
      onSelect: () => opts.navigate("/stat-arb", { assetA: sym }),
    },
    {
      id: "seasonality",
      label: "Сезонность и Session Edge (SEAS)",
      onSelect: () => opts.navigate("/seasonality", { symbol: sym }),
    },
    {
      id: "alert",
      label: "Поставить алерт…",
      shortcut: formatHotkeyLabel("Alt+A"),
      separatorBefore: true,
      onSelect: () => triggerNewAlert(sym, opts.price),
    },
    {
      id: "calc",
      label: "Рассчитать лот (CALC → /calculators)",
      shortcut: formatHotkeyLabel("Alt+C"),
      onSelect: () => triggerOpenCalc(sym, opts.price),
    },
    {
      id: "toggle-portfolio",
      label: opts.inPortfolio ? "★ Убрать из Моего портфеля" : "★ В Мой портфель",
      onSelect: () => {
        if (opts.onTogglePortfolio) opts.onTogglePortfolio();
        else opts.navigate(`/portfolio/${sym}`);
      },
    },
    {
      id: "copy-ticker-price",
      label: "Копировать тикер и цену",
      shortcut: formatHotkeyLabel("Mod+C"),
      onSelect: () =>
        copyTextWithFeedback(opts.price !== undefined ? `${sym} $${opts.price}` : sym, "Тикер и цена скопированы"),
    },
  );
  return items;
}

/**
 * 5. Context menu for MT5 Position / Deal rows (Accounts, Journal, Analytics)
 */
export function buildDealContextMenu(opts: {
  symbol: string;
  ticket?: string | number;
  brokerId?: string;
  accountId?: string;
  magic?: number;
  rowJson?: Record<string, unknown>;
  navigate: (to: string, search?: Record<string, unknown>) => void;
  onEditNote?: () => void;
  onShowSlippage?: () => void;
}): ContextMenuItem[] {
  return [
    {
      id: "open-chart",
      label: "Открыть актив на графике",
      onSelect: () => opts.navigate(`/markets/${opts.symbol.toUpperCase()}`),
    },
    {
      id: "edit-playbook",
      label: "Редактировать заметку и теги (Playbook)",
      onSelect: () => {
        if (opts.onEditNote) opts.onEditNote();
        else opts.navigate("/journal", { symbol: opts.symbol });
      },
    },
    {
      id: "filter-journal",
      label: "Фильтровать журнал по Брокеру / Счёту / Magic",
      onSelect: () =>
        opts.navigate("/journal", {
          broker: opts.brokerId || undefined,
          account: opts.accountId || undefined,
          magic: opts.magic ?? undefined,
        }),
    },
    {
      id: "exec-quality",
      label: "Показать качество исполнения (Slippage / Ping)",
      onSelect: () => {
        if (opts.onShowSlippage) opts.onShowSlippage();
        else opts.navigate("/analytics", { tab: "execution", magic: opts.magic ?? undefined });
      },
    },
    {
      id: "copy-ticket",
      label: `Скопировать Ticket ${opts.ticket ?? ""}`.trim(),
      separatorBefore: true,
      onSelect: () => copyTextWithFeedback(String(opts.ticket ?? ""), "Ticket скопирован"),
    },
    {
      id: "export-row",
      label: "Экспортировать строку (JSON)",
      onSelect: () => copyTextWithFeedback(JSON.stringify(opts.rowJson ?? opts, null, 2), "Строка скопирована (JSON)"),
    },
  ];
}

/**
 * 6. Context menu for Robot / Bridge rows (/robots)
 */
export function buildRobotContextMenu(opts: {
  name: string;
  symbol: string;
  magic: number;
  isBridge?: boolean;
  navigate: (to: string, search?: Record<string, unknown>) => void;
  onInspectIpc?: () => void;
  onTogglePause?: () => void;
  onOpenBacktest?: () => void;
  onAddCombiner?: () => void;
  onShowKeyOrSet?: () => void;
  onSendDockerDrop?: () => void;
  onEdit?: () => void;
}): ContextMenuItem[] {
  return [
    {
      id: "open-zones",
      label: "Открыть график актива с Зонами MT5",
      onSelect: () => opts.navigate(`/markets/${(opts.symbol || "XAUUSD").toUpperCase()}`, { zones: "1" }),
    },
    {
      id: "ep-ipc",
      label: "Открыть инспектор ep_ipc",
      onSelect: () => opts.onInspectIpc?.(),
    },
    {
      id: "kill-switch",
      label: "Поставить на паузу / Kill Switch (2FA)",
      danger: true,
      onSelect: () => opts.onTogglePause?.(),
    },
    {
      id: "backtest",
      label: "Открыть Бэктест и Дрифт",
      separatorBefore: true,
      onSelect: () => opts.onOpenBacktest?.(),
    },
    {
      id: "combiner",
      label: "Добавить в Multi-Backtest Combiner",
      onSelect: () => opts.onAddCombiner?.(),
    },
    {
      id: "exec-quality",
      label: "Открыть Качество исполнения (Execution Quality)",
      onSelect: () => opts.navigate("/analytics", { tab: "execution", magic: opts.magic }),
    },
    {
      id: "research-note",
      label: "Добавить заметку (Research Notes)",
      onSelect: () => triggerOpenResearchNote({ symbol: opts.symbol, robotMagic: opts.magic }),
    },
    ...(opts.isBridge
      ? [
          {
            id: "show-set",
            label: "Показать ключ / Скачать .set (для Моста)",
            separatorBefore: true,
            onSelect: () => opts.onShowKeyOrSet?.(),
          },
        ]
      : []),
    {
      id: "docker-drop",
      label: "Отправить .set / Ключ в Docker Drop",
      onSelect: () => opts.onSendDockerDrop?.(),
    },
    {
      id: "edit-robot",
      label: "Редактировать",
      separatorBefore: true,
      onSelect: () => opts.onEdit?.(),
    },
    {
      id: "filter-magic",
      label: "Фильтровать Журнал и Аналитику по Magic",
      onSelect: () => opts.navigate("/journal", { magic: opts.magic }),
    },
    {
      id: "copy-magic",
      label: `Скопировать Magic Number (${opts.magic})`,
      onSelect: () => copyTextWithFeedback(String(opts.magic), "Magic Number скопирован"),
    },
  ];
}

/**
 * 7. Context menu for News items and Calendar events
 */
export function buildNewsEventContextMenu(opts: {
  title: string;
  symbol?: string;
  url?: string;
  navigate: (to: string) => void;
  onRemind15m?: () => void;
}): ContextMenuItem[] {
  return [
    ...(opts.symbol
      ? [
          {
            id: "open-ticker",
            label: `Открыть ${opts.symbol} на графике`,
            onSelect: () => opts.navigate(`/markets/${opts.symbol!.toUpperCase()}`),
          },
        ]
      : []),
    ...(opts.url
      ? [
          {
            id: "open-source",
            label: "Открыть первоисточник ↗",
            onSelect: () => window.open(opts.url, "_blank", "noopener,noreferrer"),
          },
        ]
      : []),
    {
      id: "remind-15m",
      label: "Напомнить за 15 мин (Telegram + Звук)",
      onSelect: () => {
        if (opts.onRemind15m) opts.onRemind15m();
        else notify.success("Напоминание установлено", `${opts.title} — за 15 мин (Telegram + Звук)`);
      },
    },
    {
      id: "ask-ai",
      label: "Отправить новость в AI Обзор",
      onSelect: () => triggerAiInspector(`Оцени влияние на рынок: ${opts.title}`, opts.symbol),
    },
    {
      id: "copy-news",
      label: "Скопировать заголовок и ссылку",
      separatorBefore: true,
      onSelect: () => copyTextWithFeedback(opts.url ? `${opts.title}\n${opts.url}` : opts.title, "Скопировано"),
    },
  ];
}

/**
 * 8. Context menu for Stat-Arb pairs (/stat-arb)
 */
export function buildStatArbPairContextMenu(opts: {
  assetA: string;
  assetB: string;
  navigate: (to: string, search?: Record<string, unknown>) => void;
  onPinGrid?: () => void;
  onSendTelegram?: () => void;
}): ContextMenuItem[] {
  const pair = `${opts.assetA}/${opts.assetB}`;
  return [
    { id: "pin-4grid", label: "Закрепить в 4-Grid", onSelect: () => opts.onPinGrid?.() },
    {
      id: "z-alert",
      label: "Поставить Z-Score алерт",
      onSelect: () => triggerNewAlert(pair),
    },
    {
      id: "open-both",
      label: "Открыть обе ноги в Мультиграфике",
      onSelect: () => opts.navigate("/multichart", { symbols: `${opts.assetA},${opts.assetB}` }),
    },
    {
      id: "dollar-neutral",
      label: "Рассчитать Dollar-Neutral объём",
      onSelect: () => triggerOpenCalc(opts.assetA),
    },
    {
      id: "tg-card",
      label: "Отправить карточку в Telegram",
      separatorBefore: true,
      onSelect: () => {
        if (opts.onSendTelegram) opts.onSendTelegram();
        else notify.success("Отправлено в Telegram", `Карточка пары ${pair}`);
      },
    },
  ];
}

/**
 * 9. Context menu for Macro / Ownership / Analytics charts & tables
 */
export function buildAnalyticsWidgetContextMenu(opts: {
  title: string;
  onAddWidget?: () => void;
  onSnapshot?: () => void;
  onExportCsv?: () => void;
  onResetZoom?: () => void;
}): ContextMenuItem[] {
  return [
    {
      id: "add-dash",
      label: "Добавить как виджет на Dashboard",
      onSelect: () => {
        if (opts.onAddWidget) opts.onAddWidget();
        else notify.success("Виджет добавлен", `${opts.title} закреплён на Dashboard`);
      },
    },
    {
      id: "snapshot-png",
      label: "Сделать снимок графика (Snapshot PNG)",
      shortcut: formatHotkeyLabel("Alt+S"),
      onSelect: () => opts.onSnapshot?.(),
    },
    {
      id: "ask-ai",
      label: "Спросить AI Обзор по этому графику (/ws/ai)",
      onSelect: () => triggerAiInspector(`Проанализируй метрику/график: ${opts.title}`, opts.title),
    },
    {
      id: "export-csv",
      label: "Экспортировать данные в CSV",
      separatorBefore: true,
      onSelect: () => opts.onExportCsv?.(),
    },
    ...(opts.onResetZoom
      ? [{ id: "reset-zoom", label: "Сбросить масштаб", onSelect: () => opts.onResetZoom?.() }]
      : []),
  ];
}

/**
 * 10. Context menu for Treasury & Onchain rows (/treasury, /onchain)
 */
export function buildTreasuryContextMenu(opts: {
  addressOrTx: string;
  explorerUrl?: string;
  balanceUsd?: number;
  onMarkSelfTransfer?: () => void;
}): ContextMenuItem[] {
  return [
    ...(opts.explorerUrl
      ? [
          {
            id: "explorer",
            label: "Открыть транзакцию в эксплорере ↗",
            onSelect: () => window.open(opts.explorerUrl, "_blank", "noopener,noreferrer"),
          },
        ]
      : []),
    {
      id: "copy-hash",
      label: "Копировать Tx Hash / Адрес",
      onSelect: () => copyTextWithFeedback(opts.addressOrTx, "Адрес / Hash скопирован"),
    },
    {
      id: "self-transfer",
      label: "Пометить как внутренний перевод (SELF_TRANSFER)",
      onSelect: () => opts.onMarkSelfTransfer?.(),
    },
    ...(opts.balanceUsd !== undefined
      ? [
          {
            id: "copy-usd",
            label: `Скопировать баланс ($${opts.balanceUsd.toLocaleString("en-US", { maximumFractionDigits: 2 })})`,
            separatorBefore: true,
            onSelect: () => copyTextWithFeedback(`$${opts.balanceUsd!.toFixed(2)}`, "Баланс скопирован"),
          },
        ]
      : []),
  ];
}

/**
 * 11. Context menu for BMAP (/bmap)
 */
export function buildBmapContextMenu(opts: {
  entityId?: string;
  coords?: string;
  country?: string;
  commoditySymbol?: string;
  navigate: (to: string, search?: Record<string, unknown>) => void;
  onShowRoute?: () => void;
  onShowStrait?: () => void;
  onShowStorm?: () => void;
  onOpenCountryDossier?: () => void;
  onResetWorld?: () => void;
}): ContextMenuItem[] {
  return [
    { id: "route", label: "Показать полный маршрут судна / борта", onSelect: () => opts.onShowRoute?.() },
    { id: "strait", label: "Показать статистику пролива (IMF PortWatch)", onSelect: () => opts.onShowStrait?.() },
    { id: "storm", label: "Показать трек урагана / шторма (NOAA NHC)", onSelect: () => opts.onShowStorm?.() },
    {
      id: "country",
      label: `Открыть Досье страны${opts.country ? ` (${opts.country})` : ""}`,
      onSelect: () => opts.onOpenCountryDossier?.(),
    },
    {
      id: "commodity",
      label: `Открыть сырьевой график (${opts.commoditySymbol || "USOIL"})`,
      separatorBefore: true,
      onSelect: () => opts.navigate(`/markets/${opts.commoditySymbol || "USOIL"}`),
    },
    {
      id: "copy-coords",
      label: "Копировать MMSI / ICAO24 и координаты",
      onSelect: () => copyTextWithFeedback(`${opts.entityId ?? ""} ${opts.coords ?? ""}`.trim(), "Координаты скопированы"),
    },
    {
      id: "reset-world",
      label: "Сбросить вид на Весь мир",
      separatorBefore: true,
      onSelect: () => opts.onResetWorld?.(),
    },
  ];
}

/**
 * 13. Context menu for /diversification
 */
export function buildDiversificationContextMenu(opts: {
  symbol: string;
  onCompareOverlap: () => void;
  onAddWhatIf: () => void;
  onOpenNport: () => void;
  onCalcRebalance: () => void;
  onDownloadPdf: () => void;
}): ContextMenuItem[] {
  return [
    { id: "cmp-ov", label: `Сравнить ${opts.symbol} с… (Overlap)`, onSelect: opts.onCompareOverlap },
    { id: "add-whatif", label: "Добавить в What-If симулятор", onSelect: opts.onAddWhatIf },
    { id: "open-nport", label: "Открыть полный состав SEC N-PORT", onSelect: opts.onOpenNport },
    {
      id: "rebal-buyonly",
      label: "Рассчитать ордера ребалансировки (Buy-Only)",
      separatorBefore: true,
      onSelect: opts.onCalcRebalance,
    },
    {
      id: "pdf",
      label: "Скачать PDF-отчёт",
      shortcut: formatHotkeyLabel("Mod+P"),
      onSelect: opts.onDownloadPdf,
    },
    {
      id: "ai-div",
      label: "Спросить AI Обзор по этой сборке (/ws/ai)",
      onSelect: () => triggerAiInspector(`Оцени диверсификацию и риски сборки с участием ${opts.symbol}`, opts.symbol),
    },
  ];
}

/**
 * 14. Context menu for /briefs
 */
export function buildBriefContextMenu(opts: {
  periodKey: string;
  onCompareDiff: () => void;
  onDownloadPdf: () => void;
  onSendTelegram: () => void;
  onEditNote: () => void;
}): ContextMenuItem[] {
  return [
    { id: "diff", label: "Сравнить с другим периодом (Side-by-Side Diff)", onSelect: opts.onCompareDiff },
    { id: "pdf", label: "Скачать PDF", shortcut: formatHotkeyLabel("Mod+P"), onSelect: opts.onDownloadPdf },
    { id: "tg", label: "Отправить в Telegram", onSelect: opts.onSendTelegram },
    { id: "note", label: "Добавить/редактировать заметку трейдера", separatorBefore: true, onSelect: opts.onEditNote },
  ];
}

/**
 * 15. Context menu for Docker containers (/infrastructure)
 */
export function buildDockerContainerContextMenu(opts: {
  name: string;
  autoHealEnabled?: boolean;
  onDockerDrop: () => void;
  onSendSetBridge: () => void;
  onRotateDropToken: () => void;
  onToggleAutoHeal: () => void;
  onOpenLogs: () => void;
  onRestart2FA: () => void;
}): ContextMenuItem[] {
  return [
    { id: "drop", label: "Передать файл / текст (Huseynovlar Docker Drop)", onSelect: opts.onDockerDrop },
    { id: "set-1click", label: "Отправить .set MT5 Bridge в 1 клик", onSelect: opts.onSendSetBridge },
    { id: "drop-token", label: "Показать / Перевыпустить Drop Token (2FA)", onSelect: opts.onRotateDropToken },
    {
      id: "auto-heal",
      label: opts.autoHealEnabled ? "Выкл Auto-Heal (Watchdog)" : "Вкл Auto-Heal (Watchdog)",
      separatorBefore: true,
      onSelect: opts.onToggleAutoHeal,
    },
    { id: "logs", label: "Открыть логи", onSelect: opts.onOpenLogs },
    { id: "restart", label: "Перезапустить (2FA)", danger: true, separatorBefore: true, onSelect: opts.onRestart2FA },
  ];
}

/**
 * 16. Context menu for Dashboard widgets
 */
export function buildDashboardWidgetContextMenu(opts: {
  title: string;
  editMode: boolean;
  onConfigure: () => void;
  onOpenFull?: () => void;
  onDuplicate: () => void;
  onRemove: () => void;
  onToggleEditMode: () => void;
}): ContextMenuItem[] {
  return [
    { id: "cfg", label: "Настроить виджет (⚙)", onSelect: opts.onConfigure },
    ...(opts.onOpenFull ? [{ id: "full", label: "Открыть полный раздел →", onSelect: opts.onOpenFull }] : []),
    { id: "dup", label: "Дублировать виджет", onSelect: opts.onDuplicate },
    {
      id: "del",
      label: "Удалить виджет",
      shortcut: formatHotkeyLabel("Mod+Z"),
      danger: true,
      separatorBefore: true,
      onSelect: opts.onRemove,
    },
    {
      id: "edit",
      label: opts.editMode ? "Выключить режим редактирования Dashboard" : "Включить режим редактирования Dashboard",
      separatorBefore: true,
      onSelect: opts.onToggleEditMode,
    },
  ];
}

/**
 * 17–20. Context menu builders ready for Chunk 8/9 pages (/dividends, /valuation, /commodities, /calculators)
 */
export function buildDividendsContextMenu(opts: {
  symbol: string;
  navigate: (to: string, search?: Record<string, unknown>) => void;
  onDownloadPdf?: () => void;
}): ContextMenuItem[] {
  return [
    { id: "drip", label: "Открыть в авто-калькуляторе DRIP", onSelect: () => opts.navigate("/dividends", { tab: "drip", symbol: opts.symbol }) },
    { id: "goal", label: "Добавить в Goal Planner", onSelect: () => opts.navigate("/dividends", { tab: "goal", symbol: opts.symbol }) },
    { id: "ex-alert", label: "Поставить алерт на Ex-Dividend Date", onSelect: () => triggerNewAlert(opts.symbol) },
    { id: "chart", label: "Открыть график актива", onSelect: () => opts.navigate(`/markets/${opts.symbol}`) },
    { id: "pdf", label: "Скачать дивидендный план PDF", shortcut: formatHotkeyLabel("Mod+P"), separatorBefore: true, onSelect: () => opts.onDownloadPdf?.() },
    { id: "ai", label: "Спросить AI Обзор (/ws/ai)", onSelect: () => triggerAiInspector(`Оцени безопасность дивидендов ${opts.symbol}`, opts.symbol) },
  ];
}

export function buildValuationContextMenu(opts: {
  symbol: string;
  navigate: (to: string, search?: Record<string, unknown>) => void;
  onDownloadPdf?: () => void;
}): ContextMenuItem[] {
  return [
    { id: "rv", label: "Сравнить с конкурентами (RV)", onSelect: () => opts.navigate("/valuation", { tab: "rv", symbol: opts.symbol }) },
    { id: "10k-diff", label: "Запустить 10-K Risk Diff (AI)", onSelect: () => triggerAiInspector(`Сравни 10-K Risk Factors для ${opts.symbol}`, opts.symbol) },
    { id: "ftd", label: "Проверить FTD / Short Squeeze", onSelect: () => opts.navigate("/valuation", { tab: "ftd", symbol: opts.symbol }) },
    { id: "div", label: "Открыть дивиденды (/dividends)", onSelect: () => opts.navigate("/dividends", { symbol: opts.symbol }) },
    { id: "pdf", label: "Скачать Tear Sheet PDF", shortcut: formatHotkeyLabel("Mod+P"), separatorBefore: true, onSelect: () => opts.onDownloadPdf?.() },
  ];
}

export function buildCommoditiesContextMenu(opts: {
  symbol: string;
  navigate: (to: string, search?: Record<string, unknown>) => void;
  onAddWidget?: () => void;
}): ContextMenuItem[] {
  return [
    { id: "chart", label: "Открыть график актива", onSelect: () => opts.navigate(`/markets/${opts.symbol}`) },
    { id: "bmap", label: "Открыть проливы и ураганы на BMAP", onSelect: () => opts.navigate("/bmap", { layer: "maritime" }) },
    { id: "widget", label: "Добавить как виджет на Dashboard", onSelect: () => opts.onAddWidget?.() },
    { id: "alert", label: "Поставить алерт", onSelect: () => triggerNewAlert(opts.symbol) },
    { id: "ai", label: "Спросить AI Обзор (/ws/ai)", onSelect: () => triggerAiInspector(`Сырьевой обзор по ${opts.symbol}`, opts.symbol) },
  ];
}

export function buildCalculatorContextMenu(opts: {
  resultText: string;
  symbol?: string;
  navigate: (to: string) => void;
  onSavePreset?: () => void;
  onReset?: () => void;
}): ContextMenuItem[] {
  return [
    { id: "copy", label: "Копировать результат (Copied ✓)", onSelect: () => copyTextWithFeedback(opts.resultText, "Copied ✓") },
    { id: "save", label: "Сохранить пресет расчёта", onSelect: () => opts.onSavePreset?.() },
    ...(opts.symbol ? [{ id: "chart", label: "Открыть график актива", onSelect: () => opts.navigate(`/markets/${opts.symbol}`) }] : []),
    { id: "reset", label: "Сбросить значения", separatorBefore: true, onSelect: () => opts.onReset?.() },
  ];
}

export function buildConsoleContextMenu(opts: {
  command: string;
  outputText: string;
  route?: string;
  navigate: (to: string) => void;
  onRepeat: () => void;
  onSaveMacro: () => void;
  onClear: () => void;
}): ContextMenuItem[] {
  return [
    { id: "repeat", label: `Повторить: ${opts.command}`, onSelect: opts.onRepeat },
    { id: "macro", label: "Сохранить как макрос", onSelect: opts.onSaveMacro },
    ...(opts.route ? [{ id: "full", label: "Открыть в полном разделе →", onSelect: () => opts.navigate(opts.route!) }] : []),
    { id: "copy", label: "Копировать вывод", onSelect: () => copyTextWithFeedback(opts.outputText, "Вывод скопирован") },
    { id: "clear", label: "Очистить консоль", danger: true, separatorBefore: true, onSelect: opts.onClear },
  ];
}
