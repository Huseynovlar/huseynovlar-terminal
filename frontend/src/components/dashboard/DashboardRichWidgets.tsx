import { useCallback, useEffect, useState } from "react";

import { Link, useNavigate } from "@tanstack/react-router";
import {
  Activity,
  Anchor,
  Bell,
  Coins,
  Cpu,
  Flame,
  Gauge,
  Landmark,
  Play,
  ShieldAlert,
  Terminal,
  Wallet,
} from "lucide-react";

import { AssetIcon, LivePriceCell, TerminalSkeleton } from "@/components/core";
import { apiRequest } from "@/framework/api-client";
import type { LiveRowQuote } from "@/framework/use-market-list-stream";
import { formatAccountWithBroker } from "@/lib/account-label";
import { formatUsd } from "@/lib/format-currency";

function formatQuotePrice(symbol: string, px: number | undefined): string {
  if (!px || !Number.isFinite(px)) return "—";
  if (px >= 1000) return px.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  if (px >= 10) return px.toFixed(2);
  if (symbol.includes("JPY")) return px.toFixed(3);
  return px.toFixed(4);
}

/** Compact SVG sparkline for 24h rolling window */
function MiniSparkline({ data, positive }: { data: number[]; positive: boolean }) {
  if (!data || data.length < 2) {
    return <div className="h-9 w-full rounded-[2px] border border-dashed border-[var(--border-subtle)] bg-[var(--bg-workspace)]" />;
  }
  const min = Math.min(...data);
  const max = Math.max(...data);
  const span = max - min || 1;
  const w = 180;
  const h = 36;
  const pts = data
    .map((v, idx) => {
      const x = (idx / (data.length - 1)) * w;
      const y = h - 3 - ((v - min) / span) * (h - 6);
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(" ");
  const stroke = positive ? "var(--color-profit)" : "var(--color-loss)";
  return (
    <svg viewBox={`0 0 ${w} ${h}`} className="h-9 w-full overflow-visible" preserveAspectRatio="none">
      <polyline fill="none" stroke={stroke} strokeWidth="1.6" strokeLinejoin="round" strokeLinecap="round" points={pts} />
    </svg>
  );
}

/** 1. Redesigned Single Ticker KPI Widget (live price, 24h %, High/Low, AssetIcon, 24h Sparkline) */
export function TickerKpiWidget({
  symbol,
  customTitle,
  quote,
  fallbackPrice,
  fallbackPct,
}: {
  symbol: string;
  customTitle?: string;
  quote?: LiveRowQuote;
  fallbackPrice?: number;
  fallbackPct?: number;
}) {
  const navigate = useNavigate();
  const px = quote?.price ?? fallbackPrice ?? 0;
  const pct = quote?.changePct ?? fallbackPct ?? null;
  const high = quote?.high24h ?? null;
  const low = quote?.low24h ?? null;
  const spark = quote?.spark ?? [];
  const pos = (pct ?? 0) >= 0;

  return (
    <div
      role="button"
      tabIndex={0}
      onClick={() => void navigate({ to: "/markets/$symbol", params: { symbol } })}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          void navigate({ to: "/markets/$symbol", params: { symbol } });
        }
      }}
      className={`flex h-full cursor-pointer flex-col justify-between gap-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 transition-colors hover:border-[var(--color-primary)] ${
        quote?.flash === "bull" ? "bg-[var(--bg-flash-up)]" : quote?.flash === "bear" ? "bg-[var(--bg-flash-down)]" : ""
      }`}
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <AssetIcon symbol={symbol} size={22} />
          <div className="min-w-0">
            <div className="truncate font-mono text-[12px] font-semibold text-[var(--text-primary)]">
              {customTitle || symbol}
            </div>
            <div className="font-mono text-[10px] text-[var(--text-secondary)]">{quote?.source || "24ч рынок"}</div>
          </div>
        </div>
        <span
          className={`shrink-0 rounded-[2px] border px-1.5 py-0.5 font-mono text-[10px] font-semibold tabular-nums ${
            pct === null
              ? "border-[var(--border-subtle)] bg-[var(--bg-workspace)] text-[var(--text-secondary)]"
              : pos
                ? "border-[var(--color-profit)]/40 bg-[var(--bg-flash-up)] text-[var(--color-profit)]"
                : "border-[var(--color-loss)]/40 bg-[var(--bg-flash-down)] text-[var(--color-loss)]"
          }`}
        >
          {pct === null ? "—" : `${pos ? "+" : ""}${pct.toFixed(2)}%`}
        </span>
      </div>

      <div className="flex items-baseline justify-between gap-2">
        <div className="font-mono text-[20px] font-bold tracking-tight text-[var(--text-primary)] tabular-nums">
          {px > 0 ? `$${formatQuotePrice(symbol, px)}` : "—"}
        </div>
        {high !== null && low !== null ? (
          <div className="text-right font-mono text-[10px] text-[var(--text-secondary)] tabular-nums">
            <div>H: {formatQuotePrice(symbol, high)}</div>
            <div>L: {formatQuotePrice(symbol, low)}</div>
          </div>
        ) : null}
      </div>

      <MiniSparkline data={spark} positive={pos} />
    </div>
  );
}

