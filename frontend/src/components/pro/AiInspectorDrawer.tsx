import { type FormEvent, type MouseEvent as ReactMouseEvent, useCallback, useEffect, useRef, useState } from "react";

import { Bot, Download, History, Pin, Search, Send, Trash2, TrendingUp, X } from "lucide-react";

import { TerminalSkeleton } from "@/components/core/TerminalSkeleton";
import { notify } from "@/components/ui/toast";
import { apiRequest, getAccessToken } from "@/framework/api-client";
import { soundEngine } from "@/framework/sound-engine";
import { useTerminalStore } from "@/framework/terminal-store";
import { getActiveAiPageContext } from "@/framework/use-ai-page-context";
import { exportFile } from "@/lib/export-file";
import { useAnimatedPresence } from "@/lib/motion";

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

interface AiPriceForecast {
  symbol: string;
  scenario: string;
  scenario_code: "BULLISH" | "BEARISH" | "NEUTRAL" | string;
  horizon: string;
  current_price: number | null;
  support_levels: number[];
  resistance_levels: number[];
  zones: string[];
  macro_drivers: string[];
  invalidation_level: number | null;
  disclaimer: string;
}

const WIDTH_STORAGE_KEY = "ht_ai_sidebar_width_v1";
const DEFAULT_WIDTH = 400;
const MIN_WIDTH = 320;
const MAX_WIDTH = 560;

function readSavedWidth(): number {
  if (typeof window === "undefined") return DEFAULT_WIDTH;
  try {
    const n = Number(window.localStorage.getItem(WIDTH_STORAGE_KEY));
    if (Number.isFinite(n) && n >= MIN_WIDTH && n <= MAX_WIDTH) return n;
  } catch {
    // ignore
  }
  return DEFAULT_WIDTH;
}

function buildAiWsUrl(): string {
  const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
  const token = getAccessToken();
  const base = `${proto}//${window.location.host}/api/v1/ws/ai`;
  return token ? `${base}?token=${encodeURIComponent(token)}` : base;
}

/**
 * Docked Resizable Right Flex AI Inspector Sidebar (Section 5 — points 39, 40, 45).
 * - Renders inline inside <TerminalShellLayout> next to <Outlet /> so page content shifts cleanly and stays 100% clickable.
 * - Sends full active page context (`useAiPageContext`) over `/ws/ai`.
 * - Renders structured "AI Прогноз цены" card when inspecting an asset.
 */
