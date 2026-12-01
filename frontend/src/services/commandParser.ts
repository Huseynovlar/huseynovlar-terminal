export type ParsedCommand =
  | { kind: "ticker"; symbol: string; mode: "market" | "portfolio"; timeframe?: string }
  | { kind: "stat_arb"; symA?: string; symB?: string }
  | { kind: "multi"; symbols?: string[]; timeframes?: string[] }
  | { kind: "news"; query: string }
  | { kind: "alert_price"; symbol: string; price: number }
  | { kind: "alert_arb"; symA: string; symB: string; zScore: number }
  | { kind: "alerts_open" }
  | { kind: "note"; symbol: string; text: string }
  | { kind: "route"; path: string; label: string; search?: Record<string, string> }
  | { kind: "calc"; symbol?: string }
  | { kind: "scanner" }
  | { kind: "theme"; mode?: "dark" | "light" }
  | { kind: "mute"; muted?: boolean }
  | { kind: "privacy" }
  | { kind: "lock" }
  | { kind: "edit_dashboard" }
  | { kind: "layout"; name: string }
  | { kind: "awake"; enabled: boolean }
  | { kind: "help" }
  | { kind: "unknown"; raw: string };

export interface CommandHint {
  code: string;
  syntax: string;
  description: string;
  category:
    | "Графики и Рынок"
    | "Портфель и Дивиденды"
    | "Оценка и SEC"
    | "Сырьё, Макро и BMAP"
    | "Счета, Роботы и Риски"
    | "ИИ и Система";
}

const TIMEFRAMES = new Set(["M1", "M5", "M15", "M30", "H1", "H4", "D1", "W1", "MN"]);

