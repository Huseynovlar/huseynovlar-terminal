import { useEffect, useState } from "react";

import { useLocation, useNavigate } from "@tanstack/react-router";
import { Pencil, Plus, RefreshCw, Trash2 } from "lucide-react";

import { TerminalModal, useContextMenu } from "@/components/core";
import { notify } from "@/components/ui/toast";

export interface ScreenBookmark {
  id: string;
  name: string;
  /** Full path + query string (filters, sort, search, tab, timeframe, etc.) */
  href: string;
  dockOpen: boolean;
  /** Optional snapshot of active chart/view state (timeframe, overlays, tick rate, account) */
  snapshot?: Record<string, unknown>;
}

const STORAGE_KEY = "ht_header_bookmarks_v2";
const MAX_BOOKMARKS = 8;

function readActiveChartSnapshot(): Record<string, unknown> | undefined {
  if (typeof window === "undefined") return undefined;
  try {
    const raw = window.sessionStorage.getItem("ht_active_chart_snapshot");
    return raw ? (JSON.parse(raw) as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

export function loadScreenBookmarks(): ScreenBookmark[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : null;
    if (Array.isArray(parsed)) {
      return parsed.filter((x): x is ScreenBookmark => Boolean(x && x.id && x.href)).slice(0, MAX_BOOKMARKS);
    }
  } catch {
    // ignore
  }
  return [];
}

function saveScreenBookmarks(list: ScreenBookmark[]) {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(list.slice(0, MAX_BOOKMARKS)));
  } catch {
    // ignore
  }
}

function inferBookmarkLabel(pathname: string, search: string): string {
  const clean = pathname.replace(/^\/+|\/+$/g, "");
  const parts = clean.split("/");
  const last = parts[parts.length - 1] || "Dashboard";
  const labels: Record<string, string> = {
    dashboard: "Главная",
    home: "Главная",
    portfolio: "Портфель",
    markets: "Рынки",
    accounts: "Счета",
    robots: "Роботы",
    journal: "Журнал",
    treasury: "Казна",
    analytics: "Аналитика",
    alerts: "Алерты",
    multichart: "Мультиграфик",
    heatmap: "Карта рынка",
    "stat-arb": "Стат-арбитраж",
    onchain: "Ончейн",
    macro: "Макро",
    ownership: "Владение",
    bmap: "BMAP",
    news: "Новости",
    calendars: "Календари",
    infrastructure: "Инфра",
    settings: "Настройки",
  };
  const base = labels[last.toLowerCase()] ?? last.toUpperCase();
  const params = new URLSearchParams(search);
  const tf = params.get("tf");
  return tf ? `${base} ${tf}` : base;
}

interface WorkspacesBarProps {
  dockOpen: boolean;
  onSetDockOpen: (open: boolean) => void;
}

/**
 * User Screen Bookmarks bar (`+`) in Header (fix-chunk-1 §3.1).
 * No hardcoded `[1] Trading / [2] Stat-Arb / [3] Macro & BMAP` buttons and no pop-out window button.
 * Right-click any bookmark for Rename / Update State / Delete via `<ContextMenu />`.
 */