export function AiInspectorDrawer() {
  const open = useTerminalStore((s) => s.aiDrawerOpen);
  const close = useTerminalStore((s) => s.closeAiDrawer);
  const tab = useTerminalStore((s) => s.aiDrawerTab);
  const setTab = useTerminalStore((s) => s.setAiDrawerTab);
  const context = useTerminalStore((s) => s.aiDrawerContext);
  const language = useTerminalStore((s) => s.language);
  const envMode = useTerminalStore((s) => s.envMode);

  const [panelWidth, setPanelWidth] = useState<number>(readSavedWidth);
  const [resizing, setResizing] = useState(false);

  const [streaming, setStreaming] = useState(false);
  const [waitingFirstToken, setWaitingFirstToken] = useState(false);
  const [responseText, setResponseText] = useState("");
  const [forecast, setForecast] = useState<AiPriceForecast | null>(null);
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

  const activeReg = getActiveAiPageContext();
  const pageRoute =
    context?.pageRoute ||
    activeReg?.route ||
    (typeof window !== "undefined" ? window.location.pathname : "/dashboard");
  const effectiveSymbol = context?.symbol || activeReg?.symbol || "";
  const entityLabel = context?.entityLabel || activeReg?.entityLabel || effectiveSymbol || "";

  const resizeCleanupRef = useRef<(() => void) | null>(null);
  useEffect(() => {
    return () => {
      resizeCleanupRef.current?.();
      resizeCleanupRef.current = null;
    };
  }, []);

  const startResize = useCallback(
    (e: ReactMouseEvent<HTMLDivElement>) => {
      e.preventDefault();
      resizeCleanupRef.current?.();
      setResizing(true);
      const startX = e.clientX;
      const startW = panelWidth;
      const onMove = (ev: MouseEvent) => {
        const nextW = Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, startW + (startX - ev.clientX)));
        setPanelWidth(nextW);
      };
      const cleanup = () => {
        setResizing(false);
        window.removeEventListener("mousemove", onMove);
        window.removeEventListener("mouseup", cleanup);
        if (resizeCleanupRef.current === cleanup) {
          resizeCleanupRef.current = null;
        }
        setPanelWidth((cur) => {
          try {
            window.localStorage.setItem(WIDTH_STORAGE_KEY, String(cur));
          } catch {
            // ignore
          }
          return cur;
        });
      };
      resizeCleanupRef.current = cleanup;
      window.addEventListener("mousemove", onMove);
      window.addEventListener("mouseup", cleanup);
    },
    [panelWidth],
  );

  const resetWidth = useCallback(() => {
    setPanelWidth(DEFAULT_WIDTH);
    try {
      window.localStorage.setItem(WIDTH_STORAGE_KEY, String(DEFAULT_WIDTH));
    } catch {
      // ignore
    }
  }, []);

  const collectActiveWorkspaceSnapshot = useCallback((): Record<string, unknown> => {
    if (typeof document === "undefined") return {};
    const mainEl = document.querySelector<HTMLElement>("main") ?? document.querySelector<HTMLElement>("[data-slot='sidebar-inset']");
    if (!mainEl) return {};

    const snapshot: Record<string, unknown> = {};
    const heading = mainEl.querySelector<HTMLElement>("h1, h2")?.innerText?.trim();
    if (heading) snapshot.page_title = heading.slice(0, 120);

    const activeTabs = Array.from(mainEl.querySelectorAll<HTMLElement>('[role="tab"][aria-selected="true"]'))
      .map((el) => el.innerText.trim())
      .filter(Boolean)
      .slice(0, 4);
    if (activeTabs.length > 0) snapshot.active_tabs = activeTabs;

    // Extract visible tables inside <main> (headers + up to 12 rows)
    const tables: Array<{ headers: string[]; rows: string[][] }> = [];
    for (const tbl of Array.from(mainEl.querySelectorAll<HTMLTableElement>("table")).slice(0, 3)) {
      const headers = Array.from(tbl.querySelectorAll("thead th"))
        .map((th) => th.textContent?.trim() || "")
        .filter(Boolean)
        .slice(0, 10);
      const rows = Array.from(tbl.querySelectorAll("tbody tr"))
        .slice(0, 12)
        .map((tr) =>
          Array.from(tr.querySelectorAll("td"))
            .map((td) => td.textContent?.replace(/\s+/g, " ").trim().slice(0, 64) || "")
            .filter(Boolean)
            .slice(0, 10),
        )
        .filter((r) => r.length > 0);
      if (rows.length > 0) tables.push({ headers, rows });
    }
    if (tables.length > 0) snapshot.visible_tables = tables;

    // Extract selected SplitViewInspector content if open inside <main>
    const inspectorAside = mainEl.querySelector<HTMLElement>("aside");
    if (inspectorAside) {
      const txt = inspectorAside.innerText.replace(/\s+/g, " ").trim();
      if (txt) snapshot.selected_inspector = txt.slice(0, 600);
    }

    // Extract compact workspace text excluding navigation/headers/buttons
    const clone = mainEl.cloneNode(true) as HTMLElement;
    clone.querySelectorAll("nav, header, script, style, svg, table").forEach((n) => n.remove());
    const cleanText = clone.innerText?.replace(/\s+/g, " ").trim();
    if (cleanText) snapshot.workspace_summary_text = cleanText.slice(0, 1200);

    return snapshot;
  }, []);

  const buildRequestPayload = useCallback(
    (promptText: string, forceForecast?: boolean): Record<string, unknown> => {
      const reg = getActiveAiPageContext();
      const workspaceSnapshot = collectActiveWorkspaceSnapshot();
      const mergedPageCtx: Record<string, unknown> = {
        ...workspaceSnapshot,
        ...(reg?.payload ?? {}),
        ...(context?.pageContext ?? {}),
        ui_locale: language,
      };
      const sym = context?.symbol || reg?.symbol || "";
      const isAssetPage = Boolean(sym) && (pageRoute.includes("/markets/") || pageRoute.includes("/portfolio/") || pageRoute.includes("/hubs/"));
      return {
        type: "ai.ask",
        page_route: pageRoute,
        entity_label: entityLabel,
        symbol: sym,
        prompt: promptText,
        language,
        locale: language,
        env: envMode,
        page_context: Object.keys(mergedPageCtx).length > 0 ? mergedPageCtx : undefined,
        include_price_forecast: Boolean(forceForecast || context?.includePriceForecast || isAssetPage),
      };
    },
    [collectActiveWorkspaceSnapshot, context, entityLabel, envMode, language, pageRoute],
  );

  const sendOverWs = useCallback((payload: Record<string, unknown>) => {
    setErrorText(null);
    setResponseText("");
    setForecast(null);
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
        if (msg.type === "ai.forecast" && msg.forecast && typeof msg.forecast === "object") {
          setForecast(msg.forecast as AiPriceForecast);
        } else if (msg.type === "ai.chunk") {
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
      sendOverWs(buildRequestPayload(context.initialQuestion || "", context.includePriceForecast));
    }
  }, [open, context, tab, buildRequestPayload, sendOverWs]);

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

  const handleAsk = (e: FormEvent) => {
    e.preventDefault();
    const q = question.trim();
    if (!q || streaming) return;
    setQuestion("");
    sendOverWs(buildRequestPayload(q));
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

  const { mounted: aiMounted } = useAnimatedPresence(open, 280);

  return (
    <aside
      aria-label="AI-инспектор"
      style={{ width: open ? `${panelWidth}px` : "0px" }}
      className={`relative flex h-full shrink-0 flex-col overflow-hidden bg-[var(--bg-surface)] text-[var(--text-primary)] ${
        open ? "border-l border-[var(--border-subtle)] opacity-100" : "pointer-events-none border-l-0 opacity-0"
      } ${resizing ? "" : "transition-[width,opacity] duration-[var(--motion-panel)] ease-[var(--ease-standard)]"}`}
    >
      {/* Left Resizable Split Pane Handle (double-click resets width) */}
      {open ? (
        <div
          role="separator"
          aria-orientation="vertical"
          title="Потяните для изменения ширины (двойной клик — сброс)"
          onMouseDown={startResize}
          onDoubleClick={resetWidth}
          className="absolute top-0 bottom-0 left-0 z-20 w-1.5 cursor-col-resize hover:bg-[var(--color-primary)]/40"
        />
      ) : null}

      {aiMounted ? (
        <>
          {/* Header */}
          <div className="flex h-[46px] shrink-0 items-center justify-between border-b border-[var(--border-subtle)] px-3">
            <div className="flex min-w-0 items-center gap-2">
              <Bot className="size-4 shrink-0 text-[var(--color-primary)]" />
              <div className="min-w-0">
                <div className="truncate text-xs font-semibold">AI-инспектор</div>
                <div className="truncate font-mono text-[10px] text-[var(--text-secondary)]">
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
                    ? "bg-[var(--bg-toolbar)] text-[var(--text-primary)] ring-1 ring-[var(--border-active)]"
                    : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                }`}
              >
                Сводка
              </button>
              <button
                type="button"
                onClick={() => setTab("history")}
                className={`inline-flex items-center gap-1 rounded-[4px] px-2 py-1 text-[11px] font-medium ${
                  tab === "history"
                    ? "bg-[var(--bg-toolbar)] text-[var(--text-primary)] ring-1 ring-[var(--border-active)]"
                    : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                }`}
              >
                <History className="size-3" />
                История
              </button>
              <button
                type="button"
                onClick={close}
                className="ht-pressable ml-1 inline-flex size-6 shrink-0 items-center justify-center rounded-[4px] border border-transparent text-[var(--text-secondary)] hover:border-[var(--border-subtle)] hover:bg-[var(--bg-surface)] hover:text-[var(--text-primary)]"
                aria-label="Закрыть AI-инспектор"
                title="Закрыть (Esc)"
              >
                <X className="size-3.5" />
              </button>
            </div>
          </div>

          {tab === "chat" ? (
            <>
              <div key="ai-chat" className="ht-tab-panel-enter pro-scroll flex-1 space-y-2.5 overflow-y-auto p-3 text-xs leading-relaxed select-text">
                {/* Structured AI Price Forecast Block (AssetTerminalView) */}
                {forecast ? (
                  <div className="space-y-2 rounded-[4px] border border-[var(--border-active)] bg-[var(--bg-workspace)] p-2.5">
                    <div className="flex items-center justify-between gap-2 border-b border-[var(--border-subtle)] pb-1.5">
                      <div className="flex items-center gap-1.5 text-[11px] font-semibold text-[var(--text-primary)]">
                        <TrendingUp className="size-3.5 text-[var(--color-primary)]" />
                        <span>AI Прогноз цены — {forecast.symbol}</span>
                      </div>
                      <span
                        className={`rounded-[2px] border px-1.5 py-0.5 font-mono text-[10px] font-semibold ${
                          forecast.scenario_code === "BULLISH"
                            ? "border-[var(--color-profit)]/40 bg-[var(--bg-flash-up)] text-[var(--color-profit)]"
                            : forecast.scenario_code === "BEARISH"
                              ? "border-[var(--color-loss)]/40 bg-[var(--bg-flash-down)] text-[var(--color-loss)]"
                              : "border-[var(--color-warning)]/40 bg-amber-500/15 text-[var(--color-warning)]"
                        }`}
                      >
                        {forecast.scenario} · {forecast.horizon}
                      </span>
                    </div>

                    <div className="grid grid-cols-2 gap-1.5 font-mono text-[11px] tabular-nums">
                      <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-1.5">
                        <div className="font-sans text-[9.5px] uppercase text-[var(--text-secondary)]">Поддержка (S1 / S2)</div>
                        <div className="font-semibold text-[var(--color-profit)]">
                          {forecast.support_levels.length > 0 ? forecast.support_levels.join(" / ") : "—"}
                        </div>
                      </div>
                      <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-1.5">
                        <div className="font-sans text-[9.5px] uppercase text-[var(--text-secondary)]">Сопротивление (R1 / R2)</div>
                        <div className="font-semibold text-[var(--color-loss)]">
                          {forecast.resistance_levels.length > 0 ? forecast.resistance_levels.join(" / ") : "—"}
                        </div>
                      </div>
                    </div>

                    {forecast.invalidation_level !== null ? (
                      <div className="flex items-center justify-between rounded-[4px] border border-[var(--color-loss)]/30 bg-[var(--bg-flash-down)] px-2 py-1 font-mono text-[10.5px] tabular-nums">
                        <span className="font-sans text-[10px] font-medium text-[var(--color-loss)]">Уровень отмены (Invalidation)</span>
                        <span className="font-bold text-[var(--color-loss)]">{forecast.invalidation_level}</span>
                      </div>
                    ) : null}

                    {forecast.zones.length > 0 ? (
                      <div className="space-y-0.5 text-[10.5px] text-[var(--text-secondary)]">
                        <div className="text-[9.5px] font-semibold uppercase text-[var(--text-secondary)]">Зоны MT5 / VWAP / GEX / COMEX</div>
                        {forecast.zones.map((z, i) => (
                          <div key={i} className="font-mono text-[10.5px] tabular-nums">
                            • {z}
                          </div>
                        ))}
                      </div>
                    ) : null}

                    {forecast.macro_drivers.length > 0 ? (
                      <div className="space-y-0.5 text-[10.5px] text-[var(--text-secondary)]">
                        <div className="text-[9.5px] font-semibold uppercase text-[var(--text-secondary)]">Макро-драйверы</div>
                        {forecast.macro_drivers.map((d, i) => (
                          <div key={i}>• {d}</div>
                        ))}
                      </div>
                    ) : null}

                    <div className="border-t border-[var(--border-subtle)] pt-1 text-[9.5px] leading-snug text-[var(--text-secondary)]">
                      {forecast.disclaimer}
                    </div>
                  </div>
                ) : null}

                {waitingFirstToken ? (
                  <div className="space-y-2.5 pt-1">
                    <TerminalSkeleton className="h-3.5 w-3/4" />
                    <TerminalSkeleton className="h-3.5 w-full" />
                    <TerminalSkeleton className="h-3.5 w-5/6" />
                    <TerminalSkeleton className="h-3.5 w-2/3" />
                  </div>
                ) : errorText ? (
                  <div className="rounded-[4px] border border-[var(--color-loss)]/50 bg-[var(--bg-flash-down)] p-2.5 text-xs text-[var(--color-loss)]">
                    {errorText}
                  </div>
                ) : responseText ? (
                  <div className="space-y-2">
                    <div className="flex items-center justify-between font-mono text-[10px] text-[var(--text-secondary)]">
                      <span>{modelName || "FreeLLMAPI"}</span>
                      {streaming ? <span className="text-[var(--color-primary)]">стриминг…</span> : <span>готово</span>}
                    </div>
                    <div className="whitespace-pre-wrap rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-3 text-[12px] leading-5 text-[var(--text-primary)]">
                      {responseText}
                    </div>
                    {lastInteractionId && !streaming ? (
                      <div className="flex items-center gap-1.5 pt-1">
                        <button
                          type="button"
                          onClick={() => void handleTelegram(lastInteractionId)}
                          className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2 py-1 text-[11px] hover:border-[var(--border-active)]"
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
                          className="inline-flex items-center gap-1 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2 py-1 text-[11px] hover:border-[var(--border-active)]"
                        >
                          <Download className="size-3" />
                          Markdown
                        </button>
                      </div>
                    ) : null}
                  </div>
                ) : (
                  <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] p-3 text-[11px] text-[var(--text-secondary)]">
                    Нажмите кнопку ниже или задайте уточняющий вопрос — ИИ получает полный срез текущей страницы
                    (графики, таблицы, открытые позиции, роботы, макро-календарь и новости).
                    <div className="mt-2.5 flex flex-wrap gap-1.5">
                      <button
                        type="button"
                        onClick={() => sendOverWs(buildRequestPayload(""))}
                        className="rounded-[4px] bg-[var(--color-primary)] px-2.5 py-1 text-[11px] font-medium text-white"
                      >
                        Собрать AI Сводку
                      </button>
                      {effectiveSymbol ? (
                        <button
                          type="button"
                          onClick={() =>
                            sendOverWs(
                              buildRequestPayload(
                                `Сформируй структурированный прогноз движения цены по ${effectiveSymbol} на ближайшие сессии с уровнями поддержки/сопротивления, зонами MT5/VWAP/GEX/COMEX и уровнем отмены.`,
                                true,
                              ),
                            )
                          }
                          className="rounded-[4px] border border-[var(--color-primary)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11px] font-medium text-[var(--color-primary)]"
                        >
                          AI Прогноз ({effectiveSymbol})
                        </button>
                      ) : null}
                    </div>
                  </div>
                )}
              </div>

          <form
            onSubmit={handleAsk}
            className="flex shrink-0 items-center gap-1.5 border-t border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5"
          >
            <input
              type="text"
              value={question}
              onChange={(e) => setQuestion(e.target.value)}
              placeholder="Уточняющий вопрос по этой странице…"
              disabled={streaming}
              className="h-8 min-w-0 flex-1 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--color-primary)]"
            />
            <button
              type="submit"
              disabled={streaming || !question.trim()}
              className="inline-flex h-8 items-center gap-1 rounded-[4px] bg-[var(--color-primary)] px-2.5 text-xs font-medium text-white disabled:opacity-50"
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
                    ? "border-[var(--color-primary)] bg-[var(--bg-toolbar)] text-[var(--text-primary)]"
                    : "border-[var(--border-subtle)] text-[var(--text-secondary)]"
                }`}
              >
                Только эта страница
              </button>
              <button
                type="button"
                onClick={() => setHistoryScope("all")}
                className={`flex-1 rounded-[4px] border px-2 py-1 text-[11px] font-medium ${
                  historyScope === "all"
                    ? "border-[var(--color-primary)] bg-[var(--bg-toolbar)] text-[var(--text-primary)]"
                    : "border-[var(--border-subtle)] text-[var(--text-secondary)]"
                }`}
              >
                Вся история
              </button>
            </div>
            <div className="relative">
              <Search className="pointer-events-none absolute top-2 left-2.5 size-3.5 text-[var(--text-secondary)]" />
              <input
                type="text"
                value={historyQuery}
                onChange={(e) => setHistoryQuery(e.target.value)}
                placeholder="Поиск по истории ИИ…"
                className="h-[var(--control-sm)] w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] pr-2.5 pl-8 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--color-primary)]"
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
              <div className="py-8 text-center text-xs text-[var(--text-secondary)]">История ИИ пуста</div>
            ) : (
              historyRows.map((row) => (
                <div
                  key={row.id}
                  className="space-y-1.5 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2.5 text-xs"
                >
                  <div className="flex items-center justify-between gap-2 font-mono text-[10px] text-[var(--text-secondary)]">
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
                          ? "border-[var(--color-warning)] text-[var(--color-warning)]"
                          : "border-[var(--border-subtle)] text-[var(--text-secondary)]"
                      }`}
                    >
                      <Pin className="size-2.5" />
                      {row.is_pinned ? "Закреплено" : "Закрепить"}
                    </button>
                    <button
                      type="button"
                      onClick={() => handleExportMd(row)}
                      className="inline-flex items-center gap-1 rounded-[3px] border border-[var(--border-subtle)] px-1.5 py-0.5 text-[10px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                    >
                      <Download className="size-2.5" />
                      MD
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleTelegram(row.id)}
                      className="rounded-[3px] border border-[var(--border-subtle)] px-1.5 py-0.5 text-[10px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                    >
                      Telegram
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleDelete(row.id)}
                      className="ml-auto rounded-[3px] p-1 text-[var(--text-secondary)] hover:text-[var(--color-loss)]"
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
        </>
      ) : null}
    </aside>
  );
}