export const SECTION_ROUTES: Record<string, { path: string; label: string; search?: Record<string, string> }> = {
  // Core & Portfolio
  DASH: { path: "/dashboard", label: "Главная панель" },
  HOME: { path: "/dashboard", label: "Главная панель" },
  PORT: { path: "/portfolio", label: "Мой портфель" },
  ASSETS: { path: "/portfolio", label: "Мой портфель" },
  MARKETS: { path: "/markets", label: "Справочник рынков" },
  TICKERS: { path: "/markets", label: "Справочник рынков" },
  SCREENER: { path: "/markets", label: "Скринер аномалий", search: { tab: "screener" } },
  SCAN: { path: "/markets", label: "Скринер аномалий", search: { tab: "screener" } },

  // Charts & Market Analytics
  MC: { path: "/multichart", label: "Мультиграфик" },
  MULTI: { path: "/multichart", label: "Мультиграфик" },
  SPLIT: { path: "/multichart", label: "Мультиграфик" },
  HEAT: { path: "/heatmap", label: "Карта рынка (Treemap)" },
  HEATMAP: { path: "/heatmap", label: "Карта рынка (Treemap)" },
  TREEMAP: { path: "/heatmap", label: "Карта рынка (Treemap)" },
  FXC: { path: "/heatmap", label: "Сила валют (FXC)", search: { tab: "fxc" } },
  RRG: { path: "/heatmap", label: "Ротация секторов (RRG)", search: { tab: "rrg" } },
  ARB: { path: "/stat-arb", label: "Стат. арбитраж и Спреды" },
  ONCHAIN: { path: "/onchain", label: "Деривативы и Ончейн" },
  FNG: { path: "/onchain", label: "Crypto Fear & Greed", search: { tab: "fng" } },

  // Diversification & Dividends
  DIVERSIFY: { path: "/diversification", label: "Диверсификация и ETF" },
  XRAY: { path: "/diversification", label: "Portfolio Look-Through", search: { tab: "xray" } },
  BACKTEST: { path: "/diversification", label: "Portfolio Backtester", search: { tab: "backtest" } },
  REBALANCE: { path: "/diversification", label: "Buy-Only Rebalance", search: { tab: "rebalance" } },
  DIV: { path: "/dividends", label: "Дивиденды и Пассивный доход" },
  DIVIDENDS: { path: "/dividends", label: "Дивиденды и Пассивный доход" },

  // Valuation, SEC & Ownership
  VAL: { path: "/valuation", label: "Оценка акций и Отчёты SEC" },
  DCF: { path: "/valuation", label: "DCF Оценка акций" },
  OWN: { path: "/ownership", label: "Владение и Фонды (13F)" },
  "13F": { path: "/ownership", label: "Владение и Фонды (13F)" },

  // Commodities, Macro & BMAP
  COMMODITIES: { path: "/commodities", label: "Сырьё и Физические рынки" },
  COMEX: { path: "/commodities", label: "Хранилища COMEX", search: { tab: "comex" } },
  EIA: { path: "/commodities", label: "Запасы нефти и газа (EIA)", search: { tab: "eia" } },
  AGSI: { path: "/commodities", label: "Газ Европы (AGSI+)", search: { tab: "agsi" } },
  MACRO: { path: "/macro", label: "Макро, Облигации и COT" },
  COT: { path: "/macro", label: "Отчёты CFTC COT", search: { tab: "cot" } },
  LIQ: { path: "/macro", label: "Net Fed Liquidity", search: { tab: "liquidity" } },
  FEDWATCH: { path: "/macro", label: "FedWatch (FOMC)", search: { tab: "fedwatch" } },
  GDPNOW: { path: "/macro", label: "GDPNow", search: { tab: "gdpnow" } },
  CPI: { path: "/macro", label: "Инфляция Cleveland Fed", search: { tab: "cpi" } },
  VIX: { path: "/macro", label: "Волатильность Cboe (VIX/GVZ/OVX)", search: { tab: "vol" } },
  GVZ: { path: "/commodities", label: "Волатильность золота (GVZ)", search: { tab: "vol" } },
  OVX: { path: "/commodities", label: "Волатильность нефти (OVX)", search: { tab: "vol" } },
  TIC: { path: "/macro", label: "Держатели госдолга США (TIC)", search: { tab: "tic" } },
  CARRY: { path: "/macro", label: "FX Carry Matrix", search: { tab: "carry" } },
  BMAP: { path: "/bmap", label: "Глобальная карта (BMAP)" },

  // Accounts, Robots, Risk, Briefs & Infra
  ACC: { path: "/accounts", label: "Счета и Брокеры" },
  ACCOUNTS: { path: "/accounts", label: "Счета и Брокеры" },
  EXEC: { path: "/accounts", label: "Качество исполнения (Execution)", search: { tab: "execution" } },
  EA: { path: "/robots", label: "Торговые роботы" },
  ROBOTS: { path: "/robots", label: "Торговые роботы" },
  COMBINER: { path: "/robots", label: "Multi-Backtest Combiner", search: { tab: "combiner" } },
  JRN: { path: "/journal", label: "Журнал сделок" },
  JOURNAL: { path: "/journal", label: "Журнал сделок" },
  PLAYBOOK: { path: "/journal", label: "Торговый Playbook", search: { tab: "playbook" } },
  TRES: { path: "/treasury", label: "Казна и переводы" },
  TREASURY: { path: "/treasury", label: "Казна и переводы" },
  RISK: { path: "/analytics", label: "Аналитика и риски" },
  ANALYTICS: { path: "/analytics", label: "Аналитика и риски" },
  KELLY: { path: "/analytics", label: "Risk Budget & Kelly Guard", search: { tab: "kelly" } },
  PAPER: { path: "/portfolio", label: "Демо / Ручной портфель", search: { tab: "paper" } },
  BONDS: { path: "/calculators", label: "Bond Ladder & YTM", search: { tab: "bonds" } },
  BRIEFS: { path: "/briefs", label: "Отчёты дня (EOD Desk Brief)" },
  ALERTS: { path: "/alerts", label: "Центр алертов" },
  NEWS: { path: "/news", label: "Лента новостей" },
  CAL: { path: "/calendars", label: "Календари" },
  CALENDARS: { path: "/calendars", label: "Календари" },
  OPEX: { path: "/calendars", label: "Праздники и Экспирации (OPEX)", search: { tab: "opex" } },
  CALCULATORS: { path: "/calculators", label: "Центр калькуляторов" },
  INFRA: { path: "/infrastructure", label: "Инфраструктура MT5" },
  DOCKER: { path: "/infrastructure", label: "Docker-контейнеры", search: { tab: "docker" } },
  BACKUP: { path: "/infrastructure", label: "Бэкап PostgreSQL", search: { tab: "backup" } },
  CONSOLE: { path: "/console", label: "Командная консоль" },
  SET: { path: "/settings", label: "Настройки" },
  SETTINGS: { path: "/settings", label: "Настройки" },
  ABOUT: { path: "/settings/about", label: "О приложении" },
  ERRORS: { path: "/settings/errors", label: "Журнал ошибок и диагностика" },
  LOGS: { path: "/settings/errors", label: "Журнал ошибок и диагностика" },
  DOWNLOAD: { path: "/download", label: "Скачать десктоп-приложение" },
};

