import { useCallback, useEffect, useMemo, useState } from "react";

import { useNavigate } from "@tanstack/react-router";
import { ArrowUpRight, Filter, Upload } from "lucide-react";

import {
  SegmentedTabs,
  SplitViewInspector,
  TerminalModal,
  TerminalSkeleton,
} from "@/components/core";
import { notify } from "@/components/ui/toast";
import { apiRequest } from "@/framework/api-client";

interface FilterPriceRow {
  filter: string;
  blocked_total: number;
  blocked_solo: number;
  blocked_combo: number;
  evaluated_count: number;
  ambiguous_count: number;
  prevented_losses_count: number;
  prevented_losses_r: number;
  cut_profits_count: number;
  cut_profits_r: number;
  net_expectancy_delta_r: number;
  avg_delta_per_block_r: number;
  is_model_estimate: boolean;
}

interface RejectionItem {
  id: string;
  account_id: string;
  account_name: string;
  magic_number: number;
  robot_name: string;
  symbol: string;
  timestamp_utc_ms: number;
  side: "BUY" | "SELL";
  entry_price: number;
  reason_mask: string[];
  is_solo: boolean;
  features_json: Record<string, number | string | null>;
  shadow_outcome_r: number | null;
  shadow_mfe_r: number | null;
  shadow_mae_r: number | null;
  shadow_status: string;
  source: string;
}

interface RejectionsResponse {
  summary: {
    total_rejections: number;
    evaluated_count: number;
    ambiguous_or_pending_count: number;
    prevented_losses_r: number;
    cut_profits_r: number;
    net_expectancy_delta_r: number;
    is_model_estimate: boolean;
  };
  filters: FilterPriceRow[];
  combos: Array<{ combo: string; count: number; net_expectancy_delta_r: number }>;
  items: RejectionItem[];
  total_matched: number;
}

function fmtUtc(ms: number): string {
  try {
    return new Date(ms).toISOString().replace("T", " ").slice(0, 19);
  } catch {
    return "—";
  }
}

function fmtR(val: number | null | undefined): string {
  if (val === null || val === undefined || !Number.isFinite(val)) return "—";
  return `${val >= 0 ? "+" : ""}${val.toFixed(2)}R`;
}

