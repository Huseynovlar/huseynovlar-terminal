import { useEffect, useMemo, useState } from "react";

import { AlertTriangle, Keyboard, RotateCcw, Search } from "lucide-react";

import { notify } from "@/components/ui/toast";
import {
  DEFAULT_HOTKEY_ACTIONS,
  DISABLED_HOTKEY,
  eventToCombo,
  findHotkeyConflict,
  formatHotkeyLabel,
  getEffectiveCombo,
  isCustomHotkey,
  isForbiddenCombo,
  isHotkeyDisabled,
  isMacOS,
} from "@/framework/hotkeys";
import { useTerminalStore } from "@/framework/terminal-store";

/**
 * Interactive Hotkeys Customizer for Settings -> Горячие клавиши.
 * Supports key recording, per-hotkey enable/disable toggle, conflict detection,
 * system shortcut blocking (⌘Q/W/H/M/P/C/V/X/A/Z/R/T/Space, Backspace/Delete, single letters),
 * and Reset to Defaults persisted to user profile + localStorage.
 */
export function HotkeysCustomizerPanel() {
  const customHotkeys = useTerminalStore((s) => s.customHotkeys);
  const setHotkey = useTerminalStore((s) => s.setHotkey);
  const resetHotkeys = useTerminalStore((s) => s.resetHotkeys);

  const [query, setQuery] = useState("");
  const [recordingId, setRecordingId] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const mac = isMacOS();

  useEffect(() => {
    if (!recordingId) return;
    const onKeyDown = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();
      if (e.key === "Escape") {
        setRecordingId(null);
        setErrorMsg(null);
        return;
      }
      const combo = eventToCombo(e);
      if (!combo) return;

      if (isForbiddenCombo(combo)) {
        setErrorMsg(
          `Комбинация ${formatHotkeyLabel(combo, mac)} заблокирована (системная клавиша, Backspace/Delete или одиночная буква). Используйте сочетание с ⌥ (Alt) или ⌘⇧.`,
        );
        return;
      }
      const conflict = findHotkeyConflict(recordingId, combo, customHotkeys);
      if (conflict) {
        setErrorMsg(
          `Конфликт: ${formatHotkeyLabel(combo, mac)} уже используется для «${conflict.label}». Выберите другую комбинацию.`,
        );
        return;
      }
      setHotkey(recordingId, combo);
      setRecordingId(null);
      setErrorMsg(null);
      notify.success("Хоткей назначен", formatHotkeyLabel(combo, mac));
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [recordingId, customHotkeys, mac, setHotkey]);

  const filteredByGroup = useMemo(() => {
    const q = query.trim().toLowerCase();
    const groups = new Map<string, typeof DEFAULT_HOTKEY_ACTIONS>();
    for (const a of DEFAULT_HOTKEY_ACTIONS) {
      const eff = getEffectiveCombo(a.id, customHotkeys);
      if (q) {
        const match =
          a.label.toLowerCase().includes(q) ||
          a.group.toLowerCase().includes(q) ||
          eff.toLowerCase().includes(q) ||
          formatHotkeyLabel(eff, mac).toLowerCase().includes(q);
        if (!match) continue;
      }
      const list = groups.get(a.group) ?? [];
      list.push(a);
      groups.set(a.group, list);
    }
    return Array.from(groups.entries());
  }, [query, customHotkeys, mac]);

  const toggleEnabled = (id: string, defaultCombo: string) => {
    if (isHotkeyDisabled(id, customHotkeys)) {
      setHotkey(id, defaultCombo);
      notify.info("Хоткей включён", formatHotkeyLabel(defaultCombo, mac));
    } else {
      setHotkey(id, DISABLED_HOTKEY);
      if (recordingId === id) setRecordingId(null);
      notify.info("Хоткей отключён", "Комбинация больше не перехватывается");
    }
  };

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="flex items-center gap-2 text-[13px] font-semibold text-[var(--text-primary)]">
            <Keyboard className="size-4 text-[var(--accent-blue)]" />
            Горячие клавиши ({mac ? "macOS ⌘/⌥/⇧" : "Windows / Linux Ctrl/Alt/Shift"})
          </h3>
          <p className="text-[11px] text-[var(--text-muted)]">
            Системные сочетания (⌘Q/W/H/M/P/C/V/X/A/Z/R/T/Space), Backspace/Delete и одиночные буквы защищены. Изменения сохраняются в профиле.
          </p>
        </div>
        <button
          type="button"
          onClick={() => {
            resetHotkeys();
            setRecordingId(null);
            setErrorMsg(null);
            notify.info("Сброшено", "Горячие клавиши восстановлены по умолчанию");
          }}
          className="ht-pressable inline-flex h-8 items-center gap-1.5 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 text-[11px] font-medium text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
        >
          <RotateCcw className="size-3.5" />
          Сбросить по умолчанию
        </button>
      </div>

      <div className="flex items-center gap-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2.5 py-1.5">
        <Search className="size-3.5 text-[var(--text-muted)]" />
        <input
          type="search"
          data-local-search="true"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Поиск команды, категории или комбинации…"
          className="w-full bg-transparent text-[12px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] outline-none"
        />
      </div>

      {errorMsg ? (
        <div className="flex items-center gap-2 rounded-[4px] border border-[var(--bear)] bg-[var(--bear-bg)] px-3 py-2 text-[11px] text-[var(--bear)]">
          <AlertTriangle className="size-3.5 shrink-0" />
          <span>{errorMsg}</span>
        </div>
      ) : null}

      <div className="space-y-3">
        {filteredByGroup.map(([group, items]) => (
          <div key={group} className="overflow-hidden rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)]">
            <div className="border-b border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-1.5 text-[10.5px] font-semibold uppercase tracking-[0.06em] text-[var(--text-muted)]">
              {group} ({items.length})
            </div>
            <table className="w-full border-collapse text-left text-[12px]">
              <tbody className="divide-y divide-[var(--border-subtle)]">
                {items.map((item) => {
                  const disabled = isHotkeyDisabled(item.id, customHotkeys);
                  const eff = getEffectiveCombo(item.id, customHotkeys);
                  const isRec = recordingId === item.id;
                  const isCustom = !disabled && isCustomHotkey(item.id, customHotkeys, mac);
                  return (
                    <tr key={item.id} className={`hover:bg-[var(--bg-elevated)] ${disabled ? "opacity-55" : ""}`}>
                      <td className="px-3 py-2 text-[var(--text-primary)]">
                        <span>{item.label}</span>
                        {isCustom ? (
                          <span className="ml-2 rounded-[2px] border border-[var(--accent-blue)] px-1 py-0.5 font-mono text-[9px] text-[var(--accent-blue)]">
                            ИЗМЕНЕНО
                          </span>
                        ) : null}
                      </td>
                      <td className="w-[200px] px-3 py-2 text-right">
                        {item.customizable ? (
                          <button
                            type="button"
                            disabled={disabled}
                            title={
                              disabled
                                ? "Включите сочетание, чтобы переназначить"
                                : isRec
                                  ? "Нажмите новое сочетание или Esc для отмены"
                                  : "Нажмите, чтобы переназначить сочетание"
                            }
                            onClick={() => {
                              setErrorMsg(null);
                              setRecordingId(isRec ? null : item.id);
                            }}
                            className={`ht-pressable inline-flex h-7 items-center rounded-[4px] border px-2.5 font-mono text-[11px] font-semibold tabular-nums transition-colors disabled:cursor-not-allowed disabled:opacity-45 ${
                              isRec
                                ? "border-[var(--accent-amber)] bg-[var(--accent-amber)] text-black"
                                : disabled
                                  ? "border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[var(--text-muted)] line-through"
                                  : "border-[var(--border-strong)] bg-[var(--bg-canvas)] text-[var(--text-primary)] hover:border-[var(--accent-blue)] hover:text-[var(--accent-blue)]"
                            }`}
                          >
                            {isRec ? "Нажмите клавиши… (Esc)" : disabled ? "Отключено" : formatHotkeyLabel(eff, mac)}
                          </button>
                        ) : (
                          <span className="font-mono text-[11px] text-[var(--text-muted)] tabular-nums">
                            {formatHotkeyLabel(eff, mac)}
                          </span>
                        )}
                      </td>
                      <td className="w-[96px] px-3 py-2 text-right">
                        {item.customizable ? (
                          <button
                            type="button"
                            role="switch"
                            aria-checked={!disabled}
                            title={disabled ? "Включить хоткей" : "Отключить хоткей"}
                            onClick={() => toggleEnabled(item.id, item.defaultCombo)}
                            className={`relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border transition-colors ${
                              !disabled
                                ? "border-[var(--accent-blue)] bg-[var(--accent-blue)]"
                                : "border-[var(--border-strong)] bg-[var(--bg-input)]"
                            }`}
                          >
                            <span
                              className={`inline-block size-3.5 rounded-full bg-white transition-transform ${
                                !disabled ? "translate-x-4" : "translate-x-0.5"
                              }`}
                            />
                          </button>
                        ) : (
                          <span className="text-[10.5px] text-[var(--text-muted)]">Системное</span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ))}
      </div>
    </div>
  );
}