/** Commands that support both direct (`DCF AAPL`) and reversed (`AAPL DCF`) argument order. */
const REVERSIBLE_COMMANDS = new Set([
  "DCF",
  "VAL",
  "RV",
  "DIFF",
  "FTD",
  "DIV",
  "DRIP",
  "OWN",
  "13F",
  "SEAS",
  "GEX",
  "OMON",
  "NOTES",
  "CALC",
  "PORT",
  "GP",
  "CHART",
]);

export const COMMAND_HINTS: CommandHint[] = [
  // Графики и Рынок
  { code: "TICKER", syntax: "<TICKER> [TF]", description: "Открыть график и стакан актива (напр. XAUUSD M5)", category: "Графики и Рынок" },
  { code: "MC", syntax: "MC <T1> <T2>", description: "Мультиграфик (2×2 / 3×2)", category: "Графики и Рынок" },
  { code: "COMP", syntax: "COMP <T1> <T2>", description: "Сравнение доходности активов", category: "Графики и Рынок" },
  { code: "FORMULA", syntax: "FORMULA <expr>", description: "Синтетический график (напр. FORMULA XAUUSD/XAGUSD)", category: "Графики и Рынок" },
  { code: "SEAS", syntax: "SEAS <TICKER>", description: "Сезонность актива", category: "Графики и Рынок" },
  { code: "FXC", syntax: "FXC", description: "Матрица силы валют", category: "Графики и Рынок" },
  { code: "RRG", syntax: "RRG", description: "Ротация секторов (RRG)", category: "Графики и Рынок" },
  { code: "HEATMAP", syntax: "HEATMAP", description: "Карта рынка (Treemap)", category: "Графики и Рынок" },
  { code: "SCREENER", syntax: "SCREENER", description: "Скринер аномалий (RVOL / ATR)", category: "Графики и Рынок" },

  // Портфель и Дивиденды
  { code: "PORT", syntax: "PORT", description: "Мой портфель (/portfolio)", category: "Портфель и Дивиденды" },
  { code: "OVERLAP", syntax: "OVERLAP <ETF1> <ETF2>", description: "Пересечение активов ETF (2–6 фондов)", category: "Портфель и Дивиденды" },
  { code: "DIVERSIFY", syntax: "DIVERSIFY / XRAY", description: "Portfolio Look-Through и концентрация", category: "Портфель и Дивиденды" },
  { code: "BACKTEST", syntax: "BACKTEST", description: "Portfolio Backtester", category: "Портфель и Дивиденды" },
  { code: "REBALANCE", syntax: "REBALANCE", description: "Buy-Only Trade List", category: "Портфель и Дивиденды" },
  { code: "DIV", syntax: "DIV [TICKER]", description: "Дивиденды и авто-калькулятор (поддерживает KO DIV)", category: "Портфель и Дивиденды" },
  { code: "DRIP", syntax: "DRIP <TICKER>", description: "Симулятор реинвестирования дивидендов", category: "Портфель и Дивиденды" },
  { code: "GOAL", syntax: "GOAL <SUM>", description: "Обратный Goal Planner (напр. GOAL 1000)", category: "Портфель и Дивиденды" },

  // Оценка и SEC
  { code: "DCF", syntax: "DCF <TICKER>", description: "Авто-DCF оценка по SEC XBRL (или AAPL DCF)", category: "Оценка и SEC" },
  { code: "RV", syntax: "RV <TICKER>", description: "Сравнение конкурентов (Relative Valuation)", category: "Оценка и SEC" },
  { code: "DIFF", syntax: "DIFF <TICKER>", description: "10-K Risk Diff через AI", category: "Оценка и SEC" },
  { code: "FTD", syntax: "FTD <TICKER>", description: "Short Squeeze / Failure-to-Deliver", category: "Оценка и SEC" },
  { code: "SEC", syntax: "SEC <запрос>", description: "Полнотекстовый поиск по отчётам SEC EFTS", category: "Оценка и SEC" },
  { code: "OWN", syntax: "OWN <TICKER>", description: "Граф капитала и фонды (13F)", category: "Оценка и SEC" },
  { code: "SANCTIONS", syntax: "SANCTIONS <имя>", description: "Санкционный скринер OpenSanctions", category: "Оценка и SEC" },
  { code: "LOBBY", syntax: "LOBBY <компания>", description: "Лоббизм в Сенате США (US Senate LDA)", category: "Оценка и SEC" },

  // Сырьё, Макро и BMAP
  { code: "COMMODITIES", syntax: "COMMODITIES", description: "Сырьё и физические рынки", category: "Сырьё, Макро и BMAP" },
  { code: "COMEX", syntax: "COMEX", description: "Хранилища золота и серебра COMEX", category: "Сырьё, Макро и BMAP" },
  { code: "EIA", syntax: "EIA / AGSI", description: "Запасы нефти и газа США / Европы", category: "Сырьё, Макро и BMAP" },
  { code: "MACRO", syntax: "MACRO", description: "Макроэкономика, Облигации и COT", category: "Сырьё, Макро и BMAP" },
  { code: "LIQ", syntax: "LIQ", description: "Net Fed Liquidity + NY Fed SOMA/Repo", category: "Сырьё, Макро и BMAP" },
  { code: "FEDWATCH", syntax: "FEDWATCH", description: "Вероятности ставок FOMC", category: "Сырьё, Макро и BMAP" },
  { code: "GDPNOW", syntax: "GDPNOW", description: "Прогноз ВВП США Atlanta Fed", category: "Сырьё, Макро и BMAP" },
  { code: "CPI", syntax: "CPI", description: "Ежедневный прогноз инфляции Cleveland Fed", category: "Сырьё, Макро и BMAP" },
  { code: "VIX", syntax: "VIX / GVZ / OVX", description: "Индексы волатильности Cboe", category: "Сырьё, Макро и BMAP" },
  { code: "ARB", syntax: "ARB <T1> <T2>", description: "Стат. арбитраж и Z-Score", category: "Сырьё, Макро и BMAP" },
  { code: "GEX", syntax: "GEX <BTC|ETH>", description: "Crypto GEX (Zero-Gamma / Call-Put Walls)", category: "Сырьё, Макро и BMAP" },
  { code: "BMAP", syntax: "BMAP [запрос]", description: "Глобальная карта потоков (суда, авиа, проливы)", category: "Сырьё, Макро и BMAP" },

  // Счета, Роботы и Риски
  { code: "ACCOUNTS", syntax: "ACCOUNTS", description: "Счета MT5 и Брокеры", category: "Счета, Роботы и Риски" },
  { code: "ROBOTS", syntax: "ROBOTS", description: "Торговые роботы и Мосты MT5", category: "Счета, Роботы и Риски" },
  { code: "EXEC", syntax: "EXEC", description: "Качество исполнения (Slippage / Ping)", category: "Счета, Роботы и Риски" },
  { code: "DRIFT", syntax: "DRIFT <MAGIC>", description: "Live vs Backtest Drift робота", category: "Счета, Роботы и Риски" },
  { code: "KILL SWITCH", syntax: "KILL SWITCH", description: "Экстренная пауза роботов (2FA)", category: "Счета, Роботы и Риски" },
  { code: "JOURNAL", syntax: "JOURNAL", description: "Журнал сделок (MAE/MFE, R-Multiple)", category: "Счета, Роботы и Риски" },
  { code: "TREASURY", syntax: "TREASURY", description: "Казна, переводы и ончейн-кошельки", category: "Счета, Роботы и Риски" },
  { code: "ANALYTICS", syntax: "ANALYTICS", description: "Аналитика риска (Sharpe / VaR / DD)", category: "Счета, Роботы и Риски" },
  { code: "ALERTS", syntax: "ALERTS", description: "Центр алертов (/alerts)", category: "Счета, Роботы и Риски" },
  { code: "ALERT", syntax: "ALERT <SYM> <PRICE>", description: "Создать ценовой алерт", category: "Счета, Роботы и Риски" },
  { code: "NEWS", syntax: "NEWS [запрос]", description: "Лента новостей с фильтром", category: "Счета, Роботы и Риски" },
  { code: "CAL", syntax: "CAL / OPEX", description: "Календари (Макро, Отчёты, Праздники, OPEX)", category: "Счета, Роботы и Риски" },
  { code: "CALC", syntax: "CALC [TICKER]", description: "Калькулятор риска и лота MT5", category: "Счета, Роботы и Риски" },
  { code: "DOCKER", syntax: "DOCKER / DROP", description: "Инфраструктура MT5 и Docker Drop", category: "Счета, Роботы и Риски" },

  // ИИ и Система
  { code: "AI", syntax: "AI <вопрос>", description: "Задать вопрос AI-инспектору", category: "ИИ и Система" },
  { code: "CONSOLE", syntax: "CONSOLE", description: "Открыть интерактивную консоль (/console)", category: "ИИ и Система" },
  { code: "EDIT DASHBOARD", syntax: "EDIT DASHBOARD", description: "Режим конструктора виджетов Dashboard", category: "ИИ и Система" },
  { code: "LAYOUT", syntax: "LAYOUT <имя>", description: "Переключить пресет раскладки Dashboard", category: "ИИ и Система" },
  { code: "THEME", syntax: "THEME [DARK|LIGHT]", description: "Переключить тему Dark ↔ Light", category: "ИИ и Система" },
  { code: "MUTE", syntax: "MUTE / UNMUTE", description: "Выключить / включить звуки", category: "ИИ и Система" },
  { code: "PRIVACY", syntax: "PRIVACY", description: "Режим приватности (скрыть суммы)", category: "ИИ и Система" },
  { code: "LOCK", syntax: "LOCK", description: "Заблокировать экран (⌘⇧L)", category: "ИИ и Система" },
  { code: "SETTINGS", syntax: "SETTINGS / ABOUT", description: "Настройки и О приложении", category: "ИИ и Система" },
  { code: "HELP", syntax: "HELP / ?", description: "Интерактивная шпаргалка команд", category: "ИИ и Система" },
];

