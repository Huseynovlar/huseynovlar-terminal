/**
 * Unified Russian localization dictionary for all status badges (fix-chunk-1 §9).
 * Eliminates untranslated English status islands across market, robot, bridge, and treasury views.
 */

const MARKET_STATUS_RU: Record<string, string> = {
  ONLINE: "Открыт",
  OPEN: "Открыт",
  LIVE: "Открыт",
  "PRE-MARKET": "Премаркет",
  PREMARKET: "Премаркет",
  PRE_MARKET: "Премаркет",
  "AFTER-HOURS": "Постмаркет",
  AFTERHOURS: "Постмаркет",
  POST_MARKET: "Постмаркет",
  OFFLINE: "Закрыт",
  CLOSED: "Закрыт",
};

const ROBOT_STATUS_RU: Record<string, string> = {
  CONNECTED: "Подключён",
  ONLINE: "Подключён",
  STALE: "Задержка",
  DELAYED: "Задержка",
  OFFLINE: "Офлайн",
  DISCONNECTED: "Офлайн",
  RUNNING: "Работает",
  ACTIVE: "Работает",
  TRADING: "Работает",
  ACTIVE_POSITION: "В позиции",
  ATTACHED: "Подключён",
  PAUSED: "Пауза",
  STOPPED: "Остановлен",
  "OFF SESSION": "Вне сессии",
  OFF_SESSION: "Вне сессии",
  "NEWS FILTER": "Фильтр новостей",
  NEWS_FILTER: "Фильтр новостей",
  "SPREAD FILTER": "Фильтр спреда",
  SPREAD_FILTER: "Фильтр спреда",
  IDLE: "Ожидание",
  ERROR: "Ошибка",
};

const TREASURY_OP_RU: Record<string, string> = {
  DEPOSIT: "Пополнение",
  WITHDRAWAL: "Вывод",
  WITHDRAW: "Вывод",
  INTERNAL_TRANSFER: "Внутренний перевод",
  SELF_TRANSFER: "Внутренний перевод",
  ALLINT: "Внутренний перевод",
  EXNESS_VAULT: "Внутреннее хранилище",
  REBATE: "Рибейт",
};

export function localizeMarketStatus(raw: string | null | undefined): string {
  if (!raw) return "Закрыт";
  const key = raw.trim().toUpperCase();
  return MARKET_STATUS_RU[key] ?? raw;
}

export function localizeRobotStatus(raw: string | null | undefined): string {
  if (!raw) return "Ожидание";
  const key = raw.trim().toUpperCase();
  return ROBOT_STATUS_RU[key] ?? raw;
}

export function localizeTreasuryOpType(raw: string | null | undefined): string {
  if (!raw) return "Операция";
  const key = raw.trim().toUpperCase();
  return TREASURY_OP_RU[key] ?? raw;
}
