import * as React from "react";

import { createFileRoute } from "@tanstack/react-router";
import type { EChartsOption } from "echarts";
import { Plus, Trash2 } from "lucide-react";

import {
  AssetIcon,
  DropSelect,
  PageHeader,
  SegmentedTabs,
  SplitViewInspector,
  TableSkeleton,
  TerminalModal,
} from "@/components/core";
import { EChartBox } from "@/components/pro/EChartBox";
import { apiRequest } from "@/framework/api-client";

export const Route = createFileRoute("/(main)/_terminal/options")({
  component: OptionsVolatilityPage,
});

interface OptionContract {
  contract_symbol: string;
  underlying: string;
  expiration_date: string;
  dte: number;
  strike: number;
  option_type: "call" | "put";
  multiplier: number;
  bid: number;
  ask: number;
  mark: number;
  iv: number;
  delta: number;
  gamma: number;
  theta: number;
  vega: number;
  rho: number;
  volume: number;
  open_interest: number;
  bybit_live_oi?: number;
  source: string;
  data_status: string;
  field_freshness: Record<string, string>;
}

interface ChainRow {
  strike: number;
  call: OptionContract | null;
  put: OptionContract | null;
}

interface ChainResponse {
  symbol: string;
  asset_class: string;
  spot: number;
  provider: string;
  data_status: string;
  field_freshness: Record<string, string>;
  expirations: string[];
  selected_expiry: string;
  strike_range: string;
  rows: ChainRow[];
  analytics: {
    gex_profile: Array<{ strike: number; call_gex: number; put_gex: number; net_gex: number; call_oi: number; put_oi: number }>;
    iv_smile: Array<{ strike: number; call_iv: number | null; put_iv: number | null; mid_iv: number | null }>;
    net_gex_total: number;
    call_oi_total: number;
    put_oi_total: number;
    call_volume_total: number;
    put_volume_total: number;
    pcr_oi: number;
    pcr_volume: number;
    max_pain_strike: number | null;
    total_payout_at_max_pain: number;
  };
  updated_at: string;
}

interface UnderlyingItem {
  symbol: string;
  canonical: string;
  name: string;
  asset_class: string;
  multiplier: number;
  ref_spot: number;
}

interface VolIndexItem {
  code: string;
  name: string;
  value: number;
  change_pct: number;
  freshness: string;
  source: string;
}

interface StrategyLeg {
  id: string;
  option_type: "call" | "put" | "stock";
  side: "long" | "short";
  strike: number;
  premium: number;
  qty: number;
  iv: number;
  dte_days: number;
  multiplier: number;
}

interface PayoffResponse {
  points: Array<{ price: number; pnl_expiry: number; pnl_t0: number }>;
  breakevens: number[];
  max_profit: number;
  max_loss: number;
  net_premium: number;
  net_greeks: { delta: number; gamma: number; theta: number; vega: number; rho: number };
}

interface ExternalPortfolioLite {
  id: string;
  name: string;
  provider: string;
  display_label?: string;
}

type AssetClassTab = "crypto" | "stocks" | "etfs";
type SubTab = "chain" | "volatility" | "builder";
type RangeFilter = "atm10" | "atm20" | "all";

const FRESHNESS_LABELS: Record<string, { label: string; cls: string }> = {
  live: { label: "LIVE", cls: "border-[var(--color-profit)]/40 bg-[var(--bg-flash-up)] text-[var(--color-profit)]" },
  indicative_live: { label: "INDICATIVE LIVE", cls: "border-[var(--color-primary)]/40 bg-[var(--bg-toolbar)] text-[var(--color-primary)]" },
  delayed_15m: { label: "15m DELAYED", cls: "border-[var(--color-warning)]/40 bg-[var(--bg-toolbar)] text-[var(--color-warning)]" },
  delayed_8h: { label: "OI 8h DELAYED", cls: "border-[var(--color-warning)]/40 bg-[var(--bg-toolbar)] text-[var(--color-warning)]" },
  eod: { label: "EOD / BSM", cls: "border-[var(--border-subtle)] bg-[var(--bg-toolbar)] text-[var(--text-secondary)]" },
};

