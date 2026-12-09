import { useCallback, useEffect, useMemo, useState } from "react";

import { createFileRoute } from "@tanstack/react-router";
import { Bell, BellOff, BellRing, History, Pencil, Plus, Power, Trash2 } from "lucide-react";

import {
  ConfirmDialog,
  DataTable,
  type DataTableColumn,
  DropSelect,
  PageHeader,
  TerminalModal,
} from "@/components/core";
import type { ProAlertHistoryItem, ProAlertItem } from "@/components/pro/WatchlistAlertsDock";
import { notify } from "@/components/ui/toast";
import { apiRequest } from "@/framework/api-client";
import { formatUsd } from "@/lib/format-currency";
import { getPortfolioSecAlerts, type PortfolioSecAlertsResponse } from "@/lib/research-api";

export const Route = createFileRoute("/(main)/_terminal/alerts")({
  component: AlertsCenterPage,
});

const ALERT_TYPE_LABELS: Record<ProAlertItem["alert_type"], string> = {
  price_cross: "Цена",
  stat_arb_z: "Z-Score",
  mt5_risk: "MT5 Риск",
  macro_pre: "Макро",
  ex_dividend: "Ex-Dividend (3д)",
  dividend_cut_risk: "Dividend Cut Risk",
  comex_outflow: "Отток COMEX",
  noaa_hurricane: "Ураган NOAA NHC",
  sec_efts: "SEC EFTS Радар",
};

const CONDITION_LABELS: Record<ProAlertItem["condition"], string> = {
  above: "Выше (≥)",
  below: "Ниже (≤)",
  abs_gte: "|Z| ≥",
  lt: "Меньше (<)",
  offline: "Офлайн",
  pre_15m: "За 15 мин",
};

interface AlertDraft {
  id?: string;
  alert_type: ProAlertItem["alert_type"];
  symbol: string;
  pair_symbol: string;
  condition: ProAlertItem["condition"];
  threshold: string;
  note: string;
  channel_sound: boolean;
  sound_tone: string;
  channel_telegram: boolean;
  channel_os: boolean;
  repeatable: boolean;
}

const EMPTY_DRAFT: AlertDraft = {
  alert_type: "price_cross",
  symbol: "XAUUSD",
  pair_symbol: "BTCUSD",
  condition: "above",
  threshold: "2650",
  note: "",
  channel_sound: true,
  sound_tone: "priceAlert",
  channel_telegram: true,
  channel_os: true,
  repeatable: false,
};

