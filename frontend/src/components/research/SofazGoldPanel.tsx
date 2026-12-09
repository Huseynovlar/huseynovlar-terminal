import * as React from "react";

import { ExternalLink, FileText, Plus } from "lucide-react";

import { SplitViewInspector, TerminalModal, TerminalSkeleton } from "@/components/core";
import { getChartPalette, getResolvedThemeMode } from "@/lib/chart-theme";
import * as echarts from "@/lib/echarts";
import {
  getSofazGoldReport,
  type SofazGoldReportResponse,
  type SofazGoldSnapshotItem,
  upsertSofazSnapshot,
} from "@/lib/research-api";

export function SofazGoldPanel() {
  const [data, setData] = React.useState<SofazGoldReportResponse | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState<string | null>(null);
  const [selectedRow, setSelectedRow] = React.useState<SofazGoldSnapshotItem | null>(null);

  // Admin/Operator additive snapshot modal
  const [modalOpen, setModalOpen] = React.useState(false);
  const [saving, setSaving] = React.useState(false);
  const [formErr, setFormErr] = React.useState<string | null>(null);
  const [quarterKey, setQuarterKey] = React.useState("2025-Q4");
  const [reportDate, setReportDate] = React.useState("2025-12-31");
  const [publishedDate, setPublishedDate] = React.useState("2026-01-20");
  const [goldTonnes, setGoldTonnes] = React.useState("190.0");
  const [goldSharePct, setGoldSharePct] = React.useState("31.0");
  const [totalAssetsBn, setTotalAssetsBn] = React.useState("70.0");
  const [sourcePdfUrl, setSourcePdfUrl] = React.useState(
    "https://www.oilfund.az/en/report-and-statistics/report-archive",
  );
  const [notes, setNotes] = React.useState("");

  const chartRef = React.useRef<HTMLDivElement | null>(null);
  const [themeTick, setThemeTick] = React.useState(0);

  React.useEffect(() => {
    const obs = new MutationObserver(() => setThemeTick((t) => t + 1));
    obs.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "class"] });
    return () => obs.disconnect();
  }, []);

  React.useEffect(() => {
    let alive = true;
    setLoading(true);
    getSofazGoldReport()
      .then((res) => {
        if (alive) setData(res);
      })
      .catch((err: unknown) => {
        if (alive) setError(err instanceof Error ? err.message : "Ошибка загрузки данных SOFAZ");
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, []);

  // Dual-line ECharts: Gold Tonnes (left axis) + Gold Share % (right axis)
  React.useEffect(() => {
    const el = chartRef.current;
    if (!el || !data || data.snapshots.length === 0) return;

    const palette = getChartPalette(getResolvedThemeMode());
    const chart = echarts.getInstanceByDom(el) ?? echarts.init(el);
    const xLabels = data.snapshots.map((s) => s.quarter_key);
    const tonnes = data.snapshots.map((s) => s.gold_tonnes);
    const shares = data.snapshots.map((s) => s.gold_share_pct);

    chart.setOption({
      backgroundColor: "transparent",
      tooltip: {
        trigger: "axis",
        backgroundColor: palette.bgPanel,
        borderColor: palette.borderSubtle,
        borderWidth: 1,
        textStyle: { color: palette.textPrimary, fontFamily: palette.fontMono, fontSize: 11 },
      },
      legend: {
        top: 4,
        left: 8,
        textStyle: { color: palette.textSecondary, fontFamily: palette.fontSans, fontSize: 11 },
        data: ["Запасы золота (тонн)", "Доля в портфеле (%)"],
      },
      grid: { top: 34, right: 54, bottom: 26, left: 54 },
      xAxis: {
        type: "category",
        data: xLabels,
        axisLine: { lineStyle: { color: palette.axisLine } },
        axisLabel: { color: palette.axisText, fontFamily: palette.fontMono, fontSize: 10 },
      },
      yAxis: [
        {
          type: "value",
          name: "Тонн",
          nameTextStyle: { color: palette.amber, fontFamily: palette.fontMono, fontSize: 10 },
          axisLine: { show: true, lineStyle: { color: palette.axisLine } },
          axisLabel: { color: palette.axisText, fontFamily: palette.fontMono, fontSize: 10 },
          splitLine: { lineStyle: { color: palette.gridLine } },
        },
        {
          type: "value",
          name: "% портфеля",
          nameTextStyle: { color: palette.blue, fontFamily: palette.fontMono, fontSize: 10 },
          axisLine: { show: true, lineStyle: { color: palette.axisLine } },
          axisLabel: { color: palette.axisText, fontFamily: palette.fontMono, fontSize: 10, formatter: "{value}%" },
          splitLine: { show: false },
        },
      ],
      series: [
        {
          name: "Запасы золота (тонн)",
          type: "line",
          yAxisIndex: 0,
          data: tonnes,
          smooth: false,
          symbol: "circle",
          symbolSize: 5,
          lineStyle: { width: 2, color: palette.amber },
          itemStyle: { color: palette.amber },
        },
        {
          name: "Доля в портфеле (%)",
          type: "line",
          yAxisIndex: 1,
          data: shares,
          smooth: false,
          symbol: "diamond",
          symbolSize: 5,
          lineStyle: { width: 2, color: palette.blue },
          itemStyle: { color: palette.blue },
        },
      ],
    });

    const onResize = () => chart.resize();
    window.addEventListener("resize", onResize);
    return () => {
      window.removeEventListener("resize", onResize);
    };
  }, [data, themeTick]);

  const handleSaveSnapshot = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setFormErr(null);
    try {
      const updated = await upsertSofazSnapshot({
        quarter_key: quarterKey.trim().toUpperCase(),
        report_date: reportDate.trim(),
        published_date: publishedDate.trim(),
        gold_tonnes: Number(goldTonnes),
        gold_share_pct: Number(goldSharePct),
        total_assets_usd_bn: totalAssetsBn.trim() ? Number(totalAssetsBn) : null,
        source_pdf_url: sourcePdfUrl.trim(),
        notes: notes.trim(),
        is_verified: true,
      });
      setData(updated);
      setModalOpen(false);
    } catch (err: unknown) {
      setFormErr(err instanceof Error ? err.message : "Не удалось сохранить снимок (требуются права оператора/админа)");
    } finally {
      setSaving(false);
    }
  };

  if (loading && !data) {
    return (
      <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
        <TerminalSkeleton className="h-[340px] w-full" />
      </div>
    );
  }

  if (error && !data) {
    return (
      <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 text-[12px] text-[var(--color-loss)]">
        {error}
      </div>
    );
  }

  if (!data) return null;

  return (
    <div className="flex min-h-0 gap-1">
      <div className="flex min-w-0 flex-1 flex-col gap-2">
        {/* Header & KPI strip */}
        <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] pb-2">
            <div className="flex items-center gap-2">
              <h2 className="text-[13px] font-semibold tracking-wide text-[var(--text-primary)]">
                Азербайджан / Золото ГНФАР (SOFAZ)
              </h2>
              <a
                href={data.official_archive_url}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1 rounded-[2px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-1.5 py-0.5 text-[10.5px] text-[var(--color-primary)] hover:underline"
              >
                Официальный архив oilfund.az
                <ExternalLink className="size-3" />
              </a>
            </div>
            <button
              type="button"
              onClick={() => setModalOpen(true)}
              className="ht-pressable inline-flex h-8 items-center gap-1.5 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2.5 text-[11.5px] font-medium text-[var(--text-primary)] hover:border-[var(--border-active)]"
            >
              <Plus className="size-3.5 text-[var(--color-primary)]" />
              Добавить квартальный снимок
            </button>
          </div>

          <div className="mt-2 grid grid-cols-2 gap-1 sm:grid-cols-4">
            <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2.5 py-2">
              <div className="text-[10px] uppercase tracking-wider text-[var(--text-secondary)]">Запасы золота</div>
              <div className="mt-0.5 font-mono text-[15px] font-semibold tabular-nums text-[var(--color-warning)]">
                {data.summary.latest_tonnes.toFixed(1)} т
              </div>
              <div className="font-mono text-[10.5px] tabular-nums text-[var(--text-secondary)]">
                {data.latest?.quarter_key}
              </div>
            </div>
            <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2.5 py-2">
              <div className="text-[10px] uppercase tracking-wider text-[var(--text-secondary)]">Доля в портфеле</div>
              <div className="mt-0.5 font-mono text-[15px] font-semibold tabular-nums text-[var(--color-primary)]">
                {data.summary.latest_share_pct.toFixed(1)}%
              </div>
              <div className="font-mono text-[10.5px] tabular-nums text-[var(--text-secondary)]">
                {data.summary.latest_qoq_share_pp !== null
                  ? `${data.summary.latest_qoq_share_pp >= 0 ? "+" : ""}${data.summary.latest_qoq_share_pp.toFixed(1)} п.п. кв/кв`
                  : "—"}
              </div>
            </div>
            <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2.5 py-2">
              <div className="text-[10px] uppercase tracking-wider text-[var(--text-secondary)]">Изменение кв/кв</div>
              <div
                className={`mt-0.5 font-mono text-[15px] font-semibold tabular-nums ${
                  (data.summary.latest_qoq_tonnes ?? 0) >= 0 ? "text-[var(--color-profit)]" : "text-[var(--color-loss)]"
                }`}
              >
                {data.summary.latest_qoq_tonnes !== null
                  ? `${data.summary.latest_qoq_tonnes >= 0 ? "+" : ""}${data.summary.latest_qoq_tonnes.toFixed(1)} т`
                  : "—"}
              </div>
              <div className="text-[10.5px] text-[var(--text-secondary)]">Физические закупки</div>
            </div>
            <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2.5 py-2">
              <div className="text-[10px] uppercase tracking-wider text-[var(--text-secondary)]">Прирост за период</div>
              <div className="mt-0.5 font-mono text-[15px] font-semibold tabular-nums text-[var(--color-profit)]">
                +{data.summary.total_added_tonnes_window.toFixed(1)} т
              </div>
              <div className="font-mono text-[10.5px] tabular-nums text-[var(--text-secondary)]">
                {data.summary.quarters_count} кварталов
              </div>
            </div>
          </div>

          {/* Dual-Line Chart */}
          <div ref={chartRef} className="mt-2 h-[250px] w-full" />
        </div>

        {/* Verified Quarterly Table */}
        <div className="overflow-x-auto rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
          <table className="w-full border-collapse text-left text-[11.5px]">
            <thead className="sticky top-0 bg-[var(--bg-toolbar)] text-[10.5px] uppercase tracking-wider text-[var(--text-secondary)]">
              <tr className="border-b border-[var(--border-subtle)]">
                <th className="px-2.5 py-1.5 font-medium">Квартал</th>
                <th className="px-2.5 py-1.5 font-medium">Дата отчёта</th>
                <th className="px-2.5 py-1.5 font-medium">Публикация</th>
                <th className="px-2.5 py-1.5 text-right font-medium">Золото (тонн)</th>
                <th className="px-2.5 py-1.5 text-right font-medium">Δ кв/кв (т)</th>
                <th className="px-2.5 py-1.5 text-right font-medium">Доля (%)</th>
                <th className="px-2.5 py-1.5 text-right font-medium">Δ кв/кв (п.п.)</th>
                <th className="px-2.5 py-1.5 text-right font-medium">Активы ($B)</th>
                <th className="px-2.5 py-1.5 font-medium">Первоисточник</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--border-subtle)]">
              {[...data.snapshots].reverse().map((row) => (
                <tr
                  key={row.id}
                  onClick={() => setSelectedRow(row)}
                  className={`cursor-pointer hover:bg-[var(--bg-toolbar)] ${
                    selectedRow?.id === row.id ? "bg-[var(--bg-toolbar)]" : ""
                  }`}
                >
                  <td className="px-2.5 py-1.5 font-mono font-semibold text-[var(--text-primary)]">{row.quarter_key}</td>
                  <td className="px-2.5 py-1.5 font-mono text-[var(--text-secondary)] tabular-nums">{row.report_date}</td>
                  <td className="px-2.5 py-1.5 font-mono text-[var(--text-secondary)] tabular-nums">
                    {row.published_date || "—"}
                  </td>
                  <td className="px-2.5 py-1.5 text-right font-mono font-semibold tabular-nums text-[var(--color-warning)]">
                    {row.gold_tonnes.toFixed(1)}
                  </td>
                  <td
                    className={`px-2.5 py-1.5 text-right font-mono tabular-nums ${
                      (row.qoq_tonnes ?? 0) > 0
                        ? "text-[var(--color-profit)]"
                        : (row.qoq_tonnes ?? 0) < 0
                          ? "text-[var(--color-loss)]"
                          : "text-[var(--text-secondary)]"
                    }`}
                  >
                    {row.qoq_tonnes !== null ? `${row.qoq_tonnes >= 0 ? "+" : ""}${row.qoq_tonnes.toFixed(1)}` : "—"}
                  </td>
                  <td className="px-2.5 py-1.5 text-right font-mono font-semibold tabular-nums text-[var(--color-primary)]">
                    {row.gold_share_pct.toFixed(1)}%
                  </td>
                  <td
                    className={`px-2.5 py-1.5 text-right font-mono tabular-nums ${
                      (row.qoq_share_pp ?? 0) > 0
                        ? "text-[var(--color-profit)]"
                        : (row.qoq_share_pp ?? 0) < 0
                          ? "text-[var(--color-loss)]"
                          : "text-[var(--text-secondary)]"
                    }`}
                  >
                    {row.qoq_share_pp !== null ? `${row.qoq_share_pp >= 0 ? "+" : ""}${row.qoq_share_pp.toFixed(1)}` : "—"}
                  </td>
                  <td className="px-2.5 py-1.5 text-right font-mono tabular-nums text-[var(--text-secondary)]">
                    {row.total_assets_usd_bn !== null ? `$${row.total_assets_usd_bn.toFixed(2)}B` : "—"}
                  </td>
                  <td className="px-2.5 py-1.5">
                    {row.source_pdf_url ? (
                      <a
                        href={row.source_pdf_url}
                        target="_blank"
                        rel="noreferrer"
                        onClick={(e) => e.stopPropagation()}
                        className="inline-flex items-center gap-1 text-[11px] text-[var(--color-primary)] hover:underline"
                      >
                        <FileText className="size-3" />
                        PDF / Отчёт
                      </a>
                    ) : (
                      "—"
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      {/* Right SplitViewInspector */}
      <SplitViewInspector
        open={Boolean(selectedRow)}
        onClose={() => setSelectedRow(null)}
        title={selectedRow ? `SOFAZ · ${selectedRow.quarter_key}` : ""}
        subtitle={selectedRow ? `Отчёт на ${selectedRow.report_date}` : undefined}
        badge={selectedRow?.is_verified ? "Проверено" : "Черновик"}
      >
        {selectedRow && (
          <div className="flex flex-col gap-3 text-[12px]">
            <div className="grid grid-cols-2 gap-1">
              <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] p-2">
                <div className="text-[10px] text-[var(--text-secondary)]">Тонн золота</div>
                <div className="font-mono text-[15px] font-semibold tabular-nums text-[var(--color-warning)]">
                  {selectedRow.gold_tonnes.toFixed(1)} т
                </div>
              </div>
              <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] p-2">
                <div className="text-[10px] text-[var(--text-secondary)]">Доля в портфеле</div>
                <div className="font-mono text-[15px] font-semibold tabular-nums text-[var(--color-primary)]">
                  {selectedRow.gold_share_pct.toFixed(1)}%
                </div>
              </div>
            </div>

            <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] p-2.5">
              <div className="text-[10.5px] uppercase tracking-wider text-[var(--text-secondary)]">Примечание</div>
              <p className="mt-1 text-[12px] text-[var(--text-primary)]">{selectedRow.notes || "Без примечаний"}</p>
            </div>

            <div className="flex flex-col gap-1 text-[11px] text-[var(--text-secondary)]">
              <div className="flex justify-between">
                <span>Дата публикации:</span>
                <span className="font-mono tabular-nums">{selectedRow.published_date || "—"}</span>
              </div>
              <div className="flex justify-between">
                <span>Всего активов SOFAZ:</span>
                <span className="font-mono tabular-nums">
                  {selectedRow.total_assets_usd_bn !== null ? `$${selectedRow.total_assets_usd_bn.toFixed(2)}B` : "—"}
                </span>
              </div>
              <div className="flex justify-between">
                <span>Источник записи:</span>
                <span className="font-mono">{selectedRow.created_by}</span>
              </div>
            </div>

            {selectedRow.source_pdf_url && (
              <a
                href={selectedRow.source_pdf_url}
                target="_blank"
                rel="noreferrer"
                className="inline-flex h-8 items-center justify-center gap-1.5 rounded-[4px] border border-[var(--color-primary)] bg-[var(--color-primary)] px-3 text-[11.5px] font-semibold text-white hover:opacity-90"
              >
                <FileText className="size-3.5" />
                Открыть официальный PDF-отчёт SOFAZ
              </a>
            )}
          </div>
        )}
      </SplitViewInspector>

      {/* Admin/Operator Additive Snapshot Modal */}
      <TerminalModal
        open={modalOpen}
        onClose={() => setModalOpen(false)}
        title="Добавить / проверить квартальный снимок SOFAZ"
        subtitle="Исторические записи сохраняются без изменений"
        size="md"
      >
        <form onSubmit={handleSaveSnapshot} className="flex flex-col gap-2.5 text-[12px]">
          {formErr && (
            <div className="rounded-[4px] border border-[var(--color-loss)] bg-[var(--bg-flash-down)] px-2.5 py-1.5 text-[11.5px] text-[var(--color-loss)]">
              {formErr}
            </div>
          )}
          <div className="grid grid-cols-3 gap-2">
            <label className="flex flex-col gap-1">
              <span className="text-[11px] text-[var(--text-secondary)]">Квартал (YYYY-Q#)</span>
              <input
                value={quarterKey}
                onChange={(e) => setQuarterKey(e.target.value)}
                required
                placeholder="2025-Q4"
                className="h-8 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 font-mono text-[12px] text-[var(--text-primary)]"
              />
            </label>
            <label className="flex flex-col gap-1">
              <span className="text-[11px] text-[var(--text-secondary)]">Дата отчёта</span>
              <input
                value={reportDate}
                onChange={(e) => setReportDate(e.target.value)}
                required
                placeholder="2025-12-31"
                className="h-8 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 font-mono text-[12px] text-[var(--text-primary)]"
              />
            </label>
            <label className="flex flex-col gap-1">
              <span className="text-[11px] text-[var(--text-secondary)]">Дата публикации</span>
              <input
                value={publishedDate}
                onChange={(e) => setPublishedDate(e.target.value)}
                placeholder="2026-01-20"
                className="h-8 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 font-mono text-[12px] text-[var(--text-primary)]"
              />
            </label>
          </div>

          <div className="grid grid-cols-3 gap-2">
            <label className="flex flex-col gap-1">
              <span className="text-[11px] text-[var(--text-secondary)]">Тонн золота</span>
              <input
                type="number"
                step="0.1"
                value={goldTonnes}
                onChange={(e) => setGoldTonnes(e.target.value)}
                required
                className="h-8 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 font-mono text-[12px] text-[var(--text-primary)]"
              />
            </label>
            <label className="flex flex-col gap-1">
              <span className="text-[11px] text-[var(--text-secondary)]">Доля в портфеле (%)</span>
              <input
                type="number"
                step="0.1"
                value={goldSharePct}
                onChange={(e) => setGoldSharePct(e.target.value)}
                required
                className="h-8 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 font-mono text-[12px] text-[var(--text-primary)]"
              />
            </label>
            <label className="flex flex-col gap-1">
              <span className="text-[11px] text-[var(--text-secondary)]">Активы SOFAZ ($B)</span>
              <input
                type="number"
                step="0.01"
                value={totalAssetsBn}
                onChange={(e) => setTotalAssetsBn(e.target.value)}
                className="h-8 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 font-mono text-[12px] text-[var(--text-primary)]"
              />
            </label>
          </div>

          <label className="flex flex-col gap-1">
            <span className="text-[11px] text-[var(--text-secondary)]">Ссылка на официальный PDF-отчёт (oilfund.az)</span>
            <input
              value={sourcePdfUrl}
              onChange={(e) => setSourcePdfUrl(e.target.value)}
              className="h-8 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 text-[12px] text-[var(--text-primary)]"
            />
          </label>

          <label className="flex flex-col gap-1">
            <span className="text-[11px] text-[var(--text-secondary)]">Примечание</span>
            <textarea
              rows={2}
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2 text-[12px] text-[var(--text-primary)]"
            />
          </label>

          <div className="mt-1 flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setModalOpen(false)}
              className="h-8 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-3 text-[11.5px] text-[var(--text-secondary)]"
            >
              Отмена
            </button>
            <button
              type="submit"
              disabled={saving}
              className="h-8 rounded-[4px] border border-[var(--color-primary)] bg-[var(--color-primary)] px-3 text-[11.5px] font-semibold text-white disabled:opacity-50"
            >
              {saving ? "Сохранение..." : "Сохранить снимок"}
            </button>
          </div>
        </form>
      </TerminalModal>
    </div>
  );
}