const HISTORY_KEY = "ht_terminal_cmd_history_v2";
const MAX_HISTORY = 30;

export function loadCommandHistory(): string[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem(HISTORY_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string").slice(0, MAX_HISTORY) : [];
  } catch {
    return [];
  }
}

export function pushCommandHistory(cmd: string): string[] {
  const clean = cmd.trim();
  if (!clean) return loadCommandHistory();
  const prev = loadCommandHistory().filter((x) => x.toUpperCase() !== clean.toUpperCase());
  const next = [clean, ...prev].slice(0, MAX_HISTORY);
  try {
    window.localStorage.setItem(HISTORY_KEY, JSON.stringify(next));
  } catch {
    // ignore storage quota
  }
  return next;
}

export function parseTerminalCommand(rawInput: string): ParsedCommand {
  const trimmed = rawInput.trim();
  if (!trimmed) return { kind: "unknown", raw: "" };

  const upperFull = trimmed.toUpperCase();
  if (upperFull === "KILL SWITCH") {
    return { kind: "route", path: "/robots", label: "Kill Switch роботов", search: { action: "kill-switch" } };
  }
  if (upperFull === "EDIT DASHBOARD") {
    return { kind: "edit_dashboard" };
  }
  if (upperFull === "AI HISTORY") {
    return { kind: "route", path: "/console", label: "История ИИ", search: { tab: "ai-history" } };
  }
  if (upperFull === "API TOKEN") {
    return { kind: "route", path: "/settings", label: "API-токены (2FA)", search: { section: "security" } };
  }

  let tokens = trimmed.split(/\s+/);
  let first = tokens[0].toUpperCase();
  let second = tokens[1]?.toUpperCase() ?? "";

  // Reversed argument order support: `AAPL DCF` -> `DCF AAPL`, `KO DIV` -> `DIV KO`
  if (tokens.length === 2 && !REVERSIBLE_COMMANDS.has(first) && REVERSIBLE_COMMANDS.has(second)) {
    if (second === "PORT" || second === "GP" || second === "CHART") {
      return {
        kind: "ticker",
        symbol: first,
        mode: second === "PORT" ? "portfolio" : "market",
      };
    }
    tokens = [tokens[1], tokens[0]];
    first = tokens[0].toUpperCase();
    second = tokens[1].toUpperCase();
  }

  // System commands
  if (first === "HELP" || first === "?") return { kind: "help" };
  if (first === "MUTE") return { kind: "mute", muted: true };
  if (first === "UNMUTE") return { kind: "mute", muted: false };
  if (first === "PRIVACY") return { kind: "privacy" };
  if (first === "LOCK") return { kind: "lock" };
  if (first === "THEME") {
    if (second === "LIGHT") return { kind: "theme", mode: "light" };
    if (second === "DARK") return { kind: "theme", mode: "dark" };
    return { kind: "theme" };
  }
  if (first === "AWAKE") {
    if (second === "OFF" || second === "0") return { kind: "awake", enabled: false };
    return { kind: "awake", enabled: true };
  }
  if (first === "LAYOUT" && tokens.length >= 2) {
    return { kind: "layout", name: trimmed.replace(/^layout\s+/i, "").trim() };
  }

  // Tools
  if (first === "CALC") return { kind: "calc", symbol: second || undefined };
  if (first === "SCAN" || first === "RVOL" || first === "SCREENER") return { kind: "scanner" };
  if (first === "ALERTS") return { kind: "alerts_open" };

  // Alerts creation
  if (first === "ALERT") {
    if (second === "ARB" && tokens.length >= 5) {
      const z = Number.parseFloat(tokens[4].replace(",", "."));
      if (Number.isFinite(z) && z > 0) {
        return { kind: "alert_arb", symA: tokens[2].toUpperCase(), symB: tokens[3].toUpperCase(), zScore: z };
      }
    }
    if (tokens.length >= 3) {
      const px = Number.parseFloat(tokens[2].replace(",", "."));
      if (Number.isFinite(px) && px > 0) {
        return { kind: "alert_price", symbol: second, price: px };
      }
    }
    return { kind: "alerts_open" };
  }

  // Notes
  if ((first === "NOTE" || first === "NOTES") && tokens.length >= 2) {
    const noteText = trimmed.replace(/^notes?\s+\S+\s*/i, "").trim();
    if (noteText) {
      return { kind: "note", symbol: second, text: noteText };
    }
    return { kind: "route", path: `/markets/${encodeURIComponent(second)}`, label: `Заметки ${second}`, search: { tab: "notes" } };
  }

  // Parameterized commands across all chunks
  if (first === "NEWS") {
    const query = trimmed.replace(/^news\s*/i, "").trim();
    return { kind: "news", query };
  }
  if (first === "ARB") {
    if (!second || second === "SCAN") return { kind: "stat_arb" };
    if (tokens.length >= 3) return { kind: "stat_arb", symA: second, symB: tokens[2].toUpperCase() };
    return { kind: "stat_arb", symA: second };
  }
  if (first === "MC" || first === "MULTI" || first === "SPLIT") {
    if (tokens.length === 1) return { kind: "multi" };
    const rest = tokens.slice(1).map((t) => t.toUpperCase());
    const tfs = rest.filter((t) => TIMEFRAMES.has(t));
    const syms = rest.filter((t) => !TIMEFRAMES.has(t));
    return {
      kind: "multi",
      symbols: syms.length > 0 ? syms : undefined,
      timeframes: tfs.length > 0 ? tfs : undefined,
    };
  }
  if (first === "COMP" && tokens.length >= 2) {
    return { kind: "route", path: "/heatmap", label: "Сравнение доходности", search: { tab: "comp", symbols: tokens.slice(1).join(",").toUpperCase() } };
  }
  if (first === "FORMULA" && tokens.length >= 2) {
    return { kind: "route", path: "/heatmap", label: "Formula Chart", search: { tab: "formula", expr: trimmed.replace(/^formula\s+/i, "") } };
  }
  if (first === "SEAS" && second) {
    return { kind: "route", path: `/markets/${encodeURIComponent(second)}`, label: `Сезонность ${second}`, search: { tab: "seasonality" } };
  }
  if (first === "OVERLAP" && tokens.length >= 2) {
    return { kind: "route", path: "/diversification", label: "ETF Overlap", search: { tab: "overlap", symbols: tokens.slice(1).join(",").toUpperCase() } };
  }
  if (first === "DIV" && second) {
    return { kind: "route", path: "/dividends", label: `Дивиденды ${second}`, search: { symbol: second } };
  }
  if (first === "DRIP" && second) {
    return { kind: "route", path: "/dividends", label: `DRIP ${second}`, search: { tab: "drip", symbol: second } };
  }
  if (first === "GOAL" && second) {
    return { kind: "route", path: "/dividends", label: `Goal Planner $${second}`, search: { tab: "goal", target: second } };
  }
  if ((first === "DCF" || first === "VAL") && second) {
    return { kind: "route", path: "/valuation", label: `Оценка ${second}`, search: { symbol: second } };
  }
  if (first === "RV" && second) {
    return { kind: "route", path: "/valuation", label: `Конкуренты ${second}`, search: { tab: "rv", symbol: second } };
  }
  if (first === "DIFF" && second) {
    return { kind: "route", path: "/valuation", label: `10-K Risk Diff ${second}`, search: { tab: "diff", symbol: second } };
  }
  if (first === "FTD" && second) {
    return { kind: "route", path: "/valuation", label: `Short Squeeze / FTD ${second}`, search: { tab: "ftd", symbol: second } };
  }
  if (first === "SEC" && tokens.length >= 2) {
    return { kind: "route", path: "/valuation", label: "SEC EFTS Поиск", search: { tab: "sec", q: trimmed.replace(/^sec\s+/i, "") } };
  }
  if ((first === "OWN" || first === "13F") && second) {
    return { kind: "route", path: "/ownership", label: `Владение ${second}`, search: { symbol: second } };
  }
  if (first === "SANCTIONS" && tokens.length >= 2) {
    return { kind: "route", path: "/ownership", label: "Санкции OpenSanctions", search: { tab: "sanctions", q: trimmed.replace(/^sanctions\s+/i, "") } };
  }
  if (first === "LOBBY" && tokens.length >= 2) {
    return { kind: "route", path: "/ownership", label: "US Senate LDA", search: { tab: "lobby", q: trimmed.replace(/^lobby\s+/i, "") } };
  }
  if ((first === "GEX" || first === "OMON") && second) {
    return { kind: "route", path: "/onchain", label: `${first} ${second}`, search: { tab: first.toLowerCase(), symbol: second } };
  }
  if (first === "DEX" && tokens.length >= 2) {
    return { kind: "route", path: "/onchain", label: "DEX Screener", search: { tab: "dex", q: trimmed.replace(/^dex\s+/i, "") } };
  }
  if (first === "BMAP" && tokens.length >= 2) {
    return { kind: "route", path: "/bmap", label: "BMAP Поиск", search: { q: trimmed.replace(/^bmap\s+/i, "") } };
  }
  if (first === "DRIFT" && second) {
    return { kind: "route", path: "/robots", label: `Drift #${second}`, search: { tab: "drift", magic: second } };
  }
  if (first === "DROP" && second) {
    return { kind: "route", path: "/infrastructure", label: `Docker Drop ${second}`, search: { tab: "drop", container: second } };
  }
  if (first === "AI" && tokens.length >= 2) {
    return { kind: "route", path: "/console", label: "AI Инспектор", search: { ai: trimmed.replace(/^ai\s+/i, "") } };
  }

  // Direct section routes
  const section = SECTION_ROUTES[first];
  if (section && tokens.length === 1) {
    return { kind: "route", path: section.path, label: section.label, search: section.search };
  }

  // Ticker + optional TF: `XAUUSD M5`, `XAUUSD`, `XAUUSD PORT`
  if (/^[A-Z0-9._/-]{2,16}$/i.test(first)) {
    if (second && TIMEFRAMES.has(second)) {
      return { kind: "ticker", symbol: first, mode: "market", timeframe: second };
    }
    if (second === "PORT") {
      return { kind: "ticker", symbol: first, mode: "portfolio" };
    }
    if (!second || second === "GP" || second === "CHART") {
      return { kind: "ticker", symbol: first, mode: "market" };
    }
  }

  return { kind: "unknown", raw: trimmed };
}

/** Backwards-compatible alias */