function AlertsCenterPage() {
  const [tab, setTab] = useState<"active" | "history">("active");
  const [typeFilter, setTypeFilter] = useState<string>("all");
  const [alerts, setAlerts] = useState<ProAlertItem[]>([]);
  const [history, setHistory] = useState<ProAlertHistoryItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [secAlerts, setSecAlerts] = useState<PortfolioSecAlertsResponse | null>(null);
  const [modalOpen, setModalOpen] = useState(false);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let alive = true;
    getPortfolioSecAlerts("live")
      .then((res) => {
        if (alive) setSecAlerts(res);
      })
      .catch(() => {
        // Non-blocking enrichment
      });
    return () => {
      alive = false;
    };
  }, []);
  const [draft, setDraft] = useState<AlertDraft>(EMPTY_DRAFT);
  const [deleteTarget, setDeleteTarget] = useState<ProAlertItem | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [symbolOptions, setSymbolOptions] = useState<Array<{ value: string; label: string; group?: string }>>([
    { value: "XAUUSD", label: "XAUUSD · Золото", group: "Металлы" },
    { value: "XAGUSD", label: "XAGUSD · Серебро", group: "Металлы" },
    { value: "BTCUSD", label: "BTCUSD · Bitcoin", group: "Крипто" },
    { value: "ETHUSD", label: "ETHUSD · Ethereum", group: "Крипто" },
    { value: "EURUSD", label: "EURUSD · Euro / USD", group: "Форекс" },
    { value: "GBPUSD", label: "GBPUSD · Pound / USD", group: "Форекс" },
    { value: "USOIL", label: "USOIL · WTI Crude", group: "Сырьё" },
    { value: "AAPL", label: "AAPL · Apple Inc.", group: "Акции" },
    { value: "MSFT", label: "MSFT · Microsoft Corp.", group: "Акции" },
    { value: "NVDA", label: "NVDA · NVIDIA Corp.", group: "Акции" },
    { value: "SCHD", label: "SCHD · Schwab US Dividend Equity ETF", group: "Дивиденды / ETF" },
    { value: "O", label: "O · Realty Income Corp.", group: "Дивиденды / ETF" },
    { value: "JNJ", label: "JNJ · Johnson & Johnson", group: "Дивиденды / ETF" },
    { value: "KO", label: "KO · Coca-Cola Co.", group: "Дивиденды / ETF" },
    { value: "SPY", label: "SPY · SPDR S&P 500 ETF", group: "ETF" },
  ]);

  const loadData = useCallback(async () => {
    try {
      const res = await apiRequest<{ alerts: ProAlertItem[]; history: ProAlertHistoryItem[] }>("/pro/alerts");
      setAlerts(res.alerts ?? []);
      setHistory(res.history ?? []);
    } catch (err) {
      notify.error("Ошибка загрузки алертов", err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadData();
    void apiRequest<{ items?: Array<{ symbol?: string; code?: string; name?: string; asset_class?: string }> }>(
      "/assets/tickers?limit=200",
    )
      .then((res) => {
        if (!Array.isArray(res.items) || res.items.length === 0) return;
        setSymbolOptions((prev) => {
          const map = new Map(prev.map((o) => [o.value, o]));
          for (const it of res.items ?? []) {
            const sym = String(it.symbol || it.code || "").toUpperCase();
            if (!sym || map.has(sym)) continue;
            map.set(sym, {
              value: sym,
              label: it.name ? `${sym} · ${it.name}` : sym,
              group: it.asset_class || undefined,
            });
          }
          return Array.from(map.values());
        });
      })
      .catch(() => undefined);
  }, [loadData]);

  const filteredAlerts = useMemo(() => {
    if (typeFilter === "all") return alerts;
    return alerts.filter((a) => a.alert_type === typeFilter);
  }, [alerts, typeFilter]);

  const openCreate = () => {
    setDraft(EMPTY_DRAFT);
    setModalOpen(true);
  };

  const openEdit = (item: ProAlertItem) => {
    setDraft({
      id: item.id,
      alert_type: item.alert_type,
      symbol: item.symbol,
      pair_symbol: item.pair_symbol ?? "",
      condition: item.condition,
      threshold: String(item.threshold),
      note: item.note ?? "",
      channel_sound: item.channel_sound,
      sound_tone: item.sound_tone || "priceAlert",
      channel_telegram: item.channel_telegram,
      channel_os: item.channel_os,
      repeatable: item.repeatable,
    });
    setModalOpen(true);
  };

  const handleSave = async () => {
    const threshold = Number.parseFloat(draft.threshold.replace(",", "."));
    if (!draft.symbol.trim() || !Number.isFinite(threshold)) {
      notify.error("Проверьте данные", "Укажите символ и корректный числовой порог.");
      return;
    }
    setSaving(true);
    try {
      const body = {
        alert_type: draft.alert_type,
        symbol: draft.symbol.trim().toUpperCase(),
        pair_symbol: draft.alert_type === "stat_arb_z" ? draft.pair_symbol.trim().toUpperCase() : null,
        condition: draft.alert_type === "stat_arb_z" ? "abs_gte" : draft.condition,
        threshold,
        note: draft.note.trim(),
        channel_sound: draft.channel_sound,
        sound_tone: draft.sound_tone,
        channel_telegram: draft.channel_telegram,
        channel_os: draft.channel_os,
        repeatable: draft.repeatable,
      };
      if (draft.id) {
        const updated = await apiRequest<ProAlertItem>(`/pro/alerts/${draft.id}`, {
          method: "PATCH",
          body: JSON.stringify(body),
        });
        setAlerts((prev) => prev.map((a) => (a.id === updated.id ? updated : a)));
        notify.success("Алерт обновлён", updated.symbol);
      } else {
        const created = await apiRequest<ProAlertItem>("/pro/alerts", {
          method: "POST",
          body: JSON.stringify(body),
        });
        setAlerts((prev) => [created, ...prev]);
        notify.success("Алерт создан", created.symbol);
      }
      setModalOpen(false);
    } catch (err) {
      notify.error("Ошибка сохранения", err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const toggleAlert = async (item: ProAlertItem) => {
    try {
      const updated = await apiRequest<ProAlertItem>(`/pro/alerts/${item.id}`, {
        method: "PATCH",
        body: JSON.stringify({ enabled: !item.enabled }),
      });
      setAlerts((prev) => prev.map((a) => (a.id === updated.id ? updated : a)));
    } catch (err) {
      notify.error("Ошибка", err instanceof Error ? err.message : String(err));
    }
  };

  const confirmDelete = async () => {
    if (!deleteTarget) return;
    setDeleting(true);
    try {
      await apiRequest(`/pro/alerts/${deleteTarget.id}`, { method: "DELETE" });
      setAlerts((prev) => prev.filter((a) => a.id !== deleteTarget.id));
      notify.success("Алерт удалён", deleteTarget.symbol);
      setDeleteTarget(null);
    } catch (err) {
      notify.error("Ошибка удаления", err instanceof Error ? err.message : String(err));
    } finally {
      setDeleting(false);
    }
  };

  const activeColumns: DataTableColumn<ProAlertItem>[] = [
    {
      id: "status",
      header: "Статус",
      label: "Статус",
      defaultWidth: 96,
      accessor: (r) => (r.enabled ? "Активен" : "Пауза"),
      render: (r) => (
        <span
          className="inline-flex items-center gap-1 rounded-[2px] px-1.5 py-0.5 text-[10px] font-semibold"
          style={{
            color: r.enabled ? "var(--color-profit)" : "var(--text-secondary)",
            backgroundColor: r.enabled ? "var(--bg-flash-up)" : "var(--bg-toolbar)",
          }}
        >
          <span
            className="size-1.5 rounded-full"
            style={{ backgroundColor: r.enabled ? "var(--color-profit)" : "var(--text-secondary)" }}
          />
          {r.enabled ? "Активен" : "Пауза"}
        </span>
      ),
    },
    {
      id: "symbol",
      header: "Инструмент",
      label: "Инструмент",
      defaultPinned: true,
      accessor: (r) => (r.pair_symbol ? `${r.symbol}/${r.pair_symbol}` : r.symbol),
      render: (r) => (
        <span className="font-mono font-semibold text-[var(--text-primary)]">
          {r.pair_symbol ? `${r.symbol} / ${r.pair_symbol}` : r.symbol}
        </span>
      ),
    },
    {
      id: "alert_type",
      header: "Тип",
      label: "Тип",
      accessor: (r) => ALERT_TYPE_LABELS[r.alert_type] ?? r.alert_type,
      render: (r) => (
        <span className="rounded-[2px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--text-secondary)]">
          {ALERT_TYPE_LABELS[r.alert_type] ?? r.alert_type}
        </span>
      ),
    },
    {
      id: "condition",
      header: "Условие",
      label: "Условие",
      accessor: (r) => CONDITION_LABELS[r.condition] ?? r.condition,
    },
    {
      id: "threshold",
      header: "Порог",
      label: "Порог",
      numeric: true,
      accessor: (r) => r.threshold,
      render: (r) =>
        r.alert_type === "price_cross" ? formatUsd(r.threshold) : r.threshold.toFixed(2),
    },
    {
      id: "channels",
      header: "Каналы",
      label: "Каналы",
      sortable: false,
      accessor: (r) =>
        [r.channel_sound ? "Звук" : "", r.channel_telegram ? "Telegram" : "", r.channel_os ? "OS" : ""]
          .filter(Boolean)
          .join(", "),
      render: (r) => (
        <div className="flex items-center gap-1 text-[10px] text-[var(--text-secondary)]">
          {r.channel_sound ? (
            <span className="rounded-[2px] bg-[var(--bg-toolbar)] px-1 py-0.5">Звук</span>
          ) : null}
          {r.channel_telegram ? (
            <span className="rounded-[2px] bg-[var(--bg-toolbar)] px-1 py-0.5">TG</span>
          ) : null}
          {r.channel_os ? (
            <span className="rounded-[2px] bg-[var(--bg-toolbar)] px-1 py-0.5">OS</span>
          ) : null}
        </div>
      ),
    },
    {
      id: "triggered_count",
      header: "Срабатываний",
      label: "Срабатываний",
      numeric: true,
      accessor: (r) => r.triggered_count,
    },
    {
      id: "note",
      header: "Комментарий",
      label: "Комментарий",
      accessor: (r) => r.note || "—",
      cellClassName: "max-w-[200px] truncate text-[var(--text-secondary)]",
    },
    {
      id: "actions",
      header: "",
      label: "Действия",
      sortable: false,
      align: "right",
      render: (r) => (
        <div className="flex items-center justify-end gap-1" onClick={(e) => e.stopPropagation()}>
          <button
            type="button"
            title={r.enabled ? "Поставить на паузу" : "Включить"}
            onClick={() => void toggleAlert(r)}
            className="inline-flex size-6 items-center justify-center rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:border-[var(--border-active)] hover:text-[var(--text-primary)]"
          >
            <Power className="size-3" />
          </button>
          <button
            type="button"
            title="Редактировать"
            onClick={() => openEdit(r)}
            className="inline-flex size-6 items-center justify-center rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:border-[var(--border-active)] hover:text-[var(--text-primary)]"
          >
            <Pencil className="size-3" />
          </button>
          <button
            type="button"
            title="Удалить"
            onClick={() => setDeleteTarget(r)}
            className="inline-flex size-6 items-center justify-center rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:border-[var(--color-loss)] hover:text-[var(--color-loss)]"
          >
            <Trash2 className="size-3" />
          </button>
        </div>
      ),
    },
  ];

  const historyColumns: DataTableColumn<ProAlertHistoryItem>[] = [
    {
      id: "triggered_at",
      header: "Время (UTC)",
      label: "Время (UTC)",
      accessor: (r) => r.triggered_at,
      render: (r) => (
        <span className="font-mono text-[11px] text-[var(--text-secondary)]">
          {new Date(r.triggered_at).toLocaleString("ru-RU", { timeZone: "UTC" })}
        </span>
      ),
    },
    {
      id: "symbol",
      header: "Инструмент",
      label: "Инструмент",
      accessor: (r) => r.symbol,
      render: (r) => <span className="font-mono font-semibold">{r.symbol}</span>,
    },
    {
      id: "threshold",
      header: "Порог",
      label: "Порог",
      numeric: true,
      accessor: (r) => r.threshold,
      render: (r) => formatUsd(r.threshold),
    },
    {
      id: "trigger_price",
      header: "Цена срабатывания",
      label: "Цена срабатывания",
      numeric: true,
      accessor: (r) => r.trigger_price ?? 0,
      render: (r) => (r.trigger_price != null ? formatUsd(r.trigger_price) : "—"),
    },
    {
      id: "message",
      header: "Сообщение",
      label: "Сообщение",
      accessor: (r) => r.message,
    },
    {
      id: "telegram_sent",
      header: "Telegram",
      label: "Telegram",
      accessor: (r) => (r.telegram_sent ? "Отправлено" : "—"),
    },
    {
      id: "actions",
      header: "",
      label: "Удалить",
      align: "right",
      render: (r) => (
        <button
          type="button"
          title="Удалить запись"
          onClick={(e) => {
            e.stopPropagation();
            void apiRequest(`/pro/alerts/history/${r.id}`, { method: "DELETE" })
              .then(() => {
                setHistory((prev) => prev.filter((h) => h.id !== r.id));
                notify.info("Запись удалена");
              })
              .catch((err) => notify.error("Ошибка", err instanceof Error ? err.message : String(err)));
          }}
          className="inline-flex h-6 items-center gap-1 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-1.5 text-[10px] text-[var(--color-loss)] hover:border-[var(--color-loss)]"
        >
          <Trash2 className="size-3" />
        </button>
      ),
    },
  ];

  return (
    <div className="space-y-3">
      <PageHeader
        title="Центр алертов"
        badge={`${alerts.filter((a) => a.enabled).length} акт.`}
        actions={
          <button
            type="button"
            onClick={openCreate}
            className="ht-pressable inline-flex h-8 items-center gap-1.5 rounded-[4px] border border-[var(--color-primary)] bg-[var(--color-primary)] px-3 text-[12px] font-medium text-white"
          >
            <Plus className="size-3.5" />
            <span>Создать алерт</span>
          </button>
        }
      />

      {secAlerts && secAlerts.alerts.length > 0 ? (
        <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5">
          <div className="mb-1.5 flex items-center justify-between text-[11px]">
            <span className="font-semibold uppercase tracking-wider text-[var(--text-primary)]">
              SEC EDGAR Приоритетные события портфеля (8-K 2.04/4.02/1.02 · Form 4 кластеры)
            </span>
            <span className="font-mono text-[10.5px] text-[var(--text-secondary)]">
              Проверено эмитентов: {secAlerts.scanned_issuers.join(", ")}
            </span>
          </div>
          <div className="flex flex-col gap-1">
            {secAlerts.alerts.slice(0, 6).map((ev, i) => (
              <a
                key={i}
                href={ev.filing_url}
                target="_blank"
                rel="noreferrer"
                className="flex flex-wrap items-center justify-between gap-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2.5 py-1.5 text-[11.5px] hover:border-[var(--border-active)]"
              >
                <div className="flex items-center gap-2 min-w-0">
                  <span
                    className={`rounded-[2px] px-1.5 py-0.5 font-mono text-[10px] font-semibold ${
                      ev.severity === "critical"
                        ? "bg-[var(--bg-flash-down)] text-[var(--color-loss)]"
                        : ev.severity === "high"
                          ? "border border-[var(--color-warning)] text-[var(--color-warning)]"
                          : "bg-[var(--bg-flash-up)] text-[var(--color-profit)]"
                    }`}
                  >
                    {ev.kind}
                  </span>
                  <span className="font-mono font-semibold text-[var(--text-primary)]">{ev.symbol}</span>
                  <span className="truncate text-[var(--text-secondary)]">{ev.title}</span>
                </div>
                <div className="flex items-center gap-3 font-mono text-[10.5px] tabular-nums">
                  <span className="text-[var(--text-secondary)]">{ev.date}</span>
                  <span className="font-semibold text-[var(--text-primary)]">
                    Вес: {ev.portfolio_weight_pct.toFixed(2)}%
                  </span>
                </div>
              </a>
            ))}
          </div>
        </div>
      ) : null}

      {tab === "active" ? (
        <DataTable
          tableId="alerts_center_active"
          data={filteredAlerts}
          columns={activeColumns}
          getRowId={(r) => r.id}
          loading={loading}
          emptyText="Активных алертов пока нет"
          enableSavedViews={filteredAlerts.length > 0}
          enableRowSelection={filteredAlerts.length > 0}
          enableColumnToggle={filteredAlerts.length > 0}
          toolbarLeft={
            <div className="flex flex-wrap items-center gap-1.5">
              <div className="inline-flex overflow-hidden rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
                <button
                  type="button"
                  onClick={() => setTab("active")}
                  className="inline-flex h-[var(--control-sm)] items-center gap-1 bg-[var(--color-primary)] px-2.5 text-[11px] font-medium text-white"
                >
                  <BellRing className="size-3" />
                  <span>Алерты ({alerts.length})</span>
                </button>
                <button
                  type="button"
                  onClick={() => setTab("history")}
                  className="inline-flex h-[var(--control-sm)] items-center gap-1 px-2.5 text-[11px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                >
                  <History className="size-3" />
                  <span>История ({history.length})</span>
                </button>
              </div>

              <div className="w-40">
                <DropSelect
                  value={typeFilter}
                  onValueChange={setTypeFilter}
                  options={[
                    { value: "all", label: "Все типы" },
                    { value: "price_cross", label: "Цена" },
                    { value: "stat_arb_z", label: "Z-Score" },
                    { value: "mt5_risk", label: "MT5 Риск" },
                    { value: "macro_pre", label: "Макро" },
                  ]}
                />
              </div>
            </div>
          }
          bulkActions={[
            {
              id: "toggle",
              label: "Вкл / Выкл выбранные",
              icon: <BellOff className="size-3" />,
              onAction: async (rows) => {
                await Promise.all(
                  rows.map((r) =>
                    apiRequest<ProAlertItem>(`/pro/alerts/${r.id}`, {
                      method: "PATCH",
                      body: JSON.stringify({ enabled: !r.enabled }),
                    }),
                  ),
                );
                await loadData();
                notify.success("Статус алертов обновлён", `Обработано: ${rows.length}`);
              },
            },
            {
              id: "delete",
              label: "Удалить выбранные",
              icon: <Trash2 className="size-3" />,
              danger: true,
              onAction: async (rows) => {
                await Promise.all(rows.map((r) => apiRequest(`/pro/alerts/${r.id}`, { method: "DELETE" })));
                const removed = new Set(rows.map((r) => r.id));
                setAlerts((prev) => prev.filter((a) => !removed.has(a.id)));
                notify.success("Выбранные алерты удалены", `Удалено: ${rows.length}`);
              },
            },
          ]}
        />
      ) : (
        <DataTable
          tableId="alerts_center_history"
          data={history}
          columns={historyColumns}
          getRowId={(r) => r.id}
          loading={loading}
          emptyText="История срабатываний пуста"
          toolbarLeft={
            <div className="inline-flex overflow-hidden rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
              <button
                type="button"
                onClick={() => setTab("active")}
                className="inline-flex h-[var(--control-sm)] items-center gap-1 px-2.5 text-[11px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              >
                <Bell className="size-3" />
                <span>Алерты ({alerts.length})</span>
              </button>
              <button
                type="button"
                onClick={() => setTab("history")}
                className="inline-flex h-[var(--control-sm)] items-center gap-1 bg-[var(--color-primary)] px-2.5 text-[11px] font-medium text-white"
              >
                <History className="size-3" />
                <span>История ({history.length})</span>
              </button>
            </div>
          }
          toolbarRight={
            history.length > 0 ? (
              <button
                type="button"
                onClick={() => {
                  void apiRequest("/pro/alerts/history", { method: "DELETE" })
                    .then(() => {
                      setHistory([]);
                      notify.success("История срабатываний очищена");
                    })
                    .catch((err) => notify.error("Ошибка", err instanceof Error ? err.message : String(err)));
                }}
                className="ht-pressable inline-flex h-[var(--control-sm)] items-center gap-1.5 rounded-[4px] border border-[var(--color-loss)]/40 bg-[var(--bg-flash-down)] px-2.5 text-[11px] font-medium text-[var(--color-loss)] hover:border-[var(--color-loss)]"
              >
                <Trash2 className="size-3" />
                <span>Очистить историю</span>
              </button>
            ) : undefined
          }
        />
      )}

      <TerminalModal
        open={modalOpen}
        onClose={() => setModalOpen(false)}
        size="md"
        title={draft.id ? "Редактировать алерт" : "Новый алерт"}
        icon={<BellRing className="size-4" />}
        footer={
          <>
            <button
              type="button"
              onClick={() => setModalOpen(false)}
              className="ht-pressable h-8 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 text-[12px] text-[var(--text-secondary)]"
            >
              Отмена
            </button>
            <button
              type="button"
              disabled={saving}
              onClick={() => void handleSave()}
              className="ht-pressable h-8 rounded-[4px] border border-[var(--color-primary)] bg-[var(--color-primary)] px-3 text-[12px] font-medium text-white disabled:opacity-50"
            >
              {saving ? "Сохранение…" : "Сохранить"}
            </button>
          </>
        }
      >
        <div className="space-y-3 text-[12px]">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <label className="mb-1 block text-[10px] font-semibold uppercase tracking-wider text-[var(--text-secondary)]">
                Тип алерта
              </label>
              <DropSelect
                value={draft.alert_type}
                onValueChange={(v) => setDraft((d) => ({ ...d, alert_type: v as ProAlertItem["alert_type"] }))}
                options={[
                  { value: "price_cross", label: "Ценовой уровень ($)" },
                  { value: "stat_arb_z", label: "Стат-арбитраж |Z-Score|" },
                  { value: "mt5_risk", label: "MT5 Риск / Просадка" },
                  { value: "macro_pre", label: "Макро-событие (до релиза)" },
                  { value: "ex_dividend", label: "Ex-Dividend Date (за 3 дня)" },
                  { value: "dividend_cut_risk", label: "Dividend Cut Risk (FCF Payout > 90%)" },
                  { value: "comex_outflow", label: "Резкий отток COMEX Registered" },
                  { value: "noaa_hurricane", label: "Ураган NOAA NHC (Мекс. залив)" },
                  { value: "sec_efts", label: "SEC EFTS (Going Concern / Buyback)" },
                ]}
              />
            </div>

            <div>
              <label className="mb-1 block text-[10px] font-semibold uppercase tracking-wider text-[var(--text-secondary)]">
                Условие
              </label>
              <DropSelect
                value={draft.condition}
                onValueChange={(v) => setDraft((d) => ({ ...d, condition: v as ProAlertItem["condition"] }))}
                options={[
                  { value: "above", label: "Выше или равно (≥)" },
                  { value: "below", label: "Ниже или равно (≤)" },
                  { value: "abs_gte", label: "|Z-Score| ≥" },
                  { value: "lt", label: "Меньше (<)" },
                  { value: "pre_15m", label: "За 15 минут" },
                ]}
              />
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <label className="mb-1 block text-[10px] font-semibold uppercase tracking-wider text-[var(--text-secondary)]">
                Тикер / Инструмент
              </label>
              <DropSelect
                value={draft.symbol}
                onValueChange={(val) => setDraft((d) => ({ ...d, symbol: val.toUpperCase() }))}
                options={symbolOptions}
                searchable
                placeholder="Поиск тикера / дивидендной акции…"
                className="h-8 font-mono text-[12px]"
              />
            </div>
            <div>
              <label className="mb-1 block text-[10px] font-semibold uppercase tracking-wider text-[var(--text-secondary)]">
                {draft.alert_type === "price_cross" ? "Целевой уровень ($)" : "Порог"}
              </label>
              <input
                type="number"
                step="any"
                value={draft.threshold}
                onChange={(e) => setDraft((d) => ({ ...d, threshold: e.target.value }))}
                className="h-8 w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 font-mono text-[12px] tabular-nums outline-none focus:border-[var(--color-primary)]"
              />
            </div>
          </div>

          {draft.alert_type === "stat_arb_z" ? (
            <div>
              <label className="mb-1 block text-[10px] font-semibold uppercase tracking-wider text-[var(--text-secondary)]">
                Второй инструмент пары
              </label>
              <DropSelect
                value={draft.pair_symbol}
                onValueChange={(val) => setDraft((d) => ({ ...d, pair_symbol: val.toUpperCase() }))}
                options={symbolOptions}
                searchable
                placeholder="Выберите второй инструмент пары…"
                className="h-8 font-mono text-[12px]"
              />
            </div>
          ) : null}

          <div>
            <label className="mb-1 block text-[10px] font-semibold uppercase tracking-wider text-[var(--text-secondary)]">
              Комментарий
            </label>
            <input
              type="text"
              value={draft.note}
              onChange={(e) => setDraft((d) => ({ ...d, note: e.target.value }))}
              placeholder="Например: Пробой дневного сопротивления"
              className="h-8 w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 text-[12px] outline-none focus:border-[var(--color-primary)]"
            />
          </div>

          <div className="flex flex-wrap items-center gap-4 pt-1">
            <label className="flex cursor-pointer items-center gap-1.5">
              <input
                type="checkbox"
                checked={draft.channel_sound}
                onChange={(e) => setDraft((d) => ({ ...d, channel_sound: e.target.checked }))}
                className="accent-[var(--color-primary)]"
              />
              <span>Звук</span>
            </label>
            <label className="flex cursor-pointer items-center gap-1.5">
              <input
                type="checkbox"
                checked={draft.channel_telegram}
                onChange={(e) => setDraft((d) => ({ ...d, channel_telegram: e.target.checked }))}
                className="accent-[var(--color-primary)]"
              />
              <span>Telegram</span>
            </label>
            <label className="flex cursor-pointer items-center gap-1.5">
              <input
                type="checkbox"
                checked={draft.channel_os}
                onChange={(e) => setDraft((d) => ({ ...d, channel_os: e.target.checked }))}
                className="accent-[var(--color-primary)]"
              />
              <span>Уведомление ОС</span>
            </label>
            <label className="flex cursor-pointer items-center gap-1.5">
              <input
                type="checkbox"
                checked={draft.repeatable}
                onChange={(e) => setDraft((d) => ({ ...d, repeatable: e.target.checked }))}
                className="accent-[var(--color-primary)]"
              />
              <span>Повторяемый</span>
            </label>
          </div>
        </div>
      </TerminalModal>

      <ConfirmDialog
        open={deleteTarget !== null}
        onClose={() => setDeleteTarget(null)}
        destructive
        loading={deleting}
        title="Удалить алерт?"
        description={deleteTarget ? `Алерт ${deleteTarget.symbol} будет удалён безвозвратно.` : ""}
        confirmLabel="Удалить"
        onConfirm={confirmDelete}
      />
    </div>
  );
}
