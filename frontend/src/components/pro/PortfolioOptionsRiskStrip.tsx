import * as React from "react";

import { useNavigate } from "@tanstack/react-router";
import { AlertTriangle, Bell, Plus } from "lucide-react";

import { DropSelect, TerminalModal } from "@/components/core";
import { apiRequest } from "@/framework/api-client";

interface OptionRiskPosition {
  id: string;
  portfolio_id: string;
  account_label: string;
  symbol: string;
  underlying_symbol: string;
  contract_symbol: string;
  option_type: string;
  side: string;
  strike: number | null;
  expiration_date: string;
  multiplier: number;
  quantity: number;
  avg_premium: number;
  dte_days: number | null;
  expiring_soon: boolean;
  delta: number;
  gamma: number;
  theta: number;
  vega: number;
}

interface OptionsRiskResponse {
  options_count: number;
  net_delta: number;
  theta_per_day: number;
  net_vega: number;
  net_gamma: number;
  net_rho: number;
  expiring_soon: OptionRiskPosition[];
  positions: OptionRiskPosition[];
}

interface ExternalPortfolioLite {
  id: string;
  name: string;
  provider: string;
  display_label?: string;
}

export function PortfolioOptionsRiskStrip({ onChanged }: { onChanged?: () => void }) {
  const navigate = useNavigate();
  const [risk, setRisk] = React.useState<OptionsRiskResponse | null>(null);
  const [portfolios, setPortfolios] = React.useState<ExternalPortfolioLite[]>([]);
  const [modalOpen, setModalOpen] = React.useState(false);

  // Form state for manual ETF / Option entry
  const [portfolioId, setPortfolioId] = React.useState("");
  const [assetClass, setAssetClass] = React.useState<"etf" | "option">("option");
  const [symbol, setSymbol] = React.useState("SPY");
  const [contractSymbol, setContractSymbol] = React.useState("");
  const [optionType, setOptionType] = React.useState<"call" | "put">("call");
  const [side, setSide] = React.useState<"long" | "short">("long");
  const [strike, setStrike] = React.useState("600");
  const [expiration, setExpiration] = React.useState(() => {
    const d = new Date(Date.now() + 21 * 86400 * 1000);
    return d.toISOString().slice(0, 10);
  });
  const [multiplier, setMultiplier] = React.useState("100");
  const [quantity, setQuantity] = React.useState("1");
  const [avgPrice, setAvgPrice] = React.useState("5.00");
  const [saving, setSaving] = React.useState(false);
  const [error, setError] = React.useState("");

  const loadData = React.useCallback(async () => {
    try {
      const [r, pfs] = await Promise.all([
        apiRequest<OptionsRiskResponse>("/portfolio/options-risk"),
        apiRequest<ExternalPortfolioLite[]>("/portfolio/external"),
      ]);
      if (r) setRisk(r);
      if (Array.isArray(pfs)) {
        setPortfolios(pfs);
        if (!portfolioId && pfs.length > 0) setPortfolioId(pfs[0].id);
      }
    } catch {
      // ignore
    }
  }, [portfolioId]);

  React.useEffect(() => {
    void loadData();
  }, [loadData]);

  const handleCreatePosition = async () => {
    if (!portfolioId) {
      setError("Сначала создайте внешний или ручной счёт");
      return;
    }
    const cleanSym = symbol.trim().toUpperCase();
    if (!cleanSym) {
      setError("Укажите тикер актива");
      return;
    }
    setSaving(true);
    setError("");
    try {
      const px = Math.max(0.0001, Number(avgPrice) || 1);
      const qty = Math.max(0.0001, Number(quantity) || 1);
      const isOpt = assetClass === "option";
      const kVal = Number(strike) || 100;
      const effContract =
        contractSymbol.trim().toUpperCase() ||
        (isOpt ? `${cleanSym}-${expiration}-${kVal}-${optionType === "call" ? "C" : "P"}` : cleanSym);
      await apiRequest(`/portfolio/external/${portfolioId}/positions`, {
        method: "POST",
        body: JSON.stringify({
          symbol: isOpt ? effContract : cleanSym,
          asset_class: assetClass,
          quantity: qty,
          avg_price: px,
          current_price: px,
          underlying_symbol: isOpt ? cleanSym : "",
          contract_symbol: isOpt ? effContract : "",
          option_type: isOpt ? optionType : "",
          side: isOpt ? side : "long",
          strike: isOpt ? kVal : null,
          expiration_date: isOpt ? expiration : "",
          multiplier: isOpt ? Math.max(1, Number(multiplier) || 100) : 1,
          avg_premium: isOpt ? px : 0,
        }),
      });
      setModalOpen(false);
      await loadData();
      onChanged?.();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Ошибка сохранения позиции");
    } finally {
      setSaving(false);
    }
  };

  const hasOptions = (risk?.options_count || 0) > 0;

  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-3 py-2 text-[11.5px]">
        <div className="flex flex-wrap items-center gap-3">
          <span className="text-[11px] font-semibold uppercase tracking-wide text-[var(--text-muted)]">
            {hasOptions ? `Портфельные Греки (${risk?.options_count} опц.)` : "ETF и Опционы портфеля"}
          </span>

          {hasOptions && risk ? (
            <div className="flex flex-wrap items-center gap-3 font-mono tabular-nums">
              <span>
                <span className="text-[var(--text-muted)]">Net Δ: </span>
                <strong className={risk.net_delta >= 0 ? "text-[var(--bull)]" : "text-[var(--bear)]"}>
                  {risk.net_delta >= 0 ? "+" : ""}
                  {risk.net_delta.toFixed(2)}
                </strong>
              </span>
              <span>
                <span className="text-[var(--text-muted)]">Theta/день: </span>
                <strong className="text-[var(--accent-amber)]">${risk.theta_per_day.toFixed(2)}</strong>
              </span>
              <span>
                <span className="text-[var(--text-muted)]">Net Vega: </span>
                <strong className="text-[var(--text-primary)]">{risk.net_vega.toFixed(2)}</strong>
              </span>
              <span>
                <span className="text-[var(--text-muted)]">Net Gamma: </span>
                <strong className="text-[var(--text-primary)]">{risk.net_gamma.toFixed(4)}</strong>
              </span>
            </div>
          ) : (
            <span className="text-[11px] text-[var(--text-muted)]">
              Добавьте ETF или опционные контракты вручную либо через Read-Only синхронизацию (IBKR, Alpaca, Deribit, Bybit, OKX).
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {risk && risk.expiring_soon.length > 0 ? (
            <button
              type="button"
              onClick={() => void navigate({ to: "/alerts" })}
              className="inline-flex items-center gap-1 rounded-[4px] border border-[var(--accent-amber)]/50 bg-[var(--bg-elevated)] px-2 py-1 font-mono text-[10.5px] font-semibold text-[var(--accent-amber)] tabular-nums"
              title="Контракты с экспирацией ≤ 7 дней — перейти в Центр алертов"
            >
              <AlertTriangle className="size-3.5" />
              Экспирация ≤7д: {risk.expiring_soon.length}
              <Bell className="ml-0.5 size-3" />
            </button>
          ) : null}

          <button
            type="button"
            onClick={() => void navigate({ to: "/options" })}
            className="ht-pressable rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2 py-1 text-[11px] font-medium text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
          >
            Опционы
          </button>
          <button
            type="button"
            onClick={() => setModalOpen(true)}
            className="ht-pressable inline-flex items-center gap-1 rounded-[4px] border border-[var(--accent-blue)] bg-[var(--bg-elevated)] px-2 py-1 text-[11px] font-medium text-[var(--accent-blue)]"
          >
            <Plus className="size-3.5" /> ETF / Опцион
          </button>
        </div>
      </div>

      {/* Expiring Soon Highlight List (<= 7 days) */}
      {risk && risk.expiring_soon.length > 0 ? (
        <div className="flex flex-wrap items-center gap-2 rounded-[4px] border border-[var(--accent-amber)]/40 bg-[var(--bg-elevated)] px-3 py-1.5 text-[11px]">
          <span className="font-semibold text-[var(--accent-amber)]">Ближайшая экспирация (≤ 7 дн.):</span>
          {risk.expiring_soon.map((pos) => (
            <span
              key={pos.id}
              className="rounded-[2px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-1.5 py-0.5 font-mono text-[10.5px] text-[var(--text-primary)] tabular-nums"
            >
              {pos.contract_symbol} ({pos.dte_days}д · {pos.account_label})
            </span>
          ))}
        </div>
      ) : null}

      <TerminalModal
        open={modalOpen}
        onClose={() => setModalOpen(false)}
        title="Добавить позицию ETF / Опцион"
        subtitle="Поддержка ручного учёта и расчёта Греков (⌘Enter для сохранения)"
        size="md"
      >
        <div
          className="flex flex-col gap-2.5 p-3 text-[12px]"
          onKeyDown={(e) => {
            if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
              e.preventDefault();
              void handleCreatePosition();
            }
          }}
        >
          <div className="grid grid-cols-2 gap-2">
            <div>
              <label className="mb-1 block text-[11px] text-[var(--text-muted)]">Счёт (Брокер)</label>
              <DropSelect
                value={portfolioId}
                onChange={setPortfolioId}
                searchable
                options={portfolios.map((p) => ({
                  value: p.id,
                  label: p.display_label || `${p.name} (${p.provider})`,
                }))}
                placeholder="Выберите счёт..."
              />
            </div>
            <div>
              <label className="mb-1 block text-[11px] text-[var(--text-muted)]">Класс актива</label>
              <DropSelect
                value={assetClass}
                onChange={(v) => setAssetClass(v as "etf" | "option")}
                options={[
                  { value: "etf", label: "ETF (Фонд)" },
                  { value: "option", label: "Опцион (Call / Put)" },
                ]}
              />
            </div>
          </div>

          <div className="grid grid-cols-3 gap-2">
            <div>
              <label className="mb-1 block text-[11px] text-[var(--text-muted)]">
                {assetClass === "option" ? "Базовый актив" : "Тикер ETF"}
              </label>
              <input
                value={symbol}
                onChange={(e) => setSymbol(e.target.value.toUpperCase())}
                placeholder="SPY / QQQ / BTC"
                className="w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2 py-1 font-mono text-[12px]"
              />
            </div>
            <div>
              <label className="mb-1 block text-[11px] text-[var(--text-muted)]">Количество</label>
              <input
                type="number"
                step="any"
                value={quantity}
                onChange={(e) => setQuantity(e.target.value)}
                className="w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2 py-1 font-mono text-[12px] tabular-nums"
              />
            </div>
            <div>
              <label className="mb-1 block text-[11px] text-[var(--text-muted)]">
                {assetClass === "option" ? "Ср. премия ($)" : "Ср. цена ($)"}
              </label>
              <input
                type="number"
                step="any"
                value={avgPrice}
                onChange={(e) => setAvgPrice(e.target.value)}
                className="w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2 py-1 font-mono text-[12px] tabular-nums"
              />
            </div>
          </div>

          {assetClass === "option" ? (
            <>
              <div className="grid grid-cols-4 gap-2">
                <div>
                  <label className="mb-1 block text-[11px] text-[var(--text-muted)]">Тип</label>
                  <DropSelect
                    value={optionType}
                    onChange={(v) => setOptionType(v as "call" | "put")}
                    options={[
                      { value: "call", label: "Call" },
                      { value: "put", label: "Put" },
                    ]}
                  />
                </div>
                <div>
                  <label className="mb-1 block text-[11px] text-[var(--text-muted)]">Сторона</label>
                  <DropSelect
                    value={side}
                    onChange={(v) => setSide(v as "long" | "short")}
                    options={[
                      { value: "long", label: "Long" },
                      { value: "short", label: "Short" },
                    ]}
                  />
                </div>
                <div>
                  <label className="mb-1 block text-[11px] text-[var(--text-muted)]">Страйк ($)</label>
                  <input
                    type="number"
                    step="any"
                    value={strike}
                    onChange={(e) => setStrike(e.target.value)}
                    className="w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2 py-1 font-mono text-[12px] tabular-nums"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-[11px] text-[var(--text-muted)]">Множитель</label>
                  <DropSelect
                    value={multiplier}
                    onChange={setMultiplier}
                    options={[
                      { value: "100", label: "100 (US ETF/Акции)" },
                      { value: "1", label: "1 (Крипто)" },
                    ]}
                  />
                </div>
              </div>
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="mb-1 block text-[11px] text-[var(--text-muted)]">Дата экспирации</label>
                  <input
                    type="date"
                    value={expiration}
                    onChange={(e) => setExpiration(e.target.value)}
                    className="w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2 py-1 font-mono text-[12px]"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-[11px] text-[var(--text-muted)]">Код контракта (OCC / Deribit)</label>
                  <input
                    value={contractSymbol}
                    onChange={(e) => setContractSymbol(e.target.value.toUpperCase())}
                    placeholder="Автогенерация или SPY261218C00600000"
                    className="w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2 py-1 font-mono text-[12px]"
                  />
                </div>
              </div>
            </>
          ) : null}

          {error ? <div className="text-[11px] text-[var(--bear)]">{error}</div> : null}

          <div className="flex justify-end gap-2 pt-1">
            <button
              type="button"
              onClick={() => setModalOpen(false)}
              className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-1 text-[11.5px]"
            >
              Отмена
            </button>
            <button
              type="button"
              disabled={saving}
              onClick={() => void handleCreatePosition()}
              className="rounded-[4px] border border-[var(--accent-blue)] bg-[var(--accent-blue)] px-3 py-1 text-[11.5px] font-medium text-white disabled:opacity-50"
            >
              {saving ? "Сохранение..." : "Сохранить (⌘Enter)"}
            </button>
          </div>
        </div>
      </TerminalModal>
    </>
  );
}
