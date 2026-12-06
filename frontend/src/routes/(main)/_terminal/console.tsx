import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { createFileRoute, useNavigate } from "@tanstack/react-router";
import {
  BookOpen,
  BookmarkPlus,
  Copy,
  Download,
  ExternalLink,
  PanelLeftClose,
  PanelLeftOpen,
  PanelRightClose,
  PanelRightOpen,
  Pin,
  Play,
  Plus,
  Search,
  Send,
  Terminal as TerminalIcon,
  Trash2,
  X,
} from "lucide-react";

import {
  AssetIcon,
  DataTable,
  type DataTableColumn,
  EnvModeSwitcher,
  PageHeader,
  TerminalModal,
  useContextMenu,
} from "@/components/core";
import { buildConsoleContextMenu } from "@/components/core/context-menu-builders";
import { notify } from "@/components/ui/toast";
import { apiRequest } from "@/framework/api-client";
import { soundEngine } from "@/framework/sound-engine";
import { useTerminalStore } from "@/framework/terminal-store";
import { exportFile } from "@/lib/export-file";

export const Route = createFileRoute("/(main)/_terminal/console")({
  validateSearch: (search: Record<string, unknown>) => ({
    cmd: typeof search.cmd === "string" ? search.cmd : "",
    env: (typeof search.env === "string" ? search.env : "all") as "live" | "demo" | "all",
  }),
  component: ConsolePage,
});

interface ConsoleMacroDto {
  id: string;
  alias: string;
  title: string;
  commands: string[];
  pinned: boolean;
  builtin: boolean;
}

interface ConsoleOutputBlock {
  id: string;
  timestamp: string;
  command: string;
  kind: "metrics" | "table" | "ai_trigger" | "info";
  title: string;
  route?: string;
  metrics?: Array<{ label: string; value: string; tone?: "bull" | "bear" | "amber" | "neutral" }>;
  columns?: string[];
  rows?: string[][];
  note?: string;
  prompt?: string;
  pinned?: boolean;
}

const COMMAND_REFERENCE: Array<{
  category: string;
  commands: Array<{ syntax: string; example: string; desc: string }>;
}> = [
  {
    category: "1. Дивиденды и Пассивный доход",
    commands: [
      { syntax: "DIV <TICKER>", example: "DIV SCHD", desc: "Карточка дивидендов: Yield, FCF Payout, Safety Score, Ex-Date" },
      { syntax: "DIVTOP", example: "DIVTOP", desc: "Встроенный макрос: SCHD + O + KO" },
    ],
  },
  {
    category: "2. Оценка акций и Отчёты SEC",
    commands: [
      { syntax: "DCF <TICKER>", example: "DCF AAPL", desc: "Авто-DCF / Reverse-DCF и 10-K Risk Diff по SEC XBRL" },
      { syntax: "FTD [TICKER]", example: "FTD", desc: "Радар SEC Fails-to-Deliver и Short Squeeze Score" },
      { syntax: "EFTS <QUERY>", example: "EFTS buyback", desc: "Полнотекстовый поиск по отчётам SEC 8-K / 10-K" },
    ],
  },
  {
    category: "3. Сырьё, Макро и Геополитика",
    commands: [
      { syntax: "COMEX", example: "COMEX", desc: "Хранилища COMEX (Gold/Silver Registered & Eligible) + GVZ/OVX" },
      { syntax: "FEDWATCH", example: "FEDWATCH", desc: "Вероятности ставки ФРС (CME FedWatch) и GDPNow" },
      { syntax: "BMAP [QUERY]", example: "BMAP hormuz", desc: "Пропускная способность проливов IMF PortWatch" },
    ],
  },
  {
    category: "4. Портфель, MT5 и Роботы",
    commands: [
      { syntax: "STATUS", example: "STATUS", desc: "Total Net Worth, баланс/эквити USD и активные счета" },
      { syntax: "ROBOTS", example: "ROBOTS", desc: "Статус всех MT5 Bridge и торговых роботов (EA)" },
      { syntax: "DRIFT <MAGIC>", example: "DRIFT 20268009", desc: "Проверка Live vs Backtest Drift по Magic Number" },
      { syntax: "EXEC", example: "EXEC", desc: "Execution Quality: проскальзывание, спред и задержка моста" },
    ],
  },
  {
    category: "5. ETF, Кванты и Деривативы",
    commands: [
      { syntax: "OVERLAP <ETF1> <ETF2>", example: "OVERLAP SPY QQQ", desc: "Пересечение активов ETF по SEC N-PORT" },
      { syntax: "GEX <BTC|ETH>", example: "GEX BTC", desc: "Crypto Options Gamma Exposure (Call/Put Wall, Gamma Flip)" },
    ],
  },
  {
    category: "6. ИИ, Макросы и Система",
    commands: [
      { syntax: "MORNING", example: "MORNING", desc: "Утренний брифинг: STATUS + ROBOTS + FEDWATCH + COMEX" },
      { syntax: "AI <ВОПРОС>", example: "AI Риски по золоту сегодня", desc: "Прямой потоковый запрос в /ws/ai (FreeLLMAPI)" },
      { syntax: "clear", example: "clear", desc: "Очистить ленту консоли (или ⌘K)" },
    ],
  },
];