export function WorkspacesBar({ dockOpen, onSetDockOpen }: WorkspacesBarProps) {
  const navigate = useNavigate();
  const location = useLocation();
  const [bookmarks, setBookmarks] = useState<ScreenBookmark[]>(() => loadScreenBookmarks());
  const [renameTarget, setRenameTarget] = useState<ScreenBookmark | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const { openMenu, contextMenuNode } = useContextMenu();

  const currentHref = `${location.pathname}${location.searchStr ?? ""}`;

  const activateBookmark = (bm: ScreenBookmark) => {
    onSetDockOpen(bm.dockOpen);
    if (bm.snapshot) {
      try {
        window.sessionStorage.setItem("ht_active_chart_snapshot", JSON.stringify(bm.snapshot));
        window.dispatchEvent(new CustomEvent("ht:restore-snapshot", { detail: bm.snapshot }));
      } catch {
        // ignore
      }
    }
    void navigate({ to: bm.href as never });
  };

  // Global Alt+1..5 bookmark switching
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
      const num = Number.parseInt(e.key, 10);
      if (num >= 1 && num <= 8) {
        const bm = bookmarks[num - 1];
        if (bm) {
          e.preventDefault();
          activateBookmark(bm);
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [bookmarks]);

  const handleSaveCurrent = () => {
    if (bookmarks.length >= MAX_BOOKMARKS) {
      notify.info("Лимит закладок", `Максимум ${MAX_BOOKMARKS} сохранённых экранов`);
      return;
    }
    const name = inferBookmarkLabel(location.pathname, location.searchStr ?? "");
    const next: ScreenBookmark[] = [
      ...bookmarks,
      {
        id: `bm-${Date.now()}`,
        name,
        href: currentHref,
        dockOpen,
        snapshot: readActiveChartSnapshot(),
      },
    ];
    setBookmarks(next);
    saveScreenBookmarks(next);
    notify.success("Закладка сохранена", name);
  };

  const handleUpdateState = (id: string) => {
    const next = bookmarks.map((b) =>
      b.id === id
        ? { ...b, href: currentHref, dockOpen, snapshot: readActiveChartSnapshot() }
        : b,
    );
    setBookmarks(next);
    saveScreenBookmarks(next);
    notify.success("Состояние закладки обновлено");
  };

  const handleDelete = (id: string) => {
    const next = bookmarks.filter((b) => b.id !== id);
    setBookmarks(next);
    saveScreenBookmarks(next);
  };

  const commitRename = () => {
    if (!renameTarget) return;
    const trimmed = renameDraft.trim();
    if (!trimmed) return;
    const next = bookmarks.map((b) => (b.id === renameTarget.id ? { ...b, name: trimmed } : b));
    setBookmarks(next);
    saveScreenBookmarks(next);
    setRenameTarget(null);
  };

  return (
    <>
      <div className="hidden min-w-0 items-center gap-1 lg:flex">
        {bookmarks.map((bm, idx) => {
          const active = currentHref === bm.href;
          return (
            <button
              key={bm.id}
              type="button"
              onClick={() => activateBookmark(bm)}
              onContextMenu={(e) =>
                openMenu(
                  e,
                  [
                    {
                      id: "rename",
                      label: "Переименовать",
                      icon: <Pencil className="size-3.5" />,
                      onSelect: () => {
                        setRenameTarget(bm);
                        setRenameDraft(bm.name);
                      },
                    },
                    {
                      id: "update",
                      label: "Обновить состояние",
                      icon: <RefreshCw className="size-3.5" />,
                      onSelect: () => handleUpdateState(bm.id),
                    },
                    {
                      id: "delete",
                      label: "Удалить",
                      icon: <Trash2 className="size-3.5" />,
                      danger: true,
                      separatorBefore: true,
                      onSelect: () => handleDelete(bm.id),
                    },
                  ],
                  bm.name,
                )
              }
              title={`${bm.name} (Alt+${idx + 1} · ПКМ для управления)`}
              className={`ht-pressable inline-flex h-8 max-w-[132px] items-center gap-1 rounded-[4px] border px-2 text-[11px] font-medium transition-colors ${
                active
                  ? "border-[var(--color-primary)] bg-[var(--bg-toolbar)] text-[var(--text-primary)]"
                  : "border-[var(--border-subtle)] bg-[var(--bg-workspace)] text-[var(--text-secondary)] hover:border-[var(--border-active)] hover:text-[var(--text-primary)]"
              }`}
            >
              <span className="truncate">{bm.name}</span>
            </button>
          );
        })}

        {bookmarks.length < MAX_BOOKMARKS ? (
          <button
            type="button"
            onClick={handleSaveCurrent}
            title="Сохранить текущий экран в закладки (+)"
            className="ht-pressable inline-flex size-8 shrink-0 items-center justify-center rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] text-[var(--text-secondary)] hover:border-[var(--border-active)] hover:text-[var(--text-primary)]"
          >
            <Plus className="size-3.5" />
          </button>
        ) : null}
      </div>

      <TerminalModal
        open={renameTarget !== null}
        onClose={() => setRenameTarget(null)}
        size="sm"
        title="Переименовать закладку"
        footer={
          <>
            <button
              type="button"
              onClick={() => setRenameTarget(null)}
              className="ht-pressable h-8 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 text-[12px] text-[var(--text-secondary)]"
            >
              Отмена
            </button>
            <button
              type="button"
              disabled={!renameDraft.trim()}
              onClick={commitRename}
              className="ht-pressable h-8 rounded-[4px] border border-[var(--color-primary)] bg-[var(--color-primary)] px-3 text-[12px] font-medium text-white disabled:opacity-45"
            >
              Сохранить
            </button>
          </>
        }
      >
        <input
          type="text"
          value={renameDraft}
          onChange={(e) => setRenameDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") commitRename();
          }}
          placeholder="Название закладки…"
          className="h-8 w-full rounded-[4px] border border-[var(--border-active)] bg-[var(--bg-surface)] px-2.5 text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--color-primary)]"
        />
      </TerminalModal>

      {contextMenuNode}
    </>
  );
}
