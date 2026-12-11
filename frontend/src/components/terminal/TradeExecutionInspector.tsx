import type { LedgerEvent } from "@/components/terminal/BalanceLedger";
import type * as React from "react";

import { useNavigate } from "@tanstack/react-router";
import { ArrowRight, ArrowUpRight, Clock, TrendingDown, TrendingUp } from "lucide-react";

import { SplitViewInspector } from "@/components/core";
import { formatSignedUsd } from "@/components/m5/chart-indicators";
import { MISSING_VALUE } from "@/design-system";
import { canonicalMarketSymbol } from "@/framework/open-market-ws";
import { formatTerminalDateTime } from "@/framework/use-utc-clock";
import { formatAccountLabel } from "@/lib/account-label";

export interface RoundTripTrade {
  ledger?: LedgerEvent | null;
  id: string;
  account_id: string;
  account_name: string;
  account_login?: string;
  broker_id?: string;
  broker_name?: string;
  account_display?: string;
  currency: string;
  position_id: number;
  symbol: string;
  side: "LONG" | "SHORT" | string;
  open_time_utc: string;
  close_time_utc: string;
  close_time_msc: number;
  duration_sec: number;
  volume_lots: number;
  entry_price: number;
  exit_price: number;
  mae_usd?: number;
  mfe_usd?: number;
  r_multiple?: number;
  gross_pnl_usd: number;
  commission_usd: number;
  swap_usd: number;
  commission_swap_usd?: number;
  net_pnl_usd: number;
  native_net_by_currency?: Record<string, number>;
  magic_number: number | null;
  robot_name: string;
  notes: string;
  tags: string[];
  rating: number | null;
  comment: string;
}

export function formatTradeDuration(sec: number): string {
  const s = Math.max(0, Math.floor(sec || 0));
  if (s < 60) return `${s}с`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}м ${s % 60}с`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}ч ${m % 60}м`;
  const d = Math.floor(h / 24);
  return `${d}д ${h % 24}ч`;
}

export function formatTradePrice(price: number): string {
  if (!Number.isFinite(price) || price === 0) return "—";
  const abs = Math.abs(price);
  if (abs >= 1000) return price.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  if (abs >= 10) return price.toFixed(3);
  return price.toFixed(5);
}

