import { useCallback, useEffect, useState } from "react";

import { Briefcase, Plus, Trash2, Upload } from "lucide-react";

import { DropSelect, KpiGridSkeleton, TableSkeleton, TerminalModal } from "@/components/core";
import { notify } from "@/components/ui/toast";
import { apiRequest } from "@/framework/api-client";
import { useLiveEvents } from "@/framework/use-live-socket";

interface ExternalPosition {
  id: string;
  portfolio_id: string;
  symbol: string;
  asset_class: string;
  quantity: number;
  avg_price: number;
  current_price: number;
  market_value_usd: number;
  cost_basis_usd: number;
  commission_usd: number;
  unrealized_pnl_usd: number;
  unrealized_pnl_pct: number;
  realized_pnl_usd: number;
  acquired_at: string;
  notes: string;
}

interface ExternalPortfolio {
  id: string;
  name: string;
  kind: "MANUAL" | "PAPER" | "IBKR";
  currency: string;
  initial_cash_usd: number;
  notes: string;
  market_value_usd: number;
  cost_basis_usd: number;
  unrealized_pnl_usd: number;
  realized_pnl_usd: number;
  commission_usd: number;
  xirr_pct: number | null;
  twr_pct: number | null;
  positions_count: number;
  positions: ExternalPosition[];
}

