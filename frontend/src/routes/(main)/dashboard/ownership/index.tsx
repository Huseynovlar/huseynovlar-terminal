import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { ExternalLink, Search, X } from "lucide-react";

import {
  AssetIcon,
  ChartSkeleton,
  DataTable,
  type DataTableColumn,
  KpiGridSkeleton,
  SplitViewInspector,
  TableSkeleton,
} from "@/components/core";
import { CotNetPositionChart, type CotPoint } from "@/components/institutional/InstitutionalCharts";
import { Ownership13FGraph } from "@/components/institutional/Ownership13FGraph";
import { OwnershipChunk8Panels, type OwnershipChunk8Tab } from "@/components/institutional/OwnershipChunk8Panels";
import { SecIssuerEventsPanel } from "@/components/research/SecIssuerEventsPanel";
import { notify } from "@/components/ui/toast";
import { apiRequest } from "@/framework/api-client";
import { TerminalPageShell } from "@/framework/templates/TerminalPageShell";
import { useQuantStream } from "@/framework/use-quant-stream";
import { useUrlTableState } from "@/framework/use-url-table-state";

export const Route = createFileRoute("/(main)/dashboard/ownership/")({
  component: OwnershipInstitutionalPage,
});

interface CotCategoryRow {
  name: string;
  long: number;
  short: number;
  spreading: number;
  net: number;
  pct_oi: number;
  delta_1w: number;
  cot_index_52w: number | null;
}

interface CotResponse {
  contract: string;
  cftc_code: string;
  cftc_name: string;
  linked_symbol: string;
  report_type: string;
  period: string;
  source: string;
  cot_index_52w: number;
  latest: {
    date: string;
    mm_long: number;
    mm_short: number;
    mm_net: number;
    mm_net_delta_1w: number;
    comm_long: number;
    comm_short: number;
    comm_net: number;
    comm_net_delta_1w: number;
    open_interest: number;
    oi_delta_1w: number;
  };
  categories: CotCategoryRow[];
  series: CotPoint[];
}

interface CotPulseItem {
  contract: string;
  cftc_code: string;
  linked_symbol: string;
  mm_net: number;
  mm_net_delta_1w: number;
  open_interest: number;
  cot_index_52w: number;
  bias: string;
  date: string;
}

interface Form4Row {
  date: string;
  ticker: string;
  insider: string;
  role: string;
  tx_type: string;
  value_usd: number | null;
  price: number | null;
  accession: string;
  description: string;
  sec_url: string;
}

interface Holder13FRow {
  holder: string;
  form: string;
  date: string;
  weight_pct: number | null;
  qoq_change_pct: number | null;
  sec_url: string;
}

interface SecResponse {
  query: string;
  cik: string;
  entity_name: string;
  source: string;
  form4: Form4Row[];
  holders_13f: Holder13FRow[];
}

interface TopQoqRow {
  fund: string;
  ticker: string;
  qoq_pct: number;
  value_usd: number;
  sector: string;
}

interface CryptoTreasuryRow {
  entity: string;
  ticker: string;
  holder_kind: string;
  asset: string;
  holdings: number;
  value_usd: number;
  pct_supply: number;
}

interface OwnershipSummaryResponse {
  insider_buy_sell_ratio: {
    ratio: number;
    buys_30d_usd: number;
    sells_30d_usd: number;
    signal: string;
  };
  top_qoq_buys: TopQoqRow[];
  top_qoq_sells: TopQoqRow[];
  sector_breakdown: Array<{ sector: string; weight_pct: number; qoq_delta_pct: number }>;
  crypto_treasuries: CryptoTreasuryRow[];
}

const COT_CONTRACTS = [
  { id: "GOLD", label: "Gold (XAUUSD · COMEX GC)", futuresMarket: "COMEX Gold Futures (GC)" },
  { id: "USTEC", label: "Nasdaq 100 (CME NQ)", futuresMarket: "CME E-mini Nasdaq-100 (NQ)" },
  { id: "SP500", label: "S&P 500 (CME ES)", futuresMarket: "CME E-mini S&P 500 (ES)" },
  { id: "WTI", label: "WTI Oil (NYMEX CL)", futuresMarket: "NYMEX WTI Crude Oil (CL)" },
  { id: "EUR", label: "Euro FX (CME 6E)", futuresMarket: "CME Euro FX Futures (6E)" },
  { id: "JPY", label: "Japanese Yen (CME 6J)", futuresMarket: "CME Japanese Yen Futures (6J)" },
] as const;

const PERIOD_OPTIONS = ["6M", "1Y", "3Y", "5Y"] as const;

const OWNERSHIP_TABS = [
  { id: "sec", label: "Граф капитала и SEC 13F" },
  { id: "sec_events", label: "SEC События (Form 4 / Долг / 703 / 8-K)" },
  { id: "cot", label: "CFTC COT / TFF" },
  { id: "sanctions", label: "Санкции (OpenSanctions)" },
  { id: "ftd", label: "Шорты / FTD" },
  { id: "xbrl_efts", label: "SEC XBRL & EFTS" },
  { id: "lda", label: "Лоббизм Сената (LDA)" },
] as const;

type OwnershipTabId = (typeof OWNERSHIP_TABS)[number]["id"];

function fmtUsdCompact(v: number | null | undefined): string {
  if (!v || !Number.isFinite(v)) return "—";
  if (v >= 1e9) return `$${(v / 1e9).toFixed(2)}B`;
  if (v >= 1e6) return `$${(v / 1e6).toFixed(1)}M`;
  if (v >= 1e3) return `$${(v / 1e3).toFixed(0)}K`;
  return `$${v.toFixed(0)}`;
}