function fmtUsd(v: number | null | undefined, digits = 2): string {
  const n = Number(v);
  if (!Number.isFinite(n)) return "—";
  return `$${n.toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
}

function fmtNum(v: number | null | undefined, digits = 2): string {
  const n = Number(v);
  if (!Number.isFinite(n)) return "—";
  return n.toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits });
}

function FreshPill({ tag, prefix }: { tag?: string; prefix?: string }) {
  const meta = FRESHNESS_LABELS[tag || "eod"] ?? FRESHNESS_LABELS.eod;
  return (
    <span className={`inline-flex items-center rounded-[2px] border px-1.5 py-0.5 font-mono text-[9.5px] font-semibold tabular-nums ${meta.cls}`}>
      {prefix ? `${prefix}: ` : ""}
      {meta.label}
    </span>
  );
}

function OptionsVolatilityPage() {
  const initialQuerySymbol = React.useMemo(() => {
    if (typeof window === "undefined") return "";
    const params = new URLSearchParams(window.location.search);
    return (params.get("symbol") || "").trim().toUpperCase();
  }, []);

  const [assetClass, setAssetClass] = React.useState<AssetClassTab>(() => {
    if (!initialQuerySymbol) return "crypto";
    if (["BTC", "ETH", "SOL", "BTCUSD", "ETHUSD", "SOLUSD"].includes(initialQuerySymbol)) return "crypto";
    if (["SPY", "QQQ", "IWM", "DIA", "GLD", "SLV", "TLT", "IBIT", "SMH", "XLF", "XLK", "XLE"].includes(initialQuerySymbol)) {
      return "etfs";
    }
    return "stocks";
  });

  const [underlyings, setUnderlyings] = React.useState<{
    crypto: UnderlyingItem[];
    stocks: UnderlyingItem[];
    etfs: UnderlyingItem[];
  }>({ crypto: [], stocks: [], etfs: [] });

  const [symbol, setSymbol] = React.useState<string>(() => {
    if (!initialQuerySymbol) return "BTC";
    if (initialQuerySymbol.endsWith("USD") && initialQuerySymbol.length <= 6) {
      const base = initialQuerySymbol.replace(/USD$/, "");
      if (["BTC", "ETH", "SOL"].includes(base)) return base;
    }
    return initialQuerySymbol;
  });

  const initialQueryExpiry = React.useMemo(() => {
    if (typeof window === "undefined") return "";
    const params = new URLSearchParams(window.location.search);
    return (params.get("expiration") || params.get("expiry") || "").trim();
  }, []);

  const [expiry, setExpiry] = React.useState<string>(() => initialQueryExpiry);
  const [range, setRange] = React.useState<RangeFilter>("atm20");
  const [subTab, setSubTab] = React.useState<SubTab>("chain");

  const [chain, setChain] = React.useState<ChainResponse | null>(null);
  const [loading, setLoading] = React.useState<boolean>(true);
  const [volIndices, setVolIndices] = React.useState<VolIndexItem[]>([]);
  const [selectedContract, setSelectedContract] = React.useState<OptionContract | null>(null);

  // Strategy builder state
  const [legs, setLegs] = React.useState<StrategyLeg[]>([]);
  const [payoff, setPayoff] = React.useState<PayoffResponse | null>(null);
  const [payoffLoading, setPayoffLoading] = React.useState<boolean>(false);

  // Add to portfolio modal state
  const [portfolioModalOpen, setPortfolioModalOpen] = React.useState(false);
  const [portfolios, setPortfolios] = React.useState<ExternalPortfolioLite[]>([]);
  const [targetPortfolioId, setTargetPortfolioId] = React.useState("");
  const [addSide, setAddSide] = React.useState<"long" | "short">("long");
  const [addQty, setAddQty] = React.useState("1");
  const [addPremium, setAddPremium] = React.useState("");
  const [addSaving, setAddSaving] = React.useState(false);
  const [addMsg, setAddMsg] = React.useState("");

  // Load underlyings & vol indices once
  React.useEffect(() => {
    let active = true;
    void apiRequest<{ crypto: UnderlyingItem[]; stocks: UnderlyingItem[]; etfs: UnderlyingItem[] }>("/options/underlyings")
      .then((res) => {
        if (active && res) setUnderlyings(res);
      })
      .catch(() => {});
    void apiRequest<{ items: VolIndexItem[] }>("/options/volatility-indices")
      .then((res) => {
        if (active && res?.items) setVolIndices(res.items);
      })
      .catch(() => {});
    void apiRequest<ExternalPortfolioLite[]>("/portfolio/external")
      .then((res) => {
        if (active && Array.isArray(res)) {
          setPortfolios(res);
          if (res.length > 0) setTargetPortfolioId(res[0].id);
        }
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);

  // Switch default ticker when assetClass tab changes
  const handleAssetClassChange = (next: AssetClassTab) => {
    setAssetClass(next);
    setExpiry("");
    setSelectedContract(null);
    const pool = underlyings[next];
    if (pool && pool.length > 0) {
      setSymbol(pool[0].symbol);
    } else {
      setSymbol(next === "crypto" ? "BTC" : next === "etfs" ? "SPY" : "AAPL");
    }
  };

  // Load chain whenever symbol / expiry / range changes
  React.useEffect(() => {
    if (!symbol) return;
    let active = true;
    setLoading(true);
    const params = new URLSearchParams({ range });
    if (expiry) params.set("expiry", expiry);
    void apiRequest<ChainResponse>(`/options/chain/${encodeURIComponent(symbol)}?${params.toString()}`)
      .then((res) => {
        if (!active || !res) return;
        setChain(res);
        if (!expiry && res.selected_expiry) {
          setExpiry(res.selected_expiry);
        }
      })
      .catch(() => {
        if (active) setChain(null);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [symbol, expiry, range]);

  // Seed default Long Call leg when switching to builder with empty legs
  const applyTemplate = React.useCallback(
    (tpl: string) => {
      if (!chain) return;
      const spot = chain.spot || 100;
      const mult = chain.asset_class === "crypto" ? 1 : 100;
      const rows = chain.rows || [];
      if (rows.length === 0) return;

      const atmIdx = rows.reduce((best, r, idx) => {
        return Math.abs(r.strike - spot) < Math.abs(rows[best].strike - spot) ? idx : best;
      }, 0);
      const getRow = (offset: number) => rows[Math.max(0, Math.min(rows.length - 1, atmIdx + offset))];
      const mkLeg = (
        row: ChainRow,
        otype: "call" | "put",
        side: "long" | "short",
        qty = 1,
      ): StrategyLeg => {
        const c = otype === "call" ? row.call : row.put;
        return {
          id: `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          option_type: otype,
          side,
          strike: row.strike,
          premium: Number((c?.mark || c?.ask || Math.max(0.5, spot * 0.02)).toFixed(2)),
          qty,
          iv: c?.iv || 30,
          dte_days: c?.dte || 30,
          multiplier: mult,
        };
      };

      const atm = getRow(0);
      const otmUp1 = getRow(1);
      const otmUp2 = getRow(2);
      const otmDn1 = getRow(-1);
      const otmDn2 = getRow(-2);

      if (tpl === "long_call") {
        setLegs([mkLeg(atm, "call", "long")]);
      } else if (tpl === "long_put") {
        setLegs([mkLeg(atm, "put", "long")]);
      } else if (tpl === "covered_call") {
        setLegs([
          {
            id: `stk-${Date.now()}`,
            option_type: "stock",
            side: "long",
            strike: spot,
            premium: spot,
            qty: 1,
            iv: 0,
            dte_days: 30,
            multiplier: mult,
          },
          mkLeg(otmUp1, "call", "short"),
        ]);
      } else if (tpl === "csp") {
        setLegs([mkLeg(otmDn1, "put", "short")]);
      } else if (tpl === "bull_call") {
        setLegs([mkLeg(atm, "call", "long"), mkLeg(otmUp2, "call", "short")]);
      } else if (tpl === "straddle") {
        setLegs([mkLeg(atm, "call", "long"), mkLeg(atm, "put", "long")]);
      } else if (tpl === "iron_condor") {
        setLegs([
          mkLeg(otmDn2, "put", "long"),
          mkLeg(otmDn1, "put", "short"),
          mkLeg(otmUp1, "call", "short"),
          mkLeg(otmUp2, "call", "long"),
        ]);
      }
    },
    [chain],
  );

  React.useEffect(() => {
    if (subTab === "builder" && legs.length === 0 && chain && chain.rows.length > 0) {
      applyTemplate("long_call");
    }
  }, [subTab, legs.length, chain, applyTemplate]);

  // Compute payoff via backend BSM engine
  React.useEffect(() => {
    if (subTab !== "builder" || !chain || legs.length === 0) return;
    let active = true;
    setPayoffLoading(true);
    void apiRequest<PayoffResponse>("/options/strategy/payoff", {
      method: "POST",
      body: JSON.stringify({
        spot: chain.spot,
        rate: chain.asset_class === "crypto" ? 0.0 : 0.045,
        legs: legs.map((l) => ({
          option_type: l.option_type,
          side: l.side,
          strike: l.strike,
          premium: l.premium,
          qty: l.qty,
          iv: l.iv || 30,
          dte_days: l.dte_days || 30,
          multiplier: l.multiplier || 100,
        })),
      }),
    })
      .then((res) => {
        if (active && res) setPayoff(res);
      })
      .catch(() => {})
      .finally(() => {
        if (active) setPayoffLoading(false);
      });
    return () => {
      active = false;
    };
  }, [subTab, chain, legs]);

  const handleAddContractToBuilder = (c: OptionContract, side: "long" | "short" = "long") => {
    setLegs((prev) => [
      ...prev,
      {
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        option_type: c.option_type,
        side,
        strike: c.strike,
        premium: c.mark || c.ask || 1,
        qty: 1,
        iv: c.iv || 30,
        dte_days: c.dte || 30,
        multiplier: c.multiplier || 100,
      },
    ]);
    setSubTab("builder");
  };

  const handleSaveToPortfolio = async () => {
    if (!selectedContract || !targetPortfolioId) return;
    setAddSaving(true);
    setAddMsg("");
    try {
      const prem = Number(addPremium) || selectedContract.mark || 1;
      const qty = Math.max(0.01, Number(addQty) || 1);
      await apiRequest(`/portfolio/external/${targetPortfolioId}/positions`, {
        method: "POST",
        body: JSON.stringify({
          symbol: selectedContract.contract_symbol,
          asset_class: "option",
          quantity: qty,
          avg_price: prem,
          current_price: selectedContract.mark || prem,
          underlying_symbol: selectedContract.underlying,
          contract_symbol: selectedContract.contract_symbol,
          option_type: selectedContract.option_type,
          side: addSide,
          strike: selectedContract.strike,
          expiration_date: selectedContract.expiration_date,
          multiplier: selectedContract.multiplier,
          avg_premium: prem,
          notes: `Добавлено из /options (${selectedContract.source})`,
        }),
      });
      setAddMsg("Контракт сохранён в портфель");
      setTimeout(() => {
        setPortfolioModalOpen(false);
        setAddMsg("");
      }, 700);
    } catch {
      setAddMsg("Ошибка сохранения позиции");
    } finally {
      setAddSaving(false);
    }
  };

  const tickerOptions = React.useMemo(() => {
    const list = underlyings[assetClass] || [];
    const mapped = list.map((u) => ({
      value: u.symbol,
      label: `${u.symbol} — ${u.name}`,
    }));
    if (symbol && !mapped.some((m) => m.value === symbol)) {
      mapped.unshift({ value: symbol, label: symbol });
    }
    return mapped;
  }, [underlyings, assetClass, symbol]);

  const expiryOptions = React.useMemo(
    () => (chain?.expirations || []).map((e) => ({ value: e, label: e })),
    [chain?.expirations],
  );

  // ECharts options (strictly transparent bg, Dark <-> Light aware via CSS vars)
  const ivSmileOption = React.useMemo<EChartsOption>(() => {
    const pts = chain?.analytics?.iv_smile || [];
    return {
      backgroundColor: "transparent",
      tooltip: { trigger: "axis" },
      legend: { data: ["Call IV %", "Put IV %"], textStyle: { fontSize: 11 } },
      grid: { left: 48, right: 20, top: 32, bottom: 28 },
      xAxis: {
        type: "category",
        data: pts.map((p) => String(p.strike)),
        axisLabel: { fontSize: 10, fontFamily: "IBM Plex Mono" },
      },
      yAxis: {
        type: "value",
        name: "IV %",
        axisLabel: { fontSize: 10, fontFamily: "IBM Plex Mono" },
      },
      series: [
        { name: "Call IV %", type: "line", smooth: true, showSymbol: false, data: pts.map((p) => p.call_iv), lineStyle: { color: "#059669", width: 2 } },
        { name: "Put IV %", type: "line", smooth: true, showSymbol: false, data: pts.map((p) => p.put_iv), lineStyle: { color: "#E11D48", width: 2 } },
      ],
    };
  }, [chain?.analytics?.iv_smile]);

  const gexOption = React.useMemo<EChartsOption>(() => {
    const pts = chain?.analytics?.gex_profile || [];
    return {
      backgroundColor: "transparent",
      tooltip: { trigger: "axis" },
      grid: { left: 56, right: 20, top: 28, bottom: 28 },
      xAxis: {
        type: "category",
        data: pts.map((p) => String(p.strike)),
        axisLabel: { fontSize: 10, fontFamily: "IBM Plex Mono" },
      },
      yAxis: {
        type: "value",
        axisLabel: { fontSize: 10, fontFamily: "IBM Plex Mono" },
      },
      series: [
        {
          name: "Net GEX",
          type: "bar",
          data: pts.map((p) => ({
            value: p.net_gex,
            itemStyle: { color: p.net_gex >= 0 ? "#059669" : "#E11D48" },
          })),
        },
      ],
    };
  }, [chain?.analytics?.gex_profile]);

  const payoffOption = React.useMemo<EChartsOption>(() => {
    const pts = payoff?.points || [];
    return {
      backgroundColor: "transparent",
      tooltip: { trigger: "axis" },
      legend: { data: ["На экспирацию", "T+0 (Сегодня)"], textStyle: { fontSize: 11 } },
      grid: { left: 60, right: 24, top: 32, bottom: 30 },
      xAxis: {
        type: "category",
        data: pts.map((p) => fmtNum(p.price, p.price >= 1000 ? 0 : 1)),
        axisLabel: { fontSize: 10, fontFamily: "IBM Plex Mono" },
      },
      yAxis: {
        type: "value",
        name: "PnL ($)",
        axisLabel: { fontSize: 10, fontFamily: "IBM Plex Mono" },
      },
      series: [
        {
          name: "На экспирацию",
          type: "line",
          showSymbol: false,
          data: pts.map((p) => p.pnl_expiry),
          lineStyle: { color: "#2563EB", width: 2 },
        },
        {
          name: "T+0 (Сегодня)",
          type: "line",
          showSymbol: false,
          data: pts.map((p) => p.pnl_t0),
          lineStyle: { color: "#D97706", width: 1.5, type: "dashed" },
        },
      ],
    };
  }, [payoff?.points]);

  return (
    <div data-layout-kind="fixed" className="flex h-full min-h-0 flex-col gap-1 overflow-hidden">
      <PageHeader
        title="Опционы и Волатильность"
        badge={chain ? `${chain.symbol} · ${fmtUsd(chain.spot)}` : symbol}
        aiSymbol={symbol}
        meta={
          chain ? (
            <div className="flex flex-wrap items-center gap-1.5">
              <FreshPill tag={chain.field_freshness?.quotes} prefix="Котировки" />
              <FreshPill tag={chain.field_freshness?.open_interest} prefix="OI" />
              {chain.field_freshness?.bybit_live_oi ? (
                <FreshPill tag={chain.field_freshness.bybit_live_oi} prefix="Bybit OI" />
              ) : null}
              <span className="font-mono text-[10px] text-[var(--text-secondary)]">Источник: {chain.provider}</span>
            </div>
          ) : null
        }
        actions={
          <SegmentedTabs<AssetClassTab>
            size="xs"
            value={assetClass}
            onChange={handleAssetClassChange}
            items={[
              { id: "crypto", label: "Крипто (Deribit Live)" },
              { id: "stocks", label: "Акции США" },
              { id: "etfs", label: "ETF и Индексы" },
            ]}
          />
        }
        toolbar={
          <SegmentedTabs<SubTab>
            value={subTab}
            onChange={setSubTab}
            items={[
              { id: "chain", label: "Цепочка (Calls / Puts)" },
              { id: "volatility", label: "Волатильность и GEX" },
              { id: "builder", label: "Конструктор стратегий (Payoff)" },
            ]}
          />
        }
      />

      {/* Filter Toolbar */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5">
        <div className="flex flex-wrap items-center gap-2">
          <div className="w-[210px]">
            <DropSelect
              value={symbol}
              onValueChange={(v) => {
                if (typeof v !== "string" || !v.trim()) return;
                setSymbol(v.trim().toUpperCase());
                setExpiry("");
                setSelectedContract(null);
              }}
              options={tickerOptions}
              searchable
              placeholder="Тикер..."
            />
          </div>
          <div className="w-[150px]">
            <DropSelect
              value={expiry}
              onValueChange={(v) => {
                if (typeof v === "string") setExpiry(v);
              }}
              options={expiryOptions}
              placeholder="Экспирация"
            />
          </div>
          <SegmentedTabs<RangeFilter>
            size="xs"
            value={range}
            onChange={setRange}
            items={[
              { id: "atm10", label: "ATM ±10%" },
              { id: "atm20", label: "ATM ±20%" },
              { id: "all", label: "Все" },
            ]}
          />
        </div>
      </div>

      {/* Main Workspace */}
      <div className="flex min-h-0 flex-1 gap-1 overflow-hidden">
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
          {loading ? (
            <div className="p-3">
              <TableSkeleton rows={12} columns={9} />
            </div>
          ) : subTab === "chain" ? (
            <div className="flex min-h-0 flex-1 flex-col overflow-auto">
              <table className="w-full border-collapse text-[11px]">
                <thead className="sticky top-0 z-10 bg-[var(--bg-toolbar)] text-[10px] uppercase tracking-wider text-[var(--text-secondary)]">
                  <tr className="border-b border-[var(--border-subtle)]">
                    <th
                      colSpan={7}
                      title="CALL-опционы — право купить актив по цене страйка до экспирации"
                      className="cursor-help border-r border-[var(--border-subtle)] py-1 text-center font-semibold text-[var(--color-profit)]"
                    >
                      <span className="underline decoration-dotted underline-offset-2">Коллы (CALL)</span>
                    </th>
                    <th
                      title="STRIKE (Страйк) — фиксированная цена исполнения опционного контракта"
                      className="cursor-help border-r border-[var(--border-subtle)] py-1 text-center font-semibold text-[var(--text-primary)]"
                    >
                      <span className="underline decoration-dotted underline-offset-2">STRIKE</span>
                    </th>
                    <th
                      colSpan={7}
                      title="PUT-опционы — право продать актив по цене страйка до экспирации"
                      className="cursor-help py-1 text-center font-semibold text-[var(--color-loss)]"
                    >
                      <span className="underline decoration-dotted underline-offset-2">Путы (PUT)</span>
                    </th>
                  </tr>
                  <tr className="border-b border-[var(--border-subtle)] font-mono">
                    <th
                      title="Open Interest (OI) — общее число открытых, не закрытых контрактов на этом страйке"
                      className="cursor-help px-2 py-1 text-right"
                    >
                      <span className="underline decoration-dotted underline-offset-2">OI</span>
                    </th>
                    <th
                      title="Volume (Vol) — объём проторгованных контрактов за текущую торговую сессию"
                      className="cursor-help px-2 py-1 text-right"
                    >
                      <span className="underline decoration-dotted underline-offset-2">Vol</span>
                    </th>
                    <th
                      title="Delta (Δ) — изменение цены опциона при движении базового актива на $1 (ориентир вероятности ITM)"
                      className="cursor-help px-2 py-1 text-right"
                    >
                      <span className="underline decoration-dotted underline-offset-2">Delta</span>
                    </th>
                    <th
                      title="Implied Volatility (IV %) — подразумеваемая годовая волатильность, заложенная рынком в премию"
                      className="cursor-help px-2 py-1 text-right"
                    >
                      <span className="underline decoration-dotted underline-offset-2">IV %</span>
                    </th>
                    <th title="Bid — лучшая цена покупки опциона в стакане" className="cursor-help px-2 py-1 text-right">
                      Bid
                    </th>
                    <th title="Ask — лучшая цена продажи опциона в стакане" className="cursor-help px-2 py-1 text-right">
                      Ask
                    </th>
                    <th
                      title="Mark — справедливая расчётная цена опциона"
                      className="cursor-help border-r border-[var(--border-subtle)] px-2 py-1 text-right"
                    >
                      Mark
                    </th>
                    <th
                      title="Цена исполнения опциона (Страйк)"
                      className="cursor-help border-r border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-center"
                    >
                      Цена
                    </th>
                    <th title="Mark — справедливая расчётная цена опциона" className="cursor-help px-2 py-1 text-right">
                      Mark
                    </th>
                    <th title="Bid — лучшая цена покупки опциона в стакане" className="cursor-help px-2 py-1 text-right">
                      Bid
                    </th>
                    <th title="Ask — лучшая цена продажи опциона в стакане" className="cursor-help px-2 py-1 text-right">
                      Ask
                    </th>
                    <th
                      title="Implied Volatility (IV %) — подразумеваемая годовая волатильность, заложенная рынком в премию"
                      className="cursor-help px-2 py-1 text-right"
                    >
                      <span className="underline decoration-dotted underline-offset-2">IV %</span>
                    </th>
                    <th
                      title="Delta (Δ) — изменение цены опциона при движении базового актива на $1 (отрицательная для Put)"
                      className="cursor-help px-2 py-1 text-right"
                    >
                      <span className="underline decoration-dotted underline-offset-2">Delta</span>
                    </th>
                    <th
                      title="Volume (Vol) — объём проторгованных контрактов за текущую торговую сессию"
                      className="cursor-help px-2 py-1 text-right"
                    >
                      <span className="underline decoration-dotted underline-offset-2">Vol</span>
                    </th>
                    <th
                      title="Open Interest (OI) — общее число открытых, не закрытых контрактов на этом страйке"
                      className="cursor-help px-2 py-1 text-right"
                    >
                      <span className="underline decoration-dotted underline-offset-2">OI</span>
                    </th>
                  </tr>
                </thead>
                <tbody className="font-mono tabular-nums">
                  {(() => {
                    const rows = chain?.rows || [];
                    const spot = chain?.spot || 0;
                    let atmStrike: number | null = null;
                    if (spot > 0 && rows.length > 0) {
                      let bestDiff = Infinity;
                      for (const r of rows) {
                        const d = Math.abs(r.strike - spot);
                        if (d < bestDiff) {
                          bestDiff = d;
                          atmStrike = r.strike;
                        }
                      }
                    }
                    return rows.map((row) => {
                      const callItm = row.strike < spot;
                      const putItm = row.strike > spot;
                      const isAtm = atmStrike !== null && row.strike === atmStrike;
                      const c = row.call;
                      const p = row.put;
                      const callSel = selectedContract?.contract_symbol === c?.contract_symbol && !!c;
                      const putSel = selectedContract?.contract_symbol === p?.contract_symbol && !!p;
                      return (
                        <tr
                          key={row.strike}
                          className={`h-[29px] border-b ${
                            isAtm
                              ? "border-y border-[var(--color-warning)]/75 bg-[var(--color-warning)]/[0.06]"
                              : "border-[var(--border-subtle)]/60"
                          }`}
                        >
                          {/* CALL SIDE */}
                          <td
                            onClick={() => c && setSelectedContract(c)}
                            className={`cursor-pointer px-2 text-right text-[var(--text-secondary)] ${callItm ? "bg-[var(--bg-flash-up)]/45" : ""} ${callSel ? "ring-1 ring-inset ring-[var(--color-primary)]" : ""}`}
                          >
                            {c ? fmtNum(c.open_interest, 0) : "—"}
                          </td>
                          <td
                            onClick={() => c && setSelectedContract(c)}
                            className={`cursor-pointer px-2 text-right text-[var(--text-secondary)] ${callItm ? "bg-[var(--bg-flash-up)]/45" : ""}`}
                          >
                            {c ? fmtNum(c.volume, 0) : "—"}
                          </td>
                          <td
                            onClick={() => c && setSelectedContract(c)}
                            className={`cursor-pointer px-2 text-right text-[var(--color-profit)] ${callItm ? "bg-[var(--bg-flash-up)]/45" : ""}`}
                          >
                            {c ? fmtNum(c.delta, 2) : "—"}
                          </td>
                          <td
                            onClick={() => c && setSelectedContract(c)}
                            className={`cursor-pointer px-2 text-right text-[var(--text-secondary)] ${callItm ? "bg-[var(--bg-flash-up)]/45" : ""}`}
                          >
                            {c ? `${fmtNum(c.iv, 1)}%` : "—"}
                          </td>
                          <td
                            onClick={() => c && setSelectedContract(c)}
                            className={`cursor-pointer px-2 text-right ${callItm ? "bg-[var(--bg-flash-up)]/45" : ""}`}
                          >
                            {c ? fmtUsd(c.bid) : "—"}
                          </td>
                          <td
                            onClick={() => c && setSelectedContract(c)}
                            className={`cursor-pointer px-2 text-right ${callItm ? "bg-[var(--bg-flash-up)]/45" : ""}`}
                          >
                            {c ? fmtUsd(c.ask) : "—"}
                          </td>
                          <td
                            onClick={() => c && setSelectedContract(c)}
                            className={`cursor-pointer border-r border-[var(--border-subtle)] px-2 text-right font-semibold text-[var(--text-primary)] ${callItm ? "bg-[var(--bg-flash-up)]/45" : ""}`}
                          >
                            {c ? fmtUsd(c.mark) : "—"}
                          </td>

                          {/* STRIKE */}
                          <td
                            className={`border-r border-[var(--border-subtle)] px-2.5 text-center font-semibold ${
                              isAtm
                                ? "bg-[var(--color-warning)]/15 text-[var(--color-warning)]"
                                : "bg-[var(--bg-toolbar)] text-[var(--text-primary)]"
                            }`}
                          >
                            <span className="inline-flex items-center justify-center gap-1 tabular-nums">
                              <span>{fmtNum(row.strike, row.strike >= 1000 ? 0 : 2)}</span>
                              {isAtm ? (
                                <span className="rounded-[2px] border border-[var(--color-warning)]/60 bg-[var(--color-warning)]/20 px-1 text-[9px] font-bold tracking-wider text-[var(--color-warning)]">
                                  ATM
                                </span>
                              ) : null}
                            </span>
                          </td>

                        {/* PUT SIDE */}
                        <td
                          onClick={() => p && setSelectedContract(p)}
                          className={`cursor-pointer px-2 text-right font-semibold text-[var(--text-primary)] ${putItm ? "bg-[var(--bg-flash-down)]/45" : ""} ${putSel ? "ring-1 ring-inset ring-[var(--color-primary)]" : ""}`}
                        >
                          {p ? fmtUsd(p.mark) : "—"}
                        </td>
                        <td
                          onClick={() => p && setSelectedContract(p)}
                          className={`cursor-pointer px-2 text-right ${putItm ? "bg-[var(--bg-flash-down)]/45" : ""}`}
                        >
                          {p ? fmtUsd(p.bid) : "—"}
                        </td>
                        <td
                          onClick={() => p && setSelectedContract(p)}
                          className={`cursor-pointer px-2 text-right ${putItm ? "bg-[var(--bg-flash-down)]/45" : ""}`}
                        >
                          {p ? fmtUsd(p.ask) : "—"}
                        </td>
                        <td
                          onClick={() => p && setSelectedContract(p)}
                          className={`cursor-pointer px-2 text-right text-[var(--text-secondary)] ${putItm ? "bg-[var(--bg-flash-down)]/45" : ""}`}
                        >
                          {p ? `${fmtNum(p.iv, 1)}%` : "—"}
                        </td>
                        <td
                          onClick={() => p && setSelectedContract(p)}
                          className={`cursor-pointer px-2 text-right text-[var(--color-loss)] ${putItm ? "bg-[var(--bg-flash-down)]/45" : ""}`}
                        >
                          {p ? fmtNum(p.delta, 2) : "—"}
                        </td>
                        <td
                          onClick={() => p && setSelectedContract(p)}
                          className={`cursor-pointer px-2 text-right text-[var(--text-secondary)] ${putItm ? "bg-[var(--bg-flash-down)]/45" : ""}`}
                        >
                          {p ? fmtNum(p.volume, 0) : "—"}
                        </td>
                        <td
                          onClick={() => p && setSelectedContract(p)}
                          className={`cursor-pointer px-2 text-right text-[var(--text-secondary)] ${putItm ? "bg-[var(--bg-flash-down)]/45" : ""}`}
                        >
                          {p ? fmtNum(p.open_interest, 0) : "—"}
                        </td>
                      </tr>
                    );
                  });
                  })()}
                </tbody>
              </table>
            </div>
          ) : subTab === "volatility" ? (
            <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-auto p-2.5">
              {/* KPI Strip */}
              <div className="grid grid-cols-2 gap-1.5 md:grid-cols-5">
                <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2.5 py-2">
                  <div className="text-[10px] uppercase text-[var(--text-secondary)]">Max Pain</div>
                  <div className="font-mono text-[15px] font-semibold text-[var(--color-warning)] tabular-nums">
                    {chain?.analytics?.max_pain_strike ? fmtUsd(chain.analytics.max_pain_strike, 0) : "—"}
                  </div>
                </div>
                <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2.5 py-2">
                  <div className="text-[10px] uppercase text-[var(--text-secondary)]">Put/Call Ratio (OI)</div>
                  <div className="font-mono text-[15px] font-semibold text-[var(--text-primary)] tabular-nums">
                    {fmtNum(chain?.analytics?.pcr_oi, 3)}
                  </div>
                </div>
                <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2.5 py-2">
                  <div className="text-[10px] uppercase text-[var(--text-secondary)]">Put/Call Ratio (Vol)</div>
                  <div className="font-mono text-[15px] font-semibold text-[var(--text-primary)] tabular-nums">
                    {fmtNum(chain?.analytics?.pcr_volume, 3)}
                  </div>
                </div>
                <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2.5 py-2">
                  <div className="text-[10px] uppercase text-[var(--text-secondary)]">Net GEX</div>
                  <div
                    className={`font-mono text-[15px] font-semibold tabular-nums ${
                      (chain?.analytics?.net_gex_total || 0) >= 0 ? "text-[var(--color-profit)]" : "text-[var(--color-loss)]"
                    }`}
                  >
                    {fmtUsd(chain?.analytics?.net_gex_total, 0)}
                  </div>
                </div>
                <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2.5 py-2">
                  <div className="text-[10px] uppercase text-[var(--text-secondary)]">Call / Put OI</div>
                  <div className="font-mono text-[13px] font-semibold text-[var(--text-primary)] tabular-nums">
                    {fmtNum(chain?.analytics?.call_oi_total, 0)} / {fmtNum(chain?.analytics?.put_oi_total, 0)}
                  </div>
                </div>
              </div>

              {/* Charts Grid */}
              <div className="grid grid-cols-1 gap-2 lg:grid-cols-2">
                <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2">
                  <div className="mb-1 text-[11px] font-semibold text-[var(--text-primary)]">
                    IV Smile / Skew ({chain?.symbol} · {chain?.selected_expiry})
                  </div>
                  <EChartBox option={ivSmileOption} height={240} />
                </div>
                <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2">
                  <div className="mb-1 text-[11px] font-semibold text-[var(--text-primary)]">
                    Gamma Exposure (GEX) по страйкам
                  </div>
                  <EChartBox option={gexOption} height={240} />
                </div>
              </div>

              {/* Live DVOL / FRED Volatility Indices Strip */}
              <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2">
                <div className="mb-1.5 text-[11px] font-semibold text-[var(--text-primary)]">
                  Индексы волатильности (Deribit Live DVOL & FRED EOD)
                </div>
                <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-4 lg:grid-cols-8">
                  {volIndices.map((vi) => (
                    <div
                      key={vi.code}
                      className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2 py-1.5"
                    >
                      <div className="flex items-center justify-between gap-1">
                        <span className="font-mono text-[10.5px] font-semibold text-[var(--text-primary)]">{vi.code}</span>
                        <FreshPill tag={vi.freshness} />
                      </div>
                      <div className="mt-0.5 font-mono text-[13px] font-semibold text-[var(--text-primary)] tabular-nums">
                        {fmtNum(vi.value, 2)}
                      </div>
                      <div
                        className={`font-mono text-[10px] tabular-nums ${
                          vi.change_pct >= 0 ? "text-[var(--color-profit)]" : "text-[var(--color-loss)]"
                        }`}
                      >
                        {vi.change_pct >= 0 ? "+" : ""}
                        {fmtNum(vi.change_pct, 2)}%
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          ) : (
            /* Strategy Payoff Builder */
            <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-auto p-2.5">
              {/* 1-Click Templates */}
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-[11px] font-medium text-[var(--text-secondary)]">Шаблоны:</span>
                {[
                  ["long_call", "Long Call"],
                  ["long_put", "Long Put"],
                  ["covered_call", "Covered Call"],
                  ["csp", "Cash-Secured Put"],
                  ["bull_call", "Bull Call Spread"],
                  ["straddle", "Straddle"],
                  ["iron_condor", "Iron Condor"],
                ].map(([id, label]) => (
                  <button
                    key={id}
                    type="button"
                    onClick={() => applyTemplate(id)}
                    className="ht-pressable rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2 py-1 text-[11px] font-medium text-[var(--text-primary)] hover:border-[var(--color-primary)]"
                  >
                    {label}
                  </button>
                ))}
                <button
                  type="button"
                  onClick={() =>
                    setLegs((prev) => [
                      ...prev,
                      {
                        id: `${Date.now()}`,
                        option_type: "call",
                        side: "long",
                        strike: chain?.spot || 100,
                        premium: 5,
                        qty: 1,
                        iv: 30,
                        dte_days: 30,
                        multiplier: chain?.asset_class === "crypto" ? 1 : 100,
                      },
                    ])
                  }
                  className="ht-pressable ml-auto inline-flex items-center gap-1 rounded-[4px] border border-[var(--color-primary)] bg-[var(--bg-toolbar)] px-2 py-1 text-[11px] font-medium text-[var(--color-primary)]"
                >
                  <Plus className="size-3.5" /> Нога
                </button>
              </div>

              {/* Payoff KPIs & Net Greeks */}
              <div className="grid grid-cols-2 gap-1.5 md:grid-cols-6">
                <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2.5 py-1.5">
                  <div className="text-[10px] text-[var(--text-secondary)]">Макс. прибыль</div>
                  <div className="font-mono text-[13px] font-semibold text-[var(--color-profit)] tabular-nums">
                    {payoff ? fmtUsd(payoff.max_profit) : "—"}
                  </div>
                </div>
                <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2.5 py-1.5">
                  <div className="text-[10px] text-[var(--text-secondary)]">Макс. убыток</div>
                  <div className="font-mono text-[13px] font-semibold text-[var(--color-loss)] tabular-nums">
                    {payoff ? fmtUsd(payoff.max_loss) : "—"}
                  </div>
                </div>
                <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2.5 py-1.5">
                  <div className="text-[10px] text-[var(--text-secondary)]">Безубыток (BE)</div>
                  <div className="font-mono text-[12px] font-semibold text-[var(--text-primary)] tabular-nums">
                    {payoff?.breakevens?.length ? payoff.breakevens.map((b) => fmtUsd(b, 1)).join(" / ") : "—"}
                  </div>
                </div>
                <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2.5 py-1.5">
                  <div className="text-[10px] text-[var(--text-secondary)]">Net Delta</div>
                  <div className="font-mono text-[13px] font-semibold text-[var(--text-primary)] tabular-nums">
                    {payoff ? fmtNum(payoff.net_greeks.delta, 3) : "—"}
                  </div>
                </div>
                <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2.5 py-1.5">
                  <div className="text-[10px] text-[var(--text-secondary)]">Theta / день</div>
                  <div className="font-mono text-[13px] font-semibold text-[var(--color-warning)] tabular-nums">
                    {payoff ? fmtUsd(payoff.net_greeks.theta, 2) : "—"}
                  </div>
                </div>
                <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2.5 py-1.5">
                  <div className="text-[10px] text-[var(--text-secondary)]">Net Vega / Gamma</div>
                  <div className="font-mono text-[12px] font-semibold text-[var(--text-primary)] tabular-nums">
                    {payoff ? `${fmtNum(payoff.net_greeks.vega, 2)} / ${fmtNum(payoff.net_greeks.gamma, 4)}` : "—"}
                  </div>
                </div>
              </div>

              {/* Payoff Chart */}
              <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2">
                {payoffLoading && !payoff ? (
                  <TableSkeleton rows={4} columns={4} />
                ) : (
                  <EChartBox option={payoffOption} height={240} />
                )}
              </div>

              {/* Legs Table */}
              <div className="overflow-auto rounded-[4px] border border-[var(--border-subtle)]">
                <table className="w-full border-collapse text-[11px]">
                  <thead className="bg-[var(--bg-toolbar)] text-[10px] uppercase text-[var(--text-secondary)]">
                    <tr className="border-b border-[var(--border-subtle)]">
                      <th className="px-2 py-1 text-left">Тип</th>
                      <th className="px-2 py-1 text-left">Сторона</th>
                      <th className="px-2 py-1 text-right">Страйк</th>
                      <th className="px-2 py-1 text-right">Премия ($)</th>
                      <th className="px-2 py-1 text-right">Кол-во</th>
                      <th className="px-2 py-1 text-right">IV %</th>
                      <th className="px-2 py-1 text-right">DTE</th>
                      <th className="px-2 py-1 text-right"></th>
                    </tr>
                  </thead>
                  <tbody className="font-mono tabular-nums">
                    {legs.map((leg) => (
                      <tr key={leg.id} className="border-b border-[var(--border-subtle)]/60">
                        <td className="px-2 py-1">
                          <select
                            value={leg.option_type}
                            onChange={(e) =>
                              setLegs((prev) =>
                                prev.map((l) => (l.id === leg.id ? { ...l, option_type: e.target.value as StrategyLeg["option_type"] } : l)),
                              )
                            }
                            className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-0.5 text-[11px] text-[var(--text-primary)]"
                          >
                            <option value="call">Call</option>
                            <option value="put">Put</option>
                            <option value="stock">Актив</option>
                          </select>
                        </td>
                        <td className="px-2 py-1">
                          <select
                            value={leg.side}
                            onChange={(e) =>
                              setLegs((prev) =>
                                prev.map((l) => (l.id === leg.id ? { ...l, side: e.target.value as "long" | "short" } : l)),
                              )
                            }
                            className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-0.5 text-[11px] text-[var(--text-primary)]"
                          >
                            <option value="long">Long</option>
                            <option value="short">Short</option>
                          </select>
                        </td>
                        <td className="px-2 py-1 text-right">
                          <input
                            type="number"
                            value={leg.strike}
                            onChange={(e) =>
                              setLegs((prev) => prev.map((l) => (l.id === leg.id ? { ...l, strike: Number(e.target.value) || 0 } : l)))
                            }
                            className="w-24 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-0.5 text-right text-[11px]"
                          />
                        </td>
                        <td className="px-2 py-1 text-right">
                          <input
                            type="number"
                            step="0.1"
                            value={leg.premium}
                            onChange={(e) =>
                              setLegs((prev) => prev.map((l) => (l.id === leg.id ? { ...l, premium: Number(e.target.value) || 0 } : l)))
                            }
                            className="w-20 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-0.5 text-right text-[11px]"
                          />
                        </td>
                        <td className="px-2 py-1 text-right">
                          <input
                            type="number"
                            min="1"
                            value={leg.qty}
                            onChange={(e) =>
                              setLegs((prev) => prev.map((l) => (l.id === leg.id ? { ...l, qty: Math.max(1, Number(e.target.value) || 1) } : l)))
                            }
                            className="w-16 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-0.5 text-right text-[11px]"
                          />
                        </td>
                        <td className="px-2 py-1 text-right">
                          <input
                            type="number"
                            value={leg.iv}
                            onChange={(e) =>
                              setLegs((prev) => prev.map((l) => (l.id === leg.id ? { ...l, iv: Number(e.target.value) || 1 } : l)))
                            }
                            className="w-16 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-0.5 text-right text-[11px]"
                          />
                        </td>
                        <td className="px-2 py-1 text-right">
                          <input
                            type="number"
                            value={leg.dte_days}
                            onChange={(e) =>
                              setLegs((prev) => prev.map((l) => (l.id === leg.id ? { ...l, dte_days: Math.max(1, Number(e.target.value) || 1) } : l)))
                            }
                            className="w-14 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-0.5 text-right text-[11px]"
                          />
                        </td>
                        <td className="px-2 py-1 text-right">
                          <button
                            type="button"
                            onClick={() => setLegs((prev) => prev.filter((l) => l.id !== leg.id))}
                            className="rounded-[4px] p-1 text-[var(--text-secondary)] hover:text-[var(--color-loss)]"
                            title="Удалить ногу"
                          >
                            <Trash2 className="size-3.5" />
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>

        {/* Right-side SplitViewInspector for selected option contract */}
        <SplitViewInspector
          open={Boolean(selectedContract)}
          onClose={() => setSelectedContract(null)}
          title={selectedContract?.contract_symbol || "Контракт"}
          subtitle={
            selectedContract
              ? `${selectedContract.option_type.toUpperCase()} · Страйк ${fmtUsd(selectedContract.strike, 2)} · Экспирация ${selectedContract.expiration_date} (${selectedContract.dte} дн.)`
              : ""
          }
          badge={selectedContract ? `${selectedContract.option_type.toUpperCase()}` : undefined}
          icon={selectedContract ? <AssetIcon symbol={selectedContract.underlying} size={20} /> : undefined}
          assetSymbol={selectedContract?.underlying}
          width={360}
        >
          {selectedContract ? (
            <div className="flex flex-col gap-3 p-3 text-[11.5px]">
              <div className="flex flex-wrap gap-1.5">
                <FreshPill tag={selectedContract.field_freshness?.quotes} prefix="Котировки" />
                <FreshPill tag={selectedContract.field_freshness?.open_interest} prefix="OI" />
                {selectedContract.bybit_live_oi ? (
                  <FreshPill tag="live" prefix={`Bybit OI ${fmtNum(selectedContract.bybit_live_oi, 0)}`} />
                ) : null}
              </div>

              <div className="grid grid-cols-3 gap-1.5 font-mono tabular-nums">
                <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] p-2">
                  <div className="text-[10px] text-[var(--text-secondary)]">Bid</div>
                  <div className="font-semibold text-[var(--text-primary)]">{fmtUsd(selectedContract.bid)}</div>
                </div>
                <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] p-2">
                  <div className="text-[10px] text-[var(--text-secondary)]">Mark</div>
                  <div className="font-semibold text-[var(--color-primary)]">{fmtUsd(selectedContract.mark)}</div>
                </div>
                <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] p-2">
                  <div className="text-[10px] text-[var(--text-secondary)]">Ask</div>
                  <div className="font-semibold text-[var(--text-primary)]">{fmtUsd(selectedContract.ask)}</div>
                </div>
              </div>

              {/* Human-readable Russian Contract Explanation */}
              {(() => {
                const spotPx = chain?.spot || 0;
                const isCall = selectedContract.option_type === "call";
                const prem = selectedContract.mark || selectedContract.ask || 0;
                const mult = selectedContract.multiplier || (chain?.asset_class === "crypto" ? 1 : 100);
                const breakeven = isCall ? selectedContract.strike + prem : selectedContract.strike - prem;
                const distPct = spotPx > 0 ? ((breakeven - spotPx) / spotPx) * 100 : 0;
                const moneynessPct = spotPx > 0 ? Math.abs(selectedContract.strike - spotPx) / spotPx : 1;
                const moneyness =
                  moneynessPct <= 0.015
                    ? { code: "ATM", label: "Около денег (ATM)", color: "var(--color-warning)" }
                    : (isCall && selectedContract.strike < spotPx) || (!isCall && selectedContract.strike > spotPx)
                      ? { code: "ITM", label: "В деньгах (ITM)", color: "var(--color-profit)" }
                      : { code: "OTM", label: "Вне денег (OTM)", color: "var(--text-secondary)" };
                const maxRiskUsd = prem * mult;

                return (
                  <div className="space-y-1.5 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2.5 text-[11px]">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[10.5px] font-semibold uppercase tracking-wide text-[var(--text-secondary)]">
                        Расшифровка контракта
                      </span>
                      <span
                        className="rounded-[2px] border px-1.5 py-0.5 font-mono text-[10px] font-semibold"
                        style={{ color: moneyness.color, borderColor: moneyness.color }}
                      >
                        {moneyness.label}
                      </span>
                    </div>
                    <p className="text-[11px] leading-relaxed text-[var(--text-secondary)]">
                      {isCall
                        ? `Ставка на рост ${selectedContract.underlying}: для прибыли цена к ${selectedContract.expiration_date} должна быть выше ${fmtUsd(breakeven, 2)} (${distPct >= 0 ? "+" : ""}${distPct.toFixed(1)}% от спота).`
                        : `Ставка на падение / хедж ${selectedContract.underlying}: для прибыли цена к ${selectedContract.expiration_date} должна быть ниже ${fmtUsd(breakeven, 2)} (${distPct >= 0 ? "+" : ""}${distPct.toFixed(1)}% от спота).`}
                    </p>
                    <div className="grid grid-cols-2 gap-y-1 border-t border-[var(--border-subtle)] pt-1.5 font-mono tabular-nums">
                      <span className="text-[var(--text-secondary)]">Точка безубыточности</span>
                      <span className="text-right font-semibold text-[var(--text-primary)]">
                        {fmtUsd(breakeven, 2)} ({distPct >= 0 ? "+" : ""}
                        {distPct.toFixed(1)}%)
                      </span>
                      <span className="text-[var(--text-secondary)]">Макс. риск (Long × {mult})</span>
                      <span className="text-right font-semibold text-[var(--color-loss)]">{fmtUsd(maxRiskUsd, 2)}</span>
                    </div>
                  </div>
                );
              })()}

              {/* All 5 Greeks */}
              <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] p-2.5">
                <div className="mb-1.5 text-[10.5px] font-semibold uppercase tracking-wide text-[var(--text-secondary)]">
                  Греки (Black-Scholes-Merton)
                </div>
                <div className="grid grid-cols-2 gap-y-1 font-mono text-[11px] tabular-nums">
                  <span className="text-[var(--text-secondary)]">Delta (Δ)</span>
                  <span className="text-right font-semibold text-[var(--text-primary)]">{fmtNum(selectedContract.delta, 4)}</span>
                  <span className="text-[var(--text-secondary)]">Gamma (Γ)</span>
                  <span className="text-right text-[var(--text-primary)]">{fmtNum(selectedContract.gamma, 5)}</span>
                  <span className="text-[var(--text-secondary)]">Theta (Θ / день)</span>
                  <span className="text-right text-[var(--color-loss)]">{fmtUsd(selectedContract.theta, 3)}</span>
                  <span className="text-[var(--text-secondary)]">Vega (ν / 1%)</span>
                  <span className="text-right text-[var(--text-primary)]">{fmtNum(selectedContract.vega, 4)}</span>
                  <span className="text-[var(--text-secondary)]">Rho (ρ / 1%)</span>
                  <span className="text-right text-[var(--text-primary)]">{fmtNum(selectedContract.rho, 4)}</span>
                  <span className="text-[var(--text-secondary)]">IV %</span>
                  <span className="text-right font-semibold text-[var(--color-warning)]">{fmtNum(selectedContract.iv, 2)}%</span>
                  <span className="text-[var(--text-secondary)]">Безубыток</span>
                  <span className="text-right font-semibold text-[var(--text-primary)]">
                    {fmtUsd(
                      selectedContract.option_type === "call"
                        ? selectedContract.strike + selectedContract.mark
                        : selectedContract.strike - selectedContract.mark,
                    )}
                  </span>
                </div>
              </div>

              <div className="flex flex-col gap-1.5">
                <button
                  type="button"
                  onClick={() => handleAddContractToBuilder(selectedContract, "long")}
                  className="ht-pressable w-full rounded-[4px] border border-[var(--color-primary)] bg-[var(--color-primary)] px-3 py-1.5 text-[11.5px] font-medium text-white"
                >
                  Добавить в конструктор стратегий
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setAddPremium(String(selectedContract.mark || 1));
                    setAddQty("1");
                    setAddSide("long");
                    setPortfolioModalOpen(true);
                  }}
                  className="ht-pressable w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-3 py-1.5 text-[11.5px] font-medium text-[var(--text-primary)] hover:border-[var(--border-active)]"
                >
                  Добавить в портфель
                </button>
              </div>
            </div>
          ) : null}
        </SplitViewInspector>
      </div>

      {/* Add Option Position to Portfolio Modal */}
      <TerminalModal
        open={portfolioModalOpen}
        onClose={() => setPortfolioModalOpen(false)}
        title="Добавить опцион в портфель"
        subtitle={selectedContract?.contract_symbol}
        size="sm"
      >
        <div
          className="flex flex-col gap-2.5 p-3 text-[12px]"
          onKeyDown={(e) => {
            if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
              e.preventDefault();
              void handleSaveToPortfolio();
            }
          }}
        >
          <div>
            <label className="mb-1 block text-[11px] text-[var(--text-secondary)]">Счёт (Брокер)</label>
            <DropSelect
              value={targetPortfolioId}
              onValueChange={setTargetPortfolioId}
              options={portfolios.map((p) => ({
                value: p.id,
                label: p.display_label || `${p.name} (${p.provider})`,
              }))}
              placeholder="Выберите счёт..."
            />
          </div>
          <div className="grid grid-cols-3 gap-2">
            <div>
              <label className="mb-1 block text-[11px] text-[var(--text-secondary)]">Сторона</label>
              <DropSelect
                value={addSide}
                onValueChange={(v) => setAddSide(v as "long" | "short")}
                options={[
                  { value: "long", label: "Long" },
                  { value: "short", label: "Short" },
                ]}
              />
            </div>
            <div>
              <label className="mb-1 block text-[11px] text-[var(--text-secondary)]">Контрактов</label>
              <input
                type="number"
                min="0.01"
                step="1"
                value={addQty}
                onChange={(e) => setAddQty(e.target.value)}
                className="w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 font-mono text-[12px] tabular-nums"
              />
            </div>
            <div>
              <label className="mb-1 block text-[11px] text-[var(--text-secondary)]">Премия ($)</label>
              <input
                type="number"
                step="0.01"
                value={addPremium}
                onChange={(e) => setAddPremium(e.target.value)}
                className="w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 font-mono text-[12px] tabular-nums"
              />
            </div>
          </div>
          {addMsg ? <div className="text-[11px] text-[var(--color-profit)]">{addMsg}</div> : null}
          <div className="flex justify-end gap-2 pt-1">
            <button
              type="button"
              onClick={() => setPortfolioModalOpen(false)}
              className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-3 py-1 text-[11.5px]"
            >
              Отмена
            </button>
            <button
              type="button"
              disabled={addSaving || !targetPortfolioId}
              onClick={() => void handleSaveToPortfolio()}
              className="rounded-[4px] border border-[var(--color-primary)] bg-[var(--color-primary)] px-3 py-1 text-[11.5px] font-medium text-white disabled:opacity-50"
            >
              {addSaving ? "Сохранение..." : "Сохранить (⌘Enter)"}
            </button>
          </div>
        </div>
      </TerminalModal>
    </div>
  );
}
