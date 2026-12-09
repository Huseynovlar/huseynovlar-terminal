import { useMemo, useState } from "react";

import { useNavigate } from "@tanstack/react-router";
import { ArrowRight, Keyboard, Search, Terminal } from "lucide-react";

import { TerminalModal } from "@/components/core";
import { DEFAULT_HOTKEY_ACTIONS, formatHotkeyLabel, getEffectiveCombo } from "@/framework/hotkeys";
import { useTerminalStore } from "@/framework/terminal-store";
import { COMMAND_HINTS, type CommandHint } from "@/services/commandParser";

interface HotkeysHelpModalProps {
  open: boolean;
  onClose: () => void;
  onRunCommand?: (cmd: string) => void;
}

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
  const customHotkeys = useTerminalStore((s) => s.customHotkeys);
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
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => {
              onClose();
              void navigate({ to: "/console" as never });
            }}
            className="ht-pressable inline-flex h-[var(--control-sm)] items-center gap-1 rounded-[4px] border border-[var(--color-primary)] bg-[var(--color-primary)] px-2 text-[11px] font-medium text-white"
          >
            <Terminal className="size-3" />
            <span>Открыть полную консоль → /console</span>
          </button>
          <button
            type="button"
            onClick={() => {
              onClose();
              void navigate({ to: "/settings" as never, search: { section: "hotkeys" } as never });
            }}
            className="ht-pressable inline-flex h-[var(--control-sm)] items-center gap-1 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 text-[11px] font-medium text-[var(--color-primary)] hover:border-[var(--color-primary)]"
          >
            <span>Настроить клавиши</span>
            <ArrowRight className="size-3" />
          </button>
        </div>
      }
    >
      <div className="space-y-3">
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex min-w-[220px] flex-1 items-center gap-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5">
            <Search className="size-3.5 shrink-0 text-[var(--text-secondary)]" />
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Поиск команды (DCF, DIV, OVERLAP, COMEX, BMAP, LOCK…)"
              className="w-full bg-transparent text-[12px] text-[var(--text-primary)] placeholder:text-[var(--text-secondary)] outline-none"
            />
          </div>
          <div className="flex flex-wrap items-center gap-1">
            {CATEGORIES.map((cat) => (
              <button
                key={cat}
                type="button"
                onClick={() => setCategory(cat)}
                className={`h-[var(--control-sm)] rounded-[4px] border px-2 text-[11px] font-medium transition-colors ${
                  category === cat
                    ? "border-[var(--color-primary)] bg-[var(--color-primary)] text-white"
                    : "border-[var(--border-subtle)] bg-[var(--bg-toolbar)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                }`}
              >
                {cat}
              </button>
            ))}
          </div>
        </div>

        <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
          <div className="lg:col-span-5">
            <div className="mb-2 flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-[0.06em] text-[var(--text-secondary)]">
              <Keyboard className="size-3.5" />
              Глобальные горячие клавиши ({DEFAULT_HOTKEY_ACTIONS.length})
            </div>
            <div className="pro-scroll max-h-[420px] divide-y divide-[var(--border-subtle)] overflow-y-auto rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)]">
              {DEFAULT_HOTKEY_ACTIONS.map((hk) => (
                <div key={hk.id} className="flex items-center justify-between gap-2 px-3 py-1.5 text-[11px]">
                  <span className="text-[var(--text-secondary)]">{hk.label}</span>
                  <kbd className="shrink-0 rounded-[2px] border border-[var(--border-active)] bg-[var(--bg-surface)] px-1.5 py-0.5 font-mono text-[10px] font-semibold text-[var(--text-primary)]">
                    {formatHotkeyLabel(getEffectiveCombo(hk.id, customHotkeys))}
                  </kbd>
                </div>
              ))}
            </div>
          </div>

          <div className="lg:col-span-7">
            <div className="mb-2 flex items-center justify-between text-[10px] font-semibold uppercase tracking-[0.06em] text-[var(--text-secondary)]">
              <span className="flex items-center gap-1.5">
                <Terminal className="size-3.5" />
                Команды Huseynovlar Terminal ({filteredCommands.length})
              </span>
              <span>Клик — мгновенный запуск</span>
            </div>
            <div className="pro-scroll max-h-[420px] divide-y divide-[var(--border-subtle)] overflow-y-auto rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)]">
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
                  className="flex w-full items-center justify-between gap-2 px-3 py-1.5 text-left text-[11px] transition-colors hover:bg-[var(--bg-toolbar)]"
                >
                  <span className="truncate text-[var(--text-secondary)]">{cmd.description}</span>
                  <code className="shrink-0 rounded-[2px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-0.5 font-mono text-[10px] font-semibold text-[var(--color-warning)]">
                    {cmd.syntax}
                  </code>
                </button>
              ))}
              {filteredCommands.length === 0 ? (
                <div className="px-3 py-6 text-center text-[11px] text-[var(--text-secondary)]">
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
