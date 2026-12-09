import { useEffect, useMemo, useState } from "react";

import { createFileRoute } from "@tanstack/react-router";
import { Check, Copy, Download, Search, Trash2, X } from "lucide-react";

import { DataTable, type DataTableColumn, PageHeader } from "@/components/core";
import { notify } from "@/components/ui/toast";
import {
  clearErrorLogEntries,
  copyFullErrorReport,
  type ErrorLogCategory,
  type ErrorLogEntry,
  formatFullErrorReport,
  getErrorLogEntries,
  subscribeErrorLog,
} from "@/lib/error-logger";
import { exportFile } from "@/lib/export-file";

export const Route = createFileRoute("/(main)/_terminal/settings/errors")({
  component: SettingsErrorsPage,
});

const CATEGORIES: Array<{ id: "ALL" | ErrorLogCategory; label: string }> = [
  { id: "ALL", label: "Все" },
  { id: "UI Crash", label: "UI Crash" },
  { id: "API", label: "API" },
  { id: "WebSocket", label: "WebSocket" },
  { id: "Tauri Rust", label: "Tauri Rust" },
];

function SettingsErrorsPage() {
  const [entries, setEntries] = useState<ErrorLogEntry[]>(() => getErrorLogEntries());
  const [category, setCategory] = useState<"ALL" | ErrorLogCategory>("ALL");
  const [query, setQuery] = useState("");
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  useEffect(() => {
    setEntries(getErrorLogEntries());
    return subscribeErrorLog(() => setEntries(getErrorLogEntries()));
  }, []);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return entries.filter((e) => {
      if (category !== "ALL" && e.category !== category) return false;
      if (!q) return true;
      return (
        e.message.toLowerCase().includes(q) ||
        e.route.toLowerCase().includes(q) ||
        (e.context ?? "").toLowerCase().includes(q) ||
        e.category.toLowerCase().includes(q)
      );
    });
  }, [entries, category, query]);

  const expandedEntry = useMemo(
    () => filtered.find((e) => e.id === expandedId) ?? null,
    [filtered, expandedId],
  );

  const handleCopy = async (entry: ErrorLogEntry) => {
    const ok = await copyFullErrorReport(entry);
    if (ok) {
      setCopiedId(entry.id);
      window.setTimeout(() => setCopiedId((prev) => (prev === entry.id ? null : prev)), 1200);
    }
  };

  const handleExportJson = async () => {
    const payload = JSON.stringify(filtered, null, 2);
    await exportFile(payload, `huseynovlar-errors-${new Date().toISOString().slice(0, 10)}.json`, "application/json");
    notify.success("Логи экспортированы (.json)", `Записей: ${filtered.length}`);
  };

  const handleExportTxt = async () => {
    const payload = filtered.map((e) => formatFullErrorReport(e)).join("\n\n");
    await exportFile(payload, `huseynovlar-errors-${new Date().toISOString().slice(0, 10)}.txt`, "text/plain");
    notify.success("Логи экспортированы (.txt)", `Записей: ${filtered.length}`);
  };

  const handleClear = () => {
    clearErrorLogEntries();
    setExpandedId(null);
    notify.info("Журнал ошибок очищен");
  };

  const columns = useMemo<DataTableColumn<ErrorLogEntry>[]>(
    () => [
      {
        id: "timestamp_utc",
        header: "Время (UTC)",
        accessor: (row) => row.timestamp_utc,
        sortable: true,
        render: (row) => (
          <span className="font-mono text-[11px] text-[var(--text-secondary)] tabular-nums">
            {row.timestamp_utc.replace("T", " ").slice(0, 19)}
          </span>
        ),
      },
      {
        id: "category",
        header: "Тип",
        accessor: (row) => row.category,
        sortable: true,
        render: (row) => {
          const cat = row.category;
          const cls =
            cat === "UI Crash" || cat === "Tauri Rust"
              ? "border-[var(--color-loss)]/40 bg-[var(--bg-flash-down)] text-[var(--color-loss)]"
              : cat === "API"
                ? "border-[var(--color-warning)]/40 bg-[var(--bg-toolbar)] text-[var(--color-warning)]"
                : "border-[var(--color-primary)]/40 bg-[var(--bg-toolbar)] text-[var(--color-primary)]";
          return (
            <span className={`inline-flex rounded-[2px] border px-1.5 py-0.5 font-mono text-[10px] font-semibold ${cls}`}>
              {cat}
            </span>
          );
        },
      },
      {
        id: "route",
        header: "Маршрут",
        accessor: (row) => row.route,
        render: (row) => <span className="font-mono text-[11px] text-[var(--text-secondary)]">{row.route}</span>,
      },
      {
        id: "message",
        header: "Ошибка",
        accessor: (row) => row.message,
        render: (row) => (
          <div className="max-w-[440px] truncate text-[12px] text-[var(--text-primary)]" title={row.message}>
            {row.message}
          </div>
        ),
      },
      {
        id: "actions",
        header: "Действия",
        align: "right",
        render: (item) => {
          const isCopied = copiedId === item.id;
          return (
            <div className="flex items-center justify-end gap-1.5">
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  void handleCopy(item);
                }}
                className="ht-pressable inline-flex h-6 items-center gap-1 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2 text-[10px] font-medium text-[var(--text-primary)] hover:border-[var(--color-primary)]"
              >
                {isCopied ? <Check className="ht-copy-morph size-3 text-[var(--color-profit)]" /> : <Copy className="size-3" />}
                <span>{isCopied ? "Скопировано" : "Копировать полную ошибку"}</span>
              </button>
            </div>
          );
        },
      },
    ],
    [copiedId],
  );

  return (
    <div className="space-y-3">
      <PageHeader
        showBack
        backTo="/settings"
        title="Журнал ошибок и диагностика"
        badge={`${entries.length} / 200`}
        actions={
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={() => void handleExportJson()}
              disabled={filtered.length === 0}
              className="ht-pressable inline-flex h-8 items-center gap-1.5 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2.5 text-[11px] font-medium text-[var(--text-primary)] hover:border-[var(--color-primary)] disabled:opacity-45"
            >
              <Download className="size-3.5" />
              <span>Экспорт .json</span>
            </button>
            <button
              type="button"
              onClick={() => void handleExportTxt()}
              disabled={filtered.length === 0}
              className="ht-pressable inline-flex h-8 items-center gap-1.5 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2.5 text-[11px] font-medium text-[var(--text-primary)] hover:border-[var(--color-primary)] disabled:opacity-45"
            >
              <Download className="size-3.5" />
              <span>Экспорт .txt</span>
            </button>
            <button
              type="button"
              onClick={handleClear}
              disabled={entries.length === 0}
              className="ht-pressable inline-flex h-8 items-center gap-1.5 rounded-[4px] border border-[var(--color-loss)]/50 bg-[var(--bg-flash-down)] px-2.5 text-[11px] font-medium text-[var(--color-loss)] disabled:opacity-45"
            >
              <Trash2 className="size-3.5" />
              <span>Очистить журнал</span>
            </button>
          </div>
        }
      />

      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          {CATEGORIES.map((c) => (
            <button
              key={c.id}
              type="button"
              onClick={() => setCategory(c.id)}
              className={`ht-pressable h-[var(--control-sm)] rounded-[4px] border px-2.5 text-[11px] font-medium ${
                category === c.id
                  ? "border-[var(--color-primary)] bg-[var(--color-primary)] text-white"
                  : "border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              }`}
            >
              {c.label}
            </button>
          ))}
        </div>
        <div className="relative w-full sm:w-72">
          <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-[var(--text-secondary)]" />
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Поиск по тексту ошибки, маршруту..."
            className="h-[var(--control-sm)] w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] pr-2.5 pl-8 text-[11.5px] text-[var(--text-primary)] outline-none focus:border-[var(--color-primary)]"
          />
        </div>
      </div>

      <div className={`grid grid-cols-1 gap-3 ${expandedEntry ? "lg:grid-cols-12" : ""}`}>
        <div className={expandedEntry ? "min-w-0 lg:col-span-7" : "min-w-0"}>
          <DataTable<ErrorLogEntry>
            tableId="settings-errors-table"
            data={filtered}
            columns={columns}
            getRowId={(row) => row.id}
            emptyText="Ошибок не зафиксировано — система работает стабильно."
            onRowClick={(row) => setExpandedId((prev) => (prev === row.id ? null : row.id))}
          />
        </div>

        {expandedEntry ? (
          <div className="flex min-w-0 flex-col gap-2.5 rounded-[4px] border border-[var(--border-active)] bg-[var(--bg-surface)] p-3 lg:col-span-5">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] pb-2">
              <div className="min-w-0">
                <div className="font-mono text-[11px] font-semibold text-[var(--text-primary)]">
                  Полная диагностика · {expandedEntry.category}
                </div>
                <div className="truncate font-mono text-[10px] text-[var(--text-secondary)]">
                  {expandedEntry.timestamp_utc} · {expandedEntry.route || "—"}
                </div>
              </div>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => void handleCopy(expandedEntry)}
                  className="ht-pressable inline-flex h-[var(--control-sm)] items-center gap-1.5 rounded-[4px] border border-[var(--color-primary)] bg-[var(--color-primary)] px-2.5 text-[11px] font-medium text-white"
                >
                  {copiedId === expandedEntry.id ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
                  <span>{copiedId === expandedEntry.id ? "Скопировано" : "Копировать полную ошибку"}</span>
                </button>
                <button
                  type="button"
                  onClick={() => setExpandedId(null)}
                  aria-label="Закрыть инспектор"
                  title="Закрыть (Esc)"
                  className="ht-pressable inline-flex size-6 shrink-0 items-center justify-center rounded-[4px] border border-transparent text-[var(--text-secondary)] hover:border-[var(--border-subtle)] hover:bg-[var(--bg-surface)] hover:text-[var(--text-primary)]"
                >
                  <X className="size-3.5" />
                </button>
              </div>
            </div>
            <div className="grid grid-cols-2 gap-2 text-[11px]">
              <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] p-2">
                <div className="text-[10px] text-[var(--text-secondary)]">Маршрут / Источник</div>
                <div className="truncate font-mono text-[var(--text-primary)]">{expandedEntry.route || "—"}</div>
              </div>
              <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] p-2">
                <div className="text-[10px] text-[var(--text-secondary)]">ID события</div>
                <div className="truncate font-mono text-[var(--text-primary)]">{expandedEntry.id}</div>
              </div>
            </div>
            <pre className="max-h-[420px] flex-1 overflow-auto whitespace-pre-wrap break-words rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-3 font-mono text-[11px] leading-relaxed text-[var(--text-secondary)] select-text">
              {formatFullErrorReport(expandedEntry)}
            </pre>
          </div>
        ) : null}
      </div>
    </div>
  );
}
