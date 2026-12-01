import { useMemo, useState } from "react";

import { Keyboard, Search, Terminal } from "lucide-react";

import { TerminalModal } from "@/components/core";
import { COMMAND_HINTS } from "@/services/commandParser";

interface HotkeysHelpModalProps {
  open: boolean;
  onClose: () => void;
}

const GLOBAL_HOTKEYS = [
  { combo: "/  или  Cmd/Ctrl + K", desc: "Фокус в Командную строку Huseynovlar Terminal" },
  { combo: "Esc", desc: "Закрыть автодополнение, док или модальное окно" },
  { combo: "Alt + 1..5", desc: "Переключение между сохранёнными экранами" },
  { combo: "Cmd/Ctrl + M", desc: "Выключить / включить звуки SoundEngine" },
  { combo: "Cmd/Ctrl + Shift + L", desc: "Блокировка экрана (Lock Screen)" },
  { combo: "Cmd/Ctrl + Shift + A", desc: "Вкл/Выкл режим «Не гасить экран» (Keep-Awake)" },
  { combo: "Shift + M", desc: "Режим приватности (скрыть суммы)" },
  { combo: "?", desc: "Открыть/закрыть эту шпаргалку" },
];

export function HotkeysHelpModal({ open, onClose }: HotkeysHelpModalProps) {
  const [query, setQuery] = useState("");

  const filteredCommands = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return COMMAND_HINTS;
    return COMMAND_HINTS.filter(
      (cmd) =>
        cmd.code.toLowerCase().includes(q) ||
        cmd.syntax.toLowerCase().includes(q) ||
        cmd.description.toLowerCase().includes(q),
    );
  }, [query]);

  return (
    <TerminalModal
      open={open}
      onClose={onClose}
      size="xl"
      title="Шпаргалка Huseynovlar Terminal и Горячие клавиши"
      icon={<Keyboard className="size-4" />}
      badge="?"
    >
      <div className="space-y-3">
        <div className="flex items-center gap-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2.5 py-1.5">
          <Search className="size-3.5 shrink-0 text-[var(--text-muted)]" />
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Поиск команды или горячей клавиши…"
            className="w-full bg-transparent text-[12px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] outline-none"
          />
        </div>

        <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
          <div>
            <div className="mb-2 flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-[0.06em] text-[var(--text-muted)]">
              <Keyboard className="size-3.5" />
              Глобальные горячие клавиши
            </div>
            <div className="divide-y divide-[var(--border-subtle)] rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)]">
              {GLOBAL_HOTKEYS.map((hk) => (
                <div key={hk.combo} className="flex items-center justify-between gap-2 px-3 py-2 text-[11px]">
                  <span className="text-[var(--text-secondary)]">{hk.desc}</span>
                  <kbd className="shrink-0 rounded-[2px] border border-[var(--border-strong)] bg-[var(--bg-panel)] px-1.5 py-0.5 font-mono text-[10px] font-semibold text-[var(--text-primary)]">
                    {hk.combo}
                  </kbd>
                </div>
              ))}
            </div>
          </div>

          <div>
            <div className="mb-2 flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-[0.06em] text-[var(--text-muted)]">
              <Terminal className="size-3.5" />
              Команды Huseynovlar Terminal
            </div>
            <div className="divide-y divide-[var(--border-subtle)] rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)]">
              {filteredCommands.slice(0, 18).map((cmd) => (
                <div key={cmd.code} className="flex items-center justify-between gap-2 px-3 py-1.5 text-[11px]">
                  <span className="truncate text-[var(--text-secondary)]">{cmd.description}</span>
                  <code className="shrink-0 rounded-[2px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-1.5 py-0.5 font-mono text-[10px] font-semibold text-[var(--accent-amber)]">
                    {cmd.syntax}
                  </code>
                </div>
              ))}
              {filteredCommands.length === 0 ? (
                <div className="px-3 py-4 text-center text-[11px] text-[var(--text-muted)]">
                  Команды по запросу не найдены
                </div>
              ) : null}
            </div>
          </div>
        </div>
      </div>
    </TerminalModal>
  );
}