function formatLocalDateTime(iso: string): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString("ru-RU", {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

function formatUscSub(usd: number, currency?: string): string | null {
  if ((currency || "").toUpperCase() !== "USC") return null;
  const usc = usd * 100;
  const sign = usc >= 0 ? "+" : "-";
  return `${sign}${Math.abs(usc).toFixed(1)} USC`;
}

export interface TradeExecutionInspectorProps {
  trade: RoundTripTrade | null;
  onClose: () => void;
  privacyMode?: boolean;
  /** Hide bottom chart action footer when already inside AssetTerminalView. */
  hideChartAction?: boolean;
  /** Optional handler when already inside Asset View to focus/scroll chart on this trade. */
  onOpenOnChart?: (trade: RoundTripTrade) => void;
  /** Optional extra sections (e.g., Journal rating/tags/notes editor). */
  children?: React.ReactNode;
  className?: string;
}

export function TradeExecutionInspector({
  trade,
  onClose,
  privacyMode = false,
  hideChartAction = false,
  onOpenOnChart,
  children,
  className,
}: TradeExecutionInspectorProps) {
  const navigate = useNavigate();

  if (!trade) return null;

  const mask = (v: string) => (privacyMode ? "••••••" : v);
  const sideUpper = String(trade.side || "").toUpperCase();
  const isLong = sideUpper === "LONG" || sideUpper === "BUY";
  const dirLabel = isLong ? "BUY" : "SELL";
  const isCent = (trade.currency || "").toUpperCase() === "USC";

  const accountLabel =
    trade.account_display ||
    formatAccountLabel({
      name: trade.account_name,
      mt5_login: trade.account_login,
      broker_name: trade.broker_name,
    });

  const hasBothPrices =
    Number.isFinite(trade.entry_price) &&
    trade.entry_price > 0 &&
    Number.isFinite(trade.exit_price) &&
    trade.exit_price > 0;
  const rawDelta = hasBothPrices ? trade.exit_price - trade.entry_price : 0;
  const signedDelta = isLong ? rawDelta : -rawDelta;
  const deltaPct = hasBothPrices ? (signedDelta / trade.entry_price) * 100 : 0;
  const deltaSign = signedDelta >= 0 ? "+" : "";
  const deltaColor = signedDelta >= 0 ? "var(--color-profit)" : "var(--color-loss)";

  const openLocal = formatLocalDateTime(trade.open_time_utc);
  const openUtc = formatTerminalDateTime(trade.open_time_utc);
  const closeLocal = formatLocalDateTime(trade.close_time_utc);
  const closeUtc = formatTerminalDateTime(trade.close_time_utc);

  const commSwap = trade.commission_swap_usd ?? (trade.commission_usd == null || trade.swap_usd == null ? null : trade.commission_usd + trade.swap_usd);
  const uscNet = formatUscSub(trade.net_pnl_usd, trade.currency);
  const uscGross = formatUscSub(trade.gross_pnl_usd, trade.currency);

  const handleOpenChart = () => {
    if (onOpenOnChart) {
      onOpenOnChart(trade);
      return;
    }
    const sym = canonicalMarketSymbol(trade.symbol) || trade.symbol;
    const search: Record<string, string> = {
      tab: "deals",
      dealId: trade.id,
    };
    if (trade.position_id) {
      search.ticket = String(trade.position_id);
    }
    void navigate({
      to: "/assets/$symbol",
      params: { symbol: sym },
      search: search as never,
    });
  };

  return (
    <SplitViewInspector
      open={Boolean(trade)}
      onClose={onClose}
      title={`${trade.symbol} · ${dirLabel}`}
      subtitle={`Pos #${trade.position_id} · ${accountLabel}`}
      badge={isCent ? "USC" : trade.currency || "USD"}
      assetSymbol={canonicalMarketSymbol(trade.symbol) || trade.symbol}
      hideAssetButton
      className={className}
      footer={
        hideChartAction ? undefined : (
          <button
            type="button"
            onClick={handleOpenChart}
            className="ht-pressable inline-flex w-full items-center justify-center gap-1.5 whitespace-nowrap rounded-[4px] border border-[var(--color-primary)] bg-[var(--color-primary)] px-3 py-1.5 text-[11px] font-semibold text-white transition-opacity hover:opacity-90"
          >
            <span>Показать на графике</span>
            <ArrowUpRight className="size-3.5 shrink-0" />
          </button>
        )
      }
    >
      <div className="space-y-3 text-xs">
        {/* Net PnL + Price Movement Summary */}
        <div className="grid grid-cols-2 gap-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2.5 font-mono tabular-nums">
          <div>
            <div className="font-sans text-[10px] uppercase tracking-wider text-[var(--text-secondary)]">
              Чистый PnL (USD)
            </div>
            <div
              className="mt-0.5 text-[16px] font-semibold leading-tight"
              style={{ color: trade.net_pnl_usd >= 0 ? "var(--color-profit)" : "var(--color-loss)" }}
            >
              {mask(formatSignedUsd(trade.net_pnl_usd))}
            </div>
            {uscNet ? (
              <div className="mt-0.5 text-[10px] text-[var(--text-secondary)]">{mask(uscNet)}</div>
            ) : null}
          </div>

          <div className="text-right">
            <div className="font-sans text-[10px] uppercase tracking-wider text-[var(--text-secondary)]">
              Результат движения
            </div>
            <div
              className="mt-0.5 inline-flex items-center justify-end gap-1 text-[13px] font-semibold leading-tight"
              style={{ color: hasBothPrices ? deltaColor : "var(--text-secondary)" }}
            >
              {hasBothPrices ? (
                <>
                  {signedDelta >= 0 ? <TrendingUp className="size-3.5" /> : <TrendingDown className="size-3.5" />}
                  <span>
                    {deltaSign}
                    {Math.abs(signedDelta) >= 10 ? signedDelta.toFixed(2) : signedDelta.toFixed(4)}
                  </span>
                </>
              ) : (
                "—"
              )}
            </div>
            <div className="mt-0.5 flex items-center justify-end gap-1.5 text-[10px] text-[var(--text-secondary)]">
              {hasBothPrices ? (
                <span style={{ color: deltaColor }}>
                  ({deltaSign}
                  {deltaPct.toFixed(2)}%)
                </span>
              ) : null}
              <span className="inline-flex items-center gap-0.5">
                <Clock className="size-2.5" />
                {formatTradeDuration(trade.duration_sec)}
              </span>
            </div>
          </div>
        </div>

        {/* Structured Entry & Exit Block */}
        <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2.5">
          <div className="mb-2 flex items-center justify-between text-[10px] font-semibold uppercase tracking-wider text-[var(--text-secondary)]">
            <span>Точка входа и выхода</span>
            <span className="font-mono text-[var(--text-secondary)] tabular-nums">
              {formatTradeDuration(trade.duration_sec)}
            </span>
          </div>

          <div className="grid grid-cols-[1fr_auto_1fr] items-center gap-2">
            {/* Entry */}
            <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2">
              <div className="text-[10px] font-medium text-[var(--text-secondary)]">Точка входа</div>
              <div className="mt-0.5 font-mono text-[13px] font-semibold text-[var(--text-primary)] tabular-nums">
                {formatTradePrice(trade.entry_price)}
              </div>
              <div
                className="mt-1 font-mono text-[10px] text-[var(--text-secondary)] tabular-nums"
                title={`UTC: ${openUtc}`}
              >
                {openLocal}
              </div>
              <div className="font-mono text-[9.5px] text-[var(--text-secondary)] tabular-nums">
                UTC: {openUtc}
              </div>
            </div>

            <ArrowRight className="size-3.5 shrink-0 text-[var(--text-secondary)]" />

            {/* Exit */}
            <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2">
              <div className="text-[10px] font-medium text-[var(--text-secondary)]">Точка выхода</div>
              <div className="mt-0.5 font-mono text-[13px] font-semibold text-[var(--text-primary)] tabular-nums">
                {formatTradePrice(trade.exit_price)}
              </div>
              <div
                className="mt-1 font-mono text-[10px] text-[var(--text-secondary)] tabular-nums"
                title={`UTC: ${closeUtc}`}
              >
                {closeLocal}
              </div>
              <div className="font-mono text-[9.5px] text-[var(--text-secondary)] tabular-nums">
                UTC: {closeUtc}
              </div>
            </div>
          </div>
        </div>

        {/* Execution Parameters */}
        <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2.5">
          <div className="mb-2 text-[10px] font-semibold uppercase tracking-wider text-[var(--text-secondary)]">
            Параметры исполнения
          </div>
          <div className="space-y-1.5 text-[11px]">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[var(--text-secondary)]">Направление / Объём</span>
              <span className="font-mono font-semibold tabular-nums">
                <span style={{ color: isLong ? "var(--color-profit)" : "var(--color-loss)" }}>{dirLabel}</span>
                <span className="text-[var(--text-primary)]"> · {Number(trade.volume_lots || 0).toFixed(2)} лот</span>
              </span>
            </div>

            <div className="flex items-center justify-between gap-2">
              <span className="text-[var(--text-secondary)]">Счёт</span>
              <span className="text-right font-sans font-medium text-[var(--text-primary)]">
                {accountLabel}
                {trade.account_login ? (
                  <span className="ml-1 font-mono text-[10px] text-[var(--text-secondary)]">
                    #{trade.account_login}
                  </span>
                ) : null}
              </span>
            </div>

            <div className="flex items-center justify-between gap-2">
              <span className="text-[var(--text-secondary)]">Робот / Magic</span>
              <span className="font-sans text-[var(--text-primary)]">
                {trade.magic_number === null ? MISSING_VALUE : trade.magic_number > 0 ? (
                  <>
                    {trade.robot_name}{" "}
                    <span className="font-mono text-[10px] text-[var(--text-secondary)]">
                      (#{trade.magic_number})
                    </span>
                  </>
                ) : (
                  "Ручная торговля"
                )}
              </span>
            </div>

            <div className="my-1 border-t border-[var(--border-subtle)]" />

            <div className="flex items-center justify-between gap-2 font-mono tabular-nums">
              <span className="font-sans text-[var(--text-secondary)]">Брутто PnL</span>
              <span className="text-[var(--text-secondary)]">
                {mask(formatSignedUsd(trade.gross_pnl_usd))}
                {uscGross ? <span className="ml-1 text-[9.5px] text-[var(--text-secondary)]">({mask(uscGross)})</span> : null}
              </span>
            </div>

            <div className="flex items-center justify-between gap-2 font-mono tabular-nums">
              <span className="font-sans text-[var(--text-secondary)]">Комиссия / Своп</span>
              <span className="text-[var(--text-secondary)]">
                {mask(formatSignedUsd(trade.commission_usd))} / {mask(formatSignedUsd(trade.swap_usd))}
                <span className="ml-1 text-[9.5px] text-[var(--text-secondary)]">
                  (итого {mask(formatSignedUsd(commSwap))})
                </span>
              </span>
            </div>

            {typeof trade.r_multiple === "number" && trade.r_multiple !== 0 ? (
              <div className="flex items-center justify-between gap-2 font-mono tabular-nums">
                <span className="font-sans text-[var(--text-secondary)]">R-Multiple</span>
                <span style={{ color: trade.r_multiple >= 0 ? "var(--color-profit)" : "var(--color-loss)" }}>
                  {trade.r_multiple >= 0 ? "+" : ""}
                  {trade.r_multiple.toFixed(2)}R
                </span>
              </div>
            ) : null}
          </div>
        </div>

        {children}
      </div>
    </SplitViewInspector>
  );
}