function OwnershipInstitutionalPage() {
  const navigate = useNavigate();
  const { params, setParams } = useUrlTableState({ tab: "sec", period: "1Y", q: "" });

  const tab: OwnershipTabId = OWNERSHIP_TABS.some((t) => t.id === params.tab)
    ? (params.tab as OwnershipTabId)
    : "sec";
  const period = PERIOD_OPTIONS.includes((params.period ?? "1Y") as (typeof PERIOD_OPTIONS)[number])
    ? (params.period as (typeof PERIOD_OPTIONS)[number])
    : "1Y";
  const activeQuery = (params.q ?? "").trim();

  const [contract, setContract] = useState("GOLD");
  const [reportType, setReportType] = useState<"disaggregated" | "tff">("disaggregated");
  const [cot, setCot] = useState<CotResponse | null>(null);
  const [cotPulse, setCotPulse] = useState<CotPulseItem[]>([]);
  const [cotLoading, setCotLoading] = useState(true);

  const [secInput, setSecInput] = useState(activeQuery);
  const [buyOnly, setBuyOnly] = useState(false);
  const [min100k, setMin100k] = useState(false);
  const [sec, setSec] = useState<SecResponse | null>(null);
  const [selectedForm4, setSelectedForm4] = useState<Form4Row | null>(null);
  const [summary, setSummary] = useState<OwnershipSummaryResponse | null>(null);
  const [secLoading, setSecLoading] = useState(true);
  const debounceRef = useRef<number | null>(null);

  useEffect(() => {
    setSecInput(activeQuery);
  }, [activeQuery]);

  const loadCot = useCallback(
    async (silent = false) => {
      if (!silent) setCotLoading(true);
      try {
        const [res, pulse] = await Promise.all([
          apiRequest<CotResponse>(`/institutional/cot?contract=${contract}&report_type=${reportType}&period=${period}`),
          apiRequest<{ items: CotPulseItem[] }>("/institutional/cot/pulse"),
        ]);
        setCot(res);
        setCotPulse(pulse?.items ?? []);
      } catch (err) {
        if (!silent) notify.error("Ошибка загрузки CFTC COT", err instanceof Error ? err.message : String(err));
      } finally {
        if (!silent) setCotLoading(false);
      }
    },
    [contract, period, reportType],
  );

  const loadSec = useCallback(
    async (q: string, onlyBuy: boolean, over100k: boolean, silent = false) => {
      if (!silent) setSecLoading(true);
      try {
        const qs = new URLSearchParams({
          q,
          buy_only: String(onlyBuy),
          min_usd: over100k ? "100000" : "0",
        });
        const [secRes, sumRes, pulseRes] = await Promise.all([
          apiRequest<SecResponse>(`/institutional/sec?${qs.toString()}`),
          apiRequest<OwnershipSummaryResponse>("/institutional/ownership/summary"),
          apiRequest<{ items: CotPulseItem[] }>("/institutional/cot/pulse"),
        ]);
        setSec(secRes);
        setSummary(sumRes);
        setCotPulse(pulseRes?.items ?? []);
      } catch (err) {
        if (!silent) notify.error("Ошибка загрузки SEC EDGAR", err instanceof Error ? err.message : String(err));
      } finally {
        if (!silent) setSecLoading(false);
      }
    },
    [],
  );

  useEffect(() => {
    if (tab === "cot") void loadCot(false);
  }, [tab, loadCot]);

  useEffect(() => {
    if (tab === "sec") void loadSec(activeQuery, buyOnly, min100k, false);
  }, [tab, activeQuery, buyOnly, min100k, loadSec]);

  useQuantStream((evt) => {
    if (evt.type === "quant_signal" && evt.data?.domain === "ownership") {
      if (tab === "cot") void loadCot(true);
      else if (tab === "sec") void loadSec(activeQuery, buyOnly, min100k, true);
    }
  });

  const handleSearchChange = (val: string) => {
    setSecInput(val);
    if (debounceRef.current !== null) window.clearTimeout(debounceRef.current);
    debounceRef.current = window.setTimeout(() => {
      setParams({ q: val.trim() ? val.trim().toUpperCase() : undefined });
    }, 250);
  };

  // DataTable Column definitions
  const cotCatCols = useMemo<DataTableColumn<CotCategoryRow>[]>(
    () => [
      {
        id: "name",
        header: "Категория участников",
        accessor: (c) => c.name,
        sortable: true,
        render: (c) => <span className="font-semibold text-[var(--text-primary)]">{c.name}</span>,
      },
      {
        id: "long",
        header: "Long",
        align: "right",
        mono: true,
        accessor: (c) => c.long,
        sortable: true,
        render: (c) => <span className="text-[var(--color-profit)]">{c.long.toLocaleString("en-US")}</span>,
      },
      {
        id: "short",
        header: "Short",
        align: "right",
        mono: true,
        accessor: (c) => c.short,
        sortable: true,
        render: (c) => <span className="text-[var(--color-loss)]">{c.short.toLocaleString("en-US")}</span>,
      },
      {
        id: "spreading",
        header: "Spreading",
        align: "right",
        mono: true,
        accessor: (c) => c.spreading,
        sortable: true,
        render: (c) => (
          <span className="text-[var(--text-secondary)]">{c.spreading > 0 ? c.spreading.toLocaleString("en-US") : "—"}</span>
        ),
      },
      {
        id: "net",
        header: "Net",
        align: "right",
        mono: true,
        accessor: (c) => c.net,
        sortable: true,
        render: (c) => (
          <span className="font-semibold" style={{ color: c.net >= 0 ? "var(--color-profit)" : "var(--color-loss)" }}>
            {c.net >= 0 ? "+" : ""}
            {c.net.toLocaleString("en-US")}
          </span>
        ),
      },
      {
        id: "pct_oi",
        header: "% of OI",
        align: "right",
        mono: true,
        accessor: (c) => c.pct_oi,
        sortable: true,
        render: (c) => (
          <span className="text-[var(--text-secondary)]">
            {c.pct_oi >= 0 ? "+" : ""}
            {c.pct_oi.toFixed(1)}%
          </span>
        ),
      },
      {
        id: "delta_1w",
        header: "Δ за неделю",
        align: "right",
        mono: true,
        accessor: (c) => c.delta_1w,
        sortable: true,
        render: (c) => (
          <span className="font-semibold" style={{ color: c.delta_1w >= 0 ? "var(--color-profit)" : "var(--color-loss)" }}>
            {c.delta_1w >= 0 ? "+" : ""}
            {c.delta_1w.toLocaleString("en-US")}
          </span>
        ),
      },
      {
        id: "cot_index_52w",
        header: "52W COT Index",
        align: "right",
        mono: true,
        accessor: (c) => c.cot_index_52w ?? -1,
        sortable: true,
        render: (c) => (
          <span className="font-semibold text-[var(--color-warning)]">
            {c.cot_index_52w !== null ? `${c.cot_index_52w.toFixed(1)}%` : "—"}
          </span>
        ),
      },
    ],
    [],
  );

  const cotPulseCols = useMemo<DataTableColumn<CotPulseItem>[]>(
    () => [
      {
        id: "contract",
        header: "Контракт / Тикер",
        accessor: (p) => `${p.contract} ${p.linked_symbol}`,
        sortable: true,
        render: (p) => (
          <div className="flex items-center gap-2">
            <AssetIcon symbol={p.linked_symbol} size={20} />
            <span className="font-semibold text-[var(--text-primary)]">{p.contract}</span>
            <span className="font-mono text-[10px] text-[var(--color-primary)]">({p.linked_symbol})</span>
          </div>
        ),
      },
      {
        id: "mm_net",
        header: "Managed Money Net",
        align: "right",
        mono: true,
        accessor: (p) => p.mm_net,
        sortable: true,
        render: (p) => (
          <span className="font-semibold" style={{ color: p.mm_net >= 0 ? "var(--color-profit)" : "var(--color-loss)" }}>
            {p.mm_net >= 0 ? "+" : ""}
            {p.mm_net.toLocaleString("en-US")}
          </span>
        ),
      },
      {
        id: "delta",
        header: "Δ за неделю",
        align: "right",
        mono: true,
        accessor: (p) => p.mm_net_delta_1w,
        sortable: true,
        render: (p) => (
          <span className="font-semibold" style={{ color: p.mm_net_delta_1w >= 0 ? "var(--color-profit)" : "var(--color-loss)" }}>
            {p.mm_net_delta_1w >= 0 ? "+" : ""}
            {p.mm_net_delta_1w.toLocaleString("en-US")}
          </span>
        ),
      },
      {
        id: "oi",
        header: "Open Interest",
        align: "right",
        mono: true,
        accessor: (p) => p.open_interest,
        sortable: true,
        render: (p) => <span className="text-[var(--text-secondary)]">{p.open_interest.toLocaleString("en-US")}</span>,
      },
      {
        id: "index",
        header: "52W COT Index",
        align: "right",
        mono: true,
        accessor: (p) => p.cot_index_52w,
        sortable: true,
        render: (p) => <span className="font-semibold text-[var(--color-warning)]">{p.cot_index_52w.toFixed(1)}%</span>,
      },
      {
        id: "bias",
        header: "Режим",
        align: "right",
        accessor: (p) => p.bias,
        sortable: true,
        render: (p) => {
          const isBull = p.bias.includes("LONG") || p.bias === "BULLISH";
          return (
            <span
              className="rounded-[2px] px-1.5 py-0.5 text-[9.5px] font-bold"
              style={{
                backgroundColor: isBull
                  ? "color-mix(in srgb, var(--color-profit) 16%, transparent)"
                  : "color-mix(in srgb, var(--color-loss) 16%, transparent)",
                color: isBull ? "var(--color-profit)" : "var(--color-loss)",
              }}
            >
              {p.bias}
            </span>
          );
        },
      },
    ],
    [],
  );

  const qoqCols = useMemo<DataTableColumn<TopQoqRow>[]>(
    () => [
      {
        id: "fund",
        header: "Фонд",
        accessor: (r) => r.fund,
        sortable: true,
        render: (r) => <span className="block max-w-[140px] truncate font-medium text-[var(--text-primary)]">{r.fund}</span>,
      },
      {
        id: "ticker",
        header: "Тикер",
        mono: true,
        accessor: (r) => r.ticker,
        sortable: true,
        render: (r) => (
          <div className="flex items-center gap-1.5">
            <AssetIcon symbol={r.ticker} size={18} />
            <span className="font-semibold text-[var(--color-primary)]">{r.ticker}</span>
          </div>
        ),
      },
      {
        id: "qoq_pct",
        header: "QoQ Δ",
        align: "right",
        mono: true,
        accessor: (r) => r.qoq_pct,
        sortable: true,
        render: (r) => (
          <span className="font-semibold" style={{ color: r.qoq_pct >= 0 ? "var(--color-profit)" : "var(--color-loss)" }}>
            {r.qoq_pct >= 0 ? "+" : ""}
            {r.qoq_pct.toFixed(1)}%
          </span>
        ),
      },
      {
        id: "value_usd",
        header: "Сумма ($)",
        align: "right",
        mono: true,
        accessor: (r) => r.value_usd,
        sortable: true,
        render: (r) => <span className="text-[var(--text-secondary)]">{fmtUsdCompact(r.value_usd)}</span>,
      },
    ],
    [],
  );

  const treasuryCols = useMemo<DataTableColumn<CryptoTreasuryRow>[]>(
    () => [
      {
        id: "entity",
        header: "Держатель",
        accessor: (t) => `${t.entity} ${t.ticker}`,
        sortable: true,
        render: (t) => <span className="block max-w-[150px] truncate font-medium text-[var(--text-primary)]">{t.entity}</span>,
      },
      {
        id: "asset",
        header: "Актив",
        mono: true,
        accessor: (t) => t.asset,
        sortable: true,
        render: (t) => (
          <div className="flex items-center gap-1.5">
            <AssetIcon symbol={t.asset} size={18} />
            <span className="font-semibold text-[var(--color-warning)]">{t.asset}</span>
          </div>
        ),
      },
      {
        id: "value_usd",
        header: "Оценка ($)",
        align: "right",
        mono: true,
        accessor: (t) => t.value_usd,
        sortable: true,
        render: (t) => <span className="text-[var(--text-primary)]">{fmtUsdCompact(t.value_usd)}</span>,
      },
      {
        id: "pct_supply",
        header: "% эмиссии",
        align: "right",
        mono: true,
        accessor: (t) => t.pct_supply,
        sortable: true,
        render: (t) => <span className="text-[var(--text-secondary)]">{t.pct_supply.toFixed(2)}%</span>,
      },
    ],
    [],
  );

  const form4Cols = useMemo<DataTableColumn<Form4Row>[]>(
    () => [
      {
        id: "date",
        header: "Дата",
        mono: true,
        accessor: (f) => f.date,
        sortable: true,
        render: (f) => <span className="text-[var(--text-secondary)]">{f.date}</span>,
      },
      {
        id: "ticker",
        header: "Тикер",
        mono: true,
        accessor: (f) => f.ticker,
        sortable: true,
        render: (f) => (
          <div className="flex items-center gap-1.5">
            <AssetIcon symbol={f.ticker} size={18} />
            <span className="font-semibold text-[var(--color-primary)]">{f.ticker}</span>
          </div>
        ),
      },
      {
        id: "insider",
        header: "Инсайдер / Описание",
        accessor: (f) => `${f.insider} ${f.description}`,
        sortable: true,
        render: (f) => (
          <div>
            <div className="font-medium text-[var(--text-primary)]">{f.insider}</div>
            <div className="text-[10px] text-[var(--text-secondary)]">{f.description}</div>
          </div>
        ),
      },
      {
        id: "value_usd",
        header: "Сумма ($)",
        align: "right",
        mono: true,
        accessor: (f) => f.value_usd ?? 0,
        sortable: true,
        render: (f) => (
          <span
            className="font-semibold"
            style={{
              color:
                f.tx_type === "BUY" ? "var(--color-profit)" : f.tx_type === "SELL" ? "var(--color-loss)" : "var(--text-secondary)",
            }}
          >
            {fmtUsdCompact(f.value_usd)}
          </span>
        ),
      },
      {
        id: "sec",
        header: "SEC",
        align: "right",
        render: (f) => (
          <a
            href={f.sec_url}
            target="_blank"
            rel="noopener noreferrer"
            onClick={(e) => e.stopPropagation()}
            className="inline-flex items-center gap-1 font-semibold text-[var(--color-primary)] hover:underline"
          >
            SEC <ExternalLink className="size-3" />
          </a>
        ),
      },
    ],
    [],
  );

  const holders13FCols = useMemo<DataTableColumn<Holder13FRow>[]>(
    () => [
      {
        id: "holder",
        header: "Фонд",
        accessor: (h) => h.holder,
        sortable: true,
        render: (h) => <span className="font-medium text-[var(--text-primary)]">{h.holder}</span>,
      },
      {
        id: "weight_pct",
        header: "Доля %",
        align: "right",
        mono: true,
        accessor: (h) => h.weight_pct ?? -1,
        sortable: true,
        render: (h) => (
          <span className="text-[var(--text-secondary)]">
            {h.weight_pct !== null ? `${h.weight_pct.toFixed(2)}%` : "—"}
          </span>
        ),
      },
      {
        id: "qoq_change_pct",
        header: "QoQ Δ",
        align: "right",
        mono: true,
        accessor: (h) => h.qoq_change_pct ?? 0,
        sortable: true,
        render: (h) => (
          <span
            className="font-semibold"
            style={{
              color:
                h.qoq_change_pct === null
                  ? "var(--text-secondary)"
                  : h.qoq_change_pct >= 0
                    ? "var(--color-profit)"
                    : "var(--color-loss)",
            }}
          >
            {h.qoq_change_pct !== null ? `${h.qoq_change_pct >= 0 ? "+" : ""}${h.qoq_change_pct.toFixed(1)}%` : "—"}
          </span>
        ),
      },
      {
        id: "sec",
        header: "13F",
        align: "right",
        render: (h) => (
          <a
            href={h.sec_url}
            target="_blank"
            rel="noopener noreferrer"
            onClick={(e) => e.stopPropagation()}
            className="inline-flex items-center gap-1 font-semibold text-[var(--color-primary)] hover:underline"
          >
            13F <ExternalLink className="size-3" />
          </a>
        ),
      },
    ],
    [],
  );

  return (
    <TerminalPageShell
      title="Владение и фонды"
      badge={tab === "cot" && cot ? `CFTC #${cot.cftc_code} · ${reportType.toUpperCase()}` : "SEC 13F · CFTC · OFAC · LDA"}
      actions={
        <div className="inline-flex rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-0.5 font-mono text-[10.5px] tabular-nums">
          {PERIOD_OPTIONS.map((p) => (
            <button
              key={p}
              type="button"
              onClick={() => setParams({ period: p })}
              className={`rounded-[3px] px-2 py-1 font-semibold transition-colors ${
                period === p
                  ? "bg-[var(--color-primary)] text-white"
                  : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              }`}
            >
              {p}
            </button>
          ))}
        </div>
      }
    >
      {/* Unified Single-Row 6-Tab Bar */}
      <div className="mb-3 flex flex-wrap items-center gap-1 border-b border-[var(--border-subtle)] pb-2">
        {OWNERSHIP_TABS.map((t) => (
          <button
            key={t.id}
            type="button"
            onClick={() => setParams({ tab: t.id })}
            className={`h-[var(--control-sm)] rounded-[4px] border px-3 text-[11px] font-semibold transition-colors ${
              tab === t.id
                ? "border-[var(--color-primary)] bg-[var(--color-primary)] text-white"
                : "border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
            }`}
          >
            {t.label}
          </button>
        ))}
      </div>

      {tab === "cot" ? (
        <div className="space-y-3">
          {/* Controls Strip: Contracts + Disaggregated/TFF */}
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2">
            <div className="flex flex-wrap items-center gap-1">
              {COT_CONTRACTS.map((c) => (
                <button
                  key={c.id}
                  type="button"
                  onClick={() => setContract(c.id)}
                  className={`h-[var(--control-sm)] rounded-[4px] px-2.5 text-[11px] font-semibold transition-colors ${
                    contract === c.id
                      ? "bg-[var(--color-primary)] text-white"
                      : "text-[var(--text-secondary)] hover:bg-[var(--bg-toolbar)]"
                  }`}
                >
                  {c.label}
                </button>
              ))}
            </div>

            <div className="inline-flex rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-0.5 text-[10.5px]">
              {[
                { id: "disaggregated", label: "Disaggregated" },
                { id: "tff", label: "TFF" },
              ].map((rt) => (
                <button
                  key={rt.id}
                  type="button"
                  onClick={() => setReportType(rt.id as "disaggregated" | "tff")}
                  className={`rounded-[3px] px-2.5 py-0.5 font-semibold transition-colors ${
                    reportType === rt.id
                      ? "bg-[var(--color-primary)] text-white"
                      : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  {rt.label}
                </button>
              ))}
            </div>
          </div>

          {cotLoading ? (
            <div className="space-y-3">
              <ChartSkeleton height={270} />
              <TableSkeleton rows={5} columns={6} />
            </div>
          ) : cot ? (
            <>
              <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
                <div className="mb-2 flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] pb-1.5 text-[11px]">
                  <span className="font-semibold uppercase tracking-[0.06em] text-[var(--text-primary)]">
                    {cot.cftc_name} (#{cot.cftc_code} · {cot.report_type.toUpperCase()})
                    {(() => {
                      const meta = COT_CONTRACTS.find((c) => c.id === contract);
                      return meta ? ` · Базовый фьючерс: ${meta.futuresMarket}` : "";
                    })()}{" "}
                    · Managed Money Net vs OI (контракты)
                  </span>
                  <div className="flex items-center gap-3 font-mono tabular-nums">
                    <span className="text-[var(--text-secondary)]">
                      52W COT Index:{" "}
                      <b
                        style={{
                          color:
                            cot.cot_index_52w >= 80
                              ? "var(--color-profit)"
                              : cot.cot_index_52w <= 20
                                ? "var(--color-loss)"
                                : "var(--color-warning)",
                        }}
                      >
                        {cot.cot_index_52w.toFixed(1)}%
                      </b>
                    </span>
                    <span className="text-[var(--text-secondary)]">Отчёт: {cot.latest.date}</span>
                  </div>
                </div>
                <CotNetPositionChart series={cot.series} />
              </div>

              <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
                <div className="border-b border-[var(--border-subtle)] px-3 py-2 text-[11px] font-semibold uppercase tracking-[0.06em] text-[var(--text-primary)]">
                  Разбивка позиций CFTC ({cot.report_type.toUpperCase()} · 5 категорий · 52W Percentile)
                </div>
                <DataTable
                  tableId="ownership-cot-categories"
                  columns={cotCatCols}
                  data={cot.categories}
                  getRowId={(c) => c.name}
                />
              </div>

              {cotPulse.length > 0 ? (
                <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
                  <div className="border-b border-[var(--border-subtle)] px-3 py-2 text-[11px] font-semibold uppercase tracking-[0.06em] text-[var(--text-primary)]">
                    52W COT Percentile Pulse по всем контрактам (клик → график)
                  </div>
                  <DataTable
                    tableId="ownership-cot-pulse"
                    columns={cotPulseCols}
                    data={cotPulse}
                    getRowId={(p) => p.contract}
                    searchable
                    searchPlaceholder="Поиск контракта..."
                    onRowClick={(p) => setContract(p.contract)}
                  />
                </div>
              ) : null}
            </>
          ) : null}
        </div>
      ) : tab === "sec" ? (
        /* TAB: 7-Layer Capital Graph + Market Summary + SEC 13F & Form 4 */
        <div className="min-w-0 space-y-3">
          {/* Search Bar */}
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (debounceRef.current !== null) window.clearTimeout(debounceRef.current);
              setParams({ q: secInput.trim() ? secInput.trim().toUpperCase() : undefined });
            }}
            className="flex flex-wrap items-center gap-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5 text-xs"
          >
            <div className="relative min-w-[200px] flex-1">
              <Search className="pointer-events-none absolute top-2 left-2.5 size-3.5 text-[var(--text-secondary)]" />
              <input
                type="text"
                value={secInput}
                onChange={(e) => handleSearchChange(e.target.value)}
                placeholder="Поиск тикера, фонда, холдинга или крипто-казны (AAPL, MSFT, BlackRock, MSTR, LMT)..."
                className="h-8 w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] pr-7 pl-8 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-secondary)] focus:border-[var(--color-primary)] focus:outline-none"
              />
              {secInput ? (
                <button
                  type="button"
                  onClick={() => {
                    setSecInput("");
                    setParams({ q: undefined });
                  }}
                  aria-label="Очистить поиск"
                  className="absolute top-2 right-2 text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                >
                  <X className="size-3.5" />
                </button>
              ) : null}
            </div>

            <label className="flex h-8 shrink-0 cursor-pointer items-center gap-1.5 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-2.5 text-[11px] text-[var(--text-secondary)]">
              <input type="checkbox" checked={buyOnly} onChange={(e) => setBuyOnly(e.target.checked)} />
              <span>Только покупки</span>
            </label>
            <label className="flex h-8 shrink-0 cursor-pointer items-center gap-1.5 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-2.5 text-[11px] text-[var(--text-secondary)]">
              <input type="checkbox" checked={min100k} onChange={(e) => setMin100k(e.target.checked)} />
              <span>Сумма &gt; $100k</span>
            </label>
            <button
              type="submit"
              className="h-8 shrink-0 whitespace-nowrap rounded-[4px] bg-[var(--color-primary)] px-3 text-xs font-semibold text-white hover:opacity-90"
            >
              Найти в SEC EDGAR
            </button>
          </form>

          {/* 7-Layer Interactive Capital Connections Graph (with Fullscreen) */}
          <Ownership13FGraph
            activeQuery={activeQuery}
            onSelectEntity={(ent) => {
              setSecInput(ent);
              setParams({ q: ent });
            }}
            onClearQuery={() => {
              setSecInput("");
              setParams({ q: undefined });
            }}
          />

          {/* Market-Wide Institutional Summary Panel */}
          {secLoading && !summary ? (
            <KpiGridSkeleton count={4} />
          ) : summary ? (
            <div className="grid grid-cols-1 gap-3 lg:grid-cols-12">
              <div className="space-y-3 lg:col-span-4">
                <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
                  <div className="mb-1.5 text-[10px] font-semibold uppercase tracking-[0.06em] text-[var(--text-secondary)]">
                    Инсайдерский индекс (Buy / Sell Ratio · 30д)
                  </div>
                  <div className="flex items-baseline justify-between font-mono tabular-nums">
                    <span className="text-xl font-bold text-[var(--color-primary)]">
                      {summary.insider_buy_sell_ratio.ratio.toFixed(2)}×
                    </span>
                    <span className="font-sans text-[11px] font-medium text-[var(--text-secondary)]">
                      {summary.insider_buy_sell_ratio.signal}
                    </span>
                  </div>
                  <div className="mt-2 grid grid-cols-2 gap-2 border-t border-[var(--border-subtle)] pt-2 font-mono text-[11px] tabular-nums">
                    <div>
                      <span className="font-sans text-[10px] text-[var(--text-secondary)]">Покупки: </span>
                      <span className="font-semibold text-[var(--color-profit)]">
                        {fmtUsdCompact(summary.insider_buy_sell_ratio.buys_30d_usd)}
                      </span>
                    </div>
                    <div className="text-right">
                      <span className="font-sans text-[10px] text-[var(--text-secondary)]">Продажи: </span>
                      <span className="font-semibold text-[var(--color-loss)]">
                        {fmtUsdCompact(summary.insider_buy_sell_ratio.sells_30d_usd)}
                      </span>
                    </div>
                  </div>
                </div>

                <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
                  <div className="mb-2 text-[10px] font-semibold uppercase tracking-[0.06em] text-[var(--text-secondary)]">
                    Разбивка институционалов по секторам (13F)
                  </div>
                  <div className="space-y-1.5">
                    {summary.sector_breakdown.map((s) => (
                      <div key={s.sector} className="flex items-center justify-between text-[11px]">
                        <span className="text-[var(--text-primary)]">{s.sector}</span>
                        <div className="flex items-center gap-2 font-mono tabular-nums">
                          <span className="font-semibold text-[var(--text-primary)]">{s.weight_pct.toFixed(1)}%</span>
                          <span
                            className="w-12 text-right text-[10px]"
                            style={{ color: s.qoq_delta_pct >= 0 ? "var(--color-profit)" : "var(--color-loss)" }}
                          >
                            {s.qoq_delta_pct >= 0 ? "+" : ""}
                            {s.qoq_delta_pct.toFixed(1)}%
                          </span>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              </div>

              <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] lg:col-span-4">
                <div className="border-b border-[var(--border-subtle)] px-3 py-2 text-[11px] font-semibold uppercase tracking-[0.06em] text-[var(--text-primary)]">
                  Топ покупок и продаж фондов за квартал (QoQ)
                </div>
                <DataTable
                  tableId="ownership-qoq"
                  columns={qoqCols}
                  data={[...summary.top_qoq_buys, ...summary.top_qoq_sells]}
                  getRowId={(r, idx) => `${r.fund}-${r.ticker}-${idx}`}
                  onRowClick={(r) => {
                    setSecInput(r.ticker);
                    setParams({ q: r.ticker });
                  }}
                />
              </div>

              <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] lg:col-span-4">
                <div className="flex items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-3 py-2">
                  <span className="text-[11px] font-semibold uppercase tracking-[0.06em] text-[var(--text-primary)]">
                    Крипто-казны компаний, ETF и государств
                  </span>
                  <button
                    type="button"
                    onClick={() =>
                      void navigate({
                        to: "/diversification" as never,
                        search: { tab: "overlap", funds: "SPY,QQQ,BTC" } as never,
                      })
                    }
                    className="shrink-0 rounded-[3px] border border-[var(--color-primary)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--color-primary)] hover:bg-[var(--color-primary)] hover:text-white"
                  >
                    ETF Overlap →
                  </button>
                </div>
                <DataTable
                  tableId="ownership-crypto-treasuries"
                  columns={treasuryCols}
                  data={summary.crypto_treasuries}
                  getRowId={(t) => `${t.entity}-${t.asset}`}
                  onRowClick={(t) =>
                    void navigate({ to: "/markets/$symbol", params: { symbol: t.ticker || t.asset } })
                  }
                />
              </div>
            </div>
          ) : null}

          {/* SEC Form 4 & 13F-HR Tables */}
          {secLoading ? (
            <div className="grid grid-cols-1 gap-3 lg:grid-cols-12">
              <div className="lg:col-span-7">
                <TableSkeleton rows={6} columns={4} />
              </div>
              <div className="lg:col-span-5">
                <TableSkeleton rows={6} columns={4} />
              </div>
            </div>
          ) : sec ? (
            <div className="space-y-3">
              <div className={`grid grid-cols-1 gap-3 ${selectedForm4 ? "lg:grid-cols-12 items-start" : "lg:grid-cols-12"}`}>
                <div
                  className={`rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] ${
                    selectedForm4 ? "lg:col-span-8" : "lg:col-span-7"
                  }`}
                >
                  <div className="flex items-center justify-between border-b border-[var(--border-subtle)] px-3 py-2 text-[11px] font-semibold uppercase tracking-[0.06em] text-[var(--text-primary)]">
                    <span>SEC Form 4 — Инсайдерские сделки ({sec.entity_name})</span>
                    <span className="font-mono text-[10px] text-[var(--text-secondary)]">CIK {sec.cik}</span>
                  </div>
                  <DataTable
                    tableId="ownership-sec-form4"
                    columns={form4Cols}
                    data={sec.form4}
                    getRowId={(f) => f.accession + f.date + f.ticker}
                    searchable
                    searchPlaceholder="Фильтр инсайдера или тикера..."
                    onRowClick={(f) => setSelectedForm4(f)}
                    rowClassName={(f) =>
                      selectedForm4 &&
                      selectedForm4.accession === f.accession &&
                      selectedForm4.date === f.date &&
                      selectedForm4.ticker === f.ticker
                        ? "bg-[var(--bg-toolbar)]"
                        : ""
                    }
                  />
                </div>

                {selectedForm4 ? (
                  <SplitViewInspector
                    open={Boolean(selectedForm4)}
                    onClose={() => setSelectedForm4(null)}
                    title={selectedForm4.insider || "Инсайдерская сделка"}
                    subtitle={selectedForm4.role || `SEC Form 4 · ${sec.entity_name}`}
                    badge={selectedForm4.tx_type}
                    assetSymbol={selectedForm4.ticker}
                    assetButtonLabel="Открыть актив"
                    className="sticky top-0 max-h-[calc(100vh-120px)] w-full lg:col-span-4 lg:w-full"
                    footer={
                      selectedForm4.sec_url ? (
                        <a
                          href={selectedForm4.sec_url}
                          target="_blank"
                          rel="noreferrer"
                          className="inline-flex items-center gap-1 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 text-[11px] font-medium text-[var(--text-primary)] hover:border-[var(--color-primary)] hover:text-[var(--color-primary)]"
                        >
                          <span>SEC EDGAR</span>
                          <ExternalLink className="size-3" />
                        </a>
                      ) : null
                    }
                  >
                    {(() => {
                      const isBuy =
                        selectedForm4.tx_type.toUpperCase().includes("BUY") ||
                        selectedForm4.tx_type.toUpperCase().includes("PURCHASE") ||
                        selectedForm4.tx_type.toUpperCase() === "P";
                      const isSell =
                        selectedForm4.tx_type.toUpperCase().includes("SELL") ||
                        selectedForm4.tx_type.toUpperCase().includes("SALE") ||
                        selectedForm4.tx_type.toUpperCase() === "S";
                      const estShares =
                        selectedForm4.value_usd != null &&
                        selectedForm4.price != null &&
                        selectedForm4.price > 0
                          ? Math.round(selectedForm4.value_usd / selectedForm4.price)
                          : null;
                      return (
                        <div className="space-y-3 text-[11.5px]">
                          <div className="grid grid-cols-2 gap-2">
                            <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2">
                              <div className="text-[10px] uppercase text-[var(--text-secondary)]">Тип сделки</div>
                              <div
                                className="mt-0.5 font-mono text-[12px] font-bold"
                                style={{
                                  color: isBuy
                                    ? "var(--color-profit)"
                                    : isSell
                                      ? "var(--color-loss)"
                                      : "var(--text-primary)",
                                }}
                              >
                                {selectedForm4.tx_type || "—"}
                              </div>
                            </div>
                            <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2">
                              <div className="text-[10px] uppercase text-[var(--text-secondary)]">Сумма ($ USD)</div>
                              <div className="mt-0.5 font-mono text-[12px] font-bold text-[var(--text-primary)] tabular-nums">
                                {selectedForm4.value_usd != null
                                  ? `$${selectedForm4.value_usd.toLocaleString("en-US", { maximumFractionDigits: 0 })}`
                                  : "—"}
                              </div>
                            </div>
                            <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2">
                              <div className="text-[10px] uppercase text-[var(--text-secondary)]">Цена</div>
                              <div className="mt-0.5 font-mono text-[12px] font-semibold text-[var(--text-primary)] tabular-nums">
                                {selectedForm4.price != null ? `$${selectedForm4.price.toFixed(2)}` : "—"}
                              </div>
                            </div>
                            <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2">
                              <div className="text-[10px] uppercase text-[var(--text-secondary)]">Кол-во акций (оц.)</div>
                              <div className="mt-0.5 font-mono text-[12px] font-semibold text-[var(--text-primary)] tabular-nums">
                                {estShares != null ? estShares.toLocaleString("en-US") : "—"}
                              </div>
                            </div>
                          </div>

                          <div className="space-y-1.5 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2.5 text-[11px]">
                            <div className="flex justify-between gap-2">
                              <span className="text-[var(--text-secondary)]">Инсайдер</span>
                              <span className="text-right font-medium text-[var(--text-primary)]">{selectedForm4.insider}</span>
                            </div>
                            <div className="flex justify-between gap-2">
                              <span className="text-[var(--text-secondary)]">Должность</span>
                              <span className="text-right text-[var(--text-secondary)]">{selectedForm4.role || "—"}</span>
                            </div>
                            <div className="flex justify-between gap-2">
                              <span className="text-[var(--text-secondary)]">Тикер / Эмитент</span>
                              <span className="text-right font-mono font-semibold text-[var(--color-primary)]">
                                {selectedForm4.ticker} · {sec.entity_name}
                              </span>
                            </div>
                            <div className="flex justify-between gap-2">
                              <span className="text-[var(--text-secondary)]">Дата подачи</span>
                              <span className="font-mono text-[var(--text-primary)] tabular-nums">{selectedForm4.date}</span>
                            </div>
                            {selectedForm4.accession ? (
                              <div className="flex justify-between gap-2">
                                <span className="text-[var(--text-secondary)]">Accession №</span>
                                <span className="font-mono text-[10.5px] text-[var(--text-secondary)] tabular-nums">
                                  {selectedForm4.accession}
                                </span>
                              </div>
                            ) : null}
                          </div>

                          {selectedForm4.description ? (
                            <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2.5">
                              <div className="mb-1 text-[10px] font-semibold uppercase text-[var(--text-secondary)]">
                                Детали отчёта Form 4
                              </div>
                              <p className="leading-relaxed text-[var(--text-secondary)]">{selectedForm4.description}</p>
                            </div>
                          ) : null}
                        </div>
                      );
                    })()}
                  </SplitViewInspector>
                ) : (
                  <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] lg:col-span-5">
                    <div className="border-b border-[var(--border-subtle)] px-3 py-2 text-[11px] font-semibold uppercase tracking-[0.06em] text-[var(--text-primary)]">
                      SEC 13F-HR — Крупнейшие фонды и держатели
                    </div>
                    <DataTable
                      tableId="ownership-sec-13f"
                      columns={holders13FCols}
                      data={sec.holders_13f}
                      getRowId={(h) => h.holder + h.date}
                      searchable
                      searchPlaceholder="Фильтр фонда..."
                      onRowClick={(h) => {
                        setSecInput(h.holder);
                        setParams({ q: h.holder });
                      }}
                    />
                  </div>
                )}
              </div>

              {selectedForm4 ? (
                <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
                  <div className="border-b border-[var(--border-subtle)] px-3 py-2 text-[11px] font-semibold uppercase tracking-[0.06em] text-[var(--text-primary)]">
                    SEC 13F-HR — Крупнейшие фонды и держатели
                  </div>
                  <DataTable
                    tableId="ownership-sec-13f"
                    columns={holders13FCols}
                    data={sec.holders_13f}
                    getRowId={(h) => h.holder + h.date}
                    searchable
                    searchPlaceholder="Фильтр фонда..."
                    onRowClick={(h) => {
                      setSecInput(h.holder);
                      setParams({ q: h.holder });
                    }}
                  />
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : tab === "sec_events" ? (
        <SecIssuerEventsPanel symbol={(params.q || "AAPL").toUpperCase()} />
      ) : (
        <OwnershipChunk8Panels
          initialQuery={params.q ?? ""}
          controlledTab={tab as OwnershipChunk8Tab}
        />
      )}
    </TerminalPageShell>
  );
}