const ALL_AUTOCOMPLETE = [
  "MORNING",
  "DIVTOP",
  "RISK",
  "STATUS",
  "DIV SCHD",
  "DIV KO",
  "DIV O",
  "DCF AAPL",
  "DCF MSFT",
  "DCF NVDA",
  "COMEX",
  "FEDWATCH",
  "ROBOTS",
  "EXEC",
  "DRIFT ",
  "OVERLAP SPY QQQ",
  "GEX BTC",
  "FTD",
  "EFTS buyback",
  "BMAP hormuz",
  "AI ",
  "clear",
];

function ConsolePage() {
  const navigate = useNavigate();
  const search = Route.useSearch();
  const openAiDrawer = useTerminalStore((s) => s.openAiDrawer);
  const { openMenu, contextMenuNode } = useContextMenu();

  const [input, setInput] = useState("");
  const [history, setHistory] = useState<string[]>([]);
  const [histIdx, setHistIdx] = useState(-1);
  const [feed, setFeed] = useState<ConsoleOutputBlock[]>([]);
  const [running, setRunning] = useState(false);

  const [macros, setMacros] = useState<ConsoleMacroDto[]>([]);
  const [macroModalOpen, setMacroModalOpen] = useState(false);
  const [macroAlias, setMacroAlias] = useState("");
  const [macroTitle, setMacroTitle] = useState("");
  const [macroCommandsText, setMacroCommandsText] = useState("STATUS\nROBOTS\nCOMEX");

  const [refOpen, setRefOpen] = useState(true);
  const [leftCollapsed, setLeftCollapsed] = useState(false);
  const [refQuery, setRefQuery] = useState("");
  const [clearBeforeRun, setClearBeforeRun] = useState(true);
  const inputRef = useRef<HTMLInputElement>(null);

  const loadMacros = useCallback(async () => {
    try {
      const res = await apiRequest<{ items: ConsoleMacroDto[] }>("/pro-analytics/console/macros");
      setMacros(res.items ?? []);
    } catch {
      setMacros([]);
    }
  }, []);

  useEffect(() => {
    void loadMacros();
  }, [loadMacros]);

  const runCommand = useCallback(
    async (rawCmd: string) => {
      const trimmed = rawCmd.trim();
      if (!trimmed) return;
      if (trimmed.toLowerCase() === "clear") {
        setFeed([]);
        setInput("");
        return;
      }
      setHistory((prev) => [trimmed, ...prev.filter((c) => c !== trimmed)].slice(0, 60));
      setHistIdx(-1);
      setInput("");
      setRunning(true);
      soundEngine.play("levelClick");

      try {
        const res = await apiRequest<{
          is_macro: boolean;
          macro_alias?: string;
          executed_at: string;
          blocks: Array<Omit<ConsoleOutputBlock, "id" | "timestamp">>;
        }>("/pro-analytics/console/execute", {
          method: "POST",
          body: JSON.stringify({ command: trimmed, env: search.env }),
        });

        const nowLabel = new Date().toISOString().slice(11, 19);
        const newBlocks: ConsoleOutputBlock[] = (res.blocks ?? []).map((b, i) => ({
          ...b,
          id: `${Date.now()}_${i}_${Math.random().toString(36).slice(2, 6)}`,
          timestamp: nowLabel,
        }));

        for (const blk of newBlocks) {
          if (blk.kind === "ai_trigger" && blk.prompt) {
            openAiDrawer({
              pageRoute: "/console",
              entityLabel: "Командная консоль",
              initialQuestion: blk.prompt,
              autoRun: true,
            });
          }
        }

        setFeed((prev) => (clearBeforeRun ? newBlocks : [...newBlocks, ...prev].slice(0, 80)));
      } catch (err) {
        notify.error("Ошибка команды", err instanceof Error ? err.message : String(err));
      } finally {
        setRunning(false);
      }
    },
    [clearBeforeRun, openAiDrawer, search.env],
  );

  // Execute initial ?cmd=... if passed via URL
  useEffect(() => {
    if (search.cmd) {
      void runCommand(search.cmd);
      void navigate({ to: "/console", search: { cmd: "", env: search.env }, replace: true });
    }
  }, [search.cmd, search.env, navigate, runCommand]);

  // ⌘K inside console clears feed when input is focused
  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter") {
      e.preventDefault();
      void runCommand(input);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      if (history.length > 0) {
        const nextIdx = Math.min(history.length - 1, histIdx + 1);
        setHistIdx(nextIdx);
        setInput(history[nextIdx] ?? "");
      }
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      if (histIdx > 0) {
        const nextIdx = histIdx - 1;
        setHistIdx(nextIdx);
        setInput(history[nextIdx] ?? "");
      } else {
        setHistIdx(-1);
        setInput("");
      }
    } else if (e.key === "Tab") {
      e.preventDefault();
      const q = input.trim().toUpperCase();
      if (!q) return;
      const pool = [...macros.map((m) => m.alias), ...ALL_AUTOCOMPLETE];
      const match = pool.find((c) => c.toUpperCase().startsWith(q));
      if (match) setInput(match);
    } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
      e.preventDefault();
      setFeed([]);
    }
  };

  const formatBlockText = (b: ConsoleOutputBlock) => {
    const lines = [`> ${b.command}`, `### ${b.title}`];
    if (b.metrics) {
      for (const m of b.metrics) lines.push(`- ${m.label}: ${m.value}`);
    }
    if (b.columns && b.rows) {
      lines.push(`| ${b.columns.join(" | ")} |`);
      for (const r of b.rows) lines.push(`| ${r.join(" | ")} |`);
    }
    if (b.note) lines.push(b.note);
    return lines.join("\n");
  };

  const handleSaveToNotes = async (b: ConsoleOutputBlock) => {
    try {
      await apiRequest("/pro-analytics/research-notes", {
        method: "POST",
        body: JSON.stringify({
          symbol: b.command.split(" ")[1]?.toUpperCase() || "CONSOLE",
          title: b.title,
          body_markdown: formatBlockText(b),
          tags: ["console"],
          timeframe: "REPL",
        }),
      });
      notify.success("Сохранено в заметки", "Запись добавлена в Research Notes");
    } catch (err) {
      notify.error("Ошибка сохранения", err instanceof Error ? err.message : String(err));
    }
  };

  const handleExportSessionMd = async () => {
    const md = [
      `# Huseynovlar Terminal — Console Session (${new Date().toISOString()})`,
      "",
      ...feed.map((b) => formatBlockText(b)),
    ].join("\n\n---\n\n");
    await exportFile(md, `huseynovlar-console-${new Date().toISOString().slice(0, 10)}.md`, "text/markdown");
    notify.success("Сессия экспортирована", "Файл Markdown сохранён");
  };

  const handleCreateMacro = async (e: React.FormEvent) => {
    e.preventDefault();
    const cmds = macroCommandsText
      .split("\n")
      .map((s) => s.trim())
      .filter(Boolean);
    if (!macroAlias.trim() || cmds.length === 0) return;
    try {
      await apiRequest("/pro-analytics/console/macros", {
        method: "POST",
        body: JSON.stringify({
          alias: macroAlias.trim().toUpperCase(),
          title: macroTitle.trim() || `Макрос ${macroAlias.trim().toUpperCase()}`,
          commands: cmds,
          pinned: true,
        }),
      });
      setMacroModalOpen(false);
      setMacroAlias("");
      setMacroTitle("");
      await loadMacros();
      notify.success("Макрос сохранён", "Доступен в консоли и Command Bar (⌘K)");
    } catch (err) {
      notify.error("Ошибка создания макроса", err instanceof Error ? err.message : String(err));
    }
  };

  const handleDeleteMacro = async (id: string) => {
    try {
      await apiRequest(`/pro-analytics/console/macros/${id}`, { method: "DELETE" });
      await loadMacros();
      notify.info("Макрос удалён");
    } catch {
      notify.error("Не удалось удалить макрос");
    }
  };

  const filteredRef = useMemo(() => {
    if (!refQuery.trim()) return COMMAND_REFERENCE;
    const ql = refQuery.trim().toLowerCase();
    return COMMAND_REFERENCE.map((cat) => ({
      ...cat,
      commands: cat.commands.filter(
        (c) =>
          c.syntax.toLowerCase().includes(ql) ||
          c.example.toLowerCase().includes(ql) ||
          c.desc.toLowerCase().includes(ql),
      ),
    })).filter((c) => c.commands.length > 0);
  }, [refQuery]);

  const sortedFeed = useMemo(() => {
    const pinned = feed.filter((b) => b.pinned);
    const rest = feed.filter((b) => !b.pinned);
    return [...pinned, ...rest];
  }, [feed]);

  return (
    <div className="flex h-[calc(100vh-56px)] flex-col gap-2">
      <PageHeader
        title="Командная консоль"
        badge="Interactive REPL · Макросы · Tab автодополнение"
        aiEntityLabel="Командная консоль (REPL)"
        actions={
          <div className="flex items-center gap-1.5">
            <EnvModeSwitcher
              value={search.env}
              onChange={(env) => void navigate({ to: "/console", search: { ...search, env }, replace: true })}
            />
            <label className="inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2 text-[11px] text-[var(--text-secondary)]">
              <input
                type="checkbox"
                checked={clearBeforeRun}
                onChange={(e) => setClearBeforeRun(e.target.checked)}
                className="size-3.5 accent-[var(--accent-blue)]"
              />
              <span>Очищать вывод</span>
            </label>
            <button
              type="button"
              onClick={() => void handleExportSessionMd()}
              disabled={feed.length === 0}
              className="ht-pressable inline-flex h-7 items-center gap-1 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2 text-[11px] font-medium text-[var(--text-primary)] hover:border-[var(--accent-blue)] disabled:opacity-45"
            >
              <Download className="size-3.5" />
              <span>Экспорт MD</span>
            </button>
            <button
              type="button"
              onClick={() => {
                const trigger = document.querySelector<HTMLButtonElement>('[data-sidebar="trigger"]');
                trigger?.click();
                setLeftCollapsed((v) => !v);
              }}
              title="Свернуть / развернуть левую панель"
              className="ht-pressable inline-flex h-7 items-center gap-1 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2 text-[11px] font-medium text-[var(--text-primary)] hover:border-[var(--accent-blue)]"
            >
              {leftCollapsed ? <PanelLeftOpen className="size-3.5" /> : <PanelLeftClose className="size-3.5" />}
              <span>Левая панель</span>
            </button>
            <button
              type="button"
              onClick={() => setRefOpen((v) => !v)}
              className="ht-pressable inline-flex h-7 items-center gap-1 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2 text-[11px] font-medium text-[var(--text-primary)] hover:border-[var(--accent-blue)]"
            >
              {refOpen ? <PanelRightClose className="size-3.5" /> : <PanelRightOpen className="size-3.5" />}
              <span>Справочник</span>
            </button>
          </div>
        }
      />

      <div className="grid min-h-0 flex-1 grid-cols-1 gap-2 lg:grid-cols-12">
        {/* LEFT: INTERACTIVE REPL */}
        <div className={`flex min-h-0 flex-col gap-2 ${refOpen ? "lg:col-span-8" : "lg:col-span-12"}`}>
          {/* Macro Bar */}
          <div className="flex flex-wrap items-center gap-1 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-2 py-1.5">
            <span className="mr-1 font-mono text-[10px] font-semibold uppercase text-[var(--text-muted)]">Макросы:</span>
            {macros.map((m) => (
              <div key={m.id} className="inline-flex items-center rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)]">
                <button
                  type="button"
                  onClick={() => void runCommand(m.alias)}
                  title={`${m.title}: ${m.commands.join(" → ")}`}
                  className="ht-pressable inline-flex h-6 items-center gap-1 px-2 font-mono text-[11px] font-semibold text-[var(--text-primary)] hover:text-[var(--accent-blue)]"
                >
                  <Play className="size-2.5 text-[var(--bull)]" />
                  <span>{m.alias}</span>
                </button>
                {!m.builtin ? (
                  <button
                    type="button"
                    onClick={() => void handleDeleteMacro(m.id)}
                    className="px-1 text-[var(--text-muted)] hover:text-[var(--bear)]"
                    title="Удалить макрос"
                  >
                    <Trash2 className="size-3" />
                  </button>
                ) : null}
              </div>
            ))}
            <button
              type="button"
              onClick={() => setMacroModalOpen(true)}
              className="ht-pressable inline-flex h-6 items-center gap-1 rounded-[4px] border border-dashed border-[var(--border-strong)] px-2 text-[11px] text-[var(--text-secondary)] hover:border-[var(--accent-blue)] hover:text-[var(--accent-blue)]"
            >
              <Plus className="size-3" />
              <span>Новый макрос</span>
            </button>
          </div>

          {/* Command Prompt Input */}
          <div className="flex items-center gap-2 rounded-[4px] border border-[var(--border-strong)] bg-[var(--bg-panel)] px-2.5 py-1.5">
            <TerminalIcon className="size-4 shrink-0 text-[var(--accent-blue)]" />
            <input
              ref={inputRef}
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={handleKeyDown}
              placeholder="Введите команду (напр. MORNING, DIV SCHD, DCF AAPL, COMEX, OVERLAP SPY QQQ, GEX BTC, AI …) — Tab автодополнение, ↑/↓ история"
              className="h-7 flex-1 bg-transparent font-mono text-[12.5px] text-[var(--text-primary)] outline-none placeholder:text-[var(--text-muted)]"
            />
            <button
              type="button"
              disabled={running || !input.trim()}
              onClick={() => void runCommand(input)}
              className="ht-pressable inline-flex h-7 items-center gap-1 rounded-[4px] border border-[var(--accent-blue)] bg-[var(--accent-blue)] px-3 font-mono text-[11px] font-semibold text-white disabled:opacity-45"
            >
              <Play className="size-3" />
              <span>Выполнить</span>
            </button>
          </div>

          {/* Output Feed */}
          <div className="min-h-0 flex-1 space-y-2 overflow-y-auto pr-0.5">
            {sortedFeed.length === 0 ? (
              <div className="flex h-full flex-col items-center justify-center rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-6 text-center">
                <TerminalIcon className="mb-2 size-7 text-[var(--text-muted)]" />
                <div className="font-mono text-[12.5px] font-semibold text-[var(--text-primary)]">
                  Huseynovlar Terminal Console — Готова к вводу
                </div>
                <p className="mt-1 max-w-md text-[11.5px] text-[var(--text-muted)]">
                  Запустите макрос <b>MORNING</b> или введите команду: <code>DIV SCHD</code>, <code>DCF AAPL</code>,{" "}
                  <code>COMEX</code>, <code>FEDWATCH</code>, <code>OVERLAP SPY QQQ</code>, <code>ROBOTS</code>.
                </p>
              </div>
            ) : (
              sortedFeed.map((blk) => (
                <div
                  key={blk.id}
                  onContextMenu={(e) =>
                    openMenu(
                      e,
                      buildConsoleContextMenu({
                        command: blk.command,
                        outputText: formatBlockText(blk),
                        route: blk.route,
                        navigate: (to) => void navigate({ to: to as never }),
                        onRepeat: () => void runCommand(blk.command),
                        onSaveMacro: () => {
                          setMacroAlias(blk.command.split(" ")[0] || "CUSTOM");
                          setMacroCommandsText(blk.command);
                          setMacroModalOpen(true);
                        },
                        onClear: () => setFeed([]),
                      }),
                    )
                  }
                  className={`space-y-2 rounded-[4px] border bg-[var(--bg-panel)] p-3 ${
                    blk.pinned ? "border-[var(--accent-blue)]" : "border-[var(--border-subtle)]"
                  }`}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] pb-1.5">
                    <div className="flex items-center gap-2">
                      <span className="font-mono text-[10.5px] text-[var(--text-muted)]">{blk.timestamp}</span>
                      <span className="rounded-[2px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-1.5 py-0.5 font-mono text-[10.5px] font-bold text-[var(--accent-blue)]">
                        &gt; {blk.command}
                      </span>
                      <span className="text-[12px] font-semibold text-[var(--text-primary)]">{blk.title}</span>
                    </div>
                    <div className="flex flex-wrap items-center gap-1">
                      {blk.route ? (
                        <button
                          type="button"
                          onClick={() => void navigate({ to: blk.route as never })}
                          className="ht-pressable inline-flex h-6 items-center gap-1 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2 text-[10.5px] text-[var(--text-primary)] hover:border-[var(--accent-blue)]"
                        >
                          <span>Открыть в полном разделе</span>
                          <ExternalLink className="size-3" />
                        </button>
                      ) : null}
                      <button
                        type="button"
                        onClick={() => {
                          void navigator.clipboard?.writeText(formatBlockText(blk));
                          soundEngine.play("levelClick");
                          notify.success("Скопировано");
                        }}
                        className="ht-pressable inline-flex h-6 items-center gap-1 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-1.5 text-[10.5px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                        title="Копировать"
                      >
                        <Copy className="size-3" />
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleSaveToNotes(blk)}
                        className="ht-pressable inline-flex h-6 items-center gap-1 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-1.5 text-[10.5px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                        title="Сохранить в заметку (Research Notes)"
                      >
                        <BookmarkPlus className="size-3" />
                      </button>
                      <button
                        type="button"
                        onClick={() => notify.info("Telegram", "Вывод подготовлен для отправки в Telegram-бот")}
                        className="ht-pressable inline-flex h-6 items-center gap-1 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-1.5 text-[10.5px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                        title="Отправить в Telegram"
                      >
                        <Send className="size-3" />
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          setFeed((prev) => prev.map((x) => (x.id === blk.id ? { ...x, pinned: !x.pinned } : x)))
                        }
                        className={`ht-pressable inline-flex h-6 items-center gap-1 rounded-[4px] border px-1.5 text-[10.5px] ${
                          blk.pinned
                            ? "border-[var(--accent-blue)] bg-[var(--accent-blue)] text-white"
                            : "border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-secondary)]"
                        }`}
                        title="Закрепить"
                      >
                        <Pin className="size-3" />
                      </button>
                    </div>
                  </div>

                  {blk.metrics ? (
                    <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-4">
                      {blk.metrics.map((m) => (
                        <div key={m.label} className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2 py-1.5">
                          <div className="text-[10px] text-[var(--text-muted)]">{m.label}</div>
                          <div
                            className={`font-mono text-[12.5px] font-semibold tabular-nums ${
                              m.tone === "bull"
                                ? "text-[var(--bull)]"
                                : m.tone === "bear"
                                  ? "text-[var(--bear)]"
                                  : m.tone === "amber"
                                    ? "text-[var(--accent-amber)]"
                                    : "text-[var(--text-primary)]"
                            }`}
                          >
                            {m.value}
                          </div>
                        </div>
                      ))}
                    </div>
                  ) : null}

                  {blk.columns && blk.rows ? (
                    (() => {
                      const cols = blk.columns;
                      const looksLikeTickerCol = (name: string) =>
                        /тикер|символ|актив|ticker|symbol|asset|pair|инструмент/i.test(name);
                      const tickerColIdx = cols.findIndex(looksLikeTickerCol);
                      const tableRows = blk.rows.map((r, ri) => {
                        const obj: Record<string, string> = { _idx: String(ri) };
                        cols.forEach((_c, ci) => {
                          obj[`c${ci}`] = String(r[ci] ?? "");
                        });
                        if (tickerColIdx >= 0) {
                          const raw = String(r[tickerColIdx] ?? "").trim();
                          const match = raw.match(/^[A-Za-z0-9._/-]{2,14}/);
                          if (match) obj.symbol = match[0].toUpperCase();
                        }
                        return obj;
                      });
                      const dtCols: DataTableColumn<Record<string, string>>[] = cols.map((col, ci) => {
                        const isSymCol = ci === tickerColIdx;
                        const isNumeric = blk.rows?.some((r) => /^[-+$€£%]?\d[\d,.\s%$]*$/.test(String(r[ci] ?? "").trim()));
                        return {
                          id: `c${ci}`,
                          header: col,
                          label: col,
                          sortable: true,
                          sortValue: (row) => {
                            const val = row[`c${ci}`] ?? "";
                            const num = Number(val.replace(/[^0-9.-]/g, ""));
                            return Number.isFinite(num) && /\d/.test(val) ? num : val;
                          },
                          align: isNumeric && !isSymCol ? "right" : "left",
                          numeric: isNumeric && !isSymCol,
                          render: (row) => {
                            const val = row[`c${ci}`] ?? "";
                            if (isSymCol && row.symbol) {
                              return (
                                <span className="inline-flex items-center gap-1.5 font-mono font-semibold text-[var(--text-primary)]">
                                  <AssetIcon symbol={row.symbol} size={15} />
                                  <span>{val}</span>
                                </span>
                              );
                            }
                            return <span className="font-mono text-[11px] tabular-nums">{val}</span>;
                          },
                        };
                      });
                      return (
                        <DataTable
                          tableId="console-ai-table"
                          data={tableRows}
                          columns={dtCols}
                          getRowId={(r) => r._idx}
                          searchable={tableRows.length > 5}
                          searchPlaceholder="Фильтр строк…"
                          onRowClick={(row) => {
                            if (row.symbol) {
                              void navigate({ to: "/markets/$symbol", params: { symbol: row.symbol } });
                            }
                          }}
                          className="w-full"
                        />
                      );
                    })()
                  ) : null}

                  {blk.note ? <div className="text-[11px] text-[var(--text-secondary)]">{blk.note}</div> : null}
                </div>
              ))
            )}
          </div>
        </div>

        {/* RIGHT: COLLAPSIBLE COMMAND REFERENCE */}
        {refOpen ? (
          <div className="flex min-h-0 flex-col rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-2.5 lg:col-span-4">
            <div className="mb-2 flex items-center justify-between border-b border-[var(--border-subtle)] pb-1.5">
              <div className="flex items-center gap-1.5 text-[12px] font-semibold text-[var(--text-primary)]">
                <BookOpen className="size-3.5 text-[var(--accent-blue)]" />
                <span>Справочник команд (6 категорий)</span>
              </div>
              <button
                type="button"
                onClick={() => setRefOpen(false)}
                title="Скрыть справочник"
                className="ht-pressable inline-flex size-6 items-center justify-center rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              >
                <X className="size-3.5" />
              </button>
            </div>

            <div className="relative mb-2">
              <Search className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
              <input
                value={refQuery}
                onChange={(e) => setRefQuery(e.target.value)}
                placeholder="Поиск по командам и примерам…"
                className="h-7 w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-input)] pr-2 pl-7 text-[11.5px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-blue)]"
              />
            </div>

            <div className="min-h-0 flex-1 space-y-2.5 overflow-y-auto pr-0.5">
              {filteredRef.map((cat) => (
                <div key={cat.category} className="space-y-1">
                  <div className="font-mono text-[10px] font-bold uppercase tracking-wider text-[var(--text-muted)]">
                    {cat.category}
                  </div>
                  {cat.commands.map((c) => (
                    <div
                      key={c.syntax}
                      className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-2"
                    >
                      <div className="flex items-center justify-between gap-1">
                        <span className="font-mono text-[11px] font-bold text-[var(--accent-blue)]">{c.syntax}</span>
                        <div className="flex items-center gap-1">
                          <button
                            type="button"
                            onClick={() => {
                              setInput(c.example);
                              inputRef.current?.focus();
                            }}
                            className="ht-pressable rounded-[2px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-1.5 py-0.5 text-[10px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                          >
                            Вставить
                          </button>
                          <button
                            type="button"
                            onClick={() => void runCommand(c.example)}
                            className="ht-pressable rounded-[2px] border border-[var(--accent-blue)] bg-[var(--accent-blue)] px-1.5 py-0.5 text-[10px] font-medium text-white"
                          >
                            Запустить
                          </button>
                        </div>
                      </div>
                      <p className="mt-1 text-[11px] text-[var(--text-secondary)]">{c.desc}</p>
                    </div>
                  ))}
                </div>
              ))}
            </div>
          </div>
        ) : null}
      </div>

      {/* Create Macro Modal */}
      <TerminalModal open={macroModalOpen} onClose={() => setMacroModalOpen(false)} title="Создать пользовательский макрос">
        <form onSubmit={(e) => void handleCreateMacro(e)} className="space-y-3">
          <div className="grid grid-cols-2 gap-2">
            <label className="space-y-1">
              <span className="text-[11px] text-[var(--text-secondary)]">Алиас (латиница, без пробелов)</span>
              <input
                required
                value={macroAlias}
                onChange={(e) => setMacroAlias(e.target.value.toUpperCase())}
                placeholder="MY_MORNING"
                className="h-8 w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2 font-mono text-[12px] uppercase"
              />
            </label>
            <label className="space-y-1">
              <span className="text-[11px] text-[var(--text-secondary)]">Название</span>
              <input
                value={macroTitle}
                onChange={(e) => setMacroTitle(e.target.value)}
                placeholder="Мой утренний чеклист"
                className="h-8 w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2 text-[12px]"
              />
            </label>
          </div>
          <label className="block space-y-1">
            <span className="text-[11px] text-[var(--text-secondary)]">Команды (по одной на строку)</span>
            <textarea
              rows={5}
              required
              value={macroCommandsText}
              onChange={(e) => setMacroCommandsText(e.target.value)}
              className="w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-input)] p-2 font-mono text-[12px]"
            />
          </label>
          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setMacroModalOpen(false)}
              className="h-8 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 text-[12px]"
            >
              Отмена
            </button>
            <button
              type="submit"
              className="h-8 rounded-[4px] border border-[var(--accent-blue)] bg-[var(--accent-blue)] px-3.5 text-[12px] font-medium text-white"
            >
              Сохранить макрос
            </button>
          </div>
        </form>
      </TerminalModal>

      {contextMenuNode}
    </div>
  );
}
