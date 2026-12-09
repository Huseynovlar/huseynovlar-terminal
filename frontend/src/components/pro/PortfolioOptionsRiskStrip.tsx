import * as React from "react";

import { useNavigate } from "@tanstack/react-router";
import { AlertTriangle, Bell, Edit3, Plus, Trash2, XCircle } from "lucide-react";

import { AssetIcon, DropSelect, SplitViewInspector, TerminalModal } from "@/components/core";
import { notify } from "@/components/ui/toast";
import { apiRequest } from "@/framework/api-client";

export interface OptionRiskPosition {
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

  // Selected option for SplitViewInspector (Edit / Close / Delete)
  const [selectedPos, setSelectedPos] = React.useState<OptionRiskPosition | null>(null);
  const [editing, setEditing] = React.useState(false);
  const [editQty, setEditQty] = React.useState("");
  const [editPremium, setEditPremium] = React.useState("");
  const [editStrike, setEditStrike] = React.useState("");
  const [editExpiry, setEditExpiry] = React.useState("");
  const [actionBusy, setActionBusy] = React.useState(false);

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

  const openOptionInspector = (pos: OptionRiskPosition) => {
    setSelectedPos(pos);
    setEditing(false);
    setEditQty(String(pos.quantity));
    setEditPremium(String(pos.avg_premium));
    setEditStrike(pos.strike != null ? String(pos.strike) : "");
    setEditExpiry(pos.expiration_date || "");
  };

  const handleSaveEdit = async () => {
    if (!selectedPos) return;
    setActionBusy(true);
    try {
      const nextQty = Math.max(0.0001, Number(editQty) || selectedPos.quantity);
      const nextPrem = Math.max(0.0001, Number(editPremium) || selectedPos.avg_premium);
      const nextStrike = editStrike.trim() ? Number(editStrike) : selectedPos.strike;
      await apiRequest(`/portfolio/external/${selectedPos.portfolio_id}/positions/${selectedPos.id}`, {
        method: "PATCH",
        body: JSON.stringify({
          quantity: nextQty,
          avg_price: nextPrem,
          avg_premium: nextPrem,
          strike: Number.isFinite(nextStrike) ? nextStrike : selectedPos.strike,
          expiration_date: editExpiry.trim() || selectedPos.expiration_date,
        }),
      });
      notify.success("Опцион обновлён", selectedPos.contract_symbol);
      setEditing(false);
      setSelectedPos((prev) =>
        prev
          ? {
              ...prev,
              quantity: nextQty,
              avg_premium: nextPrem,
              strike: Number.isFinite(nextStrike) ? nextStrike : prev.strike,
              expiration_date: editExpiry.trim() || prev.expiration_date,
            }
          : null,
      );
      await loadData();
      onChanged?.();
    } catch (e) {
      notify.error("Ошибка обновления", e instanceof Error ? e.message : "Не удалось обновить контракт");
    } finally {
      setActionBusy(false);
    }
  };

  const handleCloseOrDelete = async (mode: "close" | "delete") => {
    if (!selectedPos) return;
    setActionBusy(true);
    try {
      if (mode === "close") {
        await apiRequest(`/portfolio/external/${selectedPos.portfolio_id}/positions/${selectedPos.id}`, {
          method: "PATCH",
          body: JSON.stringify({ quantity: 0, notes: "Закрыто вручную из портфеля" }),
        });
        notify.info("Позиция закрыта", selectedPos.contract_symbol);
      } else {
        await apiRequest(`/portfolio/external/${selectedPos.portfolio_id}/positions/${selectedPos.id}`, {
          method: "DELETE",
        });
        notify.info("Позиция удалена", selectedPos.contract_symbol);
      }
      setSelectedPos(null);
      await loadData();
      onChanged?.();
    } catch (e) {
      notify.error("Ошибка операции", e instanceof Error ? e.message : "Не удалось выполнить действие");
    } finally {
      setActionBusy(false);
    }
  };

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
      <div className="pointer-events-auto relative z-20 flex flex-wrap items-center justify-between gap-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 text-[11.5px]">
        <div className="flex flex-wrap items-center gap-3">
          <span className="text-[11px] font-semibold uppercase tracking-wide text-[var(--text-secondary)]">
            {hasOptions ? `Портфельные Греки (${risk?.options_count} опц.)` : "ETF и Опционы портфеля"}
          </span>