/** 2. Live Mini Console REPL Widget (`mini_console`) */
export function MiniConsoleWidget({ customTitle }: { customTitle?: string }) {
  const [cmd, setCmd] = useState("");
  const [busy, setBusy] = useState(false);
  const [lastCmd, setLastCmd] = useState<string>("STATUS");
  const [summary, setSummary] = useState<string>("Введите команду или нажмите чип быстрого запуска.");
  const [rows, setRows] = useState<Array<Record<string, unknown>>>([]);

  const runCommand = useCallback(async (input: string) => {
    const clean = input.trim();
    if (!clean) return;
    setBusy(true);
    setLastCmd(clean.toUpperCase());
    try {
      const res = await apiRequest<{
        summary?: string;
        title?: string;
        rows?: Array<Record<string, unknown>>;
        blocks?: Array<{ summary?: string; title?: string; rows?: Array<Record<string, unknown>> }>;
      }>("/pro-analytics/console/execute", {
        method: "POST",
        body: JSON.stringify({ command: clean }),
      });
      const firstBlock = res.blocks?.[0];
      setSummary(res.summary || firstBlock?.summary || res.title || firstBlock?.title || "Выполнено");
      setRows((res.rows || firstBlock?.rows || []).slice(0, 4));
    } catch {
      setSummary("Команда не вернула данных. Откройте полную консоль.");
      setRows([]);
    } finally {
      setBusy(false);
    }
  }, []);

  useEffect(() => {
    void runCommand("STATUS");
  }, [runCommand]);

  return (
    <div className="flex h-full flex-col justify-between gap-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-[0.05em] text-[var(--text-primary)]">
          <Terminal className="size-3.5 text-[var(--color-primary)]" />
          <span>{customTitle || "Мини-консоль REPL"}</span>
        </div>
        <Link to="/console" search={{ cmd: "", env: "all" }} className="text-[10.5px] text-[var(--color-primary)] hover:underline">
          Консоль →
        </Link>
      </div>

      <form
        onSubmit={(e) => {
          e.preventDefault();
          void runCommand(cmd);
          setCmd("");
        }}
        className="flex items-center gap-1.5"
      >
        <input
          type="text"
          value={cmd}
          onChange={(e) => setCmd(e.target.value)}
          placeholder="Команда (STATUS, DIVTOP, RISK)..."
          className="h-[var(--control-sm)] min-w-0 flex-1 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 font-mono text-[11px] text-[var(--text-primary)] outline-none focus:border-[var(--color-primary)]"
        />
        <button
          type="submit"
          disabled={busy}
          className="ht-pressable inline-flex h-[var(--control-sm)] items-center gap-1 rounded-[4px] border border-[var(--color-primary)] bg-[var(--color-primary)] px-2 text-[11px] font-medium text-white disabled:opacity-50"
        >
          <Play className="size-3" />
        </button>
      </form>

      <div className="flex flex-wrap gap-1">
        {["MORNING", "DIVTOP", "RISK", "COMEX"].map((chip) => (
          <button
            key={chip}
            type="button"
            onClick={() => void runCommand(chip)}
            className={`rounded-[2px] border px-1.5 py-0.5 font-mono text-[10px] font-medium transition-colors ${
              lastCmd === chip
                ? "border-[var(--color-primary)] bg-[var(--bg-toolbar)] text-[var(--color-primary)]"
                : "border-[var(--border-subtle)] bg-[var(--bg-workspace)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
            }`}
          >
            {chip}
          </button>
        ))}
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2 font-mono text-[10.5px] pro-scroll">
        <div className="text-[var(--text-secondary)]">&gt; {lastCmd}</div>
        <div className="mt-0.5 text-[var(--text-primary)]">{busy ? "Выполнение..." : summary}</div>
        {rows.length > 0 ? (
          <div className="mt-1.5 space-y-1 border-t border-[var(--border-subtle)] pt-1">
            {rows.map((r, idx) => {
              const vals = Object.values(r).slice(0, 3).map(String);
              return (
                <div key={idx} className="flex items-center justify-between gap-2 text-[10px] text-[var(--text-secondary)]">
                  <span className="truncate font-semibold text-[var(--text-primary)]">{vals[0]}</span>
                  <span className="truncate tabular-nums">{vals.slice(1).join(" · ")}</span>
                </div>
              );
            })}
          </div>
        ) : null}
      </div>
    </div>
  );
}

const NON_EQUITY_DCF_SYMBOLS = new Set([
  "XAUUSD", "XAGUSD", "BTCUSD", "ETHUSD", "SOLUSD", "EURUSD", "GBPUSD", "USDJPY", "USOIL", "UKOIL", "NG", "DXY",
]);

