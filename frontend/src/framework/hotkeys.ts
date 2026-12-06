/**
 * Native macOS-safe & Windows/Linux Desktop Hotkeys registry for Huseynovlar Terminal.
 * Strictly forbids intercepting system shortcuts (⌘Q/W/H/M/P/C/V/X/A/Z/R/T/Space),
 * Backspace/Delete navigation, and bare single-letter / Shift+letter global bindings.
 */

export type HotkeyGroup =
  | "Навигация"
  | "Интерфейс и Приватность"
  | "Поиск и Консоль"
  | "Графики"
  | "Действия"
  | "Безопасность";

export interface HotkeyActionDef {
  id: string;
  group: HotkeyGroup;
  label: string;
  defaultCombo: string;
  winCombo?: string;
  customizable?: boolean;
}

export const DISABLED_HOTKEY = "DISABLED";

export const FORBIDDEN_SYSTEM_COMBOS = new Set([
  "Mod+Q",
  "Mod+W",
  "Mod+H",
  "Mod+M",
  "Mod+P",
  "Mod+C",
  "Mod+V",
  "Mod+X",
  "Mod+A",
  "Mod+Z",
  "Mod+R",
  "Mod+T",
  "Mod+Space",
  "Backspace",
  "Delete",
]);

export const MACOS_FORBIDDEN_COMBOS = FORBIDDEN_SYSTEM_COMBOS;

export function isMacOS(): boolean {
  if (typeof navigator === "undefined") return false;
  const plat = (navigator.platform || navigator.userAgent || "").toLowerCase();
  return plat.includes("mac");
}

export function isEditableTarget(e: KeyboardEvent): boolean {
  const target = e.target as HTMLElement | null;
  if (!target) return false;
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  if (target.isContentEditable) return true;
  if (target.getAttribute("role") === "textbox" || target.getAttribute("role") === "combobox") return true;
  if (target.closest?.('[contenteditable="true"], [data-hotkey-ignore="true"]')) return true;
  return false;
}

export const DEFAULT_HOTKEY_ACTIONS: HotkeyActionDef[] = [
  // Поиск и Консоль
  { id: "command.palette", group: "Поиск и Консоль", label: "Быстрый поиск / Палитра команд (Command Bar)", defaultCombo: "Mod+K", customizable: true },
  { id: "page.find", group: "Поиск и Консоль", label: "Фокус в локальный поиск/фильтр страницы", defaultCombo: "Mod+F", customizable: true },
  { id: "ui.escape", group: "Поиск и Консоль", label: "Закрыть модалку, меню или Command Bar", defaultCombo: "Escape", customizable: false },
  { id: "hotkeys.help", group: "Поиск и Консоль", label: "Открыть / закрыть Шпаргалку горячих клавиш", defaultCombo: "Alt+Shift+?", customizable: true },

  // Навигация
  { id: "nav.settings", group: "Навигация", label: "Открыть Настройки", defaultCombo: "Mod+,", customizable: true },
  { id: "nav.back", group: "Навигация", label: "Назад по истории открытых страниц", defaultCombo: "Mod+[", winCombo: "Alt+ArrowLeft", customizable: true },
  { id: "nav.forward", group: "Навигация", label: "Вперёд по истории открытых страниц", defaultCombo: "Mod+]", winCombo: "Alt+ArrowRight", customizable: true },
  { id: "nav.recent_switcher", group: "Навигация", label: "Переключатель последних экранов (Recent Switcher)", defaultCombo: "Ctrl+Tab", customizable: true },
  { id: "ui.toggle_sidebar", group: "Навигация", label: "Свернуть / развернуть левое меню (Sidebar)", defaultCombo: "Alt+S", customizable: true },
  { id: "window.new", group: "Навигация", label: "Открыть текущую страницу в новом окне (Desktop)", defaultCombo: "Alt+Shift+N", customizable: true },
  { id: "nav.bookmarks", group: "Навигация", label: "Переключение между закладками (1..9)", defaultCombo: "Mod+1..9", customizable: false },

  // Интерфейс и Приватность
  { id: "privacy.toggle", group: "Интерфейс и Приватность", label: "Режим приватности (скрыть балансы и суммы)", defaultCombo: "Alt+Shift+P", customizable: true },
  { id: "sound.toggle", group: "Интерфейс и Приватность", label: "Выключить / включить звук (Mute)", defaultCombo: "Alt+M", customizable: true },
  { id: "theme.toggle", group: "Интерфейс и Приватность", label: "Переключить тему Dark ↔ Light", defaultCombo: "Alt+Shift+T", customizable: true },
  { id: "env.toggle", group: "Интерфейс и Приватность", label: "Переключить режим LIVE ↔ DEMO", defaultCombo: "Alt+Shift+E", customizable: true },
  { id: "dock.toggle", group: "Интерфейс и Приватность", label: "Открыть / скрыть Правый док (Watchlist и Алерты)", defaultCombo: "Alt+W", customizable: true },
  { id: "ui.focus_mode", group: "Интерфейс и Приватность", label: "Режим фокуса (Focus Mode)", defaultCombo: "Alt+Z", customizable: true },

  // Графики
  { id: "chart.reset", group: "Графики", label: "Сброс масштаба графика", defaultCombo: "Alt+R", customizable: true },
  { id: "chart.zones", group: "Графики", label: "Вкл/Выкл Зоны MT5 на графике", defaultCombo: "Alt+Shift+Z", customizable: true },
  { id: "chart.vwap", group: "Графики", label: "Вкл/Выкл VWAP и VPVR на графике", defaultCombo: "Alt+V", customizable: true },
  { id: "action.snapshot", group: "Графики", label: "Снимок графика Snapshot (PNG)", defaultCombo: "Alt+Shift+S", customizable: true },

  // Действия
  { id: "form.save", group: "Действия", label: "Сохранить текущие настройки или форму", defaultCombo: "Mod+S", customizable: true },
  { id: "modal.submit", group: "Действия", label: "Отправить / подтвердить форму в модалке", defaultCombo: "Mod+Enter", customizable: true },
  { id: "bookmark.toggle", group: "Действия", label: "Добавить / убрать текущий актив в избранное (закладки)", defaultCombo: "Alt+B", customizable: true },
  { id: "action.new_alert", group: "Действия", label: "Создать алерт по текущему активу", defaultCombo: "Alt+A", customizable: true },
  { id: "ai.open", group: "Действия", label: "Открыть AI Сводку / AI Прогноз", defaultCombo: "Alt+I", customizable: true },
  { id: "page.new", group: "Действия", label: "Создать новый элемент в контексте страницы", defaultCombo: "Alt+N", customizable: true },
  { id: "page.edit", group: "Действия", label: "Редактировать выделенный элемент", defaultCombo: "Alt+E", customizable: true },
  { id: "page.export_pdf", group: "Действия", label: "Экспорт PDF-отчёта текущей страницы", defaultCombo: "Alt+Shift+D", customizable: true },
  { id: "action.calc", group: "Действия", label: "Калькулятор риска и лота", defaultCombo: "Alt+C", customizable: true },

  // Безопасность
  { id: "screen.lock", group: "Безопасность", label: "Заблокировать экран (Lock Screen)", defaultCombo: "Mod+Shift+L", customizable: true },
  { id: "tauri.keep_awake", group: "Безопасность", label: "Вкл/Выкл «Не гасить экран» (Keep Awake)", defaultCombo: "Alt+L", customizable: true },
];

