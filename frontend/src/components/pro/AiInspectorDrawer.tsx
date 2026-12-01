import { type FormEvent, useCallback, useEffect, useRef, useState } from "react";

import { Bot, Download, History, Pin, Search, Send, Trash2, X } from "lucide-react";

import { TerminalSkeleton } from "@/components/core/TerminalSkeleton";
import { notify } from "@/components/ui/toast";
import { apiRequest, getAccessToken } from "@/framework/api-client";
import { soundEngine } from "@/framework/sound-engine";
import { useTerminalStore } from "@/framework/terminal-store";
import { exportFile } from "@/lib/export-file";

interface AiHistoryRow {
  id: string;
  created_at_utc: string;
  page_route: string;
  entity_label: string;
  provider_model: string;
  prompt_type: string;
  user_prompt: string;
  ai_response: string;
  is_pinned: boolean;
}

function buildAiWsUrl(): string {
  const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
  const token = getAccessToken();
  const base = `${proto}//${window.location.host}/api/v1/ws/ai`;
  return token ? `${base}?token=${encodeURIComponent(token)}` : base;
}

/**
 * Cross-Cutting Opaque 420px AI Inspector Drawer (Section 4.2 & 4.3).
 * - Streams real-time tokens strictly over `/ws/ai` (FreeLLMAPI + fallback).
 * - Shows paragraph skeleton before first token, plays `confirmation_001.ogg` on completion.
 * - Includes follow-up question input and persistent PostgreSQL `История` tab.
 */
