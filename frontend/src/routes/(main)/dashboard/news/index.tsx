import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { createFileRoute, Link, useLocation, useNavigate } from "@tanstack/react-router";
import { ArrowDown, ArrowUp, Bot, CheckCircle2, Copy, ExternalLink, Search, ShieldCheck, X } from "lucide-react";

import { LastUpdatedMeta, SegmentedTabs, SplitViewInspector, TableSkeleton, useContextMenu } from "@/components/core";
import { notify } from "@/components/ui/toast";
import { apiRequest, apiRequestPaged } from "@/framework/api-client";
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
  const [lastUpdatedAt, setLastUpdatedAt] = useState<Date | null>(null);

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

  const newsReqIdRef = useRef(0);
  const loadNews = useCallback(
    async (silent = false) => {
      const reqId = ++newsReqIdRef.current;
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
        const urlSelectionId =
          typeof window !== "undefined" ? new URLSearchParams(window.location.search).get("selection_id") : null;
        if (urlSelectionId && urlSelectionId.trim()) qs.set("selection_id", urlSelectionId.trim());
        const res = await apiRequestPaged<NewsArticle>(`/intelligence/news?${qs.toString()}`, pageNum, pageSize);
        if (reqId !== newsReqIdRef.current) return;
        let nextItems = res.items;
        const urlSel =
          typeof window !== "undefined" ? new URLSearchParams(window.location.search).get("selected") : null;
        if (urlSel && !nextItems.some((a) => a.id === urlSel)) {
          try {
            const single = await apiRequest<NewsArticle>(`/intelligence/news/${encodeURIComponent(urlSel)}`);
            if (reqId !== newsReqIdRef.current) return;
            if (single && single.id) {
              nextItems = [single, ...nextItems];
            }
          } catch {
            // ignore if article no longer exists
          }
        }
        setArticles(nextItems);
        setTotal(res.total);
        setPendingItems([]);
        setLastUpdatedAt(new Date());
        setSelectedId((prev) => {
          if (urlSel && nextItems.some((a) => a.id === urlSel)) return urlSel;
          if (prev && nextItems.some((a) => a.id === prev)) return prev;
          return null;
        });
      } catch (err) {
        if (reqId !== newsReqIdRef.current) return;
        if (!silent) notify.error("Ошибка загрузки ленты", err instanceof Error ? err.message : String(err));
      } finally {
        if (reqId === newsReqIdRef.current) setLoading(false);
      }
    },
    [category, highImpactOnly, portfolioOnly, searchQuery, sortField, sortDir, pageNum],
  );

  useEffect(() => {
    void loadNews(false);
  }, [loadNews]);

  // Real-time /ws/news stream (respects active category, impact & search filters)
  const handleLiveNewsItem = useCallback(
    (live: LiveNewsItem) => {
      const cat = (live.category || "global").toLowerCase();
      if (category && category !== "all" && cat !== category.toLowerCase()) return;
      if (highImpactOnly && Number(live.impact_score ?? 0) < 7 && !live.is_breaking) return;
      const cleanTitle = stripHtmlSafe(live.title);
      const cleanSummary = stripHtmlSafe(live.summary || "");
      const qTrim = searchQuery.trim().toLowerCase();
      if (qTrim && !cleanTitle.toLowerCase().includes(qTrim) && !cleanSummary.toLowerCase().includes(qTrim)) {
        return;
      }

      const incoming: NewsArticle = {
        id: live.id,
        source: live.source,
        category: live.category || "global",
        title: cleanTitle,
        url: live.url || "",
        source_url: live.source_url || live.url || "",
        summary: cleanSummary,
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
    },
    [category, highImpactOnly, searchQuery],
  );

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
    () => (selectedId ? (articles.find((a) => a.id === selectedId) ?? null) : null),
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
        <ArrowDown className="inline size-3 text-[var(--color-primary)]" />
      ) : (
        <ArrowUp className="inline size-3 text-[var(--color-primary)]" />
      )
    ) : null;

  return (
    <TerminalPageShell
      layout="fixed"
      title="Лента новостей"
      badge={`90 ДНЕЙ · ${total}`}
      meta={<LastUpdatedMeta updatedAt={lastUpdatedAt} />}
      actions={
        <Link
          to="/dashboard/news/sources"
          className="inline-flex h-[var(--control-sm)] items-center rounded-[var(--radius-control)] border border-[var(--border-default)] bg-[var(--bg-surface)] px-2.5 text-[12px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
        >
          <ShieldCheck className="mr-1.5 size-3.5" />
          Источники
        </Link>
      }
      toolbar={
        <SegmentedTabs
          value={category}
          onChange={(nextCat) => setParams({ tab: nextCat })}
          items={CATEGORY_TABS.map((tab) => ({ id: tab.id, label: tab.label }))}
        />
      }
    >
      <div className="flex min-h-0 flex-1 flex-col gap-[var(--panel-gap)] overflow-hidden">
        {/* Top Filter Bar */}
        <div className="flex min-h-[var(--page-toolbar-height)] shrink-0 flex-wrap items-center justify-between gap-2 rounded-[var(--radius-panel)] border border-[var(--border-default)] bg-[var(--bg-surface)] px-2.5 py-1">
          <div className="flex flex-wrap items-center gap-2">
            <div className="inline-flex rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-0.5 text-[11px]">
              <button
                type="button"
                onClick={() => setHighImpactOnly(false)}
                className={`rounded-[3px] px-2 py-0.5 font-medium ${
                  !highImpactOnly ? "bg-[var(--bg-toolbar)] text-[var(--text-primary)]" : "text-[var(--text-secondary)]"
                }`}
              >
                Все
              </button>
              <button
                type="button"
                onClick={() => setHighImpactOnly(true)}
                className={`rounded-[3px] px-2 py-0.5 font-semibold ${
                  highImpactOnly ? "bg-[var(--color-loss)]/20 text-[var(--color-loss)]" : "text-[var(--text-secondary)]"
                }`}
              >
                High Impact
              </button>
            </div>

            <label className="flex h-[var(--control-sm)] cursor-pointer items-center gap-1.5 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-2 text-[11px] text-[var(--text-secondary)]">
              <input
                type="checkbox"
                checked={portfolioOnly}
                onChange={(e) => setPortfolioOnly(e.target.checked)}
                className="accent-[var(--color-primary)]"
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
              <Search className="pointer-events-none absolute top-1.5 left-2 size-3.5 text-[var(--text-secondary)]" />
              <input
                type="text"
                value={searchInput}
                onChange={(e) => handleSearchInputChange(e.target.value)}
                placeholder="Поиск (БД 90д + внешний до-поиск)..."
                className="h-[var(--control-sm)] w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] pr-6 pl-7 text-[11px] text-[var(--text-primary)] placeholder:text-[var(--text-secondary)] focus:border-[var(--color-primary)] focus:outline-none"
              />
              {searchInput ? (
                <button
                  type="button"
                  onClick={() => {
                    setSearchInput("");
                    setParams({ q: undefined });
                  }}
                  aria-label="Очистить поиск"
                  className="absolute top-1.5 right-1.5 text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                >
                  <X className="size-3.5" />
                </button>
              ) : null}
            </form>
          </div>
        </div>

        {/* Split-View Body (Wire + Closable SplitViewInspector) */}
        <div className="flex min-h-0 flex-1 flex-col gap-2 lg:flex-row">
          {/* Left — Server-Sorted Live Wire */}
          <div className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
            {/* Sortable Header Row */}
            <div className="flex h-8 shrink-0 items-center gap-2.5 border-b border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-3 text-[10px] font-semibold uppercase tracking-[0.06em] text-[var(--text-secondary)]">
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
                  className="inline-flex items-center gap-1 rounded-[4px] border border-[var(--color-primary)] bg-[var(--color-primary)] px-3 py-1 text-[11px] font-semibold text-white hover:opacity-95"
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
                <div className="flex h-full items-center justify-center p-8 text-xs text-[var(--text-secondary)]">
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
                          {
                            id: "news-copy-title",
                            label: "Копировать заголовок",
                            icon: <Copy className="size-3.5" />,
                            separatorBefore: true,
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
                          ? "border-l-2 border-l-[var(--color-primary)] bg-[var(--bg-toolbar)]/80"
                          : "hover:bg-[var(--bg-toolbar)]/40"
                      }`}
                    >
                      <span className="w-[78px] shrink-0 font-mono text-[10.5px] tabular-nums text-[var(--text-secondary)]">
                        {formatUtcDateTimeShort(item.published_at)}
                      </span>

                      <span className="w-[82px] shrink-0 truncate rounded-[2px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-1.5 py-0.5 text-center text-[10px] font-semibold uppercase text-[var(--text-secondary)]">
                        {item.source}
                      </span>

                      <span
                        className="w-[46px] shrink-0 rounded-[2px] px-1 py-0.5 text-center text-[9px] font-bold uppercase"
                        style={{
                          backgroundColor: isHigh
                            ? "color-mix(in srgb, var(--color-loss) 16%, transparent)"
                            : "color-mix(in srgb, var(--color-warning) 14%, transparent)",
                          color: isHigh ? "var(--color-loss)" : "var(--color-warning)",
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
                              className="rounded-[2px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-1.5 py-0.5 font-mono text-[10px] font-semibold text-[var(--color-primary)] hover:border-[var(--color-primary)]"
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
              <div className="flex shrink-0 items-center justify-between border-t border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-3 py-1.5 font-mono text-[11px] tabular-nums">
                <span className="text-[var(--text-secondary)]">
                  Стр. {pageNum} / {Math.max(1, Math.ceil(total / pageSize))} · Всего {total}
                </span>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    disabled={pageNum <= 1}
                    onClick={() => setParams({ page: String(Math.max(1, pageNum - 1)) })}
                    className="h-6 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 text-[10.5px] text-[var(--text-primary)] disabled:opacity-40"
                  >
                    ← Пред.
                  </button>
                  <button
                    type="button"
                    disabled={pageNum * pageSize >= total}
                    onClick={() => setParams({ page: String(pageNum + 1) })}
                    className="h-6 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 text-[10.5px] text-[var(--text-primary)] disabled:opacity-40"
                  >
                    След. →
                  </button>
                </div>
              </div>
            ) : null}
          </div>

          {/* Right — Unified SplitViewInspector (Close button + Esc) */}
          <SplitViewInspector
            open={Boolean(selectedArticle)}
            onClose={() => setSelectedId(null)}
            title={selectedArticle?.source || "Инспектор новости"}
            subtitle={
              selectedArticle
                ? `${formatTerminalDateTime(selectedArticle.published_at, { timezone: "UTC" })} UTC`
                : undefined
            }
            badge={
              selectedArticle && (selectedArticle.is_breaking || selectedArticle.impact_score >= 7)
                ? "HIGH IMPACT"
                : undefined
            }
            assetSymbol={selectedArticle?.affected_assets[0]}
            width={430}
            footer={
              selectedArticle && (selectedArticle.url || selectedArticle.source_url) ? (
                <a
                  href={selectedArticle.source_url || selectedArticle.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex h-[var(--control-sm)] items-center gap-1.5 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 text-[11px] font-medium text-[var(--text-primary)] hover:border-[var(--color-primary)] hover:text-[var(--color-primary)]"
                >
                  Открыть оригинал
                  <ExternalLink className="size-3" />
                </a>
              ) : undefined
            }
          >
            {selectedArticle ? (
              <div className="space-y-4 select-text">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="rounded-[2px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-2 py-0.5 text-[10px] font-semibold uppercase text-[var(--text-primary)]">
                    {selectedArticle.source}
                  </span>
                  {selectedArticle.verified_source_count > 0 ? (
                    <span className="inline-flex items-center gap-1 rounded-[2px] bg-[var(--color-profit)]/15 px-2 py-0.5 text-[10px] font-semibold text-[var(--color-profit)]">
                      <CheckCircle2 className="size-3" />
                      Подтверждено ({selectedArticle.verified_source_count})
                    </span>
                  ) : null}
                  <span
                    className="rounded-[2px] border border-[var(--border-subtle)] px-2 py-0.5 text-[10px] font-semibold uppercase"
                    style={{
                      color:
                        selectedArticle.sentiment === "bullish"
                          ? "var(--color-profit)"
                          : selectedArticle.sentiment === "bearish"
                            ? "var(--color-loss)"
                            : "var(--text-secondary)",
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

                <div className="grid grid-cols-2 gap-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2.5 font-mono text-[11px] tabular-nums">
                  <div>
                    <div className="font-sans text-[9.5px] uppercase text-[var(--text-secondary)]">Время (UTC)</div>
                    <div className="font-medium text-[var(--text-primary)]">
                      {formatTerminalDateTime(selectedArticle.published_at, { timezone: "UTC" })} UTC
                    </div>
                  </div>
                  <div>
                    <div className="font-sans text-[9.5px] uppercase text-[var(--text-secondary)]">Локальное время</div>
                    <div className="font-medium text-[var(--text-primary)]">
                      {formatLocalDateTime(selectedArticle.published_at)}
                    </div>
                  </div>
                </div>

                {(() => {
                  const normTitle = (selectedArticle.title || "").trim().toLowerCase().replace(/[\s\p{P}]+/gu, " ").trim();
                  const rawSummary = (selectedArticle.summary || "").trim();
                  const normSummary = rawSummary.toLowerCase().replace(/[\s\p{P}]+/gu, " ").trim();
                  const isDuplicate = !normSummary || normSummary === normTitle || normTitle.startsWith(normSummary);
                  if (isDuplicate) return null;
                  return (
                    <div className="space-y-1.5">
                      <div className="text-[10px] font-semibold uppercase tracking-[0.06em] text-[var(--text-secondary)]">
                        Аннотация
                      </div>
                      <p className="text-[12px] leading-relaxed text-[var(--text-secondary)]">
                        {rawSummary}
                      </p>
                    </div>
                  );
                })()}

                {selectedArticle.affected_assets.length > 0 ? (
                  <div className="space-y-2">
                    <div className="text-[10px] font-semibold uppercase tracking-[0.06em] text-[var(--text-secondary)]">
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
                            className="flex items-center justify-between rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-2.5 py-2 text-left transition-colors hover:border-[var(--color-primary)]"
                          >
                            <div className="flex items-center gap-1.5">
                              <AssetLogo symbol={sym} size={18} />
                              <span className="font-mono text-[12px] font-semibold text-[var(--text-primary)]">
                                {sym}
                              </span>
                            </div>
                            <div className="text-right font-mono tabular-nums">
                              <div className="text-[11px] font-semibold text-[var(--text-primary)]">
                                {q ? `$${q.price.toLocaleString("en-US", { maximumFractionDigits: 4 })}` : "—"}
                              </div>
                              {q && q.changePct !== null ? (
                                <div
                                  className="text-[10px] font-semibold"
                                  style={{ color: q.changePct >= 0 ? "var(--color-profit)" : "var(--color-loss)" }}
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
              </div>
            ) : null}
          </SplitViewInspector>
        </div>
      </div>
      {contextMenuNode}
    </TerminalPageShell>
  );
}