          {hasOptions && risk ? (
            <div className="flex flex-wrap items-center gap-3 font-mono tabular-nums">
              <span>
                <span className="text-[var(--text-secondary)]">Net Δ: </span>
                <strong className={risk.net_delta >= 0 ? "text-[var(--color-profit)]" : "text-[var(--color-loss)]"}>
                  {risk.net_delta >= 0 ? "+" : ""}
                  {risk.net_delta.toFixed(2)}
                </strong>
              </span>
              <span>
                <span className="text-[var(--text-secondary)]">Theta/день: </span>
                <strong className="text-[var(--color-warning)]">${risk.theta_per_day.toFixed(2)}</strong>
              </span>
              <span>
                <span className="text-[var(--text-secondary)]">Net Vega: </span>
                <strong className="text-[var(--text-primary)]">{risk.net_vega.toFixed(2)}</strong>
              </span>
              <span>
                <span className="text-[var(--text-secondary)]">Net Gamma: </span>
                <strong className="text-[var(--text-primary)]">{risk.net_gamma.toFixed(4)}</strong>
              </span>
            </div>
          ) : (
            <span className="text-[11px] text-[var(--text-secondary)]">
              Добавьте ETF или опционные контракты вручную либо через Read-Only синхронизацию (IBKR, Alpaca, Deribit, Bybit, OKX).
            </span>
          )}
        </div>

        <div className="relative z-20 flex flex-wrap items-center gap-1.5">
          {risk && risk.expiring_soon.length > 0 ? (
            <button
              type="button"
              onClick={() => openOptionInspector(risk.expiring_soon[0])}
              className="ht-pressable inline-flex cursor-pointer items-center gap-1 rounded-[4px] border border-[var(--color-warning)]/60 bg-[var(--bg-toolbar)] px-2 py-1 font-mono text-[10.5px] font-semibold text-[var(--color-warning)] tabular-nums hover:border-[var(--color-warning)]"
              title="Открыть контракт с ближайшей экспирацией ≤ 7 дней в инспекторе"
            >
              <AlertTriangle className="size-3.5" />
              Экспирация ≤7д: {risk.expiring_soon.length}
              <Bell className="ml-0.5 size-3" />
            </button>
          ) : null}

          <button
            type="button"
            onClick={() => void navigate({ to: "/options" })}
            className="ht-pressable cursor-pointer rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2 py-1 text-[11px] font-medium text-[var(--text-secondary)] hover:border-[var(--border-active)] hover:text-[var(--text-primary)]"
          >
            Опционы
          </button>
          <button
            type="button"
            onClick={() => setModalOpen(true)}
            className="ht-pressable inline-flex cursor-pointer items-center gap-1 rounded-[4px] border border-[var(--color-primary)] bg-[var(--bg-toolbar)] px-2 py-1 text-[11px] font-medium text-[var(--color-primary)] hover:bg-[var(--color-primary)] hover:text-white"
          >
            <Plus className="size-3.5" /> ETF / Опцион
          </button>
        </div>
      </div>

      {/* Expiring Soon Highlight List (<= 7 days) — Clickable chips opening SplitViewInspector */}
      {risk && risk.expiring_soon.length > 0 ? (
        <div className="pointer-events-auto relative z-20 flex flex-wrap items-center gap-2 rounded-[4px] border border-[var(--color-warning)]/40 bg-[var(--bg-toolbar)] px-3 py-1.5 text-[11px]">
          <span className="font-semibold text-[var(--color-warning)]">Ближайшая экспирация (≤ 7 дн.):</span>
          {risk.expiring_soon.map((pos) => (
            <button
              key={pos.id}
              type="button"
              onClick={() => openOptionInspector(pos)}
              className={`ht-pressable cursor-pointer rounded-[3px] border px-2 py-0.5 font-mono text-[10.5px] tabular-nums transition-colors ${
                selectedPos?.id === pos.id
                  ? "border-[var(--color-primary)] bg-[var(--color-primary)]/15 font-semibold text-[var(--color-primary)]"
                  : "border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-primary)] hover:border-[var(--color-warning)]"
              }`}
              title="Нажмите, чтобы открыть опцион в инспекторе (Редактировать / Закрыть / Удалить)"
            >
              {pos.contract_symbol} ({pos.dte_days}д · {pos.account_label})
            </button>
          ))}
        </div>
      ) : null}