export function RobotRejectionsTab({
  accountId,
  magicNumber,
}: {
  accountId?: string;
  magicNumber?: number;
}) {
  const navigate = useNavigate();
  const [days, setDays] = useState<"7" | "30" | "90">("30");
  const [reasonFilter, setReasonFilter] = useState<string>("ALL");
  const [data, setData] = useState<RejectionsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [selected, setSelected] = useState<RejectionItem | null>(null);
  const [importOpen, setImportOpen] = useState(false);
  const [logText, setLogText] = useState("");
  const [importSymbol, setImportSymbol] = useState("XAUUSD");
  const [importMagic, setImportMagic] = useState("1001");
  const [importing, setImporting] = useState(false);

  const loadData = useCallback(async () => {
    setLoading(true);
    try {
      const qs = new URLSearchParams({ days, limit: "300" });
      if (accountId) qs.set("account_id", accountId);
      if (magicNumber !== undefined) qs.set("magic_number", String(magicNumber));
      if (reasonFilter !== "ALL") qs.set("reason", reasonFilter);
      const res = await apiRequest<RejectionsResponse>(`/quant-lab/rejections?${qs.toString()}`);
      setData(res);
    } catch {
      setData(null);
    } finally {
      setLoading(false);
    }
  }, [accountId, magicNumber, days, reasonFilter]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const handleImport = async () => {
    if (!logText.trim()) return;
    setImporting(true);
    try {
      const res = await apiRequest<{ parsed: number; inserted: number; evaluated_on_ticks: number }>(
        "/quant-lab/rejections/import-log",
        {
          method: "POST",
          body: JSON.stringify({
            account_id: accountId || undefined,
            magic_number: Number(importMagic) || 0,
            symbol: importSymbol.trim().toUpperCase() || "XAUUSD",
            log_text: logText,
          }),
        },
      );
      notify.success(
        "Журнал отказов импортирован",
        `Добавлено ${res.inserted} из ${res.parsed} (оценено по тикам: ${res.evaluated_on_ticks})`,
      );
      setImportOpen(false);
      setLogText("");
      void loadData();
    } catch (err) {
      notify.error("Ошибка импорта лога", err instanceof Error ? err.message : "Проверьте формат строк");
    } finally {
      setImporting(false);
    }
  };

  const filterChips = useMemo(() => {
    const base = [{ id: "ALL", label: "Все фильтры" }];
    for (const f of data?.filters ?? []) {
      base.push({ id: f.filter, label: `${f.filter} (${f.blocked_total})` });
    }
    return base;
  }, [data?.filters]);

  if (loading && !data) {
    return (
      <div className="space-y-2">
        <TerminalSkeleton className="h-16 w-full" />
        <TerminalSkeleton className="h-64 w-full" />
      </div>
    );
  }

  const summary = data?.summary;

  return (
    <div className="space-y-2">
      {/* Top Controls Bar */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2">
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex items-center gap-1.5 text-[12px] font-semibold text-[var(--text-primary)]">
            <Filter className="size-3.5 text-[var(--color-primary)]" />
            Журнал отказов и цена фильтров E1
          </div>
          <span className="rounded-[2px] border border-[var(--color-warning)]/40 bg-[var(--color-warning)]/10 px-1.5 py-0.5 font-mono text-[10px] font-medium text-[var(--color-warning)]">
            Модельная оценка (теневые сделки по тикам)
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <SegmentedTabs
            value={days}
            onChange={(v) => setDays(v)}
            items={[
              { id: "7", label: "7д" },
              { id: "30", label: "30д" },
              { id: "90", label: "90д" },
            ]}
            aria-label="Период журнала отказов"
          />
          <button
            type="button"
            onClick={() => setImportOpen(true)}
            className="ht-btn ht-pressable"
          >
            <Upload className="size-3.5" />
            Импорт лога Strategy Tester
          </button>
        </div>
      </div>

      {/* KPI Strip */}
      <div className="grid grid-cols-2 gap-px overflow-hidden rounded-[4px] border border-[var(--border-subtle)] bg-[var(--border-subtle)] sm:grid-cols-4">
        <div className="bg-[var(--bg-surface)] px-3 py-2">
          <div className="text-[10px] font-medium uppercase tracking-wider text-[var(--text-secondary)]">
            Всего отказов
          </div>
          <div className="mt-0.5 font-mono text-[16px] font-semibold text-[var(--text-primary)] tabular-nums">
            {summary?.total_rejections ?? 0}
          </div>
          <div className="font-mono text-[10.5px] text-[var(--text-secondary)] tabular-nums">
            Оценено по тикам: {summary?.evaluated_count ?? 0}
          </div>
        </div>
        <div className="bg-[var(--bg-surface)] px-3 py-2">
          <div className="text-[10px] font-medium uppercase tracking-wider text-[var(--text-secondary)]">
            Предотвращено убытков
          </div>
          <div className="mt-0.5 font-mono text-[16px] font-semibold text-[var(--color-profit)] tabular-nums">
            +{Number(summary?.prevented_losses_r ?? 0).toFixed(2)}R
          </div>
          <div className="text-[10.5px] text-[var(--text-secondary)]">Теневые стопы, которые фильтр отсёк</div>
        </div>
        <div className="bg-[var(--bg-surface)] px-3 py-2">
          <div className="text-[10px] font-medium uppercase tracking-wider text-[var(--text-secondary)]">
            Отрезано прибыли
          </div>
          <div className="mt-0.5 font-mono text-[16px] font-semibold text-[var(--color-loss)] tabular-nums">
            -{Number(summary?.cut_profits_r ?? 0).toFixed(2)}R
          </div>
          <div className="text-[10.5px] text-[var(--text-secondary)]">Упущенные профитные входы</div>
        </div>
        <div className="bg-[var(--bg-surface)] px-3 py-2">
          <div className="text-[10px] font-medium uppercase tracking-wider text-[var(--text-secondary)]">
            Чистая дельта ожидания
          </div>
          <div
            className="mt-0.5 font-mono text-[16px] font-semibold tabular-nums"
            style={{
              color:
                (summary?.net_expectancy_delta_r ?? 0) >= 0 ? "var(--color-profit)" : "var(--color-loss)",
            }}
          >
            {fmtR(summary?.net_expectancy_delta_r ?? 0)}
          </div>
          <div className="text-[10.5px] text-[var(--text-secondary)]">
            {(summary?.net_expectancy_delta_r ?? 0) >= 0 ? "Фильтры добавляют edge" : "Фильтры режут лишнее"}
          </div>
        </div>
      </div>

      {/* Price of Each Filter Table */}
      <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
        <div className="flex items-center justify-between border-b border-[var(--border-subtle)] px-3 py-2">
          <span className="text-[11px] font-semibold uppercase tracking-wider text-[var(--text-secondary)]">
            Цена каждого фильтра (Соло vs Комбинация)
          </span>
          <div className="flex flex-wrap items-center gap-1">
            {filterChips.map((chip) => (
              <button
                key={chip.id}
                type="button"
                onClick={() => setReasonFilter(chip.id)}
                className={`inline-flex h-8 items-center rounded-[4px] border px-2.5 font-mono text-[12px] font-medium transition-colors ${
                  reasonFilter === chip.id
                    ? "border-[var(--color-primary)] bg-[var(--color-primary)] text-white"
                    : "border-[var(--border-subtle)] bg-[var(--bg-toolbar)] text-[var(--text-secondary)] hover:border-[var(--border-active)] hover:text-[var(--text-primary)]"
                }`}
              >
                {chip.label}
              </button>
            ))}
          </div>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-[12px]">
            <thead>
              <tr className="border-b border-[var(--border-subtle)] bg-[var(--bg-toolbar)] text-[10.5px] font-semibold uppercase tracking-wider text-[var(--text-secondary)]">
                <th className="px-3 py-2 text-left">Фильтр</th>
                <th className="px-3 py-2 text-right">Всего</th>
                <th className="px-3 py-2 text-right">Соло</th>
                <th className="px-3 py-2 text-right">Комбо</th>
                <th className="px-3 py-2 text-right">Предотвращено убытков</th>
                <th className="px-3 py-2 text-right">Отрезано прибыли</th>
                <th className="px-3 py-2 text-right">Чистая дельта R</th>
                <th className="px-3 py-2 text-right">Ср. дельта / блок</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--border-subtle)]">
              {(data?.filters ?? []).map((row) => (
                <tr
                  key={row.filter}
                  onClick={() => setReasonFilter(reasonFilter === row.filter ? "ALL" : row.filter)}
                  className="cursor-pointer transition-colors hover:bg-[var(--bg-toolbar)]/60"
                >
                  <td className="px-3 py-1.5 font-mono font-semibold text-[var(--text-primary)]">
                    {row.filter}
                  </td>
                  <td className="px-3 py-1.5 text-right font-mono tabular-nums">{row.blocked_total}</td>
                  <td className="px-3 py-1.5 text-right font-mono tabular-nums text-[var(--text-secondary)]">
                    {row.blocked_solo}
                  </td>
                  <td className="px-3 py-1.5 text-right font-mono tabular-nums text-[var(--text-secondary)]">
                    {row.blocked_combo}
                  </td>
                  <td className="px-3 py-1.5 text-right font-mono tabular-nums text-[var(--color-profit)]">
                    +{row.prevented_losses_r.toFixed(2)}R ({row.prevented_losses_count})
                  </td>
                  <td className="px-3 py-1.5 text-right font-mono tabular-nums text-[var(--color-loss)]">
                    -{row.cut_profits_r.toFixed(2)}R ({row.cut_profits_count})
                  </td>
                  <td
                    className="px-3 py-1.5 text-right font-mono font-semibold tabular-nums"
                    style={{
                      color: row.net_expectancy_delta_r >= 0 ? "var(--color-profit)" : "var(--color-loss)",
                    }}
                  >
                    {fmtR(row.net_expectancy_delta_r)}
                  </td>
                  <td className="px-3 py-1.5 text-right font-mono tabular-nums text-[var(--text-secondary)]">
                    {fmtR(row.avg_delta_per_block_r)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      {/* Rejections Log + SplitViewInspector */}
      <div className="flex min-h-[340px] flex-col gap-1 lg:flex-row">
        <div className="min-w-0 flex-1 overflow-hidden rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
          <div className="flex items-center justify-between border-b border-[var(--border-subtle)] px-3 py-2">
            <span className="text-[11px] font-semibold uppercase tracking-wider text-[var(--text-secondary)]">
              Лента отклонённых кандидатов ({data?.items.length ?? 0})
            </span>
            <span className="text-[11px] text-[var(--text-secondary)]">
              Клик по строке — инспектор фичей и переход на свечу графика
            </span>
          </div>
          {(data?.items.length ?? 0) === 0 ? (
            <div className="flex flex-col items-center justify-center gap-2 px-4 py-12 text-center text-[12px] text-[var(--text-secondary)]">
              <p>Нет зарегистрированных отказов за выбранный период.</p>
              <p className="text-[11px]">
                События автоматически поступают через <code className="font-mono">/api/v1/ingest/rejections</code> из{" "}
                <code className="font-mono">ep_ipc</code> или через кнопку «Импорт лога Strategy Tester».
              </p>
            </div>
          ) : (
            <div className="pro-scroll max-h-[420px] overflow-auto">
              <table className="w-full text-[12px]">
                <thead className="sticky top-0 z-10 border-b border-[var(--border-subtle)] bg-[var(--bg-toolbar)] text-[10.5px] font-semibold uppercase tracking-wider text-[var(--text-secondary)]">
                  <tr>
                    <th className="px-2.5 py-1.5 text-left">Время UTC</th>
                    <th className="px-2.5 py-1.5 text-left">Символ</th>
                    <th className="px-2.5 py-1.5 text-left">Сторона</th>
                    <th className="px-2.5 py-1.5 text-left">Причины отказа</th>
                    <th className="px-2.5 py-1.5 text-right">Цена</th>
                    <th className="px-2.5 py-1.5 text-right">Теневой R</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border-subtle)]">
                  {(data?.items ?? []).map((item) => {
                    const isSel = selected?.id === item.id;
                    return (
                      <tr
                        key={item.id}
                        onClick={() => setSelected(item)}
                        className={`cursor-pointer transition-colors ${
                          isSel
                            ? "bg-[var(--color-primary)]/10"
                            : "hover:bg-[var(--bg-toolbar)]/60"
                        }`}
                      >
                        <td className="whitespace-nowrap px-2.5 py-1.5 font-mono text-[11px] text-[var(--text-secondary)] tabular-nums">
                          {fmtUtc(item.timestamp_utc_ms)}
                        </td>
                        <td className="px-2.5 py-1.5 font-mono font-semibold text-[var(--text-primary)]">
                          {item.symbol}
                        </td>
                        <td className="px-2.5 py-1.5 font-mono font-semibold">
                          <span style={{ color: item.side === "BUY" ? "var(--color-profit)" : "var(--color-loss)" }}>
                            {item.side}
                          </span>
                        </td>
                        <td className="px-2.5 py-1.5">
                          <div className="flex flex-wrap items-center gap-1">
                            {item.reason_mask.map((r) => (
                              <span
                                key={r}
                                className="rounded-[2px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-1.5 py-px font-mono text-[10.5px] text-[var(--text-primary)]"
                              >
                                {r}
                              </span>
                            ))}
                            <span className="text-[10px] text-[var(--text-secondary)]">
                              {item.is_solo ? "соло" : "комбо"}
                            </span>
                          </div>
                        </td>
                        <td className="px-2.5 py-1.5 text-right font-mono tabular-nums">
                          {item.entry_price > 0 ? item.entry_price.toFixed(2) : "—"}
                        </td>
                        <td
                          className="px-2.5 py-1.5 text-right font-mono font-semibold tabular-nums"
                          style={{
                            color:
                              item.shadow_outcome_r === null
                                ? "var(--text-secondary)"
                                : item.shadow_outcome_r >= 0
                                  ? "var(--color-profit)"
                                  : "var(--color-loss)",
                          }}
                        >
                          {item.shadow_outcome_r !== null ? fmtR(item.shadow_outcome_r) : item.shadow_status}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>

        {/* SplitViewInspector for selected rejection */}
        {selected ? (
          <SplitViewInspector
            open={Boolean(selected)}
            onClose={() => setSelected(null)}
            title={`${selected.symbol} · ${selected.side}`}
            subtitle={`${selected.robot_name} · ${fmtUtc(selected.timestamp_utc_ms)} UTC`}
            badge={selected.is_solo ? "СОЛО-ОТКАЗ" : "КОМБО"}
            className="w-full shrink-0 lg:w-[340px]"
          >
            <div className="space-y-3 p-3 text-[12px]">
              <div className="grid grid-cols-2 gap-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2 font-mono tabular-nums">
                <div>
                  <div className="font-sans text-[10px] uppercase text-[var(--text-secondary)]">Цена входа</div>
                  <div className="font-semibold text-[var(--text-primary)]">
                    {selected.entry_price > 0 ? selected.entry_price.toFixed(2) : "—"}
                  </div>
                </div>
                <div>
                  <div className="font-sans text-[10px] uppercase text-[var(--text-secondary)]">Теневой исход</div>
                  <div
                    className="font-semibold"
                    style={{
                      color:
                        selected.shadow_outcome_r === null
                          ? "var(--text-secondary)"
                          : selected.shadow_outcome_r >= 0
                            ? "var(--color-profit)"
                            : "var(--color-loss)",
                    }}
                  >
                    {fmtR(selected.shadow_outcome_r)}
                  </div>
                </div>
                <div>
                  <div className="font-sans text-[10px] uppercase text-[var(--text-secondary)]">Shadow MFE</div>
                  <div className="text-[var(--color-profit)]">{fmtR(selected.shadow_mfe_r)}</div>
                </div>
                <div>
                  <div className="font-sans text-[10px] uppercase text-[var(--text-secondary)]">Shadow MAE</div>
                  <div className="text-[var(--color-loss)]">{fmtR(selected.shadow_mae_r)}</div>
                </div>
              </div>

              <div>
                <div className="mb-1 text-[10.5px] font-semibold uppercase tracking-wider text-[var(--text-secondary)]">
                  Сработавшие фильтры
                </div>
                <div className="flex flex-wrap gap-1">
                  {selected.reason_mask.map((r) => (
                    <span
                      key={r}
                      className="rounded-[2px] border border-[var(--color-warning)]/40 bg-[var(--color-warning)]/10 px-2 py-0.5 font-mono text-[11px] font-medium text-[var(--color-warning)]"
                    >
                      {r}
                    </span>
                  ))}
                </div>
              </div>

              <div>
                <div className="mb-1 text-[10.5px] font-semibold uppercase tracking-wider text-[var(--text-secondary)]">
                  Значения фичей кандидата
                </div>
                <div className="divide-y divide-[var(--border-subtle)] rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] font-mono text-[11.5px] tabular-nums">
                  {Object.keys(selected.features_json || {}).length === 0 ? (
                    <div className="px-2.5 py-2 text-[var(--text-secondary)]">Нет дополнительных фичей</div>
                  ) : (
                    Object.entries(selected.features_json).map(([k, v]) => (
                      <div key={k} className="flex items-center justify-between px-2.5 py-1.5">
                        <span className="text-[var(--text-secondary)]">{k}</span>
                        <span className="font-semibold text-[var(--text-primary)]">
                          {typeof v === "number" ? v.toFixed(4) : String(v ?? "—")}
                        </span>
                      </div>
                    ))
                  )}
                </div>
              </div>

              <button
                type="button"
                onClick={() =>
                  void navigate({
                    to: "/assets/$symbol" as never,
                    params: { symbol: selected.symbol } as never,
                    search: { ts: selected.timestamp_utc_ms } as never,
                  })
                }
                className="ht-btn ht-btn-primary ht-pressable w-full"
              >
                <ArrowUpRight className="size-3.5" />
                Перейти на свечу графика ({selected.symbol})
              </button>
            </div>
          </SplitViewInspector>
        ) : null}
      </div>

      {/* Import Log Modal */}
      <TerminalModal
        open={importOpen}
        onClose={() => setImportOpen(false)}
        title="Импорт лога отказов (Strategy Tester / ep_ipc)"
        size="lg"
      >
        <div className="space-y-3 text-[12px]">
          <div className="grid grid-cols-2 gap-2">
            <label className="space-y-1">
              <span className="text-[11px] text-[var(--text-secondary)]">Символ по умолчанию</span>
              <input
                type="text"
                value={importSymbol}
                onChange={(e) => setImportSymbol(e.target.value)}
                className="h-8 w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 font-mono text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--color-primary)]"
              />
            </label>
            <label className="space-y-1">
              <span className="text-[11px] text-[var(--text-secondary)]">Magic Number по умолчанию</span>
              <input
                type="number"
                value={importMagic}
                onChange={(e) => setImportMagic(e.target.value)}
                className="h-8 w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 font-mono text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--color-primary)]"
              />
            </label>
          </div>
          <label className="block space-y-1">
            <span className="text-[11px] text-[var(--text-secondary)]">
              Строки лога MT5 (JSONL или формат с REJECT / reason=ER,VWAP / er=0.22 vwap_z=2.4 rsi=74)
            </span>
            <textarea
              rows={8}
              value={logText}
              onChange={(e) => setLogText(e.target.value)}
              placeholder='2026.12.05 14:15:00 REJECT BUY symbol=XAUUSD price=2654.20 reason=ER,VWAP er=0.18 vwap_z=2.35 atr_pct=0.42 rsi=68.4 spread=0.24'
              className="w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5 font-mono text-[11.5px] text-[var(--text-primary)] outline-none focus:border-[var(--color-primary)]"
            />
          </label>
          <div className="flex justify-end gap-2">
            <button type="button" onClick={() => setImportOpen(false)} className="ht-btn">
              Отмена
            </button>
            <button
              type="button"
              disabled={importing || !logText.trim()}
              onClick={() => void handleImport()}
              className="ht-btn ht-btn-primary disabled:opacity-50"
            >
              {importing ? "Импорт…" : "Импортировать и оценить"}
            </button>
          </div>
        </div>
      </TerminalModal>
    </div>
  );
}