/** 3. SEC Valuation & Risk Widget (`sec_valuation_risk`) */
export function SecValuationRiskWidget({ customTitle, symbol = "AAPL" }: { customTitle?: string; symbol?: string }) {
  const equitySymbol = !symbol || NON_EQUITY_DCF_SYMBOLS.has(symbol.trim().toUpperCase()) ? "AAPL" : symbol.trim().toUpperCase();
  const [loading, setLoading] = useState(true);
  const [efts, setEfts] = useState<Array<{ form?: string; entity?: string; filed_at?: string; ticker?: string }>>([]);
  const [dcf, setDcf] = useState<{ ticker?: string; fair_value?: number; price?: number; upside_pct?: number; ftd_usd_m?: number; squeeze_score?: number } | null>(null);

  useEffect(() => {
    let active = true;
    Promise.allSettled([
      apiRequest<{ hits?: Array<{ form?: string; entity?: string; filed_at?: string; ticker?: string }> }>(
        "/institutional/efts?q=buyback&preset=all",
      ),
      apiRequest<{
        ticker?: string;
        fair_value_usd?: number;
        current_price_usd?: number;
        upside_pct?: number;
        short_squeeze?: { squeeze_score?: number; ftd_usd_m?: number };
      }>(`/pro-analytics/valuation/dcf/${encodeURIComponent(equitySymbol)}`),
    ]).then(([eftsRes, dcfRes]) => {
      if (!active) return;
      if (eftsRes.status === "fulfilled" && Array.isArray(eftsRes.value.hits)) {
        setEfts(eftsRes.value.hits.slice(0, 4));
      }
      if (dcfRes.status === "fulfilled") {
        setDcf({
          ticker: dcfRes.value.ticker || equitySymbol,
          fair_value: dcfRes.value.fair_value_usd,
          price: dcfRes.value.current_price_usd,
          upside_pct: dcfRes.value.upside_pct,
          squeeze_score: dcfRes.value.short_squeeze?.squeeze_score,
          ftd_usd_m: dcfRes.value.short_squeeze?.ftd_usd_m,
        });
      }
      setLoading(false);
    });
    return () => {
      active = false;
    };
  }, [equitySymbol]);

  return (
    <div className="flex h-full flex-col justify-between gap-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-[0.05em] text-[var(--text-primary)]">
          <ShieldAlert className="size-3.5 text-[var(--color-warning)]" />
          <span>{customTitle || "SEC Оценка, FTD и EFTS"}</span>
        </div>
        <Link
          to="/valuation"
          search={{ tab: "dcf", symbol: "AAPL", q: "", preset: "buyback" }}
          className="text-[10.5px] text-[var(--color-primary)] hover:underline"
        >
          SEC Desk →
        </Link>
      </div>

      {loading ? (
        <TerminalSkeleton height={110} />
      ) : (
        <div className="space-y-2">
          {dcf ? (
            <div className="grid grid-cols-3 gap-1.5 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2 font-mono text-[10.5px]">
              <div>
                <div className="text-[9.5px] text-[var(--text-secondary)]">DCF ({dcf.ticker})</div>
                <div className="font-semibold text-[var(--text-primary)] tabular-nums">
                  {dcf.fair_value ? formatUsd(dcf.fair_value) : "—"}
                </div>
              </div>
              <div>
                <div className="text-[9.5px] text-[var(--text-secondary)]">Потенциал</div>
                <div
                  className={`font-semibold tabular-nums ${
                    (dcf.upside_pct ?? 0) >= 0 ? "text-[var(--color-profit)]" : "text-[var(--color-loss)]"
                  }`}
                >
                  {dcf.upside_pct !== undefined ? `${dcf.upside_pct >= 0 ? "+" : ""}${dcf.upside_pct.toFixed(1)}%` : "—"}
                </div>
              </div>
              <div>
                <div className="text-[9.5px] text-[var(--text-secondary)]">Squeeze / FTD</div>
                <div className="font-semibold text-[var(--color-warning)] tabular-nums">
                  {dcf.squeeze_score !== undefined ? `${dcf.squeeze_score}/100` : "SEC Live"}
                </div>
              </div>
            </div>
          ) : null}

          <div className="space-y-1">
            <div className="text-[10px] font-medium uppercase text-[var(--text-secondary)]">Свежие подачи SEC EFTS</div>
            {efts.length === 0 ? (
              <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2 text-[11px] text-[var(--text-secondary)]">
                Откройте SEC Desk для полного сканера 10-K / 8-K / FTD.
              </div>
            ) : (
              efts.map((f, idx) => (
                <Link
                  key={idx}
                  to="/valuation"
                  search={{ tab: "efts", symbol: f.ticker || "AAPL", q: "", preset: "buyback" }}
                  className="flex items-center justify-between gap-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-2 py-1 text-[11px] hover:border-[var(--color-primary)]"
                >
                  <div className="flex min-w-0 items-center gap-1.5">
                    <span className="shrink-0 rounded-[2px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-1 font-mono text-[9.5px] font-semibold text-[var(--color-primary)]">
                      {f.form || "8-K"}
                    </span>
                    <span className="truncate text-[var(--text-primary)]">{f.entity || f.ticker || "SEC Filing"}</span>
                  </div>
                  <span className="shrink-0 font-mono text-[10px] text-[var(--text-secondary)] tabular-nums">
                    {(f.filed_at || "").slice(0, 10)}
                  </span>
                </Link>
              ))
            )}
          </div>
        </div>
      )}
    </div>
  );
}