      {/* Right-Side SplitViewInspector for selected Option Contract */}
      {selectedPos ? (
        <div className="fixed top-[48px] right-0 bottom-0 z-40 flex max-w-[95vw]">
          <SplitViewInspector
            open={Boolean(selectedPos)}
            onClose={() => setSelectedPos(null)}
            title={selectedPos.contract_symbol}
            subtitle={`${selectedPos.underlying_symbol} · ${selectedPos.option_type.toUpperCase()} · ${selectedPos.account_label}`}
            badge={selectedPos.dte_days != null ? `${selectedPos.dte_days}д` : selectedPos.side.toUpperCase()}
            icon={<AssetIcon symbol={selectedPos.underlying_symbol || selectedPos.symbol} size={20} />}
            assetSymbol={selectedPos.underlying_symbol}
            className="rounded-none border-y-0 border-r-0 lg:w-[380px]"
            bodyClassName="space-y-3 text-xs"
          >
            <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2.5">
              <div className="mb-1.5 text-[10px] font-semibold uppercase tracking-wide text-[var(--text-secondary)]">
                Параметры контракта
              </div>
              <div className="grid grid-cols-2 gap-y-1.5 font-mono text-[11px] tabular-nums">
                <span className="text-[var(--text-secondary)]">Сторона / Тип</span>
                <span className="text-right font-semibold uppercase text-[var(--text-primary)]">
                  {selectedPos.side} {selectedPos.option_type}
                </span>
                <span className="text-[var(--text-secondary)]">Страйк</span>
                <span className="text-right font-semibold text-[var(--text-primary)]">
                  {selectedPos.strike != null ? `$${selectedPos.strike.toLocaleString("en-US")}` : "—"}
                </span>
                <span className="text-[var(--text-secondary)]">Экспирация</span>
                <span className="text-right text-[var(--color-warning)]">
                  {selectedPos.expiration_date} ({selectedPos.dte_days ?? "—"} дн.)
                </span>
                <span className="text-[var(--text-secondary)]">Контрактов × Множ.</span>
                <span className="text-right text-[var(--text-primary)]">
                  {selectedPos.quantity} × {selectedPos.multiplier}
                </span>
                <span className="text-[var(--text-secondary)]">Ср. премия</span>
                <span className="text-right font-semibold text-[var(--text-primary)]">
                  ${selectedPos.avg_premium.toFixed(2)}
                </span>
              </div>
            </div>

            <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2.5">
              <div className="mb-1.5 text-[10px] font-semibold uppercase tracking-wide text-[var(--text-secondary)]">
                Греки позиции
              </div>
              <div className="grid grid-cols-2 gap-y-1.5 font-mono text-[11px] tabular-nums">
                <span className="text-[var(--text-secondary)]">Delta (Δ)</span>
                <span className="text-right font-semibold text-[var(--text-primary)]">{selectedPos.delta.toFixed(3)}</span>
                <span className="text-[var(--text-secondary)]">Gamma (Γ)</span>
                <span className="text-right text-[var(--text-primary)]">{selectedPos.gamma.toFixed(5)}</span>
                <span className="text-[var(--text-secondary)]">Theta (Θ / день)</span>
                <span className="text-right text-[var(--color-loss)]">${selectedPos.theta.toFixed(2)}</span>
                <span className="text-[var(--text-secondary)]">Vega (ν)</span>
                <span className="text-right text-[var(--text-primary)]">{selectedPos.vega.toFixed(3)}</span>
              </div>
            </div>

            {editing ? (
              <div className="space-y-2 rounded-[4px] border border-[var(--color-primary)]/40 bg-[var(--bg-workspace)] p-2.5">
                <div className="text-[10px] font-semibold uppercase tracking-wide text-[var(--color-primary)]">
                  Редактирование контракта
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <div>
                    <label className="mb-0.5 block text-[10px] text-[var(--text-secondary)]">Контрактов</label>
                    <input
                      type="number"
                      step="any"
                      value={editQty}
                      onChange={(e) => setEditQty(e.target.value)}
                      className="w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 font-mono text-[11.5px]"
                    />
                  </div>
                  <div>
                    <label className="mb-0.5 block text-[10px] text-[var(--text-secondary)]">Ср. премия ($)</label>
                    <input
                      type="number"
                      step="any"
                      value={editPremium}
                      onChange={(e) => setEditPremium(e.target.value)}
                      className="w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 font-mono text-[11.5px]"
                    />
                  </div>
                  <div>
                    <label className="mb-0.5 block text-[10px] text-[var(--text-secondary)]">Страйк ($)</label>
                    <input
                      type="number"
                      step="any"
                      value={editStrike}
                      onChange={(e) => setEditStrike(e.target.value)}
                      className="w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 font-mono text-[11.5px]"
                    />
                  </div>
                  <div>
                    <label className="mb-0.5 block text-[10px] text-[var(--text-secondary)]">Экспирация</label>
                    <input
                      type="date"
                      value={editExpiry}
                      onChange={(e) => setEditExpiry(e.target.value)}
                      className="w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 font-mono text-[11.5px]"
                    />
                  </div>
                </div>
                <div className="flex justify-end gap-1.5 pt-1">
                  <button
                    type="button"
                    onClick={() => setEditing(false)}
                    className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2.5 py-1 text-[11px]"
                  >
                    Отмена
                  </button>
                  <button
                    type="button"
                    disabled={actionBusy}
                    onClick={() => void handleSaveEdit()}
                    className="rounded-[4px] border border-[var(--color-primary)] bg-[var(--color-primary)] px-2.5 py-1 text-[11px] font-medium text-white disabled:opacity-50"
                  >
                    {actionBusy ? "Сохранение..." : "Сохранить"}
                  </button>
                </div>
              </div>
            ) : null}

            <div className="grid grid-cols-3 gap-1.5 pt-1">
              <button
                type="button"
                disabled={actionBusy}
                onClick={() => setEditing((v) => !v)}
                className="ht-pressable inline-flex items-center justify-center gap-1 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2 py-1.5 text-[11px] font-medium text-[var(--text-primary)] hover:border-[var(--color-primary)]"
              >
                <Edit3 className="size-3" />
                Редактировать
              </button>
              <button
                type="button"
                disabled={actionBusy}
                onClick={() => void handleCloseOrDelete("close")}
                className="ht-pressable inline-flex items-center justify-center gap-1 rounded-[4px] border border-[var(--color-warning)]/50 bg-[var(--bg-toolbar)] px-2 py-1.5 text-[11px] font-medium text-[var(--color-warning)] hover:border-[var(--color-warning)]"
              >
                <XCircle className="size-3" />
                Закрыть
              </button>
              <button
                type="button"
                disabled={actionBusy}
                onClick={() => void handleCloseOrDelete("delete")}
                className="ht-pressable inline-flex items-center justify-center gap-1 rounded-[4px] border border-[var(--color-loss)]/50 bg-[var(--bg-toolbar)] px-2 py-1.5 text-[11px] font-medium text-[var(--color-loss)] hover:border-[var(--color-loss)]"
              >
                <Trash2 className="size-3" />
                Удалить
              </button>
            </div>
          </SplitViewInspector>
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
              <label className="mb-1 block text-[11px] text-[var(--text-secondary)]">Счёт (Брокер)</label>
              <DropSelect
                value={portfolioId}
                onValueChange={setPortfolioId}
                searchable
                options={portfolios.map((p) => ({
                  value: p.id,
                  label: p.display_label || `${p.name} (${p.provider})`,
                }))}
                placeholder="Выберите счёт..."
              />
            </div>
            <div>
              <label className="mb-1 block text-[11px] text-[var(--text-secondary)]">Класс актива</label>
              <DropSelect
                value={assetClass}
                onValueChange={(v) => setAssetClass(v as "etf" | "option")}
                options={[
                  { value: "etf", label: "ETF (Фонд)" },
                  { value: "option", label: "Опцион (Call / Put)" },
                ]}
              />
            </div>
          </div>

          <div className="grid grid-cols-3 gap-2">
            <div>
              <label className="mb-1 block text-[11px] text-[var(--text-secondary)]">
                {assetClass === "option" ? "Базовый актив" : "Тикер ETF"}
              </label>
              <input
                value={symbol}
                onChange={(e) => setSymbol(e.target.value.toUpperCase())}
                placeholder="SPY / QQQ / BTC"
                className="w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 font-mono text-[12px]"
              />
            </div>
            <div>
              <label className="mb-1 block text-[11px] text-[var(--text-secondary)]">Количество</label>
              <input
                type="number"
                step="any"
                value={quantity}
                onChange={(e) => setQuantity(e.target.value)}
                className="w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 font-mono text-[12px] tabular-nums"
              />
            </div>
            <div>
              <label className="mb-1 block text-[11px] text-[var(--text-secondary)]">
                {assetClass === "option" ? "Ср. премия ($)" : "Ср. цена ($)"}
              </label>
              <input
                type="number"
                step="any"
                value={avgPrice}
                onChange={(e) => setAvgPrice(e.target.value)}
                className="w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 font-mono text-[12px] tabular-nums"
              />
            </div>
          </div>

          {assetClass === "option" ? (
            <>
              <div className="grid grid-cols-4 gap-2">
                <div>
                  <label className="mb-1 block text-[11px] text-[var(--text-secondary)]">Тип</label>
                  <DropSelect
                    value={optionType}
                    onValueChange={(v) => setOptionType(v as "call" | "put")}
                    options={[
                      { value: "call", label: "Call" },
                      { value: "put", label: "Put" },
                    ]}
                  />
                </div>
                <div>
                  <label className="mb-1 block text-[11px] text-[var(--text-secondary)]">Сторона</label>
                  <DropSelect
                    value={side}
                    onValueChange={(v) => setSide(v as "long" | "short")}
                    options={[
                      { value: "long", label: "Long" },
                      { value: "short", label: "Short" },
                    ]}
                  />
                </div>
                <div>
                  <label className="mb-1 block text-[11px] text-[var(--text-secondary)]">Страйк ($)</label>
                  <input
                    type="number"
                    step="any"
                    value={strike}
                    onChange={(e) => setStrike(e.target.value)}
                    className="w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 font-mono text-[12px] tabular-nums"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-[11px] text-[var(--text-secondary)]">Множитель</label>
                  <DropSelect
                    value={multiplier}
                    onValueChange={setMultiplier}
                    options={[
                      { value: "100", label: "100 (US ETF/Акции)" },
                      { value: "1", label: "1 (Крипто)" },
                    ]}
                  />
                </div>
              </div>
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="mb-1 block text-[11px] text-[var(--text-secondary)]">Дата экспирации</label>
                  <input
                    type="date"
                    value={expiration}
                    onChange={(e) => setExpiration(e.target.value)}
                    className="w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 font-mono text-[12px]"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-[11px] text-[var(--text-secondary)]">Код контракта (OCC / Deribit)</label>
                  <input
                    value={contractSymbol}
                    onChange={(e) => setContractSymbol(e.target.value.toUpperCase())}
                    placeholder="Автогенерация или SPY261218C00600000"
                    className="w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 font-mono text-[12px]"
                  />
                </div>
              </div>
            </>
          ) : null}

          {error ? <div className="text-[11px] text-[var(--color-loss)]">{error}</div> : null}

          <div className="flex justify-end gap-2 pt-1">
            <button
              type="button"
              onClick={() => setModalOpen(false)}
              className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-3 py-1 text-[11.5px]"
            >
              Отмена
            </button>
            <button
              type="button"
              disabled={saving}
              onClick={() => void handleCreatePosition()}
              className="rounded-[4px] border border-[var(--color-primary)] bg-[var(--color-primary)] px-3 py-1 text-[11.5px] font-medium text-white disabled:opacity-50"
            >
              {saving ? "Сохранение..." : "Сохранить (⌘Enter)"}
            </button>
          </div>
        </div>
      </TerminalModal>
    </>
  );
}
