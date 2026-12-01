import { useMemo, useState } from "react";

import { useNavigate } from "@tanstack/react-router";
import { ArrowRight, Keyboard, Search, Terminal } from "lucide-react";

import { TerminalModal } from "@/components/core";
import { COMMAND_HINTS, type CommandHint } from "@/services/commandParser";

interface HotkeysHelpModalProps {
  open: boolean;
  onClose: () => void;
  onRunCommand?: (cmd: string) => void;
}

const GLOBAL_HOTKEYS = [
  { combo: "/  или  Cmd/Ctrl + K", desc: "Фокус в Командную строку Huseynovlar Terminal" },
  { combo: "Esc", desc: "Закрыть автодополнение, док или модальное окно" },
  { combo: "Alt + 1..5", desc: "Переключение между сохранёнными закладками экранов" },
  { combo: "Alt + Z", desc: "Режим фокуса (скрыть сайдбар, бегущую строку и правый док)" },
  { combo: "Cmd/Ctrl + M", desc: "Выключить / включить звуки SoundEngine" },
  { combo: "Cmd/Ctrl + Shift + L", desc: "Блокировка экрана (Lock Screen)" },
  { combo: "Cmd/Ctrl + Shift + A", desc: "Вкл/Выкл режим «Не гасить экран» (Keep-Awake)" },
  { combo: "Shift + M", desc: "Режим приватности (скрыть суммы)" },
  { combo: "?", desc: "Открыть/закрыть эту шпаргалку" },
];

const CATEGORIES: Array<"Все" | CommandHint["category"]> = [
  "Все",
  "Графики и Рынок",
  "Портфель и Дивиденды",
  "Оценка и SEC",
  "Сырьё, Макро и BMAP",
  "Счета, Роботы и Риски",
  "ИИ и Система",
];

export function HotkeysHelpModal({ open, onClose, onRunCommand }: HotkeysHelpModalProps) {
  const navigate = useNavigate();
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState<"Все" | CommandHint["category"]>("Все");

  const filteredCommands = useMemo(() => {
    const q = query.trim().toLowerCase();
    return COMMAND_HINTS.filter((cmd) => {
      if (category !== "Все" && cmd.category !== category) return false;
      if (!q) return true;
      return (
        cmd.code.toLowerCase().includes(q) ||
        cmd.syntax.toLowerCase().includes(q) ||
        cmd.description.toLowerCase().includes(q)
      );
    });
  }, [query, category]);

  return (
    <TerminalModal
      open={open}
      onClose={onClose}
      size="xl"
      title="Шпаргалка Huseynovlar Terminal и Горячие клавиши"
      icon={<Keyboard className="size-4" />}
      badge="?"
      headerActions={
        <button
          type="button"
          onClick={() => {
            onClose();
            void navigate({ to: "/console" as never });
          }}
          className="ht-pressable inline-flex h-7 items-center gap-1 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-2 text-[11px] font-medium text-[var(--accent-blue)] hover:border-[var(--accent-blue)]"
        >
          <span>Открыть полную консоль</span>
          <ArrowRight className="size-3" />
        </button>
      }
    >
      <div className="space-y-3">
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex min-w-[220px] flex-1 items-center gap-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2.5 py-1.5">
            <Search className="size-3.5 shrink-0 text-[var(--text-muted)]" />
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Поиск команды (DCF, DIV, OVERLAP, COMEX, BMAP, LOCK…)"
              className="w-full bg-transparent text-[12px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] outline-none"
            />
          </div>
          <div className="flex flex-wrap items-center gap-1">
            {CATEGORIES.map((cat) => (
              <button
                key={cat}
                type="button"
                onClick={() => setCategory(cat)}
                className={`h-7 rounded-[4px] border px-2 text-[11px] font-medium transition-colors ${
                  category === cat
                    ? "border-[var(--accent-blue)] bg-[var(--accent-blue)] text-white"
                    : "border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                }`}
              >
                {cat}
              </button>
            ))}
          </div>
        </div>

        <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
          <div className="lg:col-span-5">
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

          <div className="lg:col-span-7">
            <div className="mb-2 flex items-center justify-between text-[10px] font-semibold uppercase tracking-[0.06em] text-[var(--text-muted)]">
              <span className="flex items-center gap-1.5">
                <Terminal className="size-3.5" />
                Команды Huseynovlar Terminal ({filteredCommands.length})
              </span>
              <span>Клик — мгновенный запуск</span>
            </div>
            <div className="pro-scroll max-h-[420px] divide-y divide-[var(--border-subtle)] overflow-y-auto rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)]">
              {filteredCommands.map((cmd) => (
                <button
                  key={`${cmd.category}-${cmd.code}`}
                  type="button"
                  onClick={() => {
                    if (onRunCommand) {
                      onClose();
                      onRunCommand(cmd.code);
                    }
                  }}
                  className="flex w-full items-center justify-between gap-2 px-3 py-1.5 text-left text-[11px] transition-colors hover:bg-[var(--bg-elevated)]"
                >
                  <span className="truncate text-[var(--text-secondary)]">{cmd.description}</span>
                  <code className="shrink-0 rounded-[2px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-1.5 py-0.5 font-mono text-[10px] font-semibold text-[var(--accent-amber)]">
                    {cmd.syntax}
                  </code>
                </button>
              ))}
              {filteredCommands.length === 0 ? (
                <div className="px-3 py-6 text-center text-[11px] text-[var(--text-muted)]">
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