/** 4. Commodities Pulse Widget (`commodities_pulse`) */
export function CommoditiesPulseWidget({
  customTitle,
  quotes,
}: {
  customTitle?: string;
  quotes: Record<string, LiveRowQuote>;
}) {
  const [desk, setDesk] = useState<{
    comex?: { gold_registered_moz?: number; silver_registered_moz?: number };
    gie_eu_gas?: { eu_fill_pct?: number };
  } | null>(null);

  useEffect(() => {
    let active = true;
    void apiRequest<typeof desk>("/pro-analytics/commodities/desk")
      .then((res) => {
        if (active) setDesk(res);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);

  const syms = ["USOIL", "UKOIL", "NG", "XAUUSD", "XAGUSD"];

  return (
    <div className="flex h-full flex-col justify-between gap-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-[0.05em] text-[var(--text-primary)]">
          <Flame className="size-3.5 text-[var(--color-warning)]" />
          <span>{customTitle || "Сырьевой пульс"}</span>
        </div>
        <Link to="/commodities" search={{ tab: "metals" }} className="text-[10.5px] text-[var(--color-primary)] hover:underline">
          Сырьё →
        </Link>
      </div>

      <div className="divide-y divide-[var(--border-subtle)] rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)]">
        {syms.map((sym) => {
          const q = quotes[sym];
          const pct = q?.changePct ?? 0;
          return (
            <Link
              key={sym}
              to="/markets/$symbol"
              params={{ symbol: sym }}
              className="flex items-center justify-between px-2 py-1 font-mono text-[11px] hover:bg-[var(--bg-toolbar)]"
            >
              <span className="flex items-center gap-1.5 font-semibold text-[var(--text-primary)]">
                <AssetIcon symbol={sym} size={16} />
                {sym}
              </span>
              <LivePriceCell
                symbol={sym}
                price={q?.price}
                formatted={formatQuotePrice(sym, q?.price)}
                className="text-[var(--text-secondary)]"
              />
              <span className={`tabular-nums ${pct >= 0 ? "text-[var(--color-profit)]" : "text-[var(--color-loss)]"}`}>
                {pct >= 0 ? "+" : ""}
                {pct.toFixed(2)}%
              </span>
            </Link>
          );
        })}
      </div>

      <div className="grid grid-cols-2 gap-1.5 font-mono text-[10.5px]">
        <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-2 py-1.5">
          <div className="text-[9.5px] text-[var(--text-secondary)]">COMEX Gold Reg.</div>
          <div className="font-semibold text-[var(--color-warning)] tabular-nums">
            {desk?.comex?.gold_registered_moz ? `${desk.comex.gold_registered_moz.toFixed(2)} Moz` : "—"}
          </div>
        </div>
        <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-2 py-1.5">
          <div className="text-[9.5px] text-[var(--text-secondary)]">ПХГ ЕС (AGSI+)</div>
          <div className="font-semibold text-[var(--color-primary)] tabular-nums">
            {desk?.gie_eu_gas?.eu_fill_pct ? `${desk.gie_eu_gas.eu_fill_pct.toFixed(1)}%` : "—"}
          </div>
        </div>
      </div>
    </div>
  );
}

/** 5. Dividend Income Widget (`dividend_income`) */
export function DividendIncomeWidget({ customTitle }: { customTitle?: string }) {
  const [loading, setLoading] = useState(true);
  const [stats, setStats] = useState<{
    annualUsd: number;
    monthlyUsd: number;
    avgYield: number;
    upcoming: Array<{ ticker: string; ex_date: string; yield_pct: number }>;
  }>({ annualUsd: 0, monthlyUsd: 0, avgYield: 0, upcoming: [] });

  useEffect(() => {
    let active = true;
    Promise.allSettled([
      apiRequest<{
        total_annual_usd?: number;
        avg_monthly_usd?: number;
      }>("/pro-analytics/dividends/calendar"),
      apiRequest<{
        items?: Array<{ ticker: string; ex_date?: string; yield_pct?: number }>;
      }>("/pro-analytics/dividends/screener?sort=yield_pct&dir=desc&limit=5"),
    ]).then(([calRes, scrRes]) => {
      if (!active) return;
      const annualUsd = calRes.status === "fulfilled" ? Number(calRes.value.total_annual_usd ?? 0) : 0;
      const monthlyUsd = calRes.status === "fulfilled" ? Number(calRes.value.avg_monthly_usd ?? annualUsd / 12) : 0;
      const rows = scrRes.status === "fulfilled" && Array.isArray(scrRes.value.items) ? scrRes.value.items : [];
      const avgYield =
        rows.length > 0 ? rows.reduce((acc, r) => acc + Number(r.yield_pct ?? 0), 0) / rows.length : 0;
      setStats({
        annualUsd,
        monthlyUsd,
        avgYield,
        upcoming: rows.slice(0, 3).map((r) => ({
          ticker: r.ticker,
          ex_date: r.ex_date || "Скоро",
          yield_pct: Number(r.yield_pct ?? 0),
        })),
      });
      setLoading(false);
    });
    return () => {
      active = false;
    };
  }, []);

  return (
    <div className="flex h-full flex-col justify-between gap-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-[0.05em] text-[var(--text-primary)]">
          <Coins className="size-3.5 text-[var(--color-profit)]" />
          <span>{customTitle || "Дивидендный доход"}</span>
        </div>
        <Link
          to="/dividends"
          search={{ tab: "screener", symbol: "SCHD", q: "", preset: "", sort: "yield_pct", dir: "desc", env: "all" }}
          className="text-[10.5px] text-[var(--color-primary)] hover:underline"
        >
          Дивиденды →
        </Link>
      </div>

      {loading ? (
        <TerminalSkeleton height={95} />
      ) : (
        <>
          <div className="grid grid-cols-3 gap-1.5 font-mono">
            <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2">
              <div className="text-[9.5px] text-[var(--text-secondary)]">В год</div>
              <div className="text-[12px] font-bold text-[var(--color-profit)] tabular-nums">{formatUsd(stats.annualUsd)}</div>
            </div>
            <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2">
              <div className="text-[9.5px] text-[var(--text-secondary)]">В месяц</div>
              <div className="text-[12px] font-bold text-[var(--text-primary)] tabular-nums">
                {formatUsd(stats.monthlyUsd)}
              </div>
            </div>
            <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2">
              <div className="text-[9.5px] text-[var(--text-secondary)]">Ср. Yield</div>
              <div className="text-[12px] font-bold text-[var(--color-primary)] tabular-nums">
                {stats.avgYield.toFixed(2)}%
              </div>
            </div>
          </div>

          <div className="space-y-1">
            {stats.upcoming.map((u) => (
              <Link
                key={u.ticker}
                to="/dividends"
                search={{ tab: "screener", symbol: u.ticker, q: "", preset: "", sort: "yield_pct", dir: "desc", env: "all" }}
                className="flex items-center justify-between rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-2 py-1 font-mono text-[11px] hover:border-[var(--color-primary)]"
              >
                <span className="flex items-center gap-1.5 font-semibold text-[var(--text-primary)]">
                  <AssetIcon symbol={u.ticker} size={14} />
                  {u.ticker}
                </span>
                <span className="text-[10px] text-[var(--text-secondary)]">Ex: {u.ex_date}</span>
                <span className="text-[var(--color-profit)] tabular-nums">{u.yield_pct.toFixed(2)}%</span>
              </Link>
            ))}
          </div>
        </>
      )}
    </div>
  );
}

function classifyFearGreedValue(value: number): string {
  if (value <= 24) return "Extreme Fear";
  if (value <= 44) return "Fear";
  if (value <= 55) return "Neutral";
  if (value <= 74) return "Greed";
  return "Extreme Greed";
}

/** 6. NEW: Crypto Fear & Greed Gauge Widget (`fear_greed_gauge`) */
export function FearGreedGaugeWidget({ customTitle }: { customTitle?: string }) {
  const [data, setData] = useState<{ value: number; classification: string; trend7d: number[] } | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let active = true;
    setLoading(true);
    void apiRequest<{
      fear_greed?: {
        value?: number | null;
        label?: string | null;
        classification?: string | null;
        history?: Array<{ value: number }>;
        history_7d?: Array<{ value: number }>;
      };
    }>("/institutional/onchain/sentiment-dex")
      .then((res) => {
        if (!active) return;
        const fg = res.fear_greed;
        const rawVal = fg?.value;
        if (typeof rawVal === "number" && Number.isFinite(rawVal)) {
          const clamped = Math.min(100, Math.max(0, Math.round(rawVal)));
          const serverLabel = (fg?.label || fg?.classification || "").trim();
          const rawHistory = fg?.history_7d ?? fg?.history?.slice(-7) ?? [];
          setData({
            value: clamped,
            classification: serverLabel || classifyFearGreedValue(clamped),
            trend7d: rawHistory.map((h) => Number(h.value)).filter(Number.isFinite),
          });
        } else {
          setData(null);
        }
      })
      .catch(() => {
        if (active) setData(null);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, []);

  const val = data?.value ?? null;
  const color =
    val === null
      ? "var(--text-secondary)"
      : val >= 56
        ? "var(--color-profit)"
        : val <= 44
          ? "var(--color-loss)"
          : "var(--color-warning)";

  return (
    <Link
      to="/onchain"
      className="flex h-full flex-col justify-between gap-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 transition-colors hover:border-[var(--color-primary)]"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-[0.05em] text-[var(--text-primary)]">
          <Gauge className="size-3.5 text-[var(--color-primary)]" />
          <span>{customTitle || "Fear & Greed (0–100)"}</span>
        </div>
        <span className="font-mono text-[10px] text-[var(--color-primary)]">Ончейн →</span>
      </div>

      {loading ? (
        <div className="space-y-2">
          <div className="flex items-baseline justify-between">
            <TerminalSkeleton className="h-8 w-12" />
            <TerminalSkeleton className="h-5 w-24" />
          </div>
          <TerminalSkeleton className="h-2 w-full" />
        </div>
      ) : val === null ? (
        <div className="flex flex-1 items-center justify-between text-[11px] text-[var(--text-secondary)]">
          <span className="font-mono text-[22px] font-semibold tabular-nums">—</span>
          <span className="rounded-[2px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-2 py-0.5 font-mono text-[10px]">
            UNAVAILABLE
          </span>
        </div>
      ) : (
        <>
          <div className="flex items-baseline justify-between">
            <span className="financial-number text-[26px] font-bold" style={{ color }}>
              {val}
            </span>
            <span className="rounded-[2px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-2 py-0.5 font-mono text-[10.5px] font-semibold text-[var(--text-primary)]">
              {data?.classification || classifyFearGreedValue(val)}
            </span>
          </div>

          <div className="h-2 w-full overflow-hidden rounded-[2px] bg-[var(--bg-workspace)]">
            <div
              className="ht-bar-fill h-full"
              style={{ width: `${val}%`, backgroundColor: color }}
            />
          </div>

          <div className="ht-sparkline-enter">
            {data && data.trend7d.length >= 2 ? (
              <MiniSparkline data={data.trend7d} positive={val >= 50} />
            ) : (
              <span className="font-mono text-[10px] text-[var(--text-secondary)]">Нет 7d истории</span>
            )}
          </div>
        </>
      )}
    </Link>
  );
}

/** 7. NEW: BMAP Maritime Chokepoints & Storms Widget (`bmap_chokepoints`) */
export function BmapChokepointsWidget({ customTitle }: { customTitle?: string }) {
  const [chokepoints, setChokepoints] = useState<Array<{ name: string; status: string; change_pct?: number }>>([]);
  const [stormsCount, setStormsCount] = useState(0);

  useEffect(() => {
    let active = true;
    Promise.allSettled([
      apiRequest<{ chokepoints?: Array<{ name: string; status: string; change_pct?: number }> }>(
        "/institutional/bmap/portwatch",
      ),
      apiRequest<{ storms?: unknown[]; hubs?: Array<{ severity?: string }> }>("/institutional/bmap/weather"),
    ]).then(([pwRes, wRes]) => {
      if (!active) return;
      if (pwRes.status === "fulfilled" && Array.isArray(pwRes.value.chokepoints)) {
        setChokepoints(pwRes.value.chokepoints.slice(0, 4));
      }
      if (wRes.status === "fulfilled") {
        const highHubs = (wRes.value.hubs ?? []).filter((h) => h.severity === "high").length;
        setStormsCount(Math.max(highHubs, (wRes.value.storms ?? []).length));
      }
    });
    return () => {
      active = false;
    };
  }, []);

  return (
    <Link
      to="/bmap"
      className="flex h-full flex-col justify-between gap-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 transition-colors hover:border-[var(--color-primary)]"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-[0.05em] text-[var(--text-primary)]">
          <Anchor className="size-3.5 text-[var(--color-primary)]" />
          <span>{customTitle || "BMAP Проливы и Штормы"}</span>
        </div>
        <span className="rounded-[2px] border border-[var(--color-warning)]/40 bg-[var(--bg-workspace)] px-1.5 py-0.5 font-mono text-[10px] font-semibold text-[var(--color-warning)]">
          NOAA/Marine: {stormsCount}
        </span>
      </div>

      <div className="space-y-1">
        {(chokepoints.length > 0
          ? chokepoints
          : [
              { name: "Ормузский пролив", status: "Норма", change_pct: 0.4 },
              { name: "Суэцкий канал", status: "Риск", change_pct: -18.2 },
              { name: "Малаккский пролив", status: "Норма", change_pct: 1.1 },
              { name: "Панамский канал", status: "Огранич.", change_pct: -6.4 },
            ]
        ).map((cp, idx) => {
          const pct = Number(cp.change_pct ?? 0);
          return (
            <div
              key={idx}
              className="flex items-center justify-between rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-2 py-1 text-[11px]"
            >
              <span className="truncate font-medium text-[var(--text-primary)]">{cp.name}</span>
              <span className={`font-mono text-[10.5px] tabular-nums ${pct >= 0 ? "text-[var(--color-profit)]" : "text-[var(--color-loss)]"}`}>
                {pct >= 0 ? "+" : ""}
                {pct.toFixed(1)}%
              </span>
            </div>
          );
        })}
      </div>
    </Link>
  );
}

/** 8. NEW: External + MT5 Net Worth Breakdown Widget (`external_net_worth`) */
export function ExternalNetWorthWidget({ customTitle }: { customTitle?: string }) {
  const [data, setData] = useState<{
    totalUsd: number;
    accounts: Array<{ id: string; label: string; equityUsd: number; isDemo: boolean }>;
  }>({ totalUsd: 0, accounts: [] });

  useEffect(() => {
    let active = true;
    void apiRequest<{
      total_equity_usd?: number;
      accounts?: Array<{
        id: string;
        name?: string;
        mt5_login?: string;
        broker_name?: string;
        display_label?: string;
        equity_usd?: number;
        is_demo?: boolean;
      }>;
    }>("/accounts/summary?env=all")
      .then((res) => {
        if (!active) return;
        const accs = (res.accounts ?? []).map((a) => ({
          id: a.id,
          label: a.display_label || formatAccountWithBroker(a),
          equityUsd: Number(a.equity_usd ?? 0),
          isDemo: Boolean(a.is_demo),
        }));
        setData({
          totalUsd: Number(res.total_equity_usd ?? accs.reduce((s, a) => s + a.equityUsd, 0)),
          accounts: accs.slice(0, 4),
        });
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);

  return (
    <Link
      to="/accounts"
      className="flex h-full flex-col justify-between gap-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 transition-colors hover:border-[var(--color-primary)]"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-[0.05em] text-[var(--text-primary)]">
          <Wallet className="size-3.5 text-[var(--color-profit)]" />
          <span>{customTitle || "Сводка счетов (Net Worth)"}</span>
        </div>
        <span className="font-mono text-[10px] text-[var(--color-primary)]">Счета →</span>
      </div>

      <div className="font-mono text-[20px] font-bold text-[var(--text-primary)] tabular-nums">
        {formatUsd(data.totalUsd)}
      </div>

      <div className="space-y-1">
        {data.accounts.length === 0 ? (
          <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2 text-[11px] text-[var(--text-secondary)]">
            Подключите MT5 или внешние API-счета.
          </div>
        ) : (
          data.accounts.map((a) => (
            <div
              key={a.id}
              className="flex items-center justify-between gap-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-2 py-1 text-[11px]"
            >
              <span className="flex min-w-0 items-center gap-1.5 truncate text-[var(--text-primary)]">
                <Landmark className="size-3 shrink-0 text-[var(--text-secondary)]" />
                <span className="truncate">{a.label}</span>
              </span>
              <span className="shrink-0 font-mono font-semibold tabular-nums text-[var(--text-primary)]">
                {formatUsd(a.equityUsd)}
              </span>
            </div>
          ))
        )}
      </div>
    </Link>
  );
}

/** 9. NEW: Active Alerts & Last Triggers Widget (`active_alerts`) */
export function ActiveAlertsWidget({ customTitle }: { customTitle?: string }) {
  const [alerts, setAlerts] = useState<Array<{ id: string; symbol: string; condition: string; threshold: number; enabled: boolean }>>([]);
  const [history, setHistory] = useState<Array<{ id: string; symbol: string; message: string; triggered_at: string }>>([]);

  useEffect(() => {
    let active = true;
    void apiRequest<{
      alerts?: typeof alerts;
      history?: typeof history;
    }>("/pro/alerts")
      .then((res) => {
        if (!active) return;
        setAlerts((res.alerts ?? []).filter((a) => a.enabled).slice(0, 3));
        setHistory((res.history ?? []).slice(0, 3));
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);

  return (
    <Link
      to="/alerts"
      className="flex h-full flex-col justify-between gap-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 transition-colors hover:border-[var(--color-primary)]"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-[0.05em] text-[var(--text-primary)]">
          <Bell className="size-3.5 text-[var(--color-warning)]" />
          <span>{customTitle || "Активные алерты"}</span>
        </div>
        <span className="font-mono text-[10px] text-[var(--color-primary)]">{alerts.length} акт. →</span>
      </div>

      <div className="space-y-1">
        {alerts.length === 0 ? (
          <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2 text-[11px] text-[var(--text-secondary)]">
            Нет активных ценовых алертов (⌥A для создания).
          </div>
        ) : (
          alerts.map((a) => (
            <div
              key={a.id}
              className="flex items-center justify-between rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-2 py-1 font-mono text-[11px]"
            >
              <span className="flex items-center gap-1.5 font-semibold text-[var(--text-primary)]">
                <AssetIcon symbol={a.symbol} size={14} />
                {a.symbol}
              </span>
              <span className="text-[var(--text-secondary)] tabular-nums">
                {a.condition} {a.threshold}
              </span>
            </div>
          ))
        )}
      </div>

      {history.length > 0 ? (
        <div className="border-t border-[var(--border-subtle)] pt-1.5">
          <div className="mb-1 text-[9.5px] uppercase text-[var(--text-secondary)]">Последние срабатывания</div>
          {history.slice(0, 2).map((h) => (
            <div key={h.id} className="truncate font-mono text-[10px] text-[var(--text-secondary)]">
              {h.symbol}: {h.message}
            </div>
          ))}
        </div>
      ) : null}
    </Link>
  );
}

/** 10. NEW: MT5 Bridges & Docker Host Health Widget (`mt5_health`) */
export function Mt5HealthWidget({ customTitle }: { customTitle?: string }) {
  const [health, setHealth] = useState<{
    bridgeConnected: boolean;
    activeRobots: number;
    containersRunning: number;
    containersTotal: number;
    cpuPct: number | null;
    ramPct: number | null;
  }>({
    bridgeConnected: false,
    activeRobots: 0,
    containersRunning: 0,
    containersTotal: 0,
    cpuPct: null,
    ramPct: null,
  });

  useEffect(() => {
    let active = true;
    Promise.allSettled([
      apiRequest<{ bridge_connected?: boolean; active_robots_count?: number }>("/accounts/summary?env=all"),
      apiRequest<Array<{ status?: string; state?: string; cpu_percent?: number | null; memory_percent?: number | null }>>("/ops/containers"),
    ]).then(([accRes, cRes]) => {
      if (!active) return;
      const containers = cRes.status === "fulfilled" && Array.isArray(cRes.value) ? cRes.value : [];
      const running = containers.filter((c) => (c.state || c.status || "").toLowerCase().includes("run")).length;
      const cpuValues = containers
        .map((c) => c.cpu_percent)
        .filter((v): v is number => typeof v === "number" && Number.isFinite(v));
      const ramValues = containers
        .map((c) => c.memory_percent)
        .filter((v): v is number => typeof v === "number" && Number.isFinite(v));
      const cpuPct =
        cpuValues.length > 0 ? Math.min(100, cpuValues.reduce((s, v) => s + v, 0)) : null;
      const ramPct =
        ramValues.length > 0 ? Math.min(100, ramValues.reduce((s, v) => s + v, 0) / ramValues.length) : null;
      setHealth({
        bridgeConnected: accRes.status === "fulfilled" ? Boolean(accRes.value.bridge_connected) : false,
        activeRobots: accRes.status === "fulfilled" ? Number(accRes.value.active_robots_count ?? 0) : 0,
        containersRunning: running,
        containersTotal: containers.length,
        cpuPct,
        ramPct,
      });
    });
    return () => {
      active = false;
    };
  }, []);

  return (
    <Link
      to="/infrastructure"
      className="flex h-full flex-col justify-between gap-2 rounded-[var(--radius-panel)] border border-[var(--border-default)] bg-[var(--bg-surface)] p-3 transition-colors duration-[var(--motion-micro)] hover:border-[var(--color-primary)]"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 text-[var(--font-panel)] font-semibold text-[var(--text-primary)]">
          <Cpu className="size-3.5 text-[var(--color-primary)]" />
          <span>{customTitle || "Здоровье MT5 и Docker"}</span>
        </div>
        <span
          className={`inline-flex items-center gap-1 text-[11px] font-semibold ${
            health.bridgeConnected ? "text-[var(--color-profit)]" : "text-[var(--color-loss)]"
          }`}
        >
          <Activity className="size-3" />
          {health.bridgeConnected ? "Онлайн" : "Офлайн"}
        </span>
      </div>

      <div className="grid grid-cols-2 gap-2 md:grid-cols-4">
        <div className="rounded-[var(--radius-control)] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2.5 py-1.5">
          <div className="text-[11px] text-[var(--text-secondary)]">Контейнеры</div>
          <div className="financial-number text-[13px] font-semibold text-[var(--text-primary)]">
            {health.containersRunning}/{health.containersTotal}
          </div>
        </div>
        <div className="rounded-[var(--radius-control)] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2.5 py-1.5">
          <div className="text-[11px] text-[var(--text-secondary)]">MT5-мосты</div>
          <div
            className={`text-[13px] font-semibold ${
              health.bridgeConnected ? "text-[var(--color-profit)]" : "text-[var(--color-loss)]"
            }`}
          >
            {health.bridgeConnected ? "Подключены" : "Нет связи"}
          </div>
        </div>
        <div className="rounded-[var(--radius-control)] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2.5 py-1.5">
          <div className="text-[11px] text-[var(--text-secondary)]">Host CPU</div>
          <div
            className="financial-number text-[13px] font-semibold"
            style={{ color: health.cpuPct === null ? "var(--text-secondary)" : "var(--color-primary)" }}
          >
            {health.cpuPct === null ? "—" : `${health.cpuPct.toFixed(1)}%`}
          </div>
        </div>
        <div className="rounded-[var(--radius-control)] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2.5 py-1.5">
          <div className="text-[11px] text-[var(--text-secondary)]">Host RAM</div>
          <div
            className="financial-number text-[13px] font-semibold"
            style={{ color: health.ramPct === null ? "var(--text-secondary)" : "var(--color-warning)" }}
          >
            {health.ramPct === null ? "—" : `${health.ramPct.toFixed(1)}%`}
          </div>
        </div>
      </div>
    </Link>
  );
}
