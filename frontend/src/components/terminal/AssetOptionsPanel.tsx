import * as React from "react";

import { useNavigate } from "@tanstack/react-router";
import { ArrowLeft, ArrowUpRight, ChevronLeft, ChevronRight } from "lucide-react";

import { DropSelect, SplitViewInspector } from "@/components/core";
import { apiRequest } from "@/framework/api-client";
import { useLiveEvents } from "@/framework/use-live-socket";

export interface AssetOptionContract {
  contract_symbol: string;
  underlying?: string;
  expiration_date?: string;
  dte?: number;
  strike: number;
  option_type?: "call" | "put";
  multiplier?: number;
  bid: number;
  ask: number;
  mark: number;
  iv: number;
  delta: number;
  gamma?: number;
  theta?: number;
  vega?: number;
  rho?: number;
  volume?: number;
  open_interest: number;
  source?: string;
  data_status?: string;
  field_freshness?: Record<string, string>;
}

export interface AssetOptionRow {
  strike: number;
  call: AssetOptionContract | null;
  put: AssetOptionContract | null;
}

export interface AssetOptionInspectionPayload {
  symbol: string;
  row: AssetOptionRow;
  side: "call" | "put";
  spot: number;
  selected_expiry: string;
  provider: string;
  data_status: string;
  field_freshness: Record<string, string>;
  max_pain_strike: number | null;
  pcr_oi: number;
  dvol: number | null;
}

interface CompactChainResp {
  symbol: string;
  asset_class?: string;
  spot: number;
  provider: string;
  data_status: string;
  expirations?: string[];
  selected_expiry: string;
  strike_range?: string;
  field_freshness: Record<string, string>;
  analytics: {
    max_pain_strike: number | null;
    pcr_oi: number;
    net_gex_total?: number;
  };
  rows: AssetOptionRow[];
  updated_at?: string;
}

interface VolIndexItem {
  symbol: string;
  value: number | null;
}

type RangeMode = "atm10" | "all";
type PageSizeOption = 10 | 25 | 50 | "all";

function safeNum(v: unknown): number | null {
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : null;
}

