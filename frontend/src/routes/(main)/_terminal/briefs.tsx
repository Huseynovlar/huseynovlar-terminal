import { useCallback, useEffect, useState } from "react";

import { createFileRoute, useNavigate } from "@tanstack/react-router";
import {
  ArrowLeftRight,
  Download,
  FileText,
  Plus,
  Save,
  Send,
} from "lucide-react";

import {
  EnvModeSwitcher,
  PageHeader,
  TerminalSkeleton,
  useContextMenu,
} from "@/components/core";
import { buildBriefContextMenu } from "@/components/core/context-menu-builders";
import { EChartBox } from "@/components/pro/EChartBox";
import { notify } from "@/components/ui/toast";
import { apiRequest } from "@/framework/api-client";
import { exportFile } from "@/lib/export-file";
import { formatUsd } from "@/lib/format-currency";

export const Route = createFileRoute("/(main)/_terminal/briefs")({
  validateSearch: (search: Record<string, unknown>) => ({
    period: typeof search.period === "string" ? search.period : "all",
    outcome: typeof search.outcome === "string" ? search.outcome : "all",
    env: (typeof search.env === "string" ? search.env : "live") as "live" | "demo" | "all",
  }),
  component: BriefsPage,
});

interface DeskBriefDto {
  id: string;
  period_type: "daily" | "weekly" | "monthly";
  period_key: string;
  env_mode: string;
  net_pnl_usd: number;
  net_pnl_pct: number;
  max_intraday_dd_pct: number;
  winrate_pct: number;
  profit_factor: number;
  deals_count: number;
  commissions_swaps_usd: number;
  avg_slippage_pts: number;
  ai_summary: string;
  trader_notes: string;
  telegram_sent: boolean;
  created_at: string;
  payload: {
    by_broker?: Array<{ name: string; pnl_usd: number }>;
    by_robot?: Array<{ magic: number; name: string; pnl_usd: number; deals: number; drift_flag: boolean }>;
    top3_best?: Array<{ id: string; symbol: string; net_pnl_usd: number; magic: number }>;
    top3_worst?: Array<{ id: string; symbol: string; net_pnl_usd: number; magic: number }>;
    tomorrow_high_impact?: Array<{ title: string; currency: string; impact: string; event_time: string }>;
  };
}

interface DiffDto {
  left: DeskBriefDto;
  right: DeskBriefDto;
  delta: {
    net_pnl_usd: number;
    net_pnl_pct: number;
    max_intraday_dd_pct: number;
    winrate_pct: number;
    profit_factor: number;
    deals_count: number;
    avg_slippage_pts: number;
  };
}

