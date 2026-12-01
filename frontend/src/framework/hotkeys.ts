/**
 * Native macOS-safe & Windows/Linux Desktop Hotkeys registry for Huseynovlar Terminal (Chunk 7 Part 2).
 * Strictly forbids intercepting macOS system shortcuts: ⌘Q, ⌘W, ⌘H, ⌘M, ⌘Space.
 */

export type HotkeyGroup =
  | "Формы и Модалки"
  | "Таблицы (DataTable)"
  | "Контекст страницы"
  | "Навигация"
  | "График"
  | "Действия"
  | "Интерфейс"
  | "Безопасность и Tauri"
  | "Справка";

export interface HotkeyActionDef {
  id: string;
  group: HotkeyGroup;
  label: string;
  defaultCombo: string;
  winCombo?: string;
  customizable?: boolean;
}

export const MACOS_FORBIDDEN_COMBOS = new Set([
  "Mod+Q",
  "Mod+W",
  "Mod+H",
  "Mod+M",
  "Mod+Space",
]);

export function isMacOS(): boolean {
  if (typeof navigator === "undefined") return false;
  const plat = (navigator.platform || navigator.userAgent || "").toLowerCase();
  return plat.includes("mac");
}

export const DEFAULT_HOTKEY_ACTIONS: HotkeyActionDef[] = [
  // Формы и Модалки
  { id: "modal.submit", group: "Формы и Модалки", label: "Создать / Сохранить / Отправить в форме или модалке", defaultCombo: "Mod+Enter", customizable: true },
  { id: "form.save", group: "Формы и Модалки", label: "Сохранить текущие настройки, раскладку или форму", defaultCombo: "Mod+S", customizable: true },
  { id: "ui.escape", group: "Формы и Модалки", label: "Закрыть модалку, меню, Command Bar или снять выделение", defaultCombo: "Escape", customizable: false },

  // Таблицы (DataTable)
  { id: "table.select_all", group: "Таблицы (DataTable)", label: "Выделить все строки текущей таблицы", defaultCombo: "Mod+A", customizable: false },
  { id: "table.quick_look", group: "Таблицы (DataTable)", label: "Quick Look выделенной строки (живая цена, спарклайн)", defaultCombo: "Space", customizable: false },
  { id: "table.copy_row", group: "Таблицы (DataTable)", label: "Копировать данные выделенной строки в буфер", defaultCombo: "Mod+C", customizable: false },
  { id: "table.delete_row", group: "Таблицы (DataTable)", label: "Удалить выделенный элемент (Confirm + 2FA)", defaultCombo: "Backspace", customizable: false },

  // Контекст страницы
  { id: "page.new", group: "Контекст страницы", label: "Создать новый… в контексте открытой страницы", defaultCombo: "Mod+N", customizable: true },
  { id: "page.edit", group: "Контекст страницы", label: "Редактировать выделенную строку / элемент", defaultCombo: "Mod+E", customizable: true },
  { id: "page.find", group: "Контекст страницы", label: "Фокус в локальный поиск/фильтр текущей страницы", defaultCombo: "Mod+F", customizable: true },
  { id: "page.export_pdf", group: "Контекст страницы", label: "Экспорт PDF-отчёта текущей страницы (exportFile)", defaultCombo: "Mod+P", customizable: true },

  // Навигация
  { id: "command.palette", group: "Навигация", label: "Фокус в Командную строку (Command Bar)", defaultCombo: "Mod+K", customizable: true },
  { id: "nav.settings", group: "Навигация", label: "Мгновенно открыть Настройки", defaultCombo: "Mod+,", customizable: true },
  { id: "nav.back", group: "Навигация", label: "Назад по истории открытых страниц", defaultCombo: "Mod+[", winCombo: "Alt+ArrowLeft", customizable: true },
  { id: "nav.forward", group: "Навигация", label: "Вперёд по истории открытых страниц", defaultCombo: "Mod+]", winCombo: "Alt+ArrowRight", customizable: true },
  { id: "nav.recent_switcher", group: "Навигация", label: "Быстрый переключатель последних экранов (Recent Switcher)", defaultCombo: "Ctrl+Tab", customizable: true },
  { id: "ui.toggle_sidebar", group: "Навигация", label: "Свернуть / развернуть левое меню (Sidebar)", defaultCombo: "Mod+B", customizable: true },
  { id: "nav.bookmarks", group: "Навигация", label: "Переключение между сохранёнными закладками (1..9)", defaultCombo: "Mod+1..9", customizable: false },
  { id: "nav.go_chords", group: "Навигация", label: "Быстрый переход G → D / P / M / N / S / B / V / I / U / C / K / T", defaultCombo: "G D", customizable: false },

  // График
  { id: "chart.tf", group: "График", label: "Смена ТФ активного графика (M1 / M5 / M15 / H1 / H4 / D1 / W1)", defaultCombo: "1..7", customizable: false },
  { id: "chart.reset", group: "График", label: "Сброс масштаба графика", defaultCombo: "R", customizable: true },
  { id: "chart.zones", group: "График", label: "Вкл/Выкл Зоны MT5 на графике", defaultCombo: "Z", customizable: true },
  { id: "chart.vwap", group: "График", label: "Вкл/Выкл VWAP и VPVR на графике", defaultCombo: "V", customizable: true },

  // Действия
  { id: "action.new_alert", group: "Действия", label: "Новый ценовой алерт", defaultCombo: "Alt+A", customizable: true },
  { id: "action.calc", group: "Действия", label: "Калькулятор лота CALC", defaultCombo: "Alt+C", customizable: true },
  { id: "action.snapshot", group: "Действия", label: "Снимок графика Snapshot (PNG)", defaultCombo: "Alt+S", customizable: true },

  // Интерфейс
  { id: "sound.toggle", group: "Интерфейс", label: "Выключить / включить звук (Mute)", defaultCombo: "Alt+M", customizable: true },
  { id: "privacy.toggle", group: "Интерфейс", label: "Режим приватности (скрыть суммы)", defaultCombo: "Alt+P", customizable: true },
  { id: "theme.toggle", group: "Интерфейс", label: "Переключить тему Dark ↔ Light", defaultCombo: "Alt+T", customizable: true },
  { id: "dock.toggle", group: "Интерфейс", label: "Открыть / скрыть Правый док (Watchlist & Alerts)", defaultCombo: "Alt+W", customizable: true },
  { id: "ui.focus_mode", group: "Интерфейс", label: "Режим фокуса (Focus Mode — 100% экрана графику/карте)", defaultCombo: "Alt+Z", customizable: true },

  // Безопасность и Tauri
  { id: "screen.lock", group: "Безопасность и Tauri", label: "Мгновенная блокировка экрана (Lock Screen)", defaultCombo: "Mod+Shift+L", customizable: true },
  { id: "tauri.keep_awake", group: "Безопасность и Tauri", label: "Вкл/Выкл «Не гасить экран» (Keep Awake)", defaultCombo: "Alt+L", customizable: true },

  // Справка
  { id: "hotkeys.help", group: "Справка", label: "Открыть / закрыть Шпаргалку команд и клавиш", defaultCombo: "?", customizable: false },
];