function fmtUsdPrice(v: number | null | undefined): string {
  const n = safeNum(v);
  if (n === null) return "—";
  if (Math.abs(n) >= 1000) return `$${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  if (Math.abs(n) >= 1) return `$${n.toFixed(2)}`;
  if (Math.abs(n) >= 0.01) return `$${n.toFixed(4)}`;
  return `$${n.toFixed(5)}`;
}

function fmtStrike(v: number | null | undefined): string {
  const n = safeNum(v);
  if (n === null) return "—";
  if (n >= 1000 && Number.isInteger(n)) return `$${n.toLocaleString("en-US")}`;
  if (n >= 100) return `$${n.toLocaleString("en-US", { maximumFractionDigits: 2 })}`;
  return `$${n.toFixed(2)}`;
}

function fmtInt(v: number | null | undefined): string {
  const n = safeNum(v);
  if (n === null) return "—";
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 10_000) return `${(n / 1_000).toFixed(1)}K`;
  return Math.round(n).toLocaleString("en-US");
}

function fmtFixed(v: number | null | undefined, digits: number, suffix = ""): string {
  const n = safeNum(v);
  if (n === null) return "—";
  return `${n.toFixed(digits)}${suffix}`;
}

function computeDteDays(expiryDate: string | undefined, fallbackDte?: number): number | null {
  const f = safeNum(fallbackDte);
  if (f !== null && f >= 0) return Math.round(f);
  if (!expiryDate) return null;
  const parsed = Date.parse(`${expiryDate}T08:00:00Z`);
  if (!Number.isFinite(parsed)) return null;
  return Math.max(0, Math.ceil((parsed - Date.now()) / 86_400_000));
}

function freshnessLabel(provider: string, freshness?: Record<string, string>, dataStatus?: string): { text: string; isLive: boolean } {
  const raw = String(freshness?.quotes || dataStatus || "indicative").trim().toLowerCase();
  const prov = (provider || "options").trim();
  if (raw === "live") return { text: `${prov} · LIVE`, isLive: true };
  if (raw === "delayed_15m" || raw === "15m") return { text: `${prov} · 15m`, isLive: false };
  return { text: `${prov} · ${raw}`, isLive: false };
}

export interface AssetOptionsPanelProps {
  symbol: string;
  livePrice?: number | null;
  selectedStrike?: number | null;
  selectedSide?: "call" | "put" | null;
  onInspectOption?: (payload: AssetOptionInspectionPayload) => void;
  onCountChange?: (count: number) => void;
}

export function AssetOptionsPanel({
  symbol,
  livePrice,
  selectedStrike = null,
  selectedSide = null,
  onInspectOption,
  onCountChange,
}: AssetOptionsPanelProps) {
  const navigate = useNavigate();
  const [data, setData] = React.useState<CompactChainResp | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [selectedExpiry, setSelectedExpiry] = React.useState<string>("");
  const [rangeMode, setRangeMode] = React.useState<RangeMode>("atm10");
  const [pageSize, setPageSize] = React.useState<PageSizeOption>(25);
  const [page, setPage] = React.useState<number>(1);
  const [dvol, setDvol] = React.useState<number | null>(null);
  const [refreshNonce, setRefreshNonce] = React.useState(0);

  // Reset expiry & pagination when switching asset symbol
  React.useEffect(() => {
    setSelectedExpiry("");
    setPage(1);
    setData(null);
  }, [symbol]);

  // Load DVOL for crypto assets (BTC/ETH) once per symbol
  React.useEffect(() => {
    const clean = symbol.trim().toUpperCase().replace(/USD$/, "");
    if (clean !== "BTC" && clean !== "ETH") {
      setDvol(null);
      return;
    }
    let active = true;
    void apiRequest<{ items?: VolIndexItem[] }>("/options/volatility-indices")
      .then((res) => {
        if (!active || !Array.isArray(res?.items)) return;
        const target = `${clean}_DVOL`;
        const match = res.items.find((it) => String(it.symbol || "").toUpperCase().includes(target) || String(it.symbol || "").toUpperCase() === `DVOL_${clean}`);
        setDvol(safeNum(match?.value));
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [symbol]);

  // Live WSS updates for options / GEX without page reload
  useLiveEvents(["gex_update", "entity.changed"], () => {
    setRefreshNonce((n) => n + 1);
  });

  // Load options chain for selected symbol, expiry & range
  React.useEffect(() => {
    const controller = new AbortController();
    let active = true;
    setLoading(true);
    const qs = new URLSearchParams({ range: rangeMode });
    if (selectedExpiry) qs.set("expiry", selectedExpiry);

    void apiRequest<CompactChainResp>(`/options/chain/${encodeURIComponent(symbol)}?${qs.toString()}`, {
      signal: controller.signal,
    })
      .then((res) => {
        if (!active) return;
        setData(res);
        if (res?.selected_expiry && !selectedExpiry) {
          setSelectedExpiry(res.selected_expiry);
        }
        onCountChange?.(Array.isArray(res?.rows) ? res.rows.length : 0);
      })
      .catch(() => {
        if (!active) return;
        setData(null);
        onCountChange?.(0);
      })
      .finally(() => {
        if (active) setLoading(false);
      });

    return () => {
      active = false;
      controller.abort();
    };
  }, [symbol, selectedExpiry, rangeMode, refreshNonce, onCountChange]);

  const effectiveSpot = React.useMemo(() => {
    const lp = safeNum(livePrice);
    if (lp !== null && lp > 0) return lp;
    return safeNum(data?.spot) ?? 0;
  }, [livePrice, data?.spot]);

  // Closest strike to spot = ATM strike
  const atmStrike = React.useMemo(() => {
    const rows = data?.rows ?? [];
    if (!rows.length || !(effectiveSpot > 0)) return null;
    let best = rows[0]!.strike;
    let bestDiff = Math.abs(best - effectiveSpot);
    for (const r of rows) {
      const diff = Math.abs(r.strike - effectiveSpot);
      if (diff < bestDiff) {
        best = r.strike;
        bestDiff = diff;
      }
    }
    return best;
  }, [data?.rows, effectiveSpot]);

  // Compute ATM IV fallback when DVOL is not applicable
  const atmIv = React.useMemo(() => {
    if (dvol !== null) return dvol;
    if (atmStrike === null || !data?.rows?.length) return null;
    const atmRow = data.rows.find((r) => r.strike === atmStrike);
    const cIv = safeNum(atmRow?.call?.iv);
    const pIv = safeNum(atmRow?.put?.iv);
    if (cIv !== null && pIv !== null && cIv > 0 && pIv > 0) return (cIv + pIv) / 2;
    return cIv && cIv > 0 ? cIv : pIv && pIv > 0 ? pIv : null;
  }, [dvol, atmStrike, data?.rows]);

  // Filter / paginate rows
  const allRows = data?.rows ?? [];
  const totalPages = pageSize === "all" ? 1 : Math.max(1, Math.ceil(allRows.length / pageSize));
  const safePage = Math.min(page, totalPages);
  const visibleRows = React.useMemo(() => {
    if (pageSize === "all") return allRows;
    const start = (safePage - 1) * pageSize;
    return allRows.slice(start, start + pageSize);
  }, [allRows, pageSize, safePage]);

  // Expiry dropdown options
  const expiryOptions = React.useMemo(() => {
    const list = Array.isArray(data?.expirations) && data.expirations.length > 0
      ? data.expirations
      : data?.selected_expiry
        ? [data.selected_expiry]
        : [];
    return list.map((exp) => {
      const dte = computeDteDays(exp);
      return {
        value: exp,
        label: dte !== null ? `${exp} (${dte}d)` : exp,
      };
    });
  }, [data?.expirations, data?.selected_expiry]);

  const openFullModule = React.useCallback(() => {
    const sym = data?.symbol || symbol;
    const exp = selectedExpiry || data?.selected_expiry || "";
    void navigate({
      to: "/options",
      search: (exp ? { symbol: sym, expiration: exp } : { symbol: sym }) as never,
    });
  }, [navigate, data?.symbol, data?.selected_expiry, selectedExpiry, symbol]);

  const handleRowInspect = React.useCallback(
    (row: AssetOptionRow, side: "call" | "put") => {
      if (!data || !onInspectOption) return;
      onInspectOption({
        symbol: data.symbol || symbol,
        row,
        side,
        spot: effectiveSpot,
        selected_expiry: selectedExpiry || data.selected_expiry || "",
        provider: data.provider || "",
        data_status: data.data_status || "",
        field_freshness: data.field_freshness || {},
        max_pain_strike: data.analytics?.max_pain_strike ?? null,
        pcr_oi: safeNum(data.analytics?.pcr_oi) ?? 0,
        dvol: atmIv,
      });
    },
    [data, onInspectOption, symbol, effectiveSpot, selectedExpiry, atmIv],
  );

  if (loading && !data) {
    return (
      <div className="flex h-full min-h-0 flex-col bg-[var(--bg-panel)]">
        <div className="min-h-0 flex-1 overflow-hidden">
          <table className="w-full border-collapse font-mono text-[11px] tabular-nums">
            <thead className="bg-[var(--bg-elevated)] text-[9.5px] uppercase tracking-wider text-[var(--text-muted)]">
              <tr className="border-b border-[var(--border-subtle)]">
                <th colSpan={4} className="border-r border-[var(--border-subtle)] px-2 py-1 text-center font-sans text-[10px] font-semibold text-[var(--bull)]">
                  CALLS (Колл)
                </th>
                <th className="border-r border-[var(--border-subtle)] bg-[var(--bg-panel)] px-2 py-1 text-center font-sans text-[10px] font-semibold text-[var(--text-primary)]">
                  СТРАЙК
                </th>
                <th colSpan={4} className="px-2 py-1 text-center font-sans text-[10px] font-semibold text-[var(--bear)]">
                  PUTS (Пут)
                </th>
              </tr>
              <tr className="border-b border-[var(--border-subtle)]">
                <th className="px-2 py-1 text-right font-medium">OI</th>
                <th className="px-2 py-1 text-right font-medium">Δ</th>
                <th className="px-2 py-1 text-right font-medium">IV</th>
                <th className="border-r border-[var(--border-subtle)] px-2 py-1 text-right font-medium">Mark</th>
                <th className="border-r border-[var(--border-subtle)] bg-[var(--bg-panel)] px-2.5 py-1 text-center font-medium">Цена</th>
                <th className="px-2 py-1 text-right font-medium">Mark</th>
                <th className="px-2 py-1 text-right font-medium">IV</th>
                <th className="px-2 py-1 text-right font-medium">Δ</th>
                <th className="px-2 py-1 text-right font-medium">OI</th>
              </tr>
            </thead>
            <tbody>
              {Array.from({ length: 6 }).map((_, rIdx) => (
                <tr key={rIdx} className="h-[28px] border-b border-[var(--border-subtle)]/50">
                  {Array.from({ length: 9 }).map((__, cIdx) => (
                    <td key={cIdx} className="px-2">
                      <div className="ht-skeleton h-2.5 w-full rounded-[2px]" />
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    );
  }

  if (!data || allRows.length === 0) {
    return (
      <div className="flex h-full items-center justify-between gap-3 bg-[var(--bg-panel)] px-3 py-2 text-[11.5px] text-[var(--text-muted)]">
        <span>Опционная цепочка для {symbol} недоступна.</span>
        <button
          type="button"
          onClick={openFullModule}
          className="ht-pressable inline-flex items-center gap-1 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 py-1 text-[11px] font-medium text-[var(--accent-blue)] hover:border-[var(--accent-blue)]"
        >
          Полный модуль Опционов <ArrowUpRight className="size-3.5" />
        </button>
      </div>
    );
  }

  const srcBadge = freshnessLabel(data.provider, data.field_freshness, data.data_status);

  return (
    <div className="flex h-full min-h-0 flex-col bg-[var(--bg-panel)] text-[11px] text-[var(--text-primary)]">
      {/* Compact Institutional Toolbar */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 py-1.5">
        <div className="flex flex-wrap items-center gap-2">
          {/* Expiry selector (<DropSelect />) */}
          <div className="flex items-center gap-1.5">
            <span className="text-[10px] font-medium uppercase tracking-wide text-[var(--text-muted)]">Экспирация</span>
            <DropSelect
              value={selectedExpiry || data.selected_expiry}
              options={expiryOptions}
              onValueChange={(val) => {
                setSelectedExpiry(val);
                setPage(1);
              }}
              searchable={expiryOptions.length > 8}
              className="h-6 min-w-[138px] rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-2 font-mono text-[10.5px] tabular-nums text-[var(--text-primary)]"
            />
          </div>

          {/* Strike range toggle (±10 ATM | Все) */}
          <div className="inline-flex h-6 items-center overflow-hidden rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)]">
            <button
              type="button"
              onClick={() => {
                setRangeMode("atm10");
                setPage(1);
              }}
              className={`h-full px-2 text-[10.5px] font-medium transition-colors duration-100 ${
                rangeMode === "atm10"
                  ? "bg-[var(--accent-blue)] text-white"
                  : "text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
              }`}
            >
              ±10 ATM
            </button>
            <button
              type="button"
              onClick={() => {
                setRangeMode("all");
                setPage(1);
              }}
              className={`h-full border-l border-[var(--border-subtle)] px-2 text-[10.5px] font-medium transition-colors duration-100 ${
                rangeMode === "all"
                  ? "bg-[var(--accent-blue)] text-white"
                  : "text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
              }`}
            >
              Все ({allRows.length})
            </button>
          </div>

          {/* Compact KPI metrics */}
          <div className="hidden items-center gap-2.5 border-l border-[var(--border-subtle)] pl-2.5 font-mono text-[10.5px] tabular-nums xl:flex">
            <span className="text-[var(--text-muted)]">
              Спот: <strong className="text-[var(--text-primary)]">{fmtUsdPrice(effectiveSpot)}</strong>
            </span>
            <span className="text-[var(--text-muted)]" title="Max Pain — страйк максимальных потерь покупателей опционов к экспирации">
              Max Pain: <strong className="text-[var(--accent-amber)]">{fmtStrike(data.analytics?.max_pain_strike)}</strong>
            </span>
            <span className="text-[var(--text-muted)]" title="Put/Call Ratio по открытому интересу (OI)">
              PCR (OI): <strong className="text-[var(--text-primary)]">{fmtFixed(data.analytics?.pcr_oi, 2)}</strong>
            </span>
            {atmIv !== null ? (
              <span className="text-[var(--text-muted)]" title={dvol !== null ? "Индекс подразумеваемой волатильности Deribit DVOL" : "Подразумеваемая волатильность на центральном страйке (ATM IV)"}>
                {dvol !== null ? "DVOL" : "ATM IV"}: <strong className="text-[var(--text-primary)]">{atmIv.toFixed(1)}%</strong>
              </span>
            ) : null}
          </div>

          {/* Source & freshness badge */}
          <span
            className={`rounded-[2px] border px-1.5 py-0.5 font-mono text-[9.5px] font-medium uppercase ${
              srcBadge.isLive
                ? "border-[var(--bull)]/40 bg-[var(--bull-bg)] text-[var(--bull)]"
                : "border-[var(--border-subtle)] bg-[var(--bg-panel)] text-[var(--text-muted)]"
            }`}
          >
            {srcBadge.text}
          </span>
        </div>

        {/* Right side: pagination + full module link */}
        <div className="flex items-center gap-2">
          {allRows.length > 10 ? (
            <div className="flex items-center gap-1 font-mono text-[10px] tabular-nums text-[var(--text-muted)]">
              <div className="inline-flex h-6 items-center overflow-hidden rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)]">
                {([10, 25, 50, "all"] as const).map((sz) => (
                  <button
                    key={String(sz)}
                    type="button"
                    onClick={() => {
                      setPageSize(sz);
                      setPage(1);
                    }}
                    className={`h-full px-1.5 text-[10px] transition-colors ${
                      pageSize === sz
                        ? "bg-[var(--bg-elevated)] font-semibold text-[var(--text-primary)]"
                        : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                    }`}
                  >
                    {sz === "all" ? "Все" : sz}
                  </button>
                ))}
              </div>
              {totalPages > 1 ? (
                <div className="inline-flex h-6 items-center gap-0.5 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-1">
                  <button
                    type="button"
                    disabled={safePage <= 1}
                    onClick={() => setPage((p) => Math.max(1, p - 1))}
                    className="p-0.5 text-[var(--text-secondary)] disabled:opacity-35 hover:text-[var(--text-primary)]"
                    aria-label="Предыдущая страница"
                  >
                    <ChevronLeft className="size-3" />
                  </button>
                  <span className="px-1 text-[10px] text-[var(--text-secondary)]">
                    {safePage}/{totalPages}
                  </span>
                  <button
                    type="button"
                    disabled={safePage >= totalPages}
                    onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                    className="p-0.5 text-[var(--text-secondary)] disabled:opacity-35 hover:text-[var(--text-primary)]"
                    aria-label="Следующая страница"
                  >
                    <ChevronRight className="size-3" />
                  </button>
                </div>
              ) : null}
            </div>
          ) : null}

          <button
            type="button"
            onClick={openFullModule}
            className="ht-pressable inline-flex h-6 items-center gap-1 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-2 text-[10.5px] font-medium text-[var(--accent-blue)] transition-colors hover:border-[var(--accent-blue)]"
          >
            Полный модуль Опционов <ArrowUpRight className="size-3" />
          </button>
        </div>
      </div>

      {/* Institutional T-Table (CALLS | СТРАЙК | PUTS) */}
      <div className="min-h-0 flex-1 overflow-auto">
        <table className="w-full border-collapse font-mono text-[11px] tabular-nums">
          <thead className="sticky top-0 z-10 bg-[var(--bg-elevated)] text-[9.5px] uppercase tracking-wider text-[var(--text-muted)]">
            {/* Group Header Row */}
            <tr className="border-b border-[var(--border-subtle)]">
              <th colSpan={4} className="border-r border-[var(--border-subtle)] px-2 py-1 text-center font-sans text-[10px] font-semibold text-[var(--bull)]">
                CALLS (Колл)
              </th>
              <th className="border-r border-[var(--border-subtle)] bg-[var(--bg-panel)] px-2 py-1 text-center font-sans text-[10px] font-semibold text-[var(--text-primary)]">
                СТРАЙК
              </th>
              <th colSpan={4} className="px-2 py-1 text-center font-sans text-[10px] font-semibold text-[var(--bear)]">
                PUTS (Пут)
              </th>
            </tr>
            {/* Column Header Row with Russian tooltips */}
            <tr className="border-b border-[var(--border-subtle)]">
              <th className="px-2 py-1 text-right font-medium" title="Open Interest — открытый интерес (число открытых контрактов Call)">
                OI
              </th>
              <th className="px-2 py-1 text-right font-medium" title="Delta (Δ) — изменение цены Call при росте базового актива на $1">
                Δ
              </th>
              <th className="px-2 py-1 text-right font-medium" title="Implied Volatility — подразумеваемая годовая волатильность (%)">
                IV
              </th>
              <th
                className="border-r border-[var(--border-subtle)] px-2 py-1 text-right font-medium"
                title="Mark Price — справедливая расчётная цена контракта Call"
              >
                Mark
              </th>
              <th
                className="border-r border-[var(--border-subtle)] bg-[var(--bg-panel)] px-2.5 py-1 text-center font-medium text-[var(--text-secondary)]"
                title="Цена исполнения опциона (Strike Price). Клик открывает инспектор контракта"
              >
                Цена
              </th>
              <th className="px-2 py-1 text-right font-medium" title="Mark Price — справедливая расчётная цена контракта Put">
                Mark
              </th>
              <th className="px-2 py-1 text-right font-medium" title="Implied Volatility — подразумеваемая годовая волатильность (%)">
                IV
              </th>
              <th className="px-2 py-1 text-right font-medium" title="Delta (Δ) — изменение цены Put при росте базового актива на $1">
                Δ
              </th>
              <th className="px-2 py-1 text-right font-medium" title="Open Interest — открытый интерес (число открытых контрактов Put)">
                OI
              </th>
            </tr>
          </thead>
          <tbody>
            {visibleRows.map((r) => {
              const isAtm = atmStrike !== null && r.strike === atmStrike;
              const isCallItm = effectiveSpot > 0 && r.strike < effectiveSpot;
              const isPutItm = effectiveSpot > 0 && r.strike > effectiveSpot;
              const isRowSelected = selectedStrike !== null && selectedStrike === r.strike;
              const isCallSelected = isRowSelected && selectedSide === "call";
              const isPutSelected = isRowSelected && selectedSide === "put";

              const callBg = isCallSelected
                ? "bg-[var(--accent-blue)]/14"
                : isCallItm
                  ? "bg-[var(--bull-bg)]/50"
                  : "";
              const putBg = isPutSelected
                ? "bg-[var(--accent-blue)]/14"
                : isPutItm
                  ? "bg-[var(--bear-bg)]/50"
                  : "";

              return (
                <tr
                  key={r.strike}
                  className={`h-[28px] border-b border-[var(--border-subtle)]/60 transition-colors duration-75 hover:bg-[var(--bg-elevated)]/70 ${
                    isAtm ? "border-t-2 border-t-[var(--accent-blue)]/70" : ""
                  } ${isRowSelected ? "bg-[var(--bg-elevated)]" : ""}`}
                >
                  {/* CALL side (4 clickable cells) */}
                  <td
                    onClick={() => handleRowInspect(r, "call")}
                    className={`cursor-pointer px-2 text-right text-[var(--text-muted)] ${callBg}`}
                  >
                    {r.call ? fmtInt(r.call.open_interest) : "—"}
                  </td>
                  <td
                    onClick={() => handleRowInspect(r, "call")}
                    className={`cursor-pointer px-2 text-right text-[var(--bull)] ${callBg}`}
                  >
                    {r.call ? fmtFixed(r.call.delta, 2) : "—"}
                  </td>
                  <td
                    onClick={() => handleRowInspect(r, "call")}
                    className={`cursor-pointer px-2 text-right text-[var(--text-secondary)] ${callBg}`}
                  >
                    {r.call ? fmtFixed(r.call.iv, 1, "%") : "—"}
                  </td>
                  <td
                    onClick={() => handleRowInspect(r, "call")}
                    className={`cursor-pointer border-r border-[var(--border-subtle)] px-2 text-right font-semibold text-[var(--text-primary)] ${callBg}`}
                  >
                    {r.call ? fmtUsdPrice(r.call.mark) : "—"}
                  </td>

                  {/* Center STRIKE cell */}
                  <td
                    onClick={() => handleRowInspect(r, "call")}
                    className={`cursor-pointer border-r border-[var(--border-subtle)] px-2.5 text-center font-semibold ${
                      isRowSelected
                        ? "bg-[var(--accent-blue)]/15 text-[var(--accent-blue)]"
                        : isAtm
                          ? "bg-[var(--bg-elevated)] text-[var(--accent-blue)]"
                          : "bg-[var(--bg-elevated)]/60 text-[var(--text-primary)]"
                    }`}
                  >
                    <span className="inline-flex items-center justify-center gap-1">
                      <span>{fmtStrike(r.strike)}</span>
                      {isAtm ? (
                        <span className="rounded-[2px] border border-[var(--accent-blue)]/40 bg-[var(--accent-blue)]/15 px-1 py-0 text-[9px] font-semibold uppercase tracking-wide text-[var(--accent-blue)]">
                          ATM
                        </span>
                      ) : null}
                    </span>
                  </td>

                  {/* PUT side (4 clickable cells) */}
                  <td
                    onClick={() => handleRowInspect(r, "put")}
                    className={`cursor-pointer px-2 text-right font-semibold text-[var(--text-primary)] ${putBg}`}
                  >
                    {r.put ? fmtUsdPrice(r.put.mark) : "—"}
                  </td>
                  <td
                    onClick={() => handleRowInspect(r, "put")}
                    className={`cursor-pointer px-2 text-right text-[var(--text-secondary)] ${putBg}`}
                  >
                    {r.put ? fmtFixed(r.put.iv, 1, "%") : "—"}
                  </td>
                  <td
                    onClick={() => handleRowInspect(r, "put")}
                    className={`cursor-pointer px-2 text-right text-[var(--bear)] ${putBg}`}
                  >
                    {r.put ? fmtFixed(r.put.delta, 2) : "—"}
                  </td>
                  <td
                    onClick={() => handleRowInspect(r, "put")}
                    className={`cursor-pointer px-2 text-right text-[var(--text-muted)] ${putBg}`}
                  >
                    {r.put ? fmtInt(r.put.open_interest) : "—"}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}

/* ---------------------------------------------------------------------------
 * Unified Right-Side Option Contract Inspector (<SplitViewInspector />)
 * -------------------------------------------------------------------------*/

export interface OptionContractInspectorProps {
  data: AssetOptionInspectionPayload;
  onClose: () => void;
  onSideChange: (nextSide: "call" | "put") => void;
}

export function OptionContractInspector({ data, onClose, onSideChange }: OptionContractInspectorProps) {
  const navigate = useNavigate();
  const side = data.side;
  const contract = side === "call" ? data.row.call : data.row.put;
  const strike = data.row.strike;
  const spot = data.spot;

  const isAtm = spot > 0 && Math.abs(strike - spot) / spot <= 0.005;
  const isItm =
    !isAtm &&
    spot > 0 &&
    ((side === "call" && strike < spot) || (side === "put" && strike > spot));
  const moneyness: "ITM" | "ATM" | "OTM" = isAtm ? "ATM" : isItm ? "ITM" : "OTM";

  const mark = safeNum(contract?.mark) ?? 0;
  const bid = safeNum(contract?.bid);
  const ask = safeNum(contract?.ask);
  const spreadUsd = bid !== null && ask !== null && ask >= bid ? ask - bid : null;
  const mid = bid !== null && ask !== null && bid > 0 && ask > 0 ? (bid + ask) / 2 : null;
  const spreadPct = spreadUsd !== null && mid && mid > 0 ? (spreadUsd / mid) * 100 : null;

  const intrinsic =
    spot > 0
      ? side === "call"
        ? Math.max(0, spot - strike)
        : Math.max(0, strike - spot)
      : 0;
  const extrinsic = Math.max(0, mark - intrinsic);
  const breakeven = mark > 0 ? (side === "call" ? strike + mark : strike - mark) : null;
  const distFromSpotPct = breakeven !== null && spot > 0 ? ((breakeven - spot) / spot) * 100 : null;

  const expiry = contract?.expiration_date || data.selected_expiry || "";
  const dte = computeDteDays(expiry, contract?.dte);
  const srcBadge = freshnessLabel(
    contract?.source || data.provider,
    contract?.field_freshness || data.field_freshness,
    contract?.data_status || data.data_status,
  );

  const contractTitle =
    contract?.contract_symbol || `${data.symbol} ${expiry} ${fmtStrike(strike)} ${side === "call" ? "C" : "P"}`;

  const openFullOptions = () => {
    void navigate({
      to: "/options",
      search: (expiry ? { symbol: data.symbol, expiration: expiry } : { symbol: data.symbol }) as never,
    });
  };

  const greeksList: Array<{ label: string; value: string; tooltip: string }> = [
    {
      label: "IV %",
      value: fmtFixed(contract?.iv, 2, "%"),
      tooltip: "Implied Volatility — подразумеваемая годовая волатильность контракта",
    },
    {
      label: "Delta (Δ)",
      value: fmtFixed(contract?.delta, 4),
      tooltip: "Чувствительность цены опциона к изменению цены базового актива на $1",
    },
    {
      label: "Gamma (Γ)",
      value: fmtFixed(contract?.gamma, 6),
      tooltip: "Скорость изменения Delta при движении цены базового актива на $1",
    },
    {
      label: "Theta (Θ / день)",
      value: fmtFixed(contract?.theta, 4),
      tooltip: "Временной распад стоимости опциона за 1 календарный день",
    },
    {
      label: "Vega (ν)",
      value: fmtFixed(contract?.vega, 4),
      tooltip: "Изменение цены опциона при росте подразумеваемой волатильности (IV) на +1%",
    },
    {
      label: "Rho (ρ)",
      value: fmtFixed(contract?.rho, 4),
      tooltip: "Изменение цены опциона при изменении безрисковой процентной ставки на +1%",
    },
  ];

  return (
    <SplitViewInspector
      open
      onClose={onClose}
      title={<span className="font-mono text-[12px] font-semibold tabular-nums">{contractTitle}</span>}
      subtitle={
        <span className="font-mono text-[10.5px] tabular-nums">
          {expiry || "—"}
          {dte !== null ? ` · DTE ${dte} дн.` : ""}
        </span>
      }
      badge={
        <span
          className={`rounded-[2px] px-1.5 py-0.5 font-mono text-[10px] font-semibold ${
            moneyness === "ITM"
              ? "bg-[var(--bull-bg)] text-[var(--bull)]"
              : moneyness === "ATM"
                ? "bg-[var(--accent-blue)]/15 text-[var(--accent-blue)]"
                : "bg-[var(--bg-canvas)] text-[var(--text-muted)]"
          }`}
        >
          {moneyness}
        </span>
      }
      headerActions={
        <button
          type="button"
          onClick={onClose}
          className="inline-flex shrink-0 items-center gap-1 rounded-[3px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-1.5 py-0.5 text-[10.5px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
        >
          <ArrowLeft className="size-3" /> Стакан
        </button>
      }
      footer={
        <button
          type="button"
          onClick={openFullOptions}
          className="ht-pressable inline-flex w-full items-center justify-center gap-1.5 rounded-[4px] border border-[var(--accent-blue)] bg-[var(--bg-elevated)] px-3 py-1.5 text-[11px] font-medium text-[var(--accent-blue)] transition-colors hover:bg-[var(--accent-blue)] hover:text-white"
        >
          Открыть в полном модуле Опционов <ArrowUpRight className="size-3.5" />
        </button>
      }
      className="h-full w-full min-w-0 max-w-full border-0 lg:w-full"
      bodyClassName="p-0"
    >
      <div className="w-full min-w-0 divide-y divide-[var(--border-subtle)] overflow-x-hidden text-xs">
        {/* CALL | PUT Switcher + Source Freshness */}
        <div className="flex items-center justify-between gap-2 px-3 py-2">
          <div className="inline-flex h-7 items-center overflow-hidden rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)]">
            <button
              type="button"
              onClick={() => onSideChange("call")}
              className={`h-full px-2.5 text-[11px] font-semibold transition-colors ${
                side === "call"
                  ? "bg-[var(--bull)] text-white"
                  : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              }`}
            >
              CALL
            </button>
            <button
              type="button"
              onClick={() => onSideChange("put")}
              className={`h-full border-l border-[var(--border-subtle)] px-2.5 text-[11px] font-semibold transition-colors ${
                side === "put"
                  ? "bg-[var(--bear)] text-white"
                  : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              }`}
            >
              PUT
            </button>
          </div>

          <span
            className={`truncate rounded-[2px] border px-1.5 py-0.5 font-mono text-[9.5px] font-medium uppercase ${
              srcBadge.isLive
                ? "border-[var(--bull)]/40 bg-[var(--bull-bg)] text-[var(--bull)]"
                : "border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[var(--text-muted)]"
            }`}
          >
            {srcBadge.text}
          </span>
        </div>

        {!contract ? (
          <div className="px-3 py-4 text-center text-[11px] text-[var(--text-muted)]">
            Контракт {side.toUpperCase()} на страйке {fmtStrike(strike)} отсутствует в текущей цепочке. Переключите сторону на{" "}
            {side === "call" ? "PUT" : "CALL"}.
          </div>
        ) : (
          <>
            {/* Prices & Liquidity KPI Grid */}
            <div className="grid grid-cols-2 gap-2 px-3 py-2.5">
              <div className="min-w-0">
                <div className="text-[10px] uppercase text-[var(--text-muted)]">Mark Price</div>
                <div className="mt-0.5 truncate font-mono text-[13px] font-semibold tabular-nums text-[var(--text-primary)]">
                  {fmtUsdPrice(mark)}
                </div>
              </div>
              <div className="min-w-0">
                <div className="text-[10px] uppercase text-[var(--text-muted)]">Bid / Ask</div>
                <div className="mt-0.5 truncate font-mono text-[11px] font-semibold tabular-nums text-[var(--text-primary)]">
                  <span className="text-[var(--bull)]">{fmtUsdPrice(bid)}</span>
                  <span className="mx-0.5 text-[var(--text-muted)]">/</span>
                  <span className="text-[var(--bear)]">{fmtUsdPrice(ask)}</span>
                </div>
                <div className="truncate font-mono text-[9.5px] tabular-nums text-[var(--text-muted)]">
                  Спред: {spreadUsd !== null ? fmtUsdPrice(spreadUsd) : "—"}
                  {spreadPct !== null ? ` (${spreadPct.toFixed(1)}%)` : ""}
                </div>
              </div>
              <div className="min-w-0">
                <div className="text-[10px] uppercase text-[var(--text-muted)]">24h Volume</div>
                <div className="mt-0.5 truncate font-mono text-xs font-semibold tabular-nums text-[var(--text-primary)]">
                  {fmtInt(contract.volume)}
                </div>
              </div>
              <div className="min-w-0">
                <div className="text-[10px] uppercase text-[var(--text-muted)]">Open Interest (OI)</div>
                <div className="mt-0.5 truncate font-mono text-xs font-semibold tabular-nums text-[var(--text-primary)]">
                  {fmtInt(contract.open_interest)}
                </div>
              </div>
            </div>

            {/* Valuation Breakdown */}
            <div className="space-y-1.5 px-3 py-2.5 font-mono text-[11px] tabular-nums">
              <div className="mb-1 font-sans text-[10px] font-semibold uppercase tracking-wide text-[var(--text-muted)]">
                Стоимость и безубыточность
              </div>
              <div className="flex justify-between gap-2 min-w-0">
                <span className="font-sans text-[var(--text-muted)]">Страйк</span>
                <span className="font-semibold text-[var(--text-primary)]">{fmtStrike(strike)}</span>
              </div>
              <div className="flex justify-between gap-2 min-w-0" title="Внутренняя стоимость = max(0, Спот − Страйк) для Call или max(0, Страйк − Спот) для Put">
                <span className="font-sans text-[var(--text-muted)]">Внутренняя (Intrinsic)</span>
                <span className="text-[var(--text-primary)]">{fmtUsdPrice(intrinsic)}</span>
              </div>
              <div className="flex justify-between gap-2 min-w-0" title="Временная стоимость = Mark − Intrinsic">
                <span className="font-sans text-[var(--text-muted)]">Временная (Extrinsic)</span>
                <span className="text-[var(--text-secondary)]">{fmtUsdPrice(extrinsic)}</span>
              </div>
              <div className="flex justify-between gap-2 min-w-0" title="Цена базового актива на экспирации, при которой сделка выходит в ноль">
                <span className="font-sans text-[var(--text-muted)]">Безубыточность</span>
                <span className="font-semibold text-[var(--accent-amber)]">{fmtUsdPrice(breakeven)}</span>
              </div>
              <div className="flex justify-between gap-2 min-w-0">
                <span className="font-sans text-[var(--text-muted)]">Дистанция от спота</span>
                <span
                  className={
                    distFromSpotPct === null
                      ? "text-[var(--text-muted)]"
                      : distFromSpotPct >= 0
                        ? "text-[var(--bull)]"
                        : "text-[var(--bear)]"
                  }
                >
                  {distFromSpotPct !== null ? `${distFromSpotPct >= 0 ? "+" : ""}${distFromSpotPct.toFixed(2)}%` : "—"}
                </span>
              </div>
            </div>

            {/* Volatility & 5 Greeks */}
            <div className="px-3 py-2.5">
              <div className="mb-1.5 text-[10px] font-semibold uppercase tracking-wide text-[var(--text-muted)]">
                Волатильность и Греки
              </div>
              <div className="space-y-1 font-mono text-[11px] tabular-nums">
                {greeksList.map((g) => (
                  <div key={g.label} title={g.tooltip} className="flex items-center justify-between gap-2 min-w-0">
                    <span className="truncate font-sans text-[10.5px] text-[var(--text-muted)]">{g.label}</span>
                    <span className="shrink-0 font-semibold text-[var(--text-primary)]">{g.value}</span>
                  </div>
                ))}
              </div>
            </div>
          </>
        )}

        {/* Expiration Context */}
        <div className="space-y-1.5 px-3 py-2.5 font-mono text-[11px] tabular-nums">
          <div className="mb-1 font-sans text-[10px] font-semibold uppercase tracking-wide text-[var(--text-muted)]">
            Контекст экспирации
          </div>
          <div className="flex justify-between gap-2 min-w-0">
            <span className="font-sans text-[var(--text-muted)]">Спот</span>
            <span className="font-semibold text-[var(--text-primary)]">{fmtUsdPrice(spot)}</span>
          </div>
          <div className="flex justify-between gap-2 min-w-0">
            <span className="font-sans text-[var(--text-muted)]">Max Pain</span>
            <span className="font-semibold text-[var(--accent-amber)]">{fmtStrike(data.max_pain_strike)}</span>
          </div>
          <div className="flex justify-between gap-2 min-w-0">
            <span className="font-sans text-[var(--text-muted)]">PCR (OI)</span>
            <span className="text-[var(--text-primary)]">{fmtFixed(data.pcr_oi, 2)}</span>
          </div>
          {data.dvol !== null ? (
            <div className="flex justify-between gap-2 min-w-0">
              <span className="font-sans text-[var(--text-muted)]">DVOL / ATM IV</span>
              <span className="text-[var(--text-primary)]">{data.dvol.toFixed(1)}%</span>
            </div>
          ) : null}
        </div>
      </div>
    </SplitViewInspector>
  );
}