export function formatHotkeyLabel(combo: string, mac = isMacOS()): string {
  if (!combo || combo === DISABLED_HOTKEY) return "Отключено";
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

export function normalizeHotkeyCombo(combo: string): string {
  if (!combo) return "";
  if (combo === DISABLED_HOTKEY) return DISABLED_HOTKEY;
  const rawParts = combo
    .split("+")
    .map((p) => p.trim())
    .filter(Boolean);
  let hasMod = false;
  let hasCtrl = false;
  let hasAlt = false;
  let hasShift = false;
  let mainKey = "";
  for (const part of rawParts) {
    const low = part.toLowerCase();
    if (low === "mod" || low === "cmd" || low === "command" || low === "meta" || low === "cmdorctrl") {
      hasMod = true;
    } else if (low === "ctrl" || low === "control") {
      hasCtrl = true;
    } else if (low === "alt" || low === "opt" || low === "option") {
      hasAlt = true;
    } else if (low === "shift") {
      hasShift = true;
    } else {
      mainKey = normalizeKeyName(part);
    }
  }
  const out: string[] = [];
  if (hasMod) out.push("Mod");
  if (hasCtrl) out.push("Ctrl");
  if (hasAlt) out.push("Alt");
  if (hasShift) out.push("Shift");
  if (mainKey) out.push(mainKey);
  return out.join("+");
}

export function isCustomHotkey(
  actionId: string,
  customHotkeys: Record<string, string>,
  mac = isMacOS(),
): boolean {
  const custom = customHotkeys[actionId];
  if (!custom || custom === DISABLED_HOTKEY) return false;
  const def = DEFAULT_HOTKEY_ACTIONS.find((a) => a.id === actionId);
  if (!def) return false;
  const expectedDefault = !mac && def.winCombo ? def.winCombo : def.defaultCombo;
  return normalizeHotkeyCombo(custom).toLowerCase() !== normalizeHotkeyCombo(expectedDefault).toLowerCase();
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
  // Handle Option+Shift+P producing special macOS unicode chars (e.g. ∏) via e.code
  let keyName = normalizeKeyName(k);
  if (e.altKey && /^Key[A-Z]$/.test(e.code)) {
    keyName = e.code.slice(3);
  } else if (e.altKey && /^Digit[0-9]$/.test(e.code)) {
    keyName = e.code.slice(5);
  }
  parts.push(keyName);
  return parts.join("+");
}

export function isForbiddenCombo(combo: string): boolean {
  if (!combo || combo === DISABLED_HOTKEY) return false;
  if (FORBIDDEN_SYSTEM_COMBOS.has(combo)) return true;
  // Forbid bare single letters/digits and Shift+<single char> globally
  if (/^[A-Za-z0-9]$/.test(combo)) return true;
  if (/^Shift\+[A-Za-z0-9]$/.test(combo)) return true;
  return false;
}

export function isMacSystemEvent(e: KeyboardEvent): boolean {
  if (!e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return false;
  const k = e.key.toLowerCase();
  return ["q", "w", "h", "m", "p", "c", "v", "x", "a", "z", "r", "t", " "].includes(k);
}

export function isHotkeyDisabled(actionId: string, customHotkeys: Record<string, string>): boolean {
  return customHotkeys[actionId] === DISABLED_HOTKEY;
}

export function getEffectiveCombo(actionId: string, customHotkeys: Record<string, string>): string {
  const custom = customHotkeys[actionId];
  if (custom === DISABLED_HOTKEY) return "";
  if (custom && !isForbiddenCombo(custom)) return custom;
  const def = DEFAULT_HOTKEY_ACTIONS.find((a) => a.id === actionId);
  if (!def) return "";
  if (!isMacOS() && def.winCombo) return def.winCombo;
  return def.defaultCombo;
}

export function matchesHotkey(e: KeyboardEvent, combo: string): boolean {
  if (!combo || combo === DISABLED_HOTKEY || isMacSystemEvent(e)) return false;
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
    if (eff && eff.toLowerCase() === lower) return def;
  }
  return null;
}