function fmtUsd(v: number): string {
  return `$${Number(v || 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function fmtSignedUsd(v: number): string {
  const n = Number(v || 0);
  const s = n > 0 ? "+" : n < 0 ? "-" : "";
  return `${s}$${Math.abs(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export function ExternalPortfoliosPanel() {
  const [portfolios, setPortfolios] = useState<ExternalPortfolio[]>([]);
  const [loading, setLoading] = useState(true);
  const [selectedId, setSelectedId] = useState<string>("");

  const [createPortOpen, setCreatePortOpen] = useState(false);
  const [portForm, setPortForm] = useState({ name: "", kind: "MANUAL" as "MANUAL" | "PAPER" | "IBKR", initial_cash_usd: "10000", notes: "" });

  const [addPosOpen, setAddPosOpen] = useState(false);
  const [posForm, setPosForm] = useState({
    symbol: "",
    asset_class: "equity" as "equity" | "etf" | "bond" | "crypto",
    quantity: "",
    avg_price: "",
    current_price: "",
    commission_usd: "0",
    acquired_at: new Date().toISOString().slice(0, 10),
  });

  const [csvOpen, setCsvOpen] = useState(false);
  const [csvText, setCsvText] = useState("Тикер,Количество,Средняя цена,Дата,Комиссия\nVOO,10,480.0,2025-02-01,1.5\nAAPL,15,210.0,2025-04-10,1.0");

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await apiRequest<ExternalPortfolio[]>("/portfolio/external");
      const list = Array.isArray(res) ? res : [];
      setPortfolios(list);
      setSelectedId((prev) => (prev && list.some((p) => p.id === prev) ? prev : list[0]?.id ?? ""));
    } catch {
      setPortfolios([]);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  useLiveEvents("entity.changed", (evt) => {
    if ((evt.data as Record<string, unknown>)?.entity === "external_portfolio") {
      void load();
    }
  });

  const active = portfolios.find((p) => p.id === selectedId) ?? portfolios[0] ?? null;

  const handleCreatePortfolio = async () => {
    if (!portForm.name.trim()) {
      notify.error("Укажите название портфеля");
      return;
    }
    try {
      const created = await apiRequest<ExternalPortfolio>("/portfolio/external", {
        method: "POST",
        body: JSON.stringify({
          name: portForm.name.trim(),
          kind: portForm.kind,
          initial_cash_usd: Number(portForm.initial_cash_usd) || 0,
          notes: portForm.notes.trim(),
        }),
      });
      notify.success(`Портфель «${created.name}» создан`);
      setCreatePortOpen(false);
      setPortForm({ name: "", kind: "MANUAL", initial_cash_usd: "10000", notes: "" });
      await load();
      setSelectedId(created.id);
    } catch (e) {
      notify.error(e instanceof Error ? e.message : "Ошибка создания портфеля");
    }
  };

  const handleAddPosition = async () => {
    if (!active || !posForm.symbol.trim() || !Number(posForm.quantity) || !Number(posForm.avg_price)) {
      notify.error("Заполните тикер, количество и среднюю цену");
      return;
    }
    try {
      await apiRequest(`/portfolio/external/${active.id}/positions`, {
        method: "POST",
        body: JSON.stringify({
          symbol: posForm.symbol.trim().toUpperCase(),
          asset_class: posForm.asset_class,
          quantity: Number(posForm.quantity),
          avg_price: Number(posForm.avg_price),
          current_price: Number(posForm.current_price) || Number(posForm.avg_price),
          commission_usd: Number(posForm.commission_usd) || 0,
          acquired_at: posForm.acquired_at || undefined,
        }),
      });
      notify.success(`Позиция ${posForm.symbol.toUpperCase()} добавлена`);
      setAddPosOpen(false);
      setPosForm({ symbol: "", asset_class: "equity", quantity: "", avg_price: "", current_price: "", commission_usd: "0", acquired_at: new Date().toISOString().slice(0, 10) });
      await load();
    } catch (e) {
      notify.error(e instanceof Error ? e.message : "Ошибка добавления позиции");
    }
  };

  const handleImportCsv = async () => {
    if (!active || !csvText.trim()) return;
    try {
      const res = await apiRequest<{ imported: number }>(`/portfolio/external/${active.id}/import-csv`, {
        method: "POST",
        body: JSON.stringify({ csv_text: csvText }),
      });
      notify.success(`Импортировано позиций: ${res.imported}`);
      setCsvOpen(false);
      await load();
    } catch (e) {
      notify.error(e instanceof Error ? e.message : "Ошибка CSV-импорта");
    }
  };

  const handleDeletePos = async (posId: string) => {
    if (!active) return;
    try {
      await apiRequest(`/portfolio/external/${active.id}/positions/${posId}`, { method: "DELETE" });
      notify.success("Позиция удалена");
      await load();
    } catch (e) {
      notify.error(e instanceof Error ? e.message : "Ошибка удаления");
    }
  };

  return (
    <div className="flex flex-col gap-2">
      {/* Portfolio Selector & Actions */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2">
        <div className="flex flex-wrap items-center gap-1.5">
          {portfolios.map((p) => (
            <button
              key={p.id}
              type="button"
              onClick={() => setSelectedId(p.id)}
              className={`inline-flex h-[var(--control-sm)] items-center gap-1.5 rounded-[4px] px-2.5 text-xs font-medium ${
                active?.id === p.id
                  ? "bg-[var(--color-primary)] text-white"
                  : "border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              }`}
            >
              <Briefcase className="size-3" />
              <span>{p.name}</span>
              <span className="rounded-[2px] bg-black/15 px-1 font-mono text-[9px]">{p.kind}</span>
            </button>
          ))}
          <button
            type="button"
            onClick={() => setCreatePortOpen(true)}
            className="inline-flex h-[var(--control-sm)] items-center gap-1 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-toolbar)]"
          >
            <Plus className="size-3.5" /> Новый портфель (Manual / Paper / IBKR)
          </button>
        </div>

        {active ? (
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => setCsvOpen(true)}
              className="inline-flex h-[var(--control-sm)] items-center gap-1 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2.5 text-xs font-medium text-[var(--text-primary)]"
            >
              <Upload className="size-3.5" /> CSV-импорт
            </button>
            <button
              type="button"
              onClick={() => setAddPosOpen(true)}
              className="inline-flex h-[var(--control-sm)] items-center gap-1 rounded-[4px] bg-[var(--color-primary)] px-2.5 text-xs font-medium text-white"
            >
              <Plus className="size-3.5" /> Добавить позицию
            </button>
          </div>
        ) : null}
      </div>

      {loading && portfolios.length === 0 ? (
        <KpiGridSkeleton count={5} />
      ) : !active ? (
        <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-8 text-center text-xs text-[var(--text-secondary)]">
          Создайте внешний (Manual / IBKR) или демо-портфель (Paper Trading) для учёта долгосрочных акций, ETF и облигаций с серверным расчётом XIRR и TWR.
        </div>
      ) : (
        <>
          {/* KPI Strip: Market Value, Unrealized PnL, Realized PnL, XIRR, TWR */}
          <div className="grid grid-cols-2 gap-1 md:grid-cols-5">
            <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5">
              <div className="text-[10px] uppercase text-[var(--text-secondary)]">Стоимость портфеля</div>
              <div className="mt-0.5 font-mono text-sm font-semibold text-[var(--text-primary)] tabular-nums">
                {fmtUsd(active.market_value_usd)}
              </div>
            </div>
            <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5">
              <div className="text-[10px] uppercase text-[var(--text-secondary)]">Нереализованный PnL</div>
              <div
                className={`mt-0.5 font-mono text-sm font-semibold tabular-nums ${
                  active.unrealized_pnl_usd >= 0 ? "text-[var(--color-profit)]" : "text-[var(--color-loss)]"
                }`}
              >
                {fmtSignedUsd(active.unrealized_pnl_usd)}
              </div>
            </div>
            <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5">
              <div className="text-[10px] uppercase text-[var(--text-secondary)]">Реализованный PnL</div>
              <div
                className={`mt-0.5 font-mono text-sm font-semibold tabular-nums ${
                  active.realized_pnl_usd >= 0 ? "text-[var(--color-profit)]" : "text-[var(--color-loss)]"
                }`}
              >
                {fmtSignedUsd(active.realized_pnl_usd)}
              </div>
            </div>
            <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5">
              <div className="text-[10px] uppercase text-[var(--text-secondary)]">XIRR (годовых)</div>
              <div
                className={`mt-0.5 font-mono text-sm font-semibold tabular-nums ${
                  active.xirr_pct == null
                    ? "text-[var(--text-secondary)]"
                    : active.xirr_pct > 0
                      ? "text-[var(--color-profit)]"
                      : active.xirr_pct < 0
                        ? "text-[var(--color-loss)]"
                        : "text-[var(--text-primary)]"
                }`}
              >
                {active.xirr_pct == null
                  ? "—"
                  : `${active.xirr_pct > 0 ? "+" : ""}${active.xirr_pct.toFixed(2)}%`}
              </div>
            </div>
            <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5">
              <div className="text-[10px] uppercase text-[var(--text-secondary)]">TWR (взвеш. по времени)</div>
              <div
                className={`mt-0.5 font-mono text-sm font-semibold tabular-nums ${
                  active.twr_pct == null
                    ? "text-[var(--text-secondary)]"
                    : active.twr_pct > 0
                      ? "text-[var(--color-profit)]"
                      : active.twr_pct < 0
                        ? "text-[var(--color-loss)]"
                        : "text-[var(--text-primary)]"
                }`}
              >
                {active.twr_pct == null
                  ? "—"
                  : `${active.twr_pct > 0 ? "+" : ""}${active.twr_pct.toFixed(2)}%`}
              </div>
            </div>
          </div>

          {/* Positions Table */}
          <div className="overflow-x-auto rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
            {loading ? (
              <div className="p-2">
                <TableSkeleton rows={4} columns={8} />
              </div>
            ) : (
              <table className="w-full border-collapse font-mono text-xs tabular-nums">
                <thead className="bg-[var(--bg-toolbar)] font-sans text-[10px] uppercase text-[var(--text-secondary)]">
                  <tr className="border-b border-[var(--border-subtle)]">
                    <th className="px-3 py-2 text-left">Тикер</th>
                    <th className="px-2.5 py-2 text-left">Класс</th>
                    <th className="px-2.5 py-2 text-right">Кол-во</th>
                    <th className="px-2.5 py-2 text-right">Сред. цена ($)</th>
                    <th className="px-2.5 py-2 text-right">Текущая ($)</th>
                    <th className="px-2.5 py-2 text-right">Стоимость ($)</th>
                    <th className="px-2.5 py-2 text-right">Комиссия ($)</th>
                    <th className="px-2.5 py-2 text-right">Unrealized PnL ($)</th>
                    <th className="px-2.5 py-2 text-right" />
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border-subtle)]">
                  {active.positions.length === 0 ? (
                    <tr>
                      <td colSpan={9} className="px-3 py-6 text-center font-sans text-xs text-[var(--text-secondary)]">
                        Нет позиций — добавьте вручную или импортируйте CSV
                      </td>
                    </tr>
                  ) : (
                    active.positions.map((pos) => (
                      <tr key={pos.id} className="hover:bg-[var(--bg-toolbar)]">
                        <td className="px-3 py-2 font-semibold text-[var(--text-primary)]">{pos.symbol}</td>
                        <td className="px-2.5 py-2 font-sans text-[11px] uppercase text-[var(--text-secondary)]">{pos.asset_class}</td>
                        <td className="px-2.5 py-2 text-right">{pos.quantity}</td>
                        <td className="px-2.5 py-2 text-right">{fmtUsd(pos.avg_price)}</td>
                        <td className="px-2.5 py-2 text-right">{fmtUsd(pos.current_price)}</td>
                        <td className="px-2.5 py-2 text-right font-medium text-[var(--text-primary)]">
                          {fmtUsd(pos.market_value_usd)}
                        </td>
                        <td className="px-2.5 py-2 text-right text-[var(--text-secondary)]">{fmtUsd(pos.commission_usd)}</td>
                        <td
                          className={`px-2.5 py-2 text-right font-semibold ${
                            pos.unrealized_pnl_usd >= 0 ? "text-[var(--color-profit)]" : "text-[var(--color-loss)]"
                          }`}
                        >
                          {fmtSignedUsd(pos.unrealized_pnl_usd)} ({pos.unrealized_pnl_pct > 0 ? "+" : ""}
                          {pos.unrealized_pnl_pct.toFixed(1)}%)
                        </td>
                        <td className="px-2.5 py-2 text-right">
                          <button
                            type="button"
                            onClick={() => void handleDeletePos(pos.id)}
                            className="rounded-[4px] p-1 text-[var(--color-loss)] hover:bg-[var(--bg-flash-down)]"
                          >
                            <Trash2 className="size-3.5" />
                          </button>
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            )}
          </div>
        </>
      )}

      {/* Modal: Create Portfolio */}
      <TerminalModal open={createPortOpen} onClose={() => setCreatePortOpen(false)} title="Новый внешний / демо-портфель" size="sm">
        <div className="flex flex-col gap-2.5">
          <input
            type="text"
            placeholder="Название (напр. IBKR Долгосрок или Paper ETF)"
            value={portForm.name}
            onChange={(e) => setPortForm((f) => ({ ...f, name: e.target.value }))}
            className="h-8 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 text-xs text-[var(--text-primary)]"
          />
          <DropSelect
            value={portForm.kind}
            onValueChange={(v) => setPortForm((f) => ({ ...f, kind: v as "MANUAL" | "PAPER" | "IBKR" }))}
            options={[
              { value: "MANUAL", label: "Ручной учёт (Manual)" },
              { value: "IBKR", label: "Брокерский портфель (IBKR)" },
              { value: "PAPER", label: "Демо-портфель (Paper Trading)" },
            ]}
          />
          <input
            type="number"
            placeholder="Начальный капитал ($)"
            value={portForm.initial_cash_usd}
            onChange={(e) => setPortForm((f) => ({ ...f, initial_cash_usd: e.target.value }))}
            className="h-8 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 font-mono text-xs text-[var(--text-primary)]"
          />
          <div className="flex justify-end gap-2 pt-1">
            <button type="button" onClick={() => setCreatePortOpen(false)} className="h-8 rounded-[4px] border border-[var(--border-subtle)] px-3 text-xs">
              Отмена
            </button>
            <button type="button" onClick={() => void handleCreatePortfolio()} className="h-8 rounded-[4px] bg-[var(--color-primary)] px-3.5 text-xs font-medium text-white">
              Создать
            </button>
          </div>
        </div>
      </TerminalModal>

      {/* Modal: Add Position */}
      <TerminalModal open={addPosOpen} onClose={() => setAddPosOpen(false)} title="Добавить позицию в портфель" size="md">
        <div className="grid grid-cols-2 gap-2.5">
          <input
            type="text"
            placeholder="Тикер (VOO, AAPL, TLT)"
            value={posForm.symbol}
            onChange={(e) => setPosForm((f) => ({ ...f, symbol: e.target.value.toUpperCase() }))}
            className="h-8 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 font-mono text-xs text-[var(--text-primary)]"
          />
          <DropSelect
            value={posForm.asset_class}
            onValueChange={(v) => setPosForm((f) => ({ ...f, asset_class: v as "equity" | "etf" | "bond" | "crypto" }))}
            options={[
              { value: "equity", label: "Акции" },
              { value: "etf", label: "ETF" },
              { value: "bond", label: "Облигации" },
              { value: "crypto", label: "Крипто" },
            ]}
          />
          <input
            type="number"
            placeholder="Количество"
            value={posForm.quantity}
            onChange={(e) => setPosForm((f) => ({ ...f, quantity: e.target.value }))}
            className="h-8 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 font-mono text-xs text-[var(--text-primary)]"
          />
          <input
            type="number"
            placeholder="Средняя цена ($)"
            value={posForm.avg_price}
            onChange={(e) => setPosForm((f) => ({ ...f, avg_price: e.target.value }))}
            className="h-8 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 font-mono text-xs text-[var(--text-primary)]"
          />
          <input
            type="date"
            value={posForm.acquired_at}
            onChange={(e) => setPosForm((f) => ({ ...f, acquired_at: e.target.value }))}
            className="h-8 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 font-mono text-xs text-[var(--text-primary)]"
          />
          <input
            type="number"
            placeholder="Комиссия ($)"
            value={posForm.commission_usd}
            onChange={(e) => setPosForm((f) => ({ ...f, commission_usd: e.target.value }))}
            className="h-8 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 font-mono text-xs text-[var(--text-primary)]"
          />
          <div className="col-span-2 flex justify-end gap-2 pt-1">
            <button type="button" onClick={() => setAddPosOpen(false)} className="h-8 rounded-[4px] border border-[var(--border-subtle)] px-3 text-xs">
              Отмена
            </button>
            <button type="button" onClick={() => void handleAddPosition()} className="h-8 rounded-[4px] bg-[var(--color-primary)] px-3.5 text-xs font-medium text-white">
              Сохранить позицию
            </button>
          </div>
        </div>
      </TerminalModal>

      {/* Modal: CSV Import */}
      <TerminalModal open={csvOpen} onClose={() => setCsvOpen(false)} title="CSV-импорт позиций (Тикер, Количество, Средняя цена, Дата, Комиссия)" size="md">
        <div className="flex flex-col gap-2.5">
          <textarea
            rows={6}
            value={csvText}
            onChange={(e) => setCsvText(e.target.value)}
            className="w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2 font-mono text-xs text-[var(--text-primary)]"
          />
          <div className="flex justify-end gap-2">
            <button type="button" onClick={() => setCsvOpen(false)} className="h-8 rounded-[4px] border border-[var(--border-subtle)] px-3 text-xs">
              Отмена
            </button>
            <button type="button" onClick={() => void handleImportCsv()} className="h-8 rounded-[4px] bg-[var(--color-primary)] px-3.5 text-xs font-medium text-white">
              Импортировать CSV
            </button>
          </div>
        </div>
      </TerminalModal>
    </div>
  );
}
