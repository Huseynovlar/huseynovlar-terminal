import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { createFileRoute, Link, useLocation, useNavigate } from "@tanstack/react-router";
import { ArrowDown, ArrowUp, Bot, CheckCircle2, Copy, ExternalLink, Search, ShieldCheck, TrendingUp, X } from "lucide-react";

import { TableSkeleton, useContextMenu } from "@/components/core";
import { notify } from "@/components/ui/toast";
import { apiRequestPaged } from "@/framework/api-client";
import { AssetLogo } from "@/framework/components/AssetLogo";
import { TerminalPageShell } from "@/framework/templates/TerminalPageShell";
import { useTerminalStore } from "@/framework/terminal-store";
import { useMarketListStream } from "@/framework/use-market-list-stream";
import { type LiveNewsItem, stripHtmlSafe, useNewsStream } from "@/framework/use-news-stream";
import { useUrlTableState } from "@/framework/use-url-table-state";
import { formatTerminalDateTime } from "@/framework/use-utc-clock";

export const Route = createFileRoute("/(main)/dashboard/news/")({
  component: NewsWirePage,
});

export interface NewsArticle {
  id: string;
  source: string;
  category: string;
  title: string;
  url: string;
  source_url?: string;
  summary: string;
  affected_assets: string[];
  sentiment: string;
  impact_score: number;
  is_breaking: boolean;
  verification_count: number;
  verified_source_count: number;
  verified_corroborators?: string[];
  ai_summary?: string | null;
  published_at: string;
}

const CATEGORY_TABS = [
  { id: "all", label: "Все" },
  { id: "macro", label: "Макро / ЦБ" },
  { id: "crypto", label: "Крипто" },
  { id: "equities", label: "Акции / Индексы" },
  { id: "commodities", label: "Сырьё / Металлы" },
  { id: "sec", label: "SEC Filings" },
] as const;

type NewsSortCol = "published_at" | "source" | "impact_score" | "title";

function formatUtcDateTimeShort(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "--.-- --:--";
  const dd = String(d.getUTCDate()).padStart(2, "0");
  const mm = String(d.getUTCMonth() + 1).padStart(2, "0");
  return `${dd}.${mm} ${d.toISOString().slice(11, 16)}`;
}

function formatLocalDateTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleString("ru-RU", {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

function NewsWirePage() {
  const navigate = useNavigate();
  const location = useLocation();
  const { openMenu, contextMenuNode } = useContextMenu();
  const { params, setParams } = useUrlTableState({
    tab: "all",
    sort: "published_at",
    dir: "desc",
    q: "",
    page: "1",
  });

  const category = params.tab ?? "all";
  const sortField = (["published_at", "source", "impact_score", "title"].includes(params.sort ?? "")
    ? params.sort
    : "published_at") as NewsSortCol;
  const sortDir = params.dir === "asc" ? "asc" : "desc";
  const searchQuery = params.q ?? "";
  const pageNum = Math.max(1, Number.parseInt(params.page ?? "1", 10) || 1);
  const pageSize = 50;

  const [articles, setArticles] = useState<NewsArticle[]>([]);
  const [pendingItems, setPendingItems] = useState<NewsArticle[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(() => {
    const sp = new URLSearchParams(location.searchStr ?? "");
    return sp.get("selected");
  });
  const [highImpactOnly, setHighImpactOnly] = useState(false);
  const [portfolioOnly, setPortfolioOnly] = useState(false);
  const [searchInput, setSearchInput] = useState(searchQuery);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);

  const wireListRef = useRef<HTMLDivElement | null>(null);
  const debounceRef = useRef<number | null>(null);

  useEffect(() => {
    setSearchInput(searchQuery);
  }, [searchQuery]);

  // Listen to clickable High Impact Toast open events
  useEffect(() => {
    const sp = new URLSearchParams(location.searchStr ?? "");
    const sel = sp.get("selected");
    if (sel) setSelectedId(sel);
  }, [location.searchStr]);

  useEffect(() => {
    const onToastOpen = (e: Event) => {
      const id = (e as CustomEvent<{ id?: string }>).detail?.id;
      if (id) setSelectedId(id);
    };
    window.addEventListener("ht:open-news-toast", onToastOpen);
    return () => window.removeEventListener("ht:open-news-toast", onToastOpen);
  }, []);

  const loadNews = useCallback(
    async (silent = false) => {
      if (!silent) setLoading(true);
      try {
        const qs = new URLSearchParams();
        qs.set("days", "90");
        qs.set("sort", sortField);
        qs.set("dir", sortDir);
        if (category && category !== "all") qs.set("category", category);
        if (highImpactOnly) qs.set("high_impact", "true");
        if (portfolioOnly) qs.set("portfolio_only", "true");
        if (searchQuery.trim()) qs.set("q", searchQuery.trim());
        const res = await apiRequestPaged<NewsArticle>(`/intelligence/news?${qs.toString()}`, pageNum, pageSize);
        setArticles(res.items);
        setTotal(res.total);
        setPendingItems([]);
        setSelectedId((prev) => {
          if (prev && res.items.some((a) => a.id === prev)) return prev;
          return res.items[0]?.id ?? null;
        });
      } catch (err) {
        if (!silent) notify.error("Ошибка загрузки ленты", err instanceof Error ? err.message : String(err));
      } finally {
        if (!silent) setLoading(false);
      }
    },
    [category, highImpactOnly, portfolioOnly, searchQuery, sortField, sortDir, pageNum],
  );

  useEffect(() => {
    void loadNews(false);
  }, [loadNews]);

  // Real-time /ws/news stream (explicitly unsubscribes on unmount, zero manual refresh button)
  const handleLiveNewsItem = useCallback((live: LiveNewsItem) => {
    const incoming: NewsArticle = {
      id: live.id,
      source: live.source,
      category: live.category || "global",
      title: stripHtmlSafe(live.title),
      url: live.url || "",
      source_url: live.source_url || live.url || "",
      summary: stripHtmlSafe(live.summary || ""),
      affected_assets: live.affected_assets,
      sentiment: live.sentiment.toLowerCase(),
      impact_score: live.impact_score,
      is_breaking: live.is_breaking,
      verification_count: 1,
      verified_source_count: 1,
      published_at: live.published_at,
    };

    const scrolledDown = (wireListRef.current?.scrollTop ?? 0) > 40;
    if (scrolledDown) {
      setPendingItems((prev) => (prev.some((x) => x.id === incoming.id) ? prev : [incoming, ...prev].slice(0, 50)));
    } else {
      setArticles((prev) => {
        if (prev.some((x) => x.id === incoming.id || x.title === incoming.title)) return prev;
        return [incoming, ...prev].slice(0, 150);
      });
      setTotal((n) => n + 1);
    }
  }, []);

  useNewsStream(handleLiveNewsItem);

  const flushPendingToTop = () => {
    if (pendingItems.length === 0) return;
    setArticles((prev) => {
      const seen = new Set(prev.map((a) => a.id));
      const fresh = pendingItems.filter((p) => !seen.has(p.id));
      return [...fresh, ...prev].slice(0, 150);
    });
    setTotal((n) => n + pendingItems.length);
    setPendingItems([]);
    wireListRef.current?.scrollTo({ top: 0, behavior: "smooth" });
  };

  const toggleSort = (col: NewsSortCol) => {
    if (sortField === col) {
      setParams({ sort: col, dir: sortDir === "desc" ? "asc" : "desc" });
    } else {
      setParams({ sort: col, dir: "desc" });
    }
  };

  const handleSearchInputChange = (val: string) => {
    setSearchInput(val);
    if (debounceRef.current !== null) window.clearTimeout(debounceRef.current);
    debounceRef.current = window.setTimeout(() => {
      setParams({ q: val.trim() || undefined });
    }, 250);
  };

  const selectedArticle = useMemo(
    () => articles.find((a) => a.id === selectedId) ?? articles[0] ?? null,
    [articles, selectedId],
  );

  const inspectorSymbols = useMemo(
    () => (selectedArticle?.affected_assets ?? []).slice(0, 8),
    [selectedArticle],
  );
  const liveQuotes = useMarketListStream(inspectorSymbols);

  const SortIndicator = ({ col }: { col: NewsSortCol }) =>
    sortField === col ? (
      sortDir === "desc" ? (
        <ArrowDown className="inline size-3 text-[var(--accent-blue)]" />
      ) : (
        <ArrowUp className="inline size-3 text-[var(--accent-blue)]" />
      )
    ) : null;

  return (
    <TerminalPageShell
      title="Лента новостей"
      badge={`90 ДНЕЙ · ${total}`}
      actions={
        <Link
          to="/dashboard/news/sources"
          className="inline-flex h-8 items-center rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-2.5 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-elevated)]"
        >
          <ShieldCheck className="mr-1.5 size-3.5" />
          Источники
        </Link>
      }
    >
      <div className="flex h-[calc(100vh-148px)] min-h-[560px] flex-col gap-2">
        {/* Top Filter Bar */}
        <div className="flex min-h-[42px] flex-wrap items-center justify-between gap-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-2.5 py-1.5">
          <div className="flex flex-wrap items-center gap-1">
            {CATEGORY_TABS.map((tab) => (
              <button
                key={tab.id}
                type="button"
                onClick={() => setParams({ tab: tab.id })}
                className={`h-7 rounded-[4px] px-2.5 text-[11px] font-medium transition-colors ${
                  category === tab.id
                    ? "bg-[var(--accent-blue)] text-white"
                    : "text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <div className="inline-flex rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-0.5 text-[11px]">
              <button
                type="button"
                onClick={() => setHighImpactOnly(false)}
                className={`rounded-[3px] px-2 py-0.5 font-medium ${
                  !highImpactOnly ? "bg-[var(--bg-elevated)] text-[var(--text-primary)]" : "text-[var(--text-muted)]"
                }`}
              >
                Все
              </button>
              <button
                type="button"
                onClick={() => setHighImpactOnly(true)}
                className={`rounded-[3px] px-2 py-0.5 font-semibold ${
                  highImpactOnly ? "bg-[var(--bear)]/20 text-[var(--bear)]" : "text-[var(--text-muted)]"
                }`}
              >
                High Impact
              </button>
            </div>

            <label className="flex h-7 cursor-pointer items-center gap-1.5 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2 text-[11px] text-[var(--text-secondary)]">
              <input
                type="checkbox"
                checked={portfolioOnly}
                onChange={(e) => setPortfolioOnly(e.target.checked)}
                className="accent-[var(--accent-blue)]"
              />
              <span>Только мой портфель</span>
            </label>

            {/* Search Input (triggers external live search fallback automatically if local DB has 0 matches) */}
            <form
              onSubmit={(e) => {
                e.preventDefault();
                if (debounceRef.current !== null) window.clearTimeout(debounceRef.current);
                setParams({ q: searchInput.trim() || undefined });
              }}
              className="relative w-52 sm:w-64"
            >
              <Search className="pointer-events-none absolute top-1.5 left-2 size-3.5 text-[var(--text-muted)]" />
              <input
                type="text"
                value={searchInput}
                onChange={(e) => handleSearchInputChange(e.target.value)}
                placeholder="Поиск (БД 90д + внешний до-поиск)..."
                className="h-7 w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] pr-6 pl-7 text-[11px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--accent-blue)] focus:outline-none"
              />
              {searchInput ? (
                <button
                  type="button"
                  onClick={() => {
                    setSearchInput("");
                    setParams({ q: undefined });
                  }}
                  aria-label="Очистить поиск"
                  className="absolute top-1.5 right-1.5 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                >
                  <X className="size-3.5" />
                </button>
              ) : null}
            </form>
          </div>
        </div>

        {/* Split-View Body (60% Wire / 40% Inspector) */}
        <div className="grid min-h-0 flex-1 grid-cols-1 gap-2 lg:grid-cols-12">
          {/* Left 60% — Server-Sorted Live Wire */}
          <div className="relative flex min-h-0 flex-col overflow-hidden rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] lg:col-span-7">
            {/* Sortable Header Row */}
            <div className="flex h-8 shrink-0 items-center gap-2.5 border-b border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 text-[10px] font-semibold uppercase tracking-[0.06em] text-[var(--text-muted)]">
              <button
                type="button"
                onClick={() => toggleSort("published_at")}
                className="w-[78px] shrink-0 text-left hover:text-[var(--text-primary)]"
              >
                Дата UTC <SortIndicator col="published_at" />
              </button>
              <button
                type="button"
                onClick={() => toggleSort("source")}
                className="w-[82px] shrink-0 text-left hover:text-[var(--text-primary)]"
              >
                Источник <SortIndicator col="source" />
              </button>
              <button
                type="button"
                onClick={() => toggleSort("impact_score")}
                className="w-[46px] shrink-0 text-left hover:text-[var(--text-primary)]"
              >
                Важн. <SortIndicator col="impact_score" />
              </button>
              <button
                type="button"
                onClick={() => toggleSort("title")}
                className="min-w-0 flex-1 text-left hover:text-[var(--text-primary)]"
              >
                Заголовок ({articles.length}) <SortIndicator col="title" />
              </button>
            </div>

            {pendingItems.length > 0 ? (
              <div className="absolute top-10 left-1/2 z-10 -translate-x-1/2">
                <button
                  type="button"
                  onClick={flushPendingToTop}
                  className="inline-flex items-center gap-1 rounded-[4px] border border-[var(--accent-blue)] bg-[var(--accent-blue)] px-3 py-1 text-[11px] font-semibold text-white hover:opacity-95"
                >
                  <ArrowUp className="size-3" />
                  Новые события ({pendingItems.length})
                </button>
              </div>
            ) : null}

            <div ref={wireListRef} className="min-h-0 flex-1 divide-y divide-[var(--border-subtle)] overflow-y-auto">
              {loading ? (
                <div className="p-3">
                  <TableSkeleton rows={10} columns={4} />
                </div>
              ) : articles.length === 0 ? (
                <div className="flex h-full items-center justify-center p-8 text-xs text-[var(--text-muted)]">
                  Нет новостей по выбранным фильтрам
                </div>
              ) : (
                articles.map((item) => {
                  const isSelected = selectedArticle?.id === item.id;
                  const isHigh = item.is_breaking || item.impact_score >= 7;
                  return (
                    <div
                      key={item.id}
                      onClick={() => setSelectedId(item.id)}
                      onContextMenu={(e) => {
                        setSelectedId(item.id);
                        const link = item.url || item.source_url || "";
                        openMenu(e, [
                          {
                            id: "news-open",
                            label: "Открыть оригинал",
                            icon: <ExternalLink className="size-3.5" />,
                            disabled: !link,
                            onSelect: () => {
                              if (link) window.open(link, "_blank", "noopener,noreferrer");
                            },
                          },
                          {
                            id: "news-ai",
                            label: "AI Разбор новости",
                            icon: <Bot className="size-3.5" />,
                            shortcut: "⌥I",
                            onSelect: () => {
                              useTerminalStore.getState().openAiDrawer(
                                {
                                  pageRoute: "/news",
                                  entityLabel: item.title,
                                  symbol: item.affected_assets[0],
                                  autoRun: true,
                                },
                                "chat",
                              );
                            },
                          },
                          { id: "news-sep", separator: true },
                          {
                            id: "news-copy-title",
                            label: "Копировать заголовок",
                            icon: <Copy className="size-3.5" />,
                            onSelect: () => {
                              void navigator.clipboard?.writeText(item.title);
                              notify.success("Заголовок скопирован");
                            },
                          },
                          {
                            id: "news-copy-link",
                            label: "Копировать ссылку",
                            icon: <Copy className="size-3.5" />,
                            disabled: !link,
                            onSelect: () => {
                              if (link) {
                                void navigator.clipboard?.writeText(link);
                                notify.success("Ссылка скопирована");
                              }
                            },
                          },
                        ]);
                      }}
                      className={`flex min-h-[44px] cursor-pointer items-center gap-2.5 px-3 py-1.5 transition-colors ${
                        isSelected
                          ? "border-l-2 border-l-[var(--accent-blue)] bg-[var(--bg-elevated)]/80"
                          : "hover:bg-[var(--bg-elevated)]/40"
                      }`}
                    >
                      <span className="w-[78px] shrink-0 font-mono text-[10.5px] tabular-nums text-[var(--text-muted)]">
                        {formatUtcDateTimeShort(item.published_at)}
                      </span>

                      <span className="w-[82px] shrink-0 truncate rounded-[2px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-1.5 py-0.5 text-center text-[10px] font-semibold uppercase text-[var(--text-secondary)]">
                        {item.source}
                      </span>

                      <span
                        className="w-[46px] shrink-0 rounded-[2px] px-1 py-0.5 text-center text-[9px] font-bold uppercase"
                        style={{
                          backgroundColor: isHigh
                            ? "color-mix(in srgb, var(--bear) 16%, transparent)"
                            : "color-mix(in srgb, var(--accent-amber) 14%, transparent)",
                          color: isHigh ? "var(--bear)" : "var(--accent-amber)",
                        }}
                      >
                        {isHigh ? "HIGH" : "MED"}
                      </span>

                      <div className="min-w-0 flex-1">
                        <p className="truncate text-[12px] font-medium text-[var(--text-primary)]">{item.title}</p>
                      </div>

                      {item.affected_assets.length > 0 ? (
                        <div className="hidden shrink-0 items-center gap-1 sm:flex">
                          {item.affected_assets.slice(0, 3).map((sym) => (
                            <button
                              key={sym}
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                void navigate({ to: "/markets/$symbol", params: { symbol: sym } });
                              }}
                              className="rounded-[2px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-1.5 py-0.5 font-mono text-[10px] font-semibold text-[var(--accent-blue)] hover:border-[var(--accent-blue)]"
                            >
                              {sym}
                            </button>
                          ))}
                        </div>
                      ) : null}
                    </div>
                  );
                })
              )}
            </div>
            {total > pageSize ? (
              <div className="flex shrink-0 items-center justify-between border-t border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 py-1.5 font-mono text-[11px] tabular-nums">
                <span className="text-[var(--text-muted)]">
                  Стр. {pageNum} / {Math.max(1, Math.ceil(total / pageSize))} · Всего {total}
                </span>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    disabled={pageNum <= 1}
                    onClick={() => setParams({ page: String(Math.max(1, pageNum - 1)) })}
                    className="h-6 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-2 text-[10.5px] text-[var(--text-primary)] disabled:opacity-40"
                  >
                    ← Пред.
                  </button>
                  <button
                    type="button"
                    disabled={pageNum * pageSize >= total}
                    onClick={() => setParams({ page: String(pageNum + 1) })}
                    className="h-6 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-2 text-[10.5px] text-[var(--text-primary)] disabled:opacity-40"
                  >
                    След. →
                  </button>
                </div>
              </div>
            ) : null}
          </div>

          {/* Right 40% — News Inspector */}
          <div className="flex min-h-0 flex-col overflow-hidden rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] lg:col-span-5">
            <div className="flex h-8 shrink-0 items-center justify-between border-b border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 text-[10px] font-semibold uppercase tracking-[0.06em] text-[var(--text-muted)]">
              <span>Инспектор новости</span>
              {selectedArticle ? (
                <span className="font-mono tabular-nums">
                  {formatTerminalDateTime(selectedArticle.published_at, { timezone: "UTC" })} UTC
                </span>
              ) : null}
            </div>

            {selectedArticle ? (
              <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-4 select-text">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="rounded-[2px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2 py-0.5 text-[10px] font-semibold uppercase text-[var(--text-primary)]">
                    {selectedArticle.source}
                  </span>
                  {selectedArticle.is_breaking || selectedArticle.impact_score >= 7 ? (
                    <span className="rounded-[2px] bg-[var(--bear)]/15 px-2 py-0.5 text-[10px] font-bold uppercase text-[var(--bear)]">
                      HIGH IMPACT
                    </span>
                  ) : null}
                  {selectedArticle.verified_source_count > 0 ? (
                    <span className="inline-flex items-center gap-1 rounded-[2px] bg-[var(--bull)]/15 px-2 py-0.5 text-[10px] font-semibold text-[var(--bull)]">
                      <CheckCircle2 className="size-3" />
                      Подтверждено ({selectedArticle.verified_source_count})
                    </span>
                  ) : null}
                  <span
                    className="rounded-[2px] border border-[var(--border-subtle)] px-2 py-0.5 text-[10px] font-semibold uppercase"
                    style={{
                      color:
                        selectedArticle.sentiment === "bullish"
                          ? "var(--bull)"
                          : selectedArticle.sentiment === "bearish"
                            ? "var(--bear)"
                            : "var(--text-muted)",
                    }}
                  >
                    {selectedArticle.sentiment === "bullish"
                      ? "Бычий"
                      : selectedArticle.sentiment === "bearish"
                        ? "Медвежий"
                        : "Нейтральный"}
                  </span>
                </div>

                <h2 className="text-[15px] leading-snug font-semibold text-[var(--text-primary)]">
                  {selectedArticle.title}
                </h2>

                <div className="grid grid-cols-2 gap-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-2.5 font-mono text-[11px] tabular-nums">
                  <div>
                    <div className="font-sans text-[9.5px] uppercase text-[var(--text-muted)]">Время (UTC)</div>
                    <div className="font-medium text-[var(--text-primary)]">
                      {formatTerminalDateTime(selectedArticle.published_at, { timezone: "UTC" })} UTC
                    </div>
                  </div>
                  <div>
                    <div className="font-sans text-[9.5px] uppercase text-[var(--text-muted)]">Локальное время</div>
                    <div className="font-medium text-[var(--text-primary)]">
                      {formatLocalDateTime(selectedArticle.published_at)}
                    </div>
                  </div>
                </div>

                <div className="space-y-1.5">
                  <div className="text-[10px] font-semibold uppercase tracking-[0.06em] text-[var(--text-muted)]">
                    Аннотация / Контент
                  </div>
                  <p className="text-[12px] leading-relaxed text-[var(--text-secondary)]">
                    {selectedArticle.summary ||
                      "Краткий заголовок по ленте без расширенной аннотации. Откройте оригинал источника для полного текста."}
                  </p>
                </div>

                {selectedArticle.affected_assets.length > 0 ? (
                  <div className="space-y-2">
                    <div className="text-[10px] font-semibold uppercase tracking-[0.06em] text-[var(--text-muted)]">
                      Затронутые тикеры (живые котировки)
                    </div>
                    <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
                      {selectedArticle.affected_assets.slice(0, 8).map((sym) => {
                        const q = liveQuotes[sym];
                        return (
                          <button
                            key={sym}
                            type="button"
                            onClick={() => void navigate({ to: "/markets/$symbol", params: { symbol: sym } })}
                            className="flex items-center justify-between rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-2 text-left transition-colors hover:border-[var(--accent-blue)]"
                          >
                            <div className="flex items-center gap-1.5">
                              <AssetLogo symbol={sym} size={16} />
                              <span className="font-mono text-[12px] font-semibold text-[var(--text-primary)]">
                                {sym}
                              </span>
                            </div>
                            <div className="text-right font-mono tabular-nums">
                              <div className="text-[11px] font-semibold text-[var(--text-primary)]">
                                {q ? `$${q.price.toLocaleString("en-US", { maximumFractionDigits: 4 })}` : "—"}
                              </div>
                              {q ? (
                                <div
                                  className="text-[10px] font-semibold"
                                  style={{ color: q.changePct >= 0 ? "var(--bull)" : "var(--bear)" }}
                                >
                                  {q.changePct >= 0 ? "+" : ""}
                                  {q.changePct.toFixed(2)}%
                                </div>
                              ) : null}
                            </div>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                ) : null}

                <div className="flex flex-wrap items-center gap-2 border-t border-[var(--border-subtle)] pt-3">
                  {selectedArticle.url || selectedArticle.source_url ? (
                    <a
                      href={selectedArticle.source_url || selectedArticle.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex h-8 items-center gap-1.5 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 text-xs font-medium text-[var(--text-primary)] hover:border-[var(--accent-blue)] hover:text-[var(--accent-blue)]"
                    >
                      Открыть оригинал
                      <ExternalLink className="size-3.5" />
                    </a>
                  ) : null}
                  {selectedArticle.affected_assets[0] ? (
                    <button
                      type="button"
                      onClick={() =>
                        void navigate({
                          to: "/markets/$symbol",
                          params: { symbol: selectedArticle.affected_assets[0] },
                        })
                      }
                      className="inline-flex h-8 items-center gap-1.5 rounded-[4px] bg-[var(--accent-blue)] px-3 text-xs font-semibold text-white hover:opacity-90"
                    >
                      <TrendingUp className="size-3.5" />
                      Открыть {selectedArticle.affected_assets[0]} в терминале
                    </button>
                  ) : null}
                </div>
              </div>
            ) : (
              <div className="flex h-full items-center justify-center p-6 text-xs text-[var(--text-muted)]">
                Выберите новость из ленты слева для просмотра деталей
              </div>
            )}
          </div>
        </div>
      </div>
      {contextMenuNode}
    </TerminalPageShell>
  );
}
