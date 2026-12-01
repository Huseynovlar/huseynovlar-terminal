import { useEffect, useMemo, useState } from "react";

import { AlertTriangle, Keyboard, RotateCcw, Search } from "lucide-react";

import { notify } from "@/components/ui/toast";
import {
  DEFAULT_HOTKEY_ACTIONS,
  eventToCombo,
  findHotkeyConflict,
  formatHotkeyLabel,
  getEffectiveCombo,
  isForbiddenCombo,
  isMacOS,
} from "@/framework/hotkeys";
import { useTerminalStore } from "@/framework/terminal-store";

/**
 * Interactive Hotkeys Customizer for Settings -> Горячие клавиши (Chunk 7 §2.3).
 * Supports key recording, conflict detection, macOS system key blocking (⌘Q/⌘W/⌘H/⌘M/⌘Space),
 * and Reset to Defaults persisted to user profile.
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
        setErrorMsg(`Комбинация ${formatHotkeyLabel(combo, mac)} зарезервирована системой macOS и заблокирована.`);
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

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return DEFAULT_HOTKEY_ACTIONS.filter((a) => {
      if (!q) return true;
      const eff = getEffectiveCombo(a.id, customHotkeys);
      return (
        a.label.toLowerCase().includes(q) ||
        a.group.toLowerCase().includes(q) ||
        eff.toLowerCase().includes(q) ||
        formatHotkeyLabel(eff, mac).toLowerCase().includes(q)
      );
    });
  }, [query, customHotkeys, mac]);

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="flex items-center gap-2 text-[13px] font-semibold text-[var(--text-primary)]">
            <Keyboard className="size-4 text-[var(--accent-blue)]" />
            Конструктор горячих клавиш ({mac ? "macOS ⌘/⌥/⇧" : "Windows / Linux Ctrl/Alt/Shift"})
          </h3>
          <p className="text-[11px] text-[var(--text-muted)]">
            Системные комбинации macOS (⌘Q, ⌘W, ⌘H, ⌘M, ⌘Space) защищены от перехвата. Изменения сохраняются в профиле.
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
          placeholder="Поиск действия или комбинации…"
          className="w-full bg-transparent text-[12px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] outline-none"
        />
      </div>

      {errorMsg ? (
        <div className="flex items-center gap-2 rounded-[4px] border border-[var(--bear)] bg-[var(--bear-bg)] px-3 py-2 text-[11px] text-[var(--bear)]">
          <AlertTriangle className="size-3.5 shrink-0" />
          <span>{errorMsg}</span>
        </div>
      ) : null}

      <div className="overflow-hidden rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)]">
        <table className="w-full border-collapse text-left text-[12px]">
          <thead>
            <tr className="border-b border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[10px] font-semibold uppercase tracking-[0.06em] text-[var(--text-muted)]">
              <th className="px-3 py-2">Группа</th>
              <th className="px-3 py-2">Действие</th>
              <th className="px-3 py-2 text-right">Комбинация</th>
              <th className="w-[120px] px-3 py-2 text-right">Настройка</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-[var(--border-subtle)]">
            {filtered.map((item) => {
              const eff = getEffectiveCombo(item.id, customHotkeys);
              const isRec = recordingId === item.id;
              const isCustom = Boolean(customHotkeys[item.id]);
              return (
                <tr key={item.id} className="hover:bg-[var(--bg-elevated)]">
                  <td className="px-3 py-2 text-[11px] text-[var(--text-muted)]">{item.group}</td>
                  <td className="px-3 py-2 text-[var(--text-primary)]">
                    {item.label}
                    {isCustom ? (
                      <span className="ml-2 rounded-[2px] border border-[var(--accent-blue)] px-1 py-0.5 font-mono text-[9px] text-[var(--accent-blue)]">
                        ИЗМЕНЕНО
                      </span>
                    ) : null}
                  </td>
                  <td className="px-3 py-2 text-right">
                    <kbd
                      className={`inline-block rounded-[2px] border px-2 py-0.5 font-mono text-[11px] font-semibold tabular-nums ${
                        isRec
                          ? "border-[var(--accent-amber)] bg-[var(--bg-canvas)] text-[var(--accent-amber)]"
                          : "border-[var(--border-strong)] bg-[var(--bg-canvas)] text-[var(--text-primary)]"
                      }`}
                    >
                      {isRec ? "Нажмите клавиши… (Esc)" : formatHotkeyLabel(eff, mac)}
                    </kbd>
                  </td>
                  <td className="px-3 py-2 text-right">
                    {item.customizable ? (
                      <button
                        type="button"
                        onClick={() => {
                          setErrorMsg(null);
                          setRecordingId(isRec ? null : item.id);
                        }}
                        className={`h-7 rounded-[4px] border px-2 text-[11px] font-medium transition-colors ${
                          isRec
                            ? "border-[var(--accent-amber)] bg-[var(--accent-amber)] text-black"
                            : "border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-primary)] hover:border-[var(--accent-blue)]"
                        }`}
                      >
                        {isRec ? "Отмена" : "Назначить"}
                      </button>
                    ) : (
                      <span className="font-mono text-[10px] text-[var(--text-muted)]">Системный</span>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}