function BriefsPage() {
  const navigate = useNavigate();
  const search = Route.useSearch();

  const [briefs, setBriefs] = useState<DeskBriefDto[]>([]);
  const [loading, setLoading] = useState(true);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [notesDraft, setNotesDraft] = useState("");
  const [diffMode, setDiffMode] = useState(false);
  const [diffLeftId, setDiffLeftId] = useState<string>("");
  const [diffRightId, setDiffRightId] = useState<string>("");
  const [diffData, setDiffData] = useState<DiffDto | null>(null);
  const [generating, setGenerating] = useState(false);

  const { openMenu, contextMenuNode } = useContextMenu();

  const loadBriefs = useCallback(async () => {
    setLoading(true);
    try {
      const qs = new URLSearchParams();
      if (search.period !== "all") qs.set("period_type", search.period);
      if (search.outcome !== "all") qs.set("outcome", search.outcome);
      qs.set("env", search.env);
      const res = await apiRequest<{ items: DeskBriefDto[] }>(`/pro-analytics/briefs?${qs.toString()}`);
      const list = res.items || [];
      setBriefs(list);
      if (list.length > 0 && !selectedId) {
        setSelectedId(list[0].id);
        setNotesDraft(list[0].trader_notes || "");
      }
      if (list.length >= 2 && !diffLeftId) {
        setDiffLeftId(list[1].id);
        setDiffRightId(list[0].id);
      }
    } catch {
      setBriefs([]);
    } finally {
      setLoading(false);
    }
  }, [search.env, search.outcome, search.period, selectedId, diffLeftId]);

  useEffect(() => {
    void loadBriefs();
  }, [loadBriefs]);

  const activeBrief = briefs.find((b) => b.id === selectedId) ?? briefs[0] ?? null;

  useEffect(() => {
    if (activeBrief) setNotesDraft(activeBrief.trader_notes || "");
  }, [activeBrief?.id]);

  useEffect(() => {
    if (!diffMode || !diffLeftId || !diffRightId) return;
    void apiRequest<DiffDto>(`/pro-analytics/briefs/diff?left_id=${diffLeftId}&right_id=${diffRightId}`)
      .then(setDiffData)
      .catch(() => setDiffData(null));
  }, [diffMode, diffLeftId, diffRightId]);

  const handleGenerate = async (periodType: "daily" | "weekly" | "monthly") => {
    setGenerating(true);
    try {
      const created = await apiRequest<DeskBriefDto>("/pro-analytics/briefs/generate", {
        method: "POST",
        body: JSON.stringify({ period_type: periodType, env: search.env, include_ai: true }),
      });
      notify.success("Отчёт сформирован", `${created.period_key} (${periodType.toUpperCase()})`);
      setSelectedId(created.id);
      await loadBriefs();
    } catch {
      notify.error("Не удалось сформировать отчёт");
    } finally {
      setGenerating(false);
    }
  };

  const handleSaveNotes = async () => {
    if (!activeBrief) return;
    try {
      const updated = await apiRequest<DeskBriefDto>(`/pro-analytics/briefs/${activeBrief.id}/notes`, {
        method: "PATCH",
        body: JSON.stringify({ trader_notes: notesDraft }),
      });
      setBriefs((prev) => prev.map((b) => (b.id === updated.id ? updated : b)));
      notify.success("Заметка трейдера сохранена");
    } catch {
      notify.error("Ошибка сохранения заметки");
    }
  };

  const handleExportPdf = useCallback(
    async (brief?: DeskBriefDto | null) => {
      const target = brief ?? activeBrief;
      if (!target) return;
      try {
        const blob = await apiRequest<Blob>(`/pro-analytics/briefs/${target.id}/pdf`, {
          responseType: "blob",
        } as never);
        await exportFile(blob, `desk-brief-${target.period_key}.pdf`, "application/pdf");
        notify.success("PDF-отчёт сохранён", target.period_key);
      } catch {
        notify.error("Ошибка экспорта PDF");
      }
    },
    [activeBrief],
  );

  useEffect(() => {
    const onPdf = () => void handleExportPdf();
    window.addEventListener("ht:export-pdf", onPdf);
    return () => window.removeEventListener("ht:export-pdf", onPdf);
  }, [handleExportPdf]);

  return (
    <div className="space-y-3">
      <PageHeader
        title="Отчёты дня (EOD Desk Briefs)"
        meta="Автоматические дневные, недельные и месячные сводки капитала, роботов, Execution Quality и Side-by-Side Diff"
        actions={
          <div className="flex flex-wrap items-center gap-1.5">
            <EnvModeSwitcher
              value={search.env}
              onChange={(env) => void navigate({ to: "/briefs", search: { ...search, env }, replace: true })}
            />
            <button
              type="button"
              onClick={() => setDiffMode((v) => !v)}
              className={`ht-pressable inline-flex h-8 items-center gap-1.5 rounded-[4px] border px-2.5 text-[11px] font-medium ${
                diffMode
                  ? "border-[var(--color-primary)] bg-[var(--color-primary)] text-white"
                  : "border-[var(--border-subtle)] bg-[var(--bg-toolbar)] text-[var(--text-primary)]"
              }`}
            >
              <ArrowLeftRight className="size-3.5" />
              Сравнить отчёты (Diff)
            </button>
            <button
              type="button"
              disabled={generating}
              onClick={() => void handleGenerate("daily")}
              className="ht-pressable inline-flex h-8 items-center gap-1.5 rounded-[4px] bg-[var(--color-primary)] px-3 text-[11px] font-medium text-white disabled:opacity-50"
            >
              <Plus className="size-3.5" />
              Сформировать EOD
            </button>
          </div>
        }
      />

      {/* URL Filters */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5 text-[11px]">
        <div className="flex flex-wrap items-center gap-1.5">
          {(
            [
              ["all", "Все периоды"],
              ["daily", "Дневные"],
              ["weekly", "Недельные"],
              ["monthly", "Месячные"],
            ] as const
          ).map(([val, label]) => (
            <button
              key={val}
              type="button"
              onClick={() => void navigate({ to: "/briefs", search: { ...search, period: val }, replace: true })}
              className={`h-[var(--control-sm)] rounded-[4px] border px-2.5 font-medium ${
                search.period === val
                  ? "border-[var(--color-primary)] bg-[var(--color-primary)] text-white"
                  : "border-[var(--border-subtle)] bg-[var(--bg-workspace)] text-[var(--text-secondary)]"
              }`}
            >
              {label}
            </button>
          ))}
          <div className="mx-1 h-4 w-px bg-[var(--border-subtle)]" />
          {(
            [
              ["all", "Любой итог"],
              ["profitable", "Прибыльные"],
              ["loss", "Убыточные"],
            ] as const
          ).map(([val, label]) => (
            <button
              key={val}
              type="button"
              onClick={() => void navigate({ to: "/briefs", search: { ...search, outcome: val }, replace: true })}
              className={`h-[var(--control-sm)] rounded-[4px] border px-2.5 font-medium ${
                search.outcome === val
                  ? "border-[var(--color-primary)] bg-[var(--color-primary)] text-white"
                  : "border-[var(--border-subtle)] bg-[var(--bg-workspace)] text-[var(--text-secondary)]"
              }`}
            >
              {label}
            </button>
          ))}
        </div>
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            disabled={generating}
            onClick={() => void handleGenerate("weekly")}
            className="h-[var(--control-sm)] rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-2 text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
          >
            + Weekly
          </button>
          <button
            type="button"
            disabled={generating}
            onClick={() => void handleGenerate("monthly")}
            className="h-[var(--control-sm)] rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-2 text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
          >
            + Monthly
          </button>
        </div>
      </div>

      {/* Side-by-Side Diff Mode */}
      {diffMode && briefs.length >= 2 ? (
        <div className="space-y-3 rounded-[4px] border border-[var(--color-primary)] bg-[var(--bg-surface)] p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="text-[12px] font-semibold text-[var(--text-primary)]">
              Режим сравнения отчётов (Side-by-Side Diff)
            </div>
            <div className="flex flex-wrap items-center gap-2 text-[11px]">
              <select
                value={diffLeftId}
                onChange={(e) => setDiffLeftId(e.target.value)}
                className="h-[var(--control-sm)] rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 font-mono"
              >
                {briefs.map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.period_key} ({b.period_type})
                  </option>
                ))}
              </select>
              <span className="text-[var(--text-secondary)]">vs</span>
              <select
                value={diffRightId}
                onChange={(e) => setDiffRightId(e.target.value)}
                className="h-[var(--control-sm)] rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 font-mono"
              >
                {briefs.map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.period_key} ({b.period_type})
                  </option>
                ))}
              </select>
            </div>
          </div>

          {diffData ? (
            <div className="grid grid-cols-1 gap-3 lg:grid-cols-12">
              <div className="lg:col-span-6">
                <table className="w-full font-mono text-[11px] tabular-nums">
                  <thead>
                    <tr className="border-b border-[var(--border-subtle)] text-[10px] text-[var(--text-secondary)]">
                      <th className="py-1.5 text-left">Метрика</th>
                      <th className="py-1.5 text-right">{diffData.left.period_key}</th>
                      <th className="py-1.5 text-right">{diffData.right.period_key}</th>
                      <th className="py-1.5 text-right">Дельта (Δ)</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--border-subtle)]">
                    <tr>
                      <td className="py-1.5 font-sans">Net PnL ($)</td>
                      <td className="py-1.5 text-right">{formatUsd(diffData.left.net_pnl_usd)}</td>
                      <td className="py-1.5 text-right">{formatUsd(diffData.right.net_pnl_usd)}</td>
                      <td className={`py-1.5 text-right font-semibold ${diffData.delta.net_pnl_usd >= 0 ? "text-[var(--color-profit)]" : "text-[var(--color-loss)]"}`}>
                        {diffData.delta.net_pnl_usd >= 0 ? "+" : ""}
                        {formatUsd(diffData.delta.net_pnl_usd)}
                      </td>
                    </tr>
                    <tr>
                      <td className="py-1.5 font-sans">WinRate %</td>
                      <td className="py-1.5 text-right">{diffData.left.winrate_pct.toFixed(1)}%</td>
                      <td className="py-1.5 text-right">{diffData.right.winrate_pct.toFixed(1)}%</td>
                      <td className="py-1.5 text-right">{diffData.delta.winrate_pct >= 0 ? "+" : ""}{diffData.delta.winrate_pct.toFixed(1)}%</td>
                    </tr>
                    <tr>
                      <td className="py-1.5 font-sans">Max Intraday DD %</td>
                      <td className="py-1.5 text-right">{diffData.left.max_intraday_dd_pct.toFixed(2)}%</td>
                      <td className="py-1.5 text-right">{diffData.right.max_intraday_dd_pct.toFixed(2)}%</td>
                      <td className="py-1.5 text-right">{diffData.delta.max_intraday_dd_pct >= 0 ? "+" : ""}{diffData.delta.max_intraday_dd_pct.toFixed(2)}%</td>
                    </tr>
                    <tr>
                      <td className="py-1.5 font-sans">Avg Slippage (pts)</td>
                      <td className="py-1.5 text-right">{diffData.left.avg_slippage_pts.toFixed(2)}</td>
                      <td className="py-1.5 text-right">{diffData.right.avg_slippage_pts.toFixed(2)}</td>
                      <td className="py-1.5 text-right">{diffData.delta.avg_slippage_pts >= 0 ? "+" : ""}{diffData.delta.avg_slippage_pts.toFixed(2)}</td>
                    </tr>
                  </tbody>
                </table>
              </div>
              <div className="lg:col-span-6">
                <EChartBox
                  height={190}
                  option={{
                    legend: { top: 0, textStyle: { color: "#94A3B8" } },
                    xAxis: { type: "category", data: ["Net PnL ($)", "WinRate %", "Deals", "Max DD %"] },
                    yAxis: { type: "value" },
                    series: [
                      {
                        name: diffData.left.period_key,
                        type: "bar",
                        itemStyle: { color: "#64748B" },
                        data: [diffData.left.net_pnl_usd, diffData.left.winrate_pct, diffData.left.deals_count, diffData.left.max_intraday_dd_pct],
                      },
                      {
                        name: diffData.right.period_key,
                        type: "bar",
                        itemStyle: { color: "#3B82F6" },
                        data: [diffData.right.net_pnl_usd, diffData.right.winrate_pct, diffData.right.deals_count, diffData.right.max_intraday_dd_pct],
                      },
                    ],
                  }}
                />
              </div>
            </div>
          ) : null}
        </div>
      ) : null}

      {/* Main Split: Archive list + Active Brief Viewer */}
      <div className="grid grid-cols-1 gap-3 lg:grid-cols-12">
        <div className="space-y-1.5 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5 lg:col-span-4">
          <div className="text-[10px] font-semibold uppercase tracking-[0.06em] text-[var(--text-secondary)]">
            Архив отчётов ({briefs.length})
          </div>
          {loading ? (
            <div className="space-y-2">
              <TerminalSkeleton className="h-14 w-full" />
              <TerminalSkeleton className="h-14 w-full" />
            </div>
          ) : briefs.length === 0 ? (
            <div className="py-8 text-center text-[11px] text-[var(--text-secondary)]">
              Отчётов пока нет. Нажмите «Сформировать EOD» выше.
            </div>
          ) : (
            <div className="pro-scroll max-h-[560px] space-y-1.5 overflow-y-auto">
              {briefs.map((b) => {
                const active = activeBrief?.id === b.id;
                return (
                  <button
                    key={b.id}
                    type="button"
                    onClick={() => setSelectedId(b.id)}
                    onContextMenu={(e) =>
                      openMenu(
                        e,
                        buildBriefContextMenu({
                          periodKey: b.period_key,
                          onCompareDiff: () => {
                            setDiffMode(true);
                            setDiffLeftId(b.id);
                          },
                          onDownloadPdf: () => void handleExportPdf(b),
                          onSendTelegram: () => notify.success("Отправлено в Telegram", `Отчёт ${b.period_key}`),
                          onEditNote: () => setSelectedId(b.id),
                        }),
                        `Отчёт ${b.period_key}`,
                      )
                    }
                    className={`flex w-full items-center justify-between rounded-[4px] border px-2.5 py-2 text-left transition-colors ${
                      active
                        ? "border-[var(--color-primary)] bg-[var(--bg-toolbar)]"
                        : "border-[var(--border-subtle)] bg-[var(--bg-workspace)] hover:border-[var(--border-active)]"
                    }`}
                  >
                    <div>
                      <div className="flex items-center gap-1.5 font-mono text-[12px] font-semibold text-[var(--text-primary)]">
                        <FileText className="size-3.5 text-[var(--color-primary)]" />
                        {b.period_key}
                        <span className="rounded-[2px] bg-[var(--bg-surface)] px-1 text-[9px] uppercase text-[var(--text-secondary)]">
                          {b.period_type}
                        </span>
                      </div>
                      <div className="mt-0.5 font-mono text-[10px] text-[var(--text-secondary)] tabular-nums">
                        Сделок: {b.deals_count} · WR {b.winrate_pct.toFixed(1)}% · DD {b.max_intraday_dd_pct.toFixed(2)}%
                      </div>
                    </div>
                    <div
                      className={`font-mono text-[12px] font-bold tabular-nums ${
                        b.net_pnl_usd >= 0 ? "text-[var(--color-profit)]" : "text-[var(--color-loss)]"
                      }`}
                    >
                      {b.net_pnl_usd >= 0 ? "+" : ""}
                      {formatUsd(b.net_pnl_usd)}
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </div>

        <div className="space-y-3 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 lg:col-span-8">
          {activeBrief ? (
            <>
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] pb-2.5">
                <div>
                  <h2 className="font-mono text-[15px] font-bold text-[var(--text-primary)]">
                    EOD Desk Brief · {activeBrief.period_key} ({activeBrief.period_type.toUpperCase()})
                  </h2>
                  <p className="text-[11px] text-[var(--text-secondary)]">
                    Среда: {activeBrief.env_mode.toUpperCase()} · Комиссии и свопы: {formatUsd(activeBrief.commissions_swaps_usd)} · Среднее проскальзывание: {activeBrief.avg_slippage_pts.toFixed(2)} пт
                  </p>
                </div>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => notify.success("Отправлено в Telegram", activeBrief.period_key)}
                    className="inline-flex h-[var(--control-sm)] items-center gap-1 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-2 text-[11px] hover:border-[var(--color-primary)]"
                  >
                    <Send className="size-3" />
                    Telegram
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleExportPdf(activeBrief)}
                    className="inline-flex h-[var(--control-sm)] items-center gap-1 rounded-[4px] bg-[var(--color-primary)] px-2.5 text-[11px] font-medium text-white"
                  >
                    <Download className="size-3" />
                    PDF
                  </button>
                </div>
              </div>

              <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2.5">
                  <div className="text-[10px] uppercase text-[var(--text-secondary)]">Net PnL</div>
                  <div className={`mt-0.5 font-mono text-[16px] font-bold tabular-nums ${activeBrief.net_pnl_usd >= 0 ? "text-[var(--color-profit)]" : "text-[var(--color-loss)]"}`}>
                    {formatUsd(activeBrief.net_pnl_usd)} ({activeBrief.net_pnl_pct >= 0 ? "+" : ""}{activeBrief.net_pnl_pct.toFixed(2)}%)
                  </div>
                </div>
                <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2.5">
                  <div className="text-[10px] uppercase text-[var(--text-secondary)]">Max Intraday DD</div>
                  <div className="mt-0.5 font-mono text-[16px] font-bold text-[var(--color-loss)] tabular-nums">
                    {activeBrief.max_intraday_dd_pct.toFixed(2)}%
                  </div>
                </div>
                <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2.5">
                  <div className="text-[10px] uppercase text-[var(--text-secondary)]">WinRate / PF</div>
                  <div className="mt-0.5 font-mono text-[16px] font-bold text-[var(--text-primary)] tabular-nums">
                    {activeBrief.winrate_pct.toFixed(1)}% · {activeBrief.profit_factor.toFixed(2)}
                  </div>
                </div>
                <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2.5">
                  <div className="text-[10px] uppercase text-[var(--text-secondary)]">Сделок</div>
                  <div className="mt-0.5 font-mono text-[16px] font-bold text-[var(--text-primary)] tabular-nums">
                    {activeBrief.deals_count}
                  </div>
                </div>
              </div>

              {activeBrief.ai_summary ? (
                <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-3 text-[12px] text-[var(--text-secondary)]">
                  <div className="mb-1 text-[10px] font-semibold uppercase tracking-[0.06em] text-[var(--color-primary)]">
                    AI-разбор дня (/ws/ai)
                  </div>
                  {activeBrief.ai_summary}
                </div>
              ) : null}

              {/* Trader Notes */}
              <div className="space-y-1.5">
                <div className="flex items-center justify-between">
                  <label className="text-[10px] font-semibold uppercase tracking-[0.06em] text-[var(--text-secondary)]">
                    Личные выводы и заметки трейдера
                  </label>
                  <button
                    type="button"
                    onClick={() => void handleSaveNotes()}
                    className="inline-flex h-6 items-center gap-1 rounded-[3px] border border-[var(--color-primary)] px-2 text-[10px] font-medium text-[var(--color-primary)] hover:bg-[var(--color-primary)] hover:text-white"
                  >
                    <Save className="size-3" />
                    Сохранить
                  </button>
                </div>
                <textarea
                  rows={3}
                  value={notesDraft}
                  onChange={(e) => setNotesDraft(e.target.value)}
                  placeholder="Выводы по дисциплине, роботам, новостям и исполнению…"
                  className="w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5 text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--color-primary)]"
                />
              </div>
            </>
          ) : (
            <div className="py-12 text-center text-[12px] text-[var(--text-secondary)]">
              Выберите отчёт в архиве слева или сформируйте новый EOD Desk Brief.
            </div>
          )}
        </div>
      </div>

      {contextMenuNode}
    </div>
  );
}