export function formatHotkeyLabel(combo: string, mac = isMacOS()): string {
  if (!combo) return "";
  if (mac) {
    return combo
      .replace(/\bMod\+/g, "⌘")
      .replace(/\bCtrl\+/g, "⌃")
      .replace(/\bAlt\+/g, "⌥")
      .replace(/\bShift\+/g, "⇧")
      .replace(/\bEnter\b/g, "↵")
      .replace(/\bEscape\b/g, "Esc")
      .replace(/\bBackspace\b/g, "⌫")
      .replace(/\bArrowLeft\b/g, "←")
      .replace(/\bArrowRight\b/g, "→");
  }
  return combo
    .replace(/\bMod\+/g, "Ctrl+")
    .replace(/\bEscape\b/g, "Esc")
    .replace(/\bArrowLeft\b/g, "←")
    .replace(/\bArrowRight\b/g, "→");
}

export function normalizeKeyName(key: string): string {
  if (key === " ") return "Space";
  if (key.length === 1) return key.toUpperCase();
  return key;
}

export function eventToCombo(e: KeyboardEvent): string | null {
  const k = e.key;
  if (["Control", "Meta", "Alt", "Shift"].includes(k)) return null;
  const parts: string[] = [];
  const mac = isMacOS();
  if (mac ? e.metaKey : e.ctrlKey) parts.push("Mod");
  if (mac && e.ctrlKey) parts.push("Ctrl");
  if (e.altKey) parts.push("Alt");
  if (e.shiftKey && k !== "?") parts.push("Shift");
  parts.push(normalizeKeyName(k));
  return parts.join("+");
}

export function isForbiddenCombo(combo: string): boolean {
  return MACOS_FORBIDDEN_COMBOS.has(combo);
}

export function isMacSystemEvent(e: KeyboardEvent): boolean {
  if (!e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return false;
  const k = e.key.toLowerCase();
  return k === "q" || k === "w" || k === "h" || k === "m" || k === " ";
}

export function getEffectiveCombo(actionId: string, customHotkeys: Record<string, string>): string {
  const custom = customHotkeys[actionId];
  if (custom && !isForbiddenCombo(custom)) return custom;
  const def = DEFAULT_HOTKEY_ACTIONS.find((a) => a.id === actionId);
  if (!def) return "";
  if (!isMacOS() && def.winCombo) return def.winCombo;
  return def.defaultCombo;
}

export function matchesHotkey(e: KeyboardEvent, combo: string): boolean {
  if (!combo || isMacSystemEvent(e)) return false;
  const current = eventToCombo(e);
  if (!current) return false;
  return current.toLowerCase() === combo.toLowerCase();
}

export function findHotkeyConflict(
  actionId: string,
  candidateCombo: string,
  customHotkeys: Record<string, string>,
): HotkeyActionDef | null {
  const lower = candidateCombo.toLowerCase();
  for (const def of DEFAULT_HOTKEY_ACTIONS) {
    if (def.id === actionId) continue;
    const eff = getEffectiveCombo(def.id, customHotkeys);
    if (eff.toLowerCase() === lower) return def;
  }
  return null;
}
