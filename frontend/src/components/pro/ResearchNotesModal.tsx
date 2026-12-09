import { useCallback, useEffect, useState } from "react";

import { BookText, Plus, Search, Tag, Trash2 } from "lucide-react";

import { TerminalModal } from "@/components/core";
import { notify } from "@/components/ui/toast";
import { apiRequest } from "@/framework/api-client";

interface ResearchNoteDto {
  id: string;
  symbol: string;
  robot_magic: number | null;
  brief_date: string;
  title: string;
  body_markdown: string;
  tags: string[];
  snapshot_data_url?: string | null;
  timeframe: string;
  price_ref: number | null;
  created_at: string;
}

/**
 * Cross-cutting Research Notes & Trade Thesis modal (Chunk 7 §4.17).
 * Triggered from Chart ContextMenu (with Snapshot PNG), Robots, Briefs, or Command Bar (`NOTES <ticker>`).
 * Saved notes are automatically injected into `/ws/ai` context on the backend.
 */
export function ResearchNotesModal() {
  const [open, setOpen] = useState(false);
  const [notes, setNotes] = useState<ResearchNoteDto[]>([]);
  const [loading, setLoading] = useState(false);
  const [searchQ, setSearchQ] = useState("");
  const [symbol, setSymbol] = useState("");
  const [robotMagic, setRobotMagic] = useState<number | null>(null);
  const [briefDate, setBriefDate] = useState("");
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [tagsText, setTagsText] = useState("");
  const [snapshotUrl, setSnapshotUrl] = useState<string | null>(null);
  const [timeframe, setTimeframe] = useState("");
  const [priceRef, setPriceRef] = useState<number | null>(null);
  const [saving, setSaving] = useState(false);

  const loadNotes = useCallback(async (sym?: string, q?: string) => {
    setLoading(true);
    try {
      const params = new URLSearchParams();
      if (sym) params.set("symbol", sym);
      if (q) params.set("q", q);
      const res = await apiRequest<{ items: ResearchNoteDto[] }>(
        `/pro-analytics/research-notes?${params.toString()}`,
      );
      setNotes(res.items || []);
    } catch {
      setNotes([]);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    const onOpen = (e: Event) => {
      const det = (
        e as CustomEvent<{
          symbol?: string;
          robotMagic?: number;
          briefDate?: string;
          snapshotDataUrl?: string;
          priceRef?: number;
          timeframe?: string;
        }>
      ).detail;
      const sym = (det?.symbol ?? "").toUpperCase();
      setSymbol(sym);
      setRobotMagic(det?.robotMagic ?? null);
      setBriefDate(det?.briefDate ?? "");
      setSnapshotUrl(det?.snapshotDataUrl ?? null);
      setTimeframe(det?.timeframe ?? "");
      setPriceRef(det?.priceRef ?? null);
      setTitle(sym ? `Тезис по ${sym}${det?.timeframe ? ` (${det.timeframe})` : ""}` : "");
      setBody("");
      setTagsText("");
      setOpen(true);
      void loadNotes(sym || undefined);
    };
    window.addEventListener("ht:open-research-note", onOpen);
    return () => window.removeEventListener("ht:open-research-note", onOpen);
  }, [loadNotes]);

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!title.trim()) {
      notify.error("Укажите заголовок заметки");
      return;
    }
    setSaving(true);
    try {
      await apiRequest("/pro-analytics/research-notes", {
        method: "POST",
        body: JSON.stringify({
          symbol,
          robot_magic: robotMagic,
          brief_date: briefDate,
          title: title.trim(),
          body_markdown: body,
          tags: tagsText
            .split(",")
            .map((t) => t.trim())
            .filter(Boolean),
          snapshot_data_url: snapshotUrl,
          timeframe,
          price_ref: priceRef,
        }),
      });
      notify.success("Заметка сохранена", "Индексируется в Command Bar и AI Обзоре (/ws/ai)");
      setTitle("");
      setBody("");
      setTagsText("");
      setSnapshotUrl(null);
      await loadNotes(symbol || undefined, searchQ || undefined);
    } catch {
      notify.error("Ошибка сохранения заметки");
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (id: string) => {
    try {
      await apiRequest(`/pro-analytics/research-notes/${id}`, { method: "DELETE" });
      setNotes((prev) => prev.filter((n) => n.id !== id));
      notify.info("Заметка удалена");
    } catch {
      notify.error("Не удалось удалить заметку");
    }
  };

  return (
    <TerminalModal
      open={open}
      onClose={() => setOpen(false)}
      size="xl"
      title="База исследовательских заметок (Research Notes & Trade Thesis)"
      subtitle="Автоматически подтягивается в контекст AI Сводки (/ws/ai) и поиск Command Bar (NOTES)"
      icon={<BookText className="size-4" />}
      badge={symbol || "ALL"}
    >
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
        <form onSubmit={(e) => void handleCreate(e)} className="space-y-2.5 lg:col-span-5">
          <div className="grid grid-cols-2 gap-2">
            <div>
              <label className="mb-1 block text-[10px] font-semibold uppercase text-[var(--text-secondary)]">Тикер</label>
              <input
                type="text"
                value={symbol}
                onChange={(e) => setSymbol(e.target.value.toUpperCase())}
                placeholder="XAUUSD"
                className="h-8 w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 font-mono text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--color-primary)]"
              />
            </div>
            <div>
              <label className="mb-1 block text-[10px] font-semibold uppercase text-[var(--text-secondary)]">
                Теги (через запятую)
              </label>
              <input
                type="text"
                value={tagsText}
                onChange={(e) => setTagsText(e.target.value)}
                placeholder="breakout, london, thesis"
                className="h-8 w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--color-primary)]"
              />
            </div>
          </div>

          <div>
            <label className="mb-1 block text-[10px] font-semibold uppercase text-[var(--text-secondary)]">Заголовок</label>
            <input
              type="text"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="Торговый тезис / наблюдение"
              className="h-8 w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--color-primary)]"
            />
          </div>

          <div>
            <label className="mb-1 block text-[10px] font-semibold uppercase text-[var(--text-secondary)]">
              Markdown-заметка
            </label>
            <textarea
              rows={5}
              value={body}
              onChange={(e) => setBody(e.target.value)}
              placeholder="Уровни, сценарий входа, инвалидация, риски…"
              className="w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5 text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--color-primary)]"
            />
          </div>

          {snapshotUrl ? (
            <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2">
              <div className="mb-1 flex items-center justify-between text-[10px] text-[var(--text-secondary)]">
                <span>Прикреплённый снимок графика ({timeframe || "PNG"})</span>
                <button
                  type="button"
                  onClick={() => setSnapshotUrl(null)}
                  className="text-[var(--color-loss)] hover:underline"
                >
                  Убрать
                </button>
              </div>
              <img src={snapshotUrl} alt="Снимок графика" className="max-h-32 w-full rounded-[2px] object-contain" />
            </div>
          ) : null}

          <button
            type="submit"
            disabled={saving}
            className="ht-pressable inline-flex h-8 w-full items-center justify-center gap-1.5 rounded-[4px] bg-[var(--color-primary)] px-3 text-[12px] font-medium text-white disabled:opacity-50"
          >
            <Plus className="size-3.5" />
            {saving ? "Сохранение…" : "Сохранить заметку (⌘↵)"}
          </button>
        </form>

        <div className="space-y-2 lg:col-span-7">
          <div className="flex items-center gap-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5">
            <Search className="size-3.5 text-[var(--text-secondary)]" />
            <input
              type="search"
              value={searchQ}
              onChange={(e) => {
                setSearchQ(e.target.value);
                void loadNotes(undefined, e.target.value);
              }}
              placeholder="Поиск по заметкам, тикерам и тегам…"
              className="w-full bg-transparent text-[12px] text-[var(--text-primary)] placeholder:text-[var(--text-secondary)] outline-none"
            />
          </div>

          <div className="pro-scroll max-h-[380px] space-y-2 overflow-y-auto pr-1">
            {loading ? (
              <div className="py-8 text-center text-[11px] text-[var(--text-secondary)]">Загрузка заметок…</div>
            ) : notes.length === 0 ? (
              <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] py-8 text-center text-[11px] text-[var(--text-secondary)]">
                Заметок пока нет. Добавьте тезис слева или через правый клик на графике.
              </div>
            ) : (
              notes.map((n) => (
                <div
                  key={n.id}
                  className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2.5"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-1.5">
                        {n.symbol ? (
                          <span className="rounded-[2px] border border-[var(--border-active)] bg-[var(--bg-surface)] px-1.5 py-0.5 font-mono text-[10px] font-semibold text-[var(--color-primary)]">
                            {n.symbol}
                          </span>
                        ) : null}
                        {n.price_ref ? (
                          <span className="font-mono text-[10px] text-[var(--text-secondary)] tabular-nums">
                            ${n.price_ref}
                          </span>
                        ) : null}
                        <span className="text-[12px] font-semibold text-[var(--text-primary)]">{n.title}</span>
                      </div>
                      <p className="mt-1 whitespace-pre-wrap text-[11px] text-[var(--text-secondary)]">
                        {n.body_markdown || "—"}
                      </p>
                      {n.snapshot_data_url ? (
                        <img
                          src={n.snapshot_data_url}
                          alt={n.title}
                          className="mt-2 max-h-36 rounded-[2px] border border-[var(--border-subtle)] object-contain"
                        />
                      ) : null}
                      {n.tags.length > 0 ? (
                        <div className="mt-1.5 flex flex-wrap items-center gap-1">
                          {n.tags.map((t) => (
                            <span
                              key={t}
                              className="inline-flex items-center gap-1 rounded-[2px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-secondary)]"
                            >
                              <Tag className="size-2.5" />
                              {t}
                            </span>
                          ))}
                        </div>
                      ) : null}
                    </div>
                    <button
                      type="button"
                      onClick={() => void handleDelete(n.id)}
                      className="text-[var(--text-secondary)] hover:text-[var(--color-loss)]"
                      title="Удалить заметку"
                    >
                      <Trash2 className="size-3.5" />
                    </button>
                  </div>
                </div>
              ))
            )}
          </div>
        </div>
      </div>
    </TerminalModal>
  );
}