export function AiInspectorDrawer() {
  const open = useTerminalStore((s) => s.aiDrawerOpen);
  const close = useTerminalStore((s) => s.closeAiDrawer);
  const tab = useTerminalStore((s) => s.aiDrawerTab);
  const setTab = useTerminalStore((s) => s.setAiDrawerTab);
  const context = useTerminalStore((s) => s.aiDrawerContext);
  const language = useTerminalStore((s) => s.language);
  const envMode = useTerminalStore((s) => s.envMode);

  const [streaming, setStreaming] = useState(false);
  const [waitingFirstToken, setWaitingFirstToken] = useState(false);
  const [responseText, setResponseText] = useState("");
  const [modelName, setModelName] = useState("");
  const [lastInteractionId, setLastInteractionId] = useState<string | null>(null);
  const [question, setQuestion] = useState("");
  const [errorText, setErrorText] = useState<string | null>(null);

  const [historyScope, setHistoryScope] = useState<"page" | "all">("page");
  const [historyQuery, setHistoryQuery] = useState("");
  const [historyRows, setHistoryRows] = useState<AiHistoryRow[]>([]);
  const [historyLoading, setHistoryLoading] = useState(false);

  const wsRef = useRef<WebSocket | null>(null);
  const pendingReqRef = useRef<Record<string, unknown> | null>(null);

  const pageRoute = context?.pageRoute || (typeof window !== "undefined" ? window.location.pathname : "/dashboard");
  const entityLabel = context?.entityLabel || context?.symbol || "";

  const sendOverWs = useCallback((payload: Record<string, unknown>) => {
    setErrorText(null);
    setResponseText("");
    setStreaming(true);
    setWaitingFirstToken(true);
    setLastInteractionId(null);

    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(payload));
      return;
    }
    pendingReqRef.current = payload;
    const sock = new WebSocket(buildAiWsUrl());
    wsRef.current = sock;
    sock.onopen = () => {
      if (pendingReqRef.current) {
        sock.send(JSON.stringify(pendingReqRef.current));
        pendingReqRef.current = null;
      }
    };
    sock.onmessage = (evt) => {
      try {
        const msg = JSON.parse(String(evt.data)) as Record<string, unknown>;
        if (msg.type === "ai.chunk") {
          setWaitingFirstToken(false);
          setResponseText((prev) => prev + String(msg.delta ?? ""));
          if (msg.model) setModelName(String(msg.model));
        } else if (msg.type === "ai.done") {
          setStreaming(false);
          setWaitingFirstToken(false);
          if (msg.model) setModelName(String(msg.model));
          if (msg.interaction_id) setLastInteractionId(String(msg.interaction_id));
          soundEngine.play("settingsSaved");
        } else if (msg.type === "ai.error") {
          setStreaming(false);
          setWaitingFirstToken(false);
          setErrorText(String(msg.detail ?? "Ошибка генерации ИИ"));
        }
      } catch {
        // ignore
      }
    };
    sock.onerror = () => {
      setStreaming(false);
      setWaitingFirstToken(false);
      setErrorText("Не удалось подключиться к /ws/ai");
    };
    sock.onclose = () => {
      if (wsRef.current === sock) wsRef.current = null;
    };
  }, []);

  // Auto-run summary when opened with autoRun=true
  useEffect(() => {
    if (!open) return;
    if (tab === "chat" && context?.autoRun) {
      sendOverWs({
        type: "ai.ask",
        page_route: pageRoute,
        entity_label: entityLabel,
        symbol: context.symbol || "",
        prompt: context.initialQuestion || "",
        language,
        env: envMode,
      });
    }
  }, [open, context, tab, pageRoute, entityLabel, language, envMode, sendOverWs]);

  // Close WebSocket on unmount or close
  useEffect(() => {
    if (!open && wsRef.current) {
      wsRef.current.close();
      wsRef.current = null;
    }
  }, [open]);

  const loadHistory = useCallback(async () => {
    setHistoryLoading(true);
    try {
      const qs = new URLSearchParams();
      if (historyQuery.trim()) qs.set("q", historyQuery.trim());
      if (historyScope === "page" && pageRoute) qs.set("page_route", pageRoute);
      const rows = await apiRequest<AiHistoryRow[]>(`/intelligence/ai/history?${qs.toString()}`);
      setHistoryRows(Array.isArray(rows) ? rows : []);
    } catch {
      setHistoryRows([]);
    } finally {
      setHistoryLoading(false);
    }
  }, [historyQuery, historyScope, pageRoute]);

  useEffect(() => {
    if (open && tab === "history") {
      void loadHistory();
    }
  }, [open, tab, loadHistory]);

  if (!open) return null;

  const handleAsk = (e: FormEvent) => {
    e.preventDefault();
    const q = question.trim();
    if (!q || streaming) return;
    setQuestion("");
    sendOverWs({
      type: "ai.ask",
      page_route: pageRoute,
      entity_label: entityLabel,
      symbol: context?.symbol || "",
      prompt: q,
      language,
      env: envMode,
    });
  };

  const handlePin = async (id: string) => {
    try {
      await apiRequest(`/intelligence/ai/history/${id}/pin`, { method: "PATCH" });
      void loadHistory();
    } catch {
      notify.error("Ошибка", "Не удалось закрепить запись");
    }
  };

  const handleTelegram = async (id: string) => {
    try {
      await apiRequest(`/intelligence/ai/history/${id}/telegram`, { method: "POST" });
      notify.success("Telegram", "AI-сводка отправлена в Telegram");
    } catch {
      notify.error("Ошибка", "Не удалось отправить в Telegram");
    }
  };

  const handleDelete = async (id: string) => {
    try {
      await apiRequest(`/intelligence/ai/history/${id}`, { method: "DELETE" });
      setHistoryRows((prev) => prev.filter((r) => r.id !== id));
    } catch {
      notify.error("Ошибка", "Не удалось удалить запись");
    }
  };

  const handleExportMd = (row: AiHistoryRow) => {
    const md = `# AI Сводка — ${row.entity_label || row.page_route}\n\n- Время (UTC): ${row.created_at_utc}\n- Модель: ${row.provider_model}\n- Запрос: ${row.user_prompt}\n\n${row.ai_response}\n`;
    void exportFile(md, `ai-summary-${row.id.slice(0, 8)}.md`, "text/markdown;charset=utf-8");
  };

  return (
    <aside
      aria-label="AI-инспектор"
      className="fixed top-0 right-0 z-[9500] flex h-dvh w-full max-w-[420px] flex-col border-l border-[var(--border-strong)] bg-[var(--bg-panel)] text-[var(--text-primary)]"
    >
      {/* Header */}
      <div className="flex h-[50px] shrink-0 items-center justify-between border-b border-[var(--border-subtle)] px-3">
        <div className="flex min-w-0 items-center gap-2">
          <Bot className="size-4 shrink-0 text-[var(--accent-blue)]" />
          <div className="min-w-0">
            <div className="truncate text-xs font-semibold">AI-инспектор</div>
            <div className="truncate font-mono text-[10px] text-[var(--text-muted)]">
              {entityLabel ? `${entityLabel} · ` : ""}
              {pageRoute}
            </div>
          </div>
        </div>
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => setTab("chat")}
            className={`rounded-[4px] px-2 py-1 text-[11px] font-medium ${
              tab === "chat"
                ? "bg-[var(--bg-elevated)] text-[var(--text-primary)] ring-1 ring-[var(--border-strong)]"
                : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
            }`}
          >
            Сводка
          </button>
          <button
            type="button"
            onClick={() => setTab("history")}
            className={`inline-flex items-center gap-1 rounded-[4px] px-2 py-1 text-[11px] font-medium ${
              tab === "history"
                ? "bg-[var(--bg-elevated)] text-[var(--text-primary)] ring-1 ring-[var(--border-strong)]"
                : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
            }`}
          >
            <History className="size-3" />
            История
          </button>
          <button
            type="button"
            onClick={close}
            className="ml-1 rounded-[4px] p-1 text-[var(--text-muted)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
            aria-label="Закрыть AI-инспектор"
          >
            <X className="size-4" />
          </button>
        </div>
      </div>

      {tab === "chat" ? (
        <>
          <div className="pro-scroll flex-1 space-y-3 overflow-y-auto p-3 text-xs leading-relaxed select-text">
            {waitingFirstToken ? (
              <div className="space-y-2.5 pt-1">
                <TerminalSkeleton className="h-3.5 w-3/4" />
                <TerminalSkeleton className="h-3.5 w-full" />
                <TerminalSkeleton className="h-3.5 w-5/6" />
                <TerminalSkeleton className="h-3.5 w-2/3" />
              </div>
            ) : errorText ? (
              <div className="rounded-[4px] border border-[var(--bear)]/50 bg-[var(--bear-bg)] p-2.5 text-xs text-[var(--bear)]">
                {errorText}
              </div>
            ) : responseText ? (
              <div className="space-y-2">
                <div className="flex items-center justify-between font-mono text-[10px] text-[var(--text-muted)]">
                  <span>{modelName || "FreeLLMAPI"}</span>
                  {streaming ? <span className="text-[var(--accent-blue)]">стриминг…</span> : <span>готово</span>}
                </div>
                <div className="whitespace-pre-wrap rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3 text-[12px] leading-5 text-[var(--text-primary)]">
                  {responseText}
                </div>
                {lastInteractionId && !streaming ? (
                  <div className="flex items-center gap-1.5 pt-1">
                    <button
                      type="button"
                      onClick={() => void handleTelegram(lastInteractionId)}
                      className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2 py-1 text-[11px] hover:border-[var(--border-strong)]"
                    >
                      В Telegram
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        void exportFile(
                          responseText,
                          `ai-summary-${lastInteractionId.slice(0, 8)}.md`,
                          "text/markdown;charset=utf-8",
                        )
                      }
                      className="inline-flex items-center gap-1 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2 py-1 text-[11px] hover:border-[var(--border-strong)]"
                    >
                      <Download className="size-3" />
                      Markdown
                    </button>
                  </div>
                ) : null}
              </div>
            ) : (
              <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-3 text-[11px] text-[var(--text-secondary)]">
                Нажмите кнопку ниже или задайте уточняющий вопрос по текущей странице — контекст терминала (баланс,
                риски, роботы, новости и макро-календарь) собирается на сервере автоматически и обезличивается перед
                отправкой.
                <div className="mt-2.5">
                  <button
                    type="button"
                    onClick={() =>
                      sendOverWs({
                        type: "ai.ask",
                        page_route: pageRoute,
                        entity_label: entityLabel,
                        symbol: context?.symbol || "",
                        prompt: "",
                        language,
                        env: envMode,
                      })
                    }
                    className="rounded-[4px] bg-[var(--accent-blue)] px-2.5 py-1 text-[11px] font-medium text-white"
                  >
                    Собрать AI Сводку
                  </button>
                </div>
              </div>
            )}
          </div>

          <form
            onSubmit={handleAsk}
            className="flex shrink-0 items-center gap-1.5 border-t border-[var(--border-subtle)] bg-[var(--bg-panel)] p-2.5"
          >
            <input
              type="text"
              value={question}
              onChange={(e) => setQuestion(e.target.value)}
              placeholder="Уточняющий вопрос по этой странице…"
              disabled={streaming}
              className="h-8 min-w-0 flex-1 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2.5 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent-blue)]"
            />
            <button
              type="submit"
              disabled={streaming || !question.trim()}
              className="inline-flex h-8 items-center gap-1 rounded-[4px] bg-[var(--accent-blue)] px-2.5 text-xs font-medium text-white disabled:opacity-50"
            >
              <Send className="size-3.5" />
            </button>
          </form>
        </>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col">
          <div className="space-y-2 border-b border-[var(--border-subtle)] p-2.5">
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={() => setHistoryScope("page")}
                className={`flex-1 rounded-[4px] border px-2 py-1 text-[11px] font-medium ${
                  historyScope === "page"
                    ? "border-[var(--accent-blue)] bg-[var(--bg-elevated)] text-[var(--text-primary)]"
                    : "border-[var(--border-subtle)] text-[var(--text-muted)]"
                }`}
              >
                Только эта страница
              </button>
              <button
                type="button"
                onClick={() => setHistoryScope("all")}
                className={`flex-1 rounded-[4px] border px-2 py-1 text-[11px] font-medium ${
                  historyScope === "all"
                    ? "border-[var(--accent-blue)] bg-[var(--bg-elevated)] text-[var(--text-primary)]"
                    : "border-[var(--border-subtle)] text-[var(--text-muted)]"
                }`}
              >
                Вся история
              </button>
            </div>
            <div className="relative">
              <Search className="pointer-events-none absolute top-2 left-2.5 size-3.5 text-[var(--text-muted)]" />
              <input
                type="text"
                value={historyQuery}
                onChange={(e) => setHistoryQuery(e.target.value)}
                placeholder="Поиск по истории ИИ…"
                className="h-7 w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-input)] pr-2.5 pl-8 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent-blue)]"
              />
            </div>
          </div>

          <div className="pro-scroll flex-1 space-y-2 overflow-y-auto p-2.5">
            {historyLoading ? (
              <div className="space-y-2">
                <TerminalSkeleton className="h-20 w-full" />
                <TerminalSkeleton className="h-20 w-full" />
              </div>
            ) : historyRows.length === 0 ? (
              <div className="py-8 text-center text-xs text-[var(--text-muted)]">История ИИ пуста</div>
            ) : (
              historyRows.map((row) => (
                <div
                  key={row.id}
                  className="space-y-1.5 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-2.5 text-xs"
                >
                  <div className="flex items-center justify-between gap-2 font-mono text-[10px] text-[var(--text-muted)]">
                    <span className="truncate">
                      {row.entity_label || row.page_route} · {row.provider_model}
                    </span>
                    <span className="shrink-0 tabular-nums">{row.created_at_utc.slice(0, 16).replace("T", " ")}</span>
                  </div>
                  <div className="font-medium text-[var(--text-primary)]">{row.user_prompt}</div>
                  <div className="line-clamp-4 whitespace-pre-wrap text-[11px] text-[var(--text-secondary)] select-text">
                    {row.ai_response}
                  </div>
                  <div className="flex items-center gap-1 pt-1">
                    <button
                      type="button"
                      onClick={() => void handlePin(row.id)}
                      className={`inline-flex items-center gap-1 rounded-[3px] border px-1.5 py-0.5 text-[10px] ${
                        row.is_pinned
                          ? "border-[var(--accent-amber)] text-[var(--accent-amber)]"
                          : "border-[var(--border-subtle)] text-[var(--text-muted)]"
                      }`}
                    >
                      <Pin className="size-2.5" />
                      {row.is_pinned ? "Закреплено" : "Закрепить"}
                    </button>
                    <button
                      type="button"
                      onClick={() => handleExportMd(row)}
                      className="inline-flex items-center gap-1 rounded-[3px] border border-[var(--border-subtle)] px-1.5 py-0.5 text-[10px] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                    >
                      <Download className="size-2.5" />
                      MD
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleTelegram(row.id)}
                      className="rounded-[3px] border border-[var(--border-subtle)] px-1.5 py-0.5 text-[10px] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                    >
                      Telegram
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleDelete(row.id)}
                      className="ml-auto rounded-[3px] p-1 text-[var(--text-muted)] hover:text-[var(--bear)]"
                      aria-label="Удалить"
                    >
                      <Trash2 className="size-3" />
                    </button>
                  </div>
                </div>
              ))
            )}
          </div>
        </div>
      )}
    </aside>
  );
}
