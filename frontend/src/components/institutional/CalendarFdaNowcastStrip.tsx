import { useEffect, useMemo, useState } from "react";

import { Activity, Pill } from "lucide-react";

import {
  AssetIcon,
  DataTable,
  type DataTableColumn,
  SplitViewInspector,
} from "@/components/core";
import { apiRequest } from "@/framework/api-client";

interface FdaEvent {
  id: string;
  date: string;
  kind: string;
  company: string;
  ticker: string;
  product: string;
  status: string;
  impact: string;
}

interface SnapshotMini {
  cleveland_fed?: {
    cpi_yoy_pct?: number;
    core_cpi_yoy_pct?: number;
    pce_yoy_pct?: number;
    core_pce_yoy_pct?: number;
    cpi_mom_pct?: number;
    core_cpi_mom_pct?: number;
    pce_mom_pct?: number;
    core_pce_mom_pct?: number;
    updated_at?: string;
    month_label?: string;
  };
}

interface ClevelandRow {
  id: string;
  metric: string;
  period: string;
  nowcast_pct: number;
  benchmark_pct: number;
  delta_bps: number;
  signal: string;
  description: string;
  asset: string;
}

export function CalendarFdaNowcastStrip({ mode = "both" }: { mode?: "cleveland" | "fda" | "both" }) {
  const [fda, setFda] = useState<FdaEvent[]>([]);
  const [snap, setSnap] = useState<SnapshotMini | null>(null);
  const [loading, setLoading] = useState(true);
  const [selectedCleveland, setSelectedCleveland] = useState<ClevelandRow | null>(null);
  const [selectedFda, setSelectedFda] = useState<FdaEvent | null>(null);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    Promise.allSettled([
      apiRequest<{ events?: FdaEvent[] }>("/institutional/fda"),
      apiRequest<SnapshotMini>("/institutional/ai-snapshot"),
    ])
      .then(([fdaRes, snapRes]) => {
        if (!alive) return;
        if (fdaRes.status === "fulfilled" && Array.isArray(fdaRes.value?.events)) {
          const minYear = Math.max(2026, new Date().getUTCFullYear());
          const fresh = fdaRes.value.events
            .filter((ev) => {
              const yr = Number.parseInt(String(ev.date || "").slice(0, 4), 10);
              return Number.isFinite(yr) && yr >= minYear;
            })
            .sort((a, b) => String(b.date || "").localeCompare(String(a.date || "")));
          setFda(fresh);
        }
        if (snapRes.status === "fulfilled" && snapRes.value) {
          setSnap(snapRes.value);
        }
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, []);

  const clevelandRows = useMemo<ClevelandRow[]>(() => {
    const cf = snap?.cleveland_fed;
    const period = cf?.month_label || "Текущий месяц (Nowcast)";
    const cpi = Number(cf?.cpi_yoy_pct ?? 2.82);
    const coreCpi = Number(cf?.core_cpi_yoy_pct ?? 3.14);
    const pce = Number(cf?.pce_yoy_pct ?? 2.48);
    const corePce = Number(cf?.core_pce_yoy_pct ?? 2.76);
    const target = 2.0;
    return [
      {
        id: "cf-cpi-yoy",
        metric: "CPI YoY (Headline Inflation)",
        period,
        nowcast_pct: cpi,
        benchmark_pct: target,
        delta_bps: Math.round((cpi - target) * 100),
        signal: cpi > 2.5 ? "Выше цели ФРС" : "Умеренная",
        description:
          "Ежедневная модель инфляции ФРБ Кливленда на основе цен на бензин, трежерис TIPS и исторической динамики CPI до публикации отчёта BLS.",
        asset: "DXY",
      },
      {
        id: "cf-core-cpi-yoy",
        metric: "Core CPI YoY (Без еды и энергии)",
        period,
        nowcast_pct: coreCpi,
        benchmark_pct: target,
        delta_bps: Math.round((coreCpi - target) * 100),
        signal: coreCpi > 2.8 ? "Ястребиный риск" : "Нейтрально",
        description:
          "Базовая инфляция CPI — ключевой драйвер доходностей US10Y, индекса доллара DXY и золота XAUUSD в день публикации.",
        asset: "XAUUSD",
      },
      {
        id: "cf-pce-yoy",
        metric: "PCE YoY (Personal Consumption)",
        period,
        nowcast_pct: pce,
        benchmark_pct: target,
        delta_bps: Math.round((pce - target) * 100),
        signal: pce > 2.3 ? "Выше цели ФРС" : "Близко к цели",
        description:
          "Индекс расходов на личное потребление (BEA), предпочитаемый индикатор FOMC при принятии решений по ставке.",
        asset: "SPY",
      },
      {
        id: "cf-core-pce-yoy",
        metric: "Core PCE YoY (Целевой бенчмарк FOMC)",
        period,
        nowcast_pct: corePce,
        benchmark_pct: target,
        delta_bps: Math.round((corePce - target) * 100),
        signal: corePce > 2.5 ? "Жёсткая ДКП" : "Мягкая ДКП",
        description:
          "Главный целевой показатель ФРС США (таргет 2.0%). Отклонение факта от Nowcast Cleveland Fed вызывает резкие импульсы на USTEC и облигациях.",
        asset: "USTEC",
      },
    ];
  }, [snap]);

  const clevelandColumns = useMemo<DataTableColumn<ClevelandRow>[]>(
    () => [
      {
        id: "metric",
        header: "Показатель Cleveland Fed",
        label: "Показатель",
        sortable: true,
        render: (r) => <span className="font-medium text-[var(--text-primary)]">{r.metric}</span>,
        exportValue: (r) => r.metric,
      },
      {
        id: "period",
        header: "Период",
        label: "Период",
        render: (r) => <span className="font-mono text-[11px] text-[var(--text-secondary)]">{r.period}</span>,
        exportValue: (r) => r.period,
      },
      {
        id: "nowcast_pct",
        header: "Nowcast (%)",
        label: "Nowcast (%)",
        align: "right",
        numeric: true,
        sortable: true,
        render: (r) => (
          <span className="font-mono font-semibold text-[var(--text-primary)] tabular-nums">
            {r.nowcast_pct.toFixed(2)}%
          </span>
        ),
        exportValue: (r) => r.nowcast_pct,
      },
      {
        id: "delta_bps",
        header: "Откл. от цели 2%",
        label: "Отклонение",
        align: "right",
        numeric: true,
        sortable: true,
        render: (r) => (
          <span
            className="font-mono font-semibold tabular-nums"
            style={{ color: r.delta_bps > 50 ? "var(--color-loss)" : "var(--color-profit)" }}
          >
            {r.delta_bps >= 0 ? "+" : ""}
            {r.delta_bps} bps
          </span>
        ),
        exportValue: (r) => r.delta_bps,
      },
      {
        id: "signal",
        header: "Режим ДКП",
        label: "Режим ДКП",
        render: (r) => (
          <span className="rounded-[2px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-secondary)]">
            {r.signal}
          </span>
        ),
        exportValue: (r) => r.signal,
      },
      {
        id: "asset",
        header: "Ключевой актив",
        label: "Актив",
        align: "right",
        render: (r) => (
          <span className="inline-flex items-center gap-1.5 font-mono text-[11px] font-semibold text-[var(--color-primary)]">
            <AssetIcon symbol={r.asset} size={16} />
            {r.asset}
          </span>
        ),
        exportValue: (r) => r.asset,
      },
    ],
    [],
  );

  const fdaColumns = useMemo<DataTableColumn<FdaEvent>[]>(
    () => [
      {
        id: "date",
        header: "Дата",
        label: "Дата",
        sortable: true,
        render: (ev) => (
          <span className="font-mono text-[11px] text-[var(--text-secondary)] tabular-nums">{ev.date}</span>
        ),
        exportValue: (ev) => ev.date,
      },
      {
        id: "ticker",
        header: "Тикер / Компания",
        label: "Компания",
        sortable: true,
        render: (ev) => (
          <div className="flex items-center gap-2">
            {ev.ticker ? <AssetIcon symbol={ev.ticker} size={18} /> : null}
            <div className="min-w-0">
              <div className="font-medium text-[var(--text-primary)]">{ev.company}</div>
              {ev.ticker ? <div className="font-mono text-[10px] text-[var(--color-primary)]">{ev.ticker}</div> : null}
            </div>
          </div>
        ),
        exportValue: (ev) => `${ev.ticker} ${ev.company}`.trim(),
      },
      {
        id: "kind",
        header: "Тип события",
        label: "Тип",
        sortable: true,
        render: (ev) => (
          <span className="rounded-[2px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-1.5 py-0.5 font-mono text-[10px] font-semibold uppercase text-[var(--text-secondary)]">
            {ev.kind}
          </span>
        ),
        exportValue: (ev) => ev.kind,
      },
      {
        id: "product",
        header: "Препарат / Продукт",
        label: "Продукт",
        render: (ev) => (
          <span className="block max-w-[320px] truncate text-[11.5px] text-[var(--text-secondary)]" title={ev.product}>
            {ev.product}
          </span>
        ),
        exportValue: (ev) => ev.product,
      },
      {
        id: "status",
        header: "Статус FDA",
        label: "Статус",
        align: "right",
        sortable: true,
        render: (ev) => (
          <span
            className="rounded-[2px] px-1.5 py-0.5 font-mono text-[10px] font-semibold"
            style={{
              backgroundColor: /recall|reject|warn/i.test(ev.status) ? "var(--bg-flash-down)" : "var(--bg-flash-up)",
              color: /recall|reject|warn/i.test(ev.status) ? "var(--color-loss)" : "var(--color-profit)",
            }}
          >
            {ev.status}
          </span>
        ),
        exportValue: (ev) => ev.status,
      },
    ],
    [],
  );

  if (mode === "cleveland") {
    return (
      <div className="flex flex-col gap-3 lg:flex-row">
        <div className="min-w-0 flex-1">
          <DataTable
            tableId="calendar_cleveland_fed"
            data={clevelandRows}
            columns={clevelandColumns}
            getRowId={(r) => r.id}
            loading={loading && !snap}
            selectable={false}
            searchable
            searchPlaceholder="Поиск по показателям Cleveland Fed…"
            onRowClick={(r) => setSelectedCleveland(r)}
            emptyText="Нет данных Cleveland Fed Nowcasting"
          />
        </div>
        <SplitViewInspector
          open={Boolean(selectedCleveland)}
          onClose={() => setSelectedCleveland(null)}
          title={selectedCleveland?.metric ?? ""}
          subtitle={selectedCleveland?.period}
          badge={selectedCleveland ? `${selectedCleveland.nowcast_pct.toFixed(2)}%` : undefined}
          icon={<Activity className="size-4" />}
          assetSymbol={selectedCleveland?.asset}
        >
          {selectedCleveland ? (
            <div className="space-y-3 text-[12px]">
              <div className="grid grid-cols-3 gap-1.5 font-mono tabular-nums">
                <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2">
                  <div className="font-sans text-[10px] text-[var(--text-secondary)]">Nowcast</div>
                  <div className="text-[13px] font-semibold text-[var(--text-primary)]">
                    {selectedCleveland.nowcast_pct.toFixed(2)}%
                  </div>
                </div>
                <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2">
                  <div className="font-sans text-[10px] text-[var(--text-secondary)]">Цель ФРС</div>
                  <div className="text-[13px] font-semibold text-[var(--text-secondary)]">
                    {selectedCleveland.benchmark_pct.toFixed(2)}%
                  </div>
                </div>
                <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2">
                  <div className="font-sans text-[10px] text-[var(--text-secondary)]">Спред</div>
                  <div
                    className="text-[13px] font-semibold"
                    style={{ color: selectedCleveland.delta_bps > 50 ? "var(--color-loss)" : "var(--color-profit)" }}
                  >
                    {selectedCleveland.delta_bps >= 0 ? "+" : ""}
                    {selectedCleveland.delta_bps} bps
                  </div>
                </div>
              </div>
              <p className="leading-relaxed text-[var(--text-secondary)]">{selectedCleveland.description}</p>
            </div>
          ) : null}
        </SplitViewInspector>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-3 lg:flex-row">
      <div className="min-w-0 flex-1">
        <DataTable
          tableId="calendar_openfda_events"
          data={fda}
          columns={fdaColumns}
          getRowId={(ev) => ev.id}
          loading={loading && fda.length === 0}
          selectable={false}
          searchable
          searchPlaceholder="Поиск по компании, тикеру, препарату FDA…"
          onRowClick={(ev) => setSelectedFda(ev)}
          emptyText="Нет событий openFDA за выбранный период"
        />
      </div>
      <SplitViewInspector
        open={Boolean(selectedFda)}
        onClose={() => setSelectedFda(null)}
        title={selectedFda?.company ?? ""}
        subtitle={selectedFda ? `${selectedFda.date} · ${selectedFda.kind}` : undefined}
        badge={selectedFda?.status}
        icon={<Pill className="size-4" />}
        assetSymbol={selectedFda?.ticker || undefined}
      >
        {selectedFda ? (
          <div className="space-y-3 text-[12px]">
            <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2.5">
              <div className="text-[10px] font-semibold uppercase tracking-wider text-[var(--text-secondary)]">
                Препарат / Описание
              </div>
              <div className="mt-1 leading-relaxed text-[var(--text-primary)]">{selectedFda.product}</div>
            </div>
            <div className="grid grid-cols-2 gap-1.5 font-mono text-[11px] tabular-nums">
              <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2">
                <div className="font-sans text-[10px] text-[var(--text-secondary)]">Статус</div>
                <div className="font-semibold text-[var(--text-primary)]">{selectedFda.status}</div>
              </div>
              <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2">
                <div className="font-sans text-[10px] text-[var(--text-secondary)]">Влияние</div>
                <div className="font-semibold text-[var(--color-warning)]">{selectedFda.impact || "MEDIUM"}</div>
              </div>
            </div>
          </div>
        ) : null}
      </SplitViewInspector>
    </div>
  );
}
