import * as React from "react";

import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { Calendar, Check, Compass, Newspaper, Plus, Trash2 } from "lucide-react";

import { PageHeader, SplitViewInspector, TerminalModal, TerminalSkeleton } from "@/components/core";
import {
  createWatchlist,
  deleteWatchlist,
  listWatchlists,
  markWatchlistViewed,
  updateWatchlist,
  type UserWatchlistItem,
} from "@/lib/research-api";

export const Route = createFileRoute("/(main)/_terminal/research/lists")({
  component: WatchlistsWorkspacesPage,
});

const KIND_LABELS: Record<UserWatchlistItem["workspace_kind"], string> = {
  watchlist: "Список наблюдения",
  theme_basket: "Тематическая корзина",
  workspace: "Рабочее пространство",
};

function WatchlistsWorkspacesPage() {
  const navigate = useNavigate();
  const [items, setItems] = React.useState<UserWatchlistItem[]>([]);
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState<string | null>(null);
  const [selected, setSelected] = React.useState<UserWatchlistItem | null>(null);

  // Create modal state
  const [createOpen, setCreateOpen] = React.useState(false);
  const [newName, setNewName] = React.useState("");
  const [newKind, setNewKind] = React.useState<UserWatchlistItem["workspace_kind"]>("watchlist");
  const [newDesc, setNewDesc] = React.useState("");
  const [newSymbols, setNewSymbols] = React.useState("AAPL, MSFT, NVDA, XAUUSD, BTCUSD");
  const [saving, setSaving] = React.useState(false);

  // Inspector edit state
  const [editSymbols, setEditSymbols] = React.useState("");
  const [editNote, setEditNote] = React.useState("");

  const refresh = React.useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await listWatchlists();
      setItems(res.items);
      if (selected) {
        const updated = res.items.find((x) => x.id === selected.id) ?? null;
        setSelected(updated);
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "Ошибка загрузки списков");
    } finally {
      setLoading(false);
    }
  }, [selected]);

  React.useEffect(() => {
    let alive = true;
    listWatchlists()
      .then((res) => {
        if (alive) setItems(res.items);
      })
      .catch((err: unknown) => {
        if (alive) setError(err instanceof Error ? err.message : "Ошибка загрузки списков");
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, []);

  React.useEffect(() => {
    if (selected) {
      setEditSymbols(selected.symbols.join(", "));
      setEditNote(selected.notes?._general ?? "");
    }
  }, [selected]);

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newName.trim()) return;
    setSaving(true);
    try {
      const syms = newSymbols
        .split(/[,\s;]+/)
        .map((s) => s.trim().toUpperCase())
        .filter(Boolean);
      const created = await createWatchlist({
        name: newName.trim(),
        workspace_kind: newKind,
        description: newDesc.trim(),
        symbols: syms,
      });
      setItems((prev) => [created, ...prev]);
      setSelected(created);
      setCreateOpen(false);
      setNewName("");
      setNewDesc("");
    } finally {
      setSaving(false);
    }
  };

  const handleUpdateSelected = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selected) return;
    setSaving(true);
    try {
      const syms = editSymbols
        .split(/[,\s;]+/)
        .map((s) => s.trim().toUpperCase())
        .filter(Boolean);
      const updated = await updateWatchlist(selected.id, {
        symbols: syms,
        notes: { ...(selected.notes || {}), _general: editNote },
      });
      setItems((prev) => prev.map((x) => (x.id === updated.id ? updated : x)));
      setSelected(updated);
    } finally {
      setSaving(false);
    }
  };

  const handleMarkViewed = async (id: string) => {
    const updated = await markWatchlistViewed(id);
    setItems((prev) => prev.map((x) => (x.id === updated.id ? updated : x)));
    if (selected?.id === id) setSelected(updated);
  };

  const handleDelete = async (id: string) => {
    await deleteWatchlist(id);
    setItems((prev) => prev.filter((x) => x.id !== id));
    if (selected?.id === id) setSelected(null);
  };

  return (
    <div className="flex h-full min-h-0 flex-col gap-1 p-1">
      <PageHeader
        title="Списки и Корзины (Watchlists & Workspaces)"
        badge={`${items.length} списк.`}
        actions={
          <button
            type="button"
            onClick={() => setCreateOpen(true)}
            className="inline-flex h-8 items-center gap-1.5 rounded-[4px] border border-[var(--color-primary)] bg-[var(--color-primary)] px-2.5 text-[11.5px] font-semibold text-white hover:opacity-90"
          >
            <Plus className="size-3.5" />
            Создать список
          </button>
        }
      />

      <div className="flex min-h-0 flex-1 gap-1 overflow-hidden">
        <div className="pro-scroll min-h-0 min-w-0 flex-1 overflow-y-auto rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2">
          {loading ? (
            <TerminalSkeleton className="h-[320px] w-full" />
          ) : error ? (
            <div className="p-2 text-[12px] text-[var(--color-loss)]">{error}</div>
          ) : items.length === 0 ? (
            <div className="flex h-[240px] flex-col items-center justify-center gap-2 text-center text-[12px] text-[var(--text-secondary)]">
              <p>Списков наблюдения и корзин пока нет.</p>
              <button
                type="button"
                onClick={() => setCreateOpen(true)}
                className="inline-flex h-8 items-center gap-1.5 rounded-[4px] border border-[var(--color-primary)] bg-[var(--color-primary)] px-3 text-[11.5px] font-semibold text-white"
              >
                <Plus className="size-3.5" />
                Создать первый список
              </button>
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-1.5 md:grid-cols-2">
              {items.map((wl) => (
                <div
                  key={wl.id}
                  onClick={() => setSelected(wl)}
                  className={`cursor-pointer rounded-[4px] border p-3 transition-colors ${
                    selected?.id === wl.id
                      ? "border-[var(--color-primary)] bg-[var(--bg-toolbar)]"
                      : "border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:bg-[var(--bg-toolbar)]"
                  }`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5">
                        <h3 className="truncate text-[12.5px] font-semibold text-[var(--text-primary)]">{wl.name}</h3>
                        <span className="shrink-0 rounded-[2px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-1.5 py-0.5 text-[10px] text-[var(--text-secondary)]">
                          {KIND_LABELS[wl.workspace_kind]}
                        </span>
                      </div>
                      {wl.description && (
                        <p className="mt-0.5 truncate text-[11px] text-[var(--text-secondary)]">{wl.description}</p>
                      )}
                    </div>
                    <span className="shrink-0 font-mono text-[11px] tabular-nums text-[var(--text-secondary)]">
                      {wl.symbols.length} тик.
                    </span>
                  </div>

                  {/* Symbols preview */}
                  <div className="mt-2 flex flex-wrap gap-1">
                    {wl.symbols.slice(0, 10).map((s) => (
                      <span
                        key={s}
                        className="rounded-[2px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-1.5 py-0.5 font-mono text-[10.5px] text-[var(--text-primary)]"
                      >
                        {s}
                      </span>
                    ))}
                    {wl.symbols.length > 10 && (
                      <span className="px-1 font-mono text-[10.5px] text-[var(--text-secondary)]">
                        +{wl.symbols.length - 10}
                      </span>
                    )}
                  </div>

                  {/* Entered / Exited since last view */}
                  {(wl.entered_since_last_view.length > 0 || wl.exited_since_last_view.length > 0) && (
                    <div className="mt-2 flex flex-wrap items-center gap-1.5 text-[10.5px] font-mono">
                      {wl.entered_since_last_view.length > 0 && (
                        <span className="rounded-[2px] bg-[var(--bg-flash-up)] px-1.5 py-0.5 text-[var(--color-profit)]">
                          +Вошли: {wl.entered_since_last_view.join(", ")}
                        </span>
                      )}
                      {wl.exited_since_last_view.length > 0 && (
                        <span className="rounded-[2px] bg-[var(--bg-flash-down)] px-1.5 py-0.5 text-[var(--color-loss)]">
                          −Выбыли: {wl.exited_since_last_view.join(", ")}
                        </span>
                      )}
                    </div>
                  )}

                  {/* Next event */}
                  {wl.next_event && (
                    <div className="mt-2 flex items-center justify-between border-t border-[var(--border-subtle)] pt-1.5 text-[10.5px] text-[var(--text-secondary)]">
                      <span className="truncate">
                        Ближ. событие: <strong className="text-[var(--text-secondary)]">{wl.next_event.title}</strong>
                      </span>
                      <span className="ml-2 shrink-0 font-mono">{wl.next_event.currency}</span>
                    </div>
                  )}

                  {/* Cross-filter actions via selection_id */}
                  {wl.selection_id && (
                    <div className="mt-2 flex flex-wrap items-center gap-1 border-t border-[var(--border-subtle)] pt-2">
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          void navigate({
                            to: "/research/markets",
                            search: { selection_id: wl.selection_id ?? undefined, view: "table" },
                          });
                        }}
                        className="inline-flex h-[var(--control-sm)] items-center gap-1 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2 text-[10.5px] text-[var(--text-primary)] hover:border-[var(--border-active)]"
                      >
                        <Compass className="size-3 text-[var(--color-primary)]" />
                        Explorer
                      </button>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          void navigate({
                            to: "/news",
                            search: { selection_id: wl.selection_id ?? "" } as Record<string, string>,
                          });
                        }}
                        className="inline-flex h-[var(--control-sm)] items-center gap-1 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2 text-[10.5px] text-[var(--text-primary)] hover:border-[var(--border-active)]"
                      >
                        <Newspaper className="size-3 text-[var(--color-primary)]" />
                        Новости
                      </button>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          void navigate({
                            to: "/calendars",
                            search: { selection_id: wl.selection_id ?? "" } as Record<string, string>,
                          });
                        }}
                        className="inline-flex h-[var(--control-sm)] items-center gap-1 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2 text-[10.5px] text-[var(--text-primary)] hover:border-[var(--border-active)]"
                      >
                        <Calendar className="size-3 text-[var(--color-primary)]" />
                        Календарь
                      </button>
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Unified Right SplitViewInspector */}
        <SplitViewInspector
          open={Boolean(selected)}
          onClose={() => setSelected(null)}
          title={selected?.name ?? ""}
          subtitle={selected ? KIND_LABELS[selected.workspace_kind] : undefined}
          badge={selected ? `${selected.symbols.length} тик.` : undefined}
          headerActions={
            selected ? (
              <button
                type="button"
                onClick={() => void handleDelete(selected.id)}
                title="Удалить список"
                className="inline-flex size-6 items-center justify-center rounded-[4px] text-[var(--text-secondary)] hover:bg-[var(--bg-flash-down)] hover:text-[var(--color-loss)]"
              >
                <Trash2 className="size-3.5" />
              </button>
            ) : undefined
          }
        >
          {selected && (
            <form onSubmit={handleUpdateSelected} className="flex flex-col gap-3 text-[12px]">
              <div className="flex items-center justify-between rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2.5 py-1.5 text-[11px]">
                <span className="text-[var(--text-secondary)]">
                  Просмотрено: {selected.last_viewed_at ? new Date(selected.last_viewed_at).toLocaleString("ru-RU") : "никогда"}
                </span>
                <button
                  type="button"
                  onClick={() => void handleMarkViewed(selected.id)}
                  className="inline-flex items-center gap-1 rounded-[3px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-0.5 text-[10.5px] font-medium text-[var(--color-profit)] hover:border-[var(--color-profit)]"
                >
                  <Check className="size-3" />
                  Зафиксировать состав
                </button>
              </div>

              <label className="flex flex-col gap-1">
                <span className="text-[11px] text-[var(--text-secondary)]">Состав тикеров (через запятую)</span>
                <textarea
                  rows={3}
                  value={editSymbols}
                  onChange={(e) => setEditSymbols(e.target.value)}
                  className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2 font-mono text-[11.5px] text-[var(--text-primary)]"
                />
              </label>

              <label className="flex flex-col gap-1">
                <span className="text-[11px] text-[var(--text-secondary)]">Заметки по корзине</span>
                <textarea
                  rows={4}
                  value={editNote}
                  onChange={(e) => setEditNote(e.target.value)}
                  placeholder="Инвестиционный тезис, триггеры входа/выхода..."
                  className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2 text-[12px] text-[var(--text-primary)]"
                />
              </label>

              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => void refresh()}
                  className="h-8 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-3 text-[11.5px]"
                >
                  Сбросить
                </button>
                <button
                  type="submit"
                  disabled={saving}
                  className="h-8 rounded-[4px] border border-[var(--color-primary)] bg-[var(--color-primary)] px-3 text-[11.5px] font-semibold text-white"
                >
                  {saving ? "Сохранение..." : "Сохранить изменения"}
                </button>
              </div>
            </form>
          )}
        </SplitViewInspector>
      </div>

      {/* Create Watchlist Modal */}
      <TerminalModal
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        title="Новый список / тематическая корзина"
        subtitle="Автоматически связывается с selection_id для Market Explorer, Новостей и Календаря"
        size="md"
      >
        <form onSubmit={handleCreate} className="flex flex-col gap-2.5 text-[12px]">
          <div className="grid grid-cols-2 gap-2">
            <label className="flex flex-col gap-1">
              <span className="text-[11px] text-[var(--text-secondary)]">Название</span>
              <input
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                required
                placeholder="Например: Энергетика и Золото"
                className="h-8 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 text-[12px]"
              />
            </label>
            <label className="flex flex-col gap-1">
              <span className="text-[11px] text-[var(--text-secondary)]">Тип</span>
              <select
                value={newKind}
                onChange={(e) => setNewKind(e.target.value as UserWatchlistItem["workspace_kind"])}
                className="h-8 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 text-[12px]"
              >
                <option value="watchlist">Список наблюдения</option>
                <option value="theme_basket">Тематическая корзина</option>
                <option value="workspace">Рабочее пространство</option>
              </select>
            </label>
          </div>
          <label className="flex flex-col gap-1">
            <span className="text-[11px] text-[var(--text-secondary)]">Тикеры (через запятую)</span>
            <input
              value={newSymbols}
              onChange={(e) => setNewSymbols(e.target.value)}
              className="h-8 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 font-mono text-[12px]"
            />
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-[11px] text-[var(--text-secondary)]">Описание / тезис</span>
            <textarea
              rows={2}
              value={newDesc}
              onChange={(e) => setNewDesc(e.target.value)}
              className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2 text-[12px]"
            />
          </label>
          <div className="mt-1 flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setCreateOpen(false)}
              className="h-8 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-3 text-[11.5px]"
            >
              Отмена
            </button>
            <button
              type="submit"
              disabled={saving}
              className="h-8 rounded-[4px] border border-[var(--color-primary)] bg-[var(--color-primary)] px-3 text-[11.5px] font-semibold text-white"
            >
              {saving ? "Создание..." : "Создать"}
            </button>
          </div>
        </form>
      </TerminalModal>
    </div>
  );
}
