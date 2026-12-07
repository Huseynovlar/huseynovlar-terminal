import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { createFileRoute } from "@tanstack/react-router";
import {
  Download,
  Save,
  Search,
  Star,
  X,
} from "lucide-react";

import { CompetingRisksPanel } from "@/components/analytics/CompetingRisksPanel";
import { AssetIcon, DataTable, DropSelect, SegmentedTabs } from "@/components/core";
import { formatSignedUsd, formatUsd } from "@/components/m5/chart-indicators";
import { type RoundTripTrade, TradeExecutionInspector } from "@/components/terminal/TradeExecutionInspector";
import { AsyncButton } from "@/components/ui/async-button";
import { Input } from "@/components/ui/input";
import { SearchSelect } from "@/components/ui/search-select";
import { notify } from "@/components/ui/toast";
import { apiDownload, apiRequest } from "@/framework/api-client";
import { canonicalMarketSymbol } from "@/framework/open-market-ws";
import { TerminalPageShell } from "@/framework/templates/TerminalPageShell";
import { useTerminalStore } from "@/framework/terminal-store";
import { useLiveEvents } from "@/framework/use-live-socket";
import { formatTerminalDateTime } from "@/framework/use-utc-clock";
import { formatAccountLabel } from "@/lib/account-label";

export const Route = createFileRoute("/(main)/dashboard/journal/")({
  component: JournalPage,
});

export interface JournalDeal {
  id: string;
  account_id: string;
  account_name: string;
  currency: string;
  mt5_deal_ticket: number;
  position_id: number;
  magic_number: number;
  robot_name: string;
  symbol: string;
  side: string;
  entry: string;
  volume: number;
  price: number;
  profit_usd: number;
  commission_usd: number;
  swap_usd: number;
  net_profit_usd: number;
  time_sec?: number;
  timestamp?: string;
  notes?: string;
  tags?: string[];
}

interface JournalResponse {
  summary: {
    total_trades: number;
    net_pnl_usd: number;
    win_rate_pct: number;
    profit_factor: number;
    avg_win_usd: number;
    avg_loss_usd: number;
    avg_duration_sec: number;
  };
  trades: RoundTripTrade[];
}

type PeriodKey = "TODAY" | "7D" | "30D" | "90D" | "YTD" | "ALL";
type SortField =
  | "close_time_msc"
  | "account_display"
  | "symbol"
  | "side"
  | "volume_lots"
  | "entry_price"
  | "duration_sec"
  | "mae_usd"
  | "r_multiple"
  | "commission_swap_usd"
  | "net_pnl_usd"
  | "robot_name";

const QUICK_TAGS = ["#setup-A", "#news", "#overtrade", "#fomo", "#breakeven"];

function readUrl(k: string, fallback = ""): string {
  if (typeof window === "undefined") return fallback;
  return new URLSearchParams(window.location.search).get(k) ?? fallback;
}

function formatDuration(sec: number | null | undefined, hasTrades = true): string {
  if (!hasTrades || sec == null || !Number.isFinite(sec) || sec < 0) return "—";
  if (sec < 60) return sec === 0 ? "<1 мин" : `${Math.round(sec)}с`;
  if (sec < 3600) return `${Math.floor(sec / 60)}м ${Math.round(sec % 60)}с`;
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  return `${h}ч ${m}м`;
}

function JournalPage() {
  const privacyMode = useTerminalStore((s) => s.privacyMode);
  const [journalTab, setJournalTab] = useState<"trades" | "competing_risks">(() =>
    readUrl("tab") === "competing_risks" ? "competing_risks" : "trades",
  );

  // Filters persisted in URL
  const [dateFilter, setDateFilter] = useState(() => {
    const d = readUrl("date");
    if (d) return d;
    const f = readUrl("from");
    const t = readUrl("to");
    return f && (!t || f === t) ? f : "";
  });
  const [period, setPeriod] = useState<PeriodKey>(() => (readUrl("period", "30D") as PeriodKey) || "30D");
  const [brokerId, setBrokerId] = useState(() => readUrl("broker"));
  const [accountId, setAccountId] = useState(() => readUrl("account"));
  const [robotFilter, setRobotFilter] = useState(() => readUrl("robot", "ALL") || "ALL");
  const [sideFilter, setSideFilter] = useState<"" | "LONG" | "SHORT">(() => readUrl("side") as "" | "LONG" | "SHORT");
  const [resultFilter, setResultFilter] = useState<"" | "WIN" | "LOSS">(() => readUrl("result") as "" | "WIN" | "LOSS");
  const [tagFilter, setTagFilter] = useState(() => readUrl("tag"));
  const [searchQ, setSearchQ] = useState(() => readUrl("q"));

  const [brokers, setBrokers] = useState<Array<{ id: string; name: string }>>([]);
  const [accounts, setAccounts] = useState<Array<{ id: string; name: string; display_label?: string }>>([]);
  const [robots, setRobots] = useState<Array<{ id: string; name: string; magic_number: number }>>([]);
  const [data, setData] = useState<JournalResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [exporting, setExporting] = useState(false);

  // Server-side Sorting
  const [sortField] = useState<SortField>(() => (readUrl("sort", "close_time_msc") as SortField) || "close_time_msc");
  const [sortDir] = useState<"asc" | "desc">(() => (readUrl("dir", "desc") === "asc" ? "asc" : "desc"));

  // Right Trade Detail Drawer
  const [selected, setSelected] = useState<RoundTripTrade | null>(null);
  const [notesDraft, setNotesDraft] = useState("");
  const [tagsDraft, setTagsDraft] = useState<string[]>([]);
  const [customTag, setCustomTag] = useState("");
  const [ratingDraft, setRatingDraft] = useState<number>(0);
  const [savingNote, setSavingNote] = useState(false);

  const envMode = useTerminalStore((s) => s.envMode);
  const tradesReqIdRef = useRef(0);

  useEffect(() => {
    apiRequest<Array<{ id: string; name: string }>>("/brokers")
      .then((rows) => setBrokers(Array.isArray(rows) ? rows : []))
      .catch(() => {});
  }, []);

  useEffect(() => {
    const envQs = `?env=${encodeURIComponent(envMode)}`;
    apiRequest<Array<{ id: string; name: string; display_label?: string }>>(`/accounts${envQs}`)
      .then((rows) => setAccounts(Array.isArray(rows) ? rows : []))
      .catch(() => {});
    apiRequest<Array<{ id: string; name: string; magic_number: number }>>(`/robots${envQs}`)
      .then((rows) => setRobots(Array.isArray(rows) ? rows : []))
      .catch(() => {});
  }, [envMode]);

  // Sync all filters & sorting to URL
  useEffect(() => {
    if (typeof window === "undefined") return;
    const u = new URL(window.location.href);
    const pairs: Array<[string, string]> = [
      ["date", dateFilter],
      ["from", ""],
      ["to", ""],
      ["period", period !== "30D" ? period : ""],
      ["broker", brokerId],
      ["account", accountId],
      ["robot", robotFilter !== "ALL" ? robotFilter : ""],
      ["side", sideFilter],
      ["result", resultFilter],
      ["tag", tagFilter],
      ["q", searchQ.trim()],
      ["sort", sortField !== "close_time_msc" ? sortField : ""],
      ["dir", sortDir !== "desc" ? sortDir : ""],
    ];
    for (const [k, v] of pairs) {
      if (v) u.searchParams.set(k, v);
      else u.searchParams.delete(k);
    }
    window.history.replaceState(null, "", u.toString());
  }, [dateFilter, period, brokerId, accountId, robotFilter, sideFilter, resultFilter, tagFilter, searchQ, sortField, sortDir]);

  const loadTrades = useCallback(
    async (silent = false) => {
      const reqId = ++tradesReqIdRef.current;
      if (!silent) setLoading(true);
      try {
        const params = new URLSearchParams({
          env: envMode,
          period: dateFilter ? "ALL" : period,
          sort_by: sortField,
          sort_dir: sortDir,
        });
        if (dateFilter) {
          params.set("from", dateFilter);
          params.set("to", dateFilter);
        }
        if (brokerId) params.set("broker", brokerId);
        if (accountId) params.set("account_id", accountId);
        if (robotFilter !== "ALL") params.set("robot", robotFilter);
        if (sideFilter) params.set("side", sideFilter);
        if (resultFilter) params.set("result", resultFilter);
        if (tagFilter) params.set("tag", tagFilter);
        if (searchQ.trim()) params.set("q", searchQ.trim());
        const res = await apiRequest<JournalResponse>(`/journal/trades?${params.toString()}`);
        if (reqId !== tradesReqIdRef.current) return;
        setData(res);
      } catch (err) {
        if (reqId !== tradesReqIdRef.current) return;
        if (!silent) notify.error("Ошибка загрузки журнала", err instanceof Error ? err.message : String(err));
      } finally {
        if (reqId === tradesReqIdRef.current && !silent) setLoading(false);
      }
    },
    [envMode, dateFilter, period, brokerId, accountId, robotFilter, sideFilter, resultFilter, tagFilter, searchQ, sortField, sortDir],
  );

  useEffect(() => {
    const id = window.setTimeout(() => {
      void loadTrades(false);
    }, 120);
    return () => window.clearTimeout(id);
  }, [loadTrades]);

  // Zero REST polling — debounced silent live refresh strictly on /ws/account trade_event
  const liveRefreshTimerRef = useRef<number | null>(null);
  useEffect(() => {
    return () => {
      if (liveRefreshTimerRef.current !== null) {
        window.clearTimeout(liveRefreshTimerRef.current);
      }
    };
  }, []);
  useLiveEvents(
    ["trade_event"],
    useCallback(() => {
      if (liveRefreshTimerRef.current !== null) return;
      liveRefreshTimerRef.current = window.setTimeout(() => {
        liveRefreshTimerRef.current = null;
        void loadTrades(true);
      }, 450);
    }, [loadTrades]),
  );

  const sortedTrades = useMemo(() => data?.trades ?? [], [data?.trades]);

  function openTradeDrawer(tr: RoundTripTrade) {
    setSelected(tr);
    setNotesDraft(tr.notes || "");
    setTagsDraft(tr.tags || []);
    setRatingDraft(tr.rating || 0);
    setCustomTag("");
  }

  function toggleQuickTag(tag: string) {
    setTagsDraft((prev) => (prev.includes(tag) ? prev.filter((x) => x !== tag) : [...prev, tag]));
  }

  async function handleSaveAnnotation() {
    if (!selected) return;
    setSavingNote(true);
    try {
      const nextTags = [...tagsDraft];
      if (ratingDraft >= 1 && ratingDraft <= 5) {
        nextTags.push(`rating:${ratingDraft}`);
      }
      await apiRequest(`/journal/deals/${encodeURIComponent(selected.id)}`, {
        method: "PATCH",
        body: JSON.stringify({
          notes: notesDraft,
          tags: nextTags,
        }),
      });
      notify.success("Заметка и теги сохранены");
      await loadTrades(true);
      setSelected((prev) =>
        prev ? { ...prev, notes: notesDraft, tags: tagsDraft, rating: ratingDraft || null } : null,
      );
    } catch (err) {
      notify.error("Ошибка сохранения", err instanceof Error ? err.message : String(err));
    } finally {
      setSavingNote(false);
    }
  }

  async function handleExportCsv() {
    setExporting(true);
    try {
      const qs = accountId ? `?account_id=${encodeURIComponent(accountId)}` : "";
      const fn = await apiDownload(`/analytics/statement.csv${qs}`, "huseynovlar_journal.csv");
      notify.success("CSV экспортирован", fn);
    } catch (err) {
      notify.error("Ошибка экспорта", err instanceof Error ? err.message : String(err));
    } finally {
      setExporting(false);
    }
  }

  const mask = (v: string) => (privacyMode ? "••••••" : v);
  const sum = data?.summary;

  return (
    <TerminalPageShell
      title="Журнал сделок"
      subtitle="Склейка IN + OUT по position_id · строгий USD (USC ÷ 100) · Внутренние переводы исключены"
      badge={sum ? `${sum.total_trades} сделок` : undefined}
      actions={
        <AsyncButton
          size="sm"
          variant="outline"
          loading={exporting}
          loadingText="Экспорт..."
          onClick={() => void handleExportCsv()}
        >
          <Download className="mr-1.5 size-3.5" />
          Экспорт CSV
        </AsyncButton>
      }
    >
      <div className="mb-1 flex items-center justify-between">
        <SegmentedTabs
          value={journalTab}
          onChange={(v) => setJournalTab(v)}
          items={[
            { id: "trades", label: "Журнал сделок" },
            { id: "competing_risks", label: "Вероятность SL/TP и Time-Stop" },
          ]}
          aria-label="Режим журнала сделок"
        />
      </div>

      {journalTab === "competing_risks" ? (
        <CompetingRisksPanel
          accountId={accountId || undefined}
          magicNumber={robotFilter !== "ALL" && robotFilter !== "MANUAL" ? Number(robotFilter) : undefined}
        />
      ) : (
        <>
      {/* 1-Row Compact Filter Bar (40px) */}
      <div className="flex flex-wrap items-center gap-1.5 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-2.5 py-1.5 text-xs">
        <div className="flex items-center rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-0.5 text-[12px] tabular-nums">
          {(["TODAY", "7D", "30D", "90D", "YTD", "ALL"] as PeriodKey[]).map((p) => (
            <button
              key={p}
              type="button"
              onClick={() => setPeriod(p)}
              className={`h-8 rounded-[4px] px-2.5 font-medium transition-colors ${
                period === p
                  ? "bg-[var(--accent-blue)] text-white"
                  : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
              }`}
            >
              {p === "TODAY" ? "Сегодня" : p}
            </button>
          ))}
        </div>

        {dateFilter ? (
          <div className="inline-flex h-7 items-center gap-1.5 rounded-[4px] border border-[var(--accent-blue)] bg-[var(--accent-blue)]/12 px-2 font-mono text-[11px] font-medium text-[var(--accent-blue)]">
            <span>Дата: {dateFilter}</span>
            <button
              type="button"
              onClick={() => setDateFilter("")}
              aria-label="Сбросить фильтр даты"
              className="rounded-[2px] p-0.5 hover:bg-[var(--accent-blue)]/20"
            >
              <X className="size-3" />
            </button>
          </div>
        ) : null}

        <div className="w-36">
          <DropSelect
            className="h-7 text-xs"
            value={brokerId}
            onValueChange={setBrokerId}
            placeholder="Все брокеры"
            options={[{ value: "", label: "Все брокеры" }, ...brokers.map((b) => ({ value: b.id, label: b.name }))]}
          />
        </div>

        <div className="w-44">
          <SearchSelect value={accountId} onValueChange={setAccountId} className="h-7 text-[11px]">
            <option value="">Все счета</option>
            {accounts.map((a) => (
              <option key={a.id} value={a.id}>
                {a.display_label || a.name}
              </option>
            ))}
          </SearchSelect>
        </div>

        <div className="w-44">
          <SearchSelect value={robotFilter} onValueChange={setRobotFilter} className="h-7 text-[11px]">
            <option value="ALL">Все (EA + Manual)</option>
            <option value="MANUAL">Только ручные</option>
            {robots.map((r) => (
              <option key={r.id} value={String(r.magic_number)}>
                {r.name} (#{r.magic_number})
              </option>
            ))}
          </SearchSelect>
        </div>

        <div className="w-28">
          <SearchSelect
            value={sideFilter}
            onValueChange={(v) => setSideFilter(v as "" | "LONG" | "SHORT")}
            className="h-7 text-[11px]"
          >
            <option value="">Сторона</option>
            <option value="LONG">LONG</option>
            <option value="SHORT">SHORT</option>
          </SearchSelect>
        </div>

        <div className="w-28">
          <SearchSelect
            value={resultFilter}
            onValueChange={(v) => setResultFilter(v as "" | "WIN" | "LOSS")}
            className="h-7 text-[11px]"
          >
            <option value="">Результат</option>
            <option value="WIN">Win (+)</option>
            <option value="LOSS">Loss (-)</option>
          </SearchSelect>
        </div>

        <div className="w-32">
          <SearchSelect value={tagFilter} onValueChange={setTagFilter} className="h-7 text-[11px]">
            <option value="">Все теги</option>
            {QUICK_TAGS.map((tg) => (
              <option key={tg} value={tg}>
                {tg}
              </option>
            ))}
          </SearchSelect>
        </div>

        <div className="relative ml-auto w-44">
          <Search className="pointer-events-none absolute top-1/2 left-2 size-3 -translate-y-1/2 text-[var(--text-muted)]" />
          <Input
            value={searchQ}
            onChange={(e) => setSearchQ(e.target.value)}
            placeholder="Тикер, заметка..."
            className="h-7 rounded-[4px] border-[var(--border-subtle)] bg-[var(--bg-canvas)] pl-7 text-[11px]"
          />
        </div>
      </div>

      {/* Summary Strip for Current Filter (Server-computed) */}
      {sum && (() => {
        const hasTrades = sum.total_trades > 0;
        const netZero = Math.abs(sum.net_pnl_usd) < 0.005;
        return (
          <div className="grid grid-cols-2 gap-px overflow-hidden rounded-[4px] border border-[var(--border-subtle)] bg-[var(--border-subtle)] sm:grid-cols-3 lg:grid-cols-6">
            <div className="flex h-[48px] flex-col justify-center bg-[var(--bg-panel)] px-3">
              <span className="text-[10px] uppercase text-[var(--text-muted)]">Сделок</span>
              <span className="text-[14px] font-semibold tabular-nums text-[var(--text-primary)]">
                {sum.total_trades}
              </span>
            </div>
            <div className="flex h-[48px] flex-col justify-center bg-[var(--bg-panel)] px-3">
              <span className="text-[10px] uppercase text-[var(--text-muted)]">Net PnL</span>
              <span
                className="text-[14px] font-semibold tabular-nums"
                style={{
                  color: !hasTrades || netZero ? "var(--text-primary)" : sum.net_pnl_usd > 0 ? "var(--bull)" : "var(--bear)",
                }}
              >
                {!hasTrades || netZero ? mask(formatUsd(0)) : mask(formatSignedUsd(sum.net_pnl_usd))}
              </span>
            </div>
            <div className="flex h-[48px] flex-col justify-center bg-[var(--bg-panel)] px-3">
              <span className="text-[10px] uppercase text-[var(--text-muted)]">Winrate</span>
              <span className="text-[14px] font-semibold tabular-nums text-[var(--text-primary)]">
                {hasTrades ? `${sum.win_rate_pct.toFixed(1)}%` : "—"}
              </span>
            </div>
            <div className="flex h-[48px] flex-col justify-center bg-[var(--bg-panel)] px-3">
              <span className="text-[10px] uppercase text-[var(--text-muted)]">Profit Factor</span>
              <span className="text-[14px] font-semibold tabular-nums text-[var(--text-primary)]">
                {hasTrades ? sum.profit_factor.toFixed(2) : "—"}
              </span>
            </div>
            <div className="flex h-[48px] flex-col justify-center bg-[var(--bg-panel)] px-3">
              <span className="text-[10px] uppercase text-[var(--text-muted)]">Avg Win / Loss</span>
              {hasTrades ? (
                <span className="text-[12px] font-semibold tabular-nums">
                  <span className="text-[var(--bull)]">+{formatUsd(sum.avg_win_usd)}</span>
                  <span className="mx-1 text-[var(--text-muted)]">/</span>
                  <span className="text-[var(--bear)]">-{formatUsd(Math.abs(sum.avg_loss_usd))}</span>
                </span>
              ) : (
                <span className="text-[14px] font-semibold tabular-nums text-[var(--text-primary)]">—</span>
              )}
            </div>
            <div className="flex h-[48px] flex-col justify-center bg-[var(--bg-panel)] px-3">
              <span className="text-[10px] uppercase text-[var(--text-muted)]">Ср. удержание</span>
              <span className="text-[14px] font-semibold tabular-nums text-[var(--text-primary)]">
                {formatDuration(sum.avg_duration_sec, hasTrades)}
              </span>
            </div>
          </div>
        );
      })()}

      {/* Main Split: Table + Right Trade Detail Drawer */}
      <div className={`grid grid-cols-1 gap-3 ${selected ? "xl:grid-cols-12 items-start" : ""}`}>
        <div
          className={`max-h-[65vh] overflow-auto rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] ${
            selected ? "xl:col-span-8" : ""
          }`}
        >
          <DataTable<RoundTripTrade>
            tableId="journal-deals"
            data={sortedTrades}
            getRowId={(tr) => tr.id}
            loading={loading}
            skeletonRows={8}
            emptyText="Нет закрытых сделок по выбранным фильтрам"
            searchable={false}
            enableExport
            exportFilename="journal_deals"
            onRowClick={(tr) => openTradeDrawer(tr)}
            rowClassName={(tr) => (selected?.id === tr.id ? "bg-[var(--bg-elevated)]" : "")}
            columns={[
              {
                id: "close_time_msc",
                header: "Время (UTC)",
                sortable: true,
                sortValue: (tr) => tr.close_time_msc,
                render: (tr) => (
                  <span className="font-mono text-[11px] text-[var(--text-secondary)] tabular-nums">
                    {formatTerminalDateTime(tr.close_time_utc)}
                  </span>
                ),
              },
              {
                id: "account_display",
                header: "Счёт (Брокер)",
                sortable: true,
                sortValue: (tr) => tr.account_display || tr.account_name,
                render: (tr) => (
                  <span className="font-sans text-[11px] text-[var(--text-primary)]">
                    {tr.account_display ||
                      formatAccountLabel({
                        name: tr.account_name,
                        mt5_login: tr.account_login,
                        broker_name: tr.broker_name,
                        id: tr.account_id,
                      })}
                  </span>
                ),
              },
              {
                id: "symbol",
                header: "Символ",
                sortable: true,
                sortValue: (tr) => tr.symbol,
                render: (tr) => (
                  <div className="flex items-center gap-1.5">
                    <AssetIcon symbol={canonicalMarketSymbol(tr.symbol)} size={15} />
                    <span className="font-mono text-[11px] font-semibold text-[var(--text-primary)]">{tr.symbol}</span>
                  </div>
                ),
              },
              {
                id: "side",
                header: "Сторона",
                sortable: true,
                sortValue: (tr) => tr.side,
                render: (tr) => (
                  <span
                    className={`rounded-[2px] px-1.5 py-0.5 font-mono text-[9px] font-bold ${
                      tr.side === "LONG"
                        ? "bg-[var(--bull-bg)] text-[var(--bull)]"
                        : "bg-[var(--bear-bg)] text-[var(--bear)]"
                    }`}
                  >
                    {tr.side}
                  </span>
                ),
              },
              {
                id: "volume_lots",
                header: "Лот",
                align: "right",
                numeric: true,
                sortable: true,
                sortValue: (tr) => tr.volume_lots,
                render: (tr) => <span className="font-mono text-[11px] text-[var(--text-secondary)] tabular-nums">{tr.volume_lots.toFixed(2)}</span>,
              },
              {
                id: "entry_price",
                header: "Вход → Выход",
                align: "right",
                numeric: true,
                sortable: true,
                sortValue: (tr) => tr.entry_price,
                render: (tr) => (
                  <span className="font-mono text-[11px] text-[var(--text-secondary)] tabular-nums">
                    {tr.entry_price} → {tr.exit_price}
                  </span>
                ),
              },
              {
                id: "duration_sec",
                header: "Длит.",
                align: "right",
                numeric: true,
                sortable: true,
                sortValue: (tr) => tr.duration_sec,
                render: (tr) => <span className="font-mono text-[11px] text-[var(--text-muted)] tabular-nums">{formatDuration(tr.duration_sec)}</span>,
              },
              {
                id: "mae_usd",
                header: "MAE / MFE ($)",
                align: "right",
                numeric: true,
                sortable: true,
                sortValue: (tr) => tr.mae_usd ?? 0,
                render: (tr) => (
                  <span className="font-mono text-[11px] tabular-nums">
                    <span className="text-[var(--bear)]">{mask(formatSignedUsd(tr.mae_usd ?? 0))}</span>
                    <span className="text-[var(--text-muted)]"> / </span>
                    <span className="text-[var(--bull)]">{mask(formatSignedUsd(tr.mfe_usd ?? 0))}</span>
                  </span>
                ),
              },
              {
                id: "r_multiple",
                header: "R-Mult",
                align: "right",
                numeric: true,
                sortable: true,
                sortValue: (tr) => tr.r_multiple ?? 0,
                render: (tr) => {
                  const rMult = tr.r_multiple ?? 0;
                  return (
                    <span className={`font-mono text-[11px] font-semibold tabular-nums ${rMult >= 0 ? "text-[var(--bull)]" : "text-[var(--bear)]"}`}>
                      {rMult > 0 ? "+" : ""}
                      {rMult.toFixed(2)}R
                    </span>
                  );
                },
              },
              {
                id: "commission_swap_usd",
                header: "Ком./Своп ($)",
                align: "right",
                numeric: true,
                sortable: true,
                sortValue: (tr) => tr.commission_swap_usd ?? tr.commission_usd + tr.swap_usd,
                render: (tr) => (
                  <span className="font-mono text-[11px] text-[var(--text-muted)] tabular-nums">
                    {mask(formatSignedUsd(tr.commission_swap_usd ?? tr.commission_usd + tr.swap_usd))}
                  </span>
                ),
              },
              {
                id: "net_pnl_usd",
                header: "Net PnL ($)",
                align: "right",
                numeric: true,
                sortable: true,
                sortValue: (tr) => tr.net_pnl_usd,
                render: (tr) => (
                  <span
                    className="font-mono text-[11px] font-semibold tabular-nums"
                    style={{ color: tr.net_pnl_usd >= 0 ? "var(--bull)" : "var(--bear)" }}
                  >
                    {mask(formatSignedUsd(tr.net_pnl_usd))}
                  </span>
                ),
              },
              {
                id: "robot_name",
                header: "Робот / Теги",
                sortable: true,
                sortValue: (tr) => tr.robot_name || "Ручная",
                render: (tr) => (
                  <div className="font-sans text-[11px]">
                    <div className="text-[var(--text-primary)]">
                      {tr.magic_number > 0 ? `${tr.robot_name} (#${tr.magic_number})` : "Ручная"}
                    </div>
                    {tr.tags.length > 0 ? (
                      <div className="text-[9px] text-[var(--accent-blue)]">{tr.tags.slice(0, 2).join(" ")}</div>
                    ) : null}
                  </div>
                ),
              },
            ]}
          />
        </div>

        {/* Right Trade Detail Inspector (SplitViewInspector) */}
        {selected ? (
          <TradeExecutionInspector
            trade={selected}
            onClose={() => setSelected(null)}
            privacyMode={privacyMode}
            className="sticky top-0 max-h-[calc(100vh-120px)] w-full overflow-y-auto xl:col-span-4 lg:w-full"
          >
            {/* Rating 1-5 */}
            <div>
              <div className="mb-1 text-[10px] font-semibold uppercase text-[var(--text-muted)]">
                Оценка исполнения (1–5)
              </div>
              <div className="flex items-center gap-1">
                {[1, 2, 3, 4, 5].map((star) => (
                  <button
                    key={star}
                    type="button"
                    onClick={() => setRatingDraft(star)}
                    className="rounded-[3px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-1 hover:bg-[var(--bg-elevated)]"
                  >
                    <Star
                      className="size-3.5"
                      style={{
                        color: star <= ratingDraft ? "var(--accent-amber)" : "var(--text-muted)",
                        fill: star <= ratingDraft ? "var(--accent-amber)" : "none",
                      }}
                    />
                  </button>
                ))}
              </div>
            </div>

            {/* Tags */}
            <div>
              <div className="mb-1 text-[10px] font-semibold uppercase text-[var(--text-muted)]">
                Теги
              </div>
              <div className="flex flex-wrap gap-1">
                {QUICK_TAGS.map((tg) => {
                  const active = tagsDraft.includes(tg);
                  return (
                    <button
                      key={tg}
                      type="button"
                      onClick={() => toggleQuickTag(tg)}
                      className={`rounded-[3px] border px-2 py-0.5 text-[10px] font-medium transition-colors ${
                        active
                          ? "border-[var(--accent-blue)] bg-[var(--accent-blue)]/15 text-[var(--accent-blue)]"
                          : "border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[var(--text-muted)]"
                      }`}
                    >
                      {tg}
                    </button>
                  );
                })}
              </div>
              <div className="mt-1.5 flex gap-1">
                <Input
                  value={customTag}
                  onChange={(e) => setCustomTag(e.target.value)}
                  placeholder="#свой-тег"
                  className="h-7 rounded-[4px] border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[11px]"
                />
                <button
                  type="button"
                  onClick={() => {
                    const clean = customTag.trim();
                    if (clean && !tagsDraft.includes(clean)) {
                      setTagsDraft((p) => [...p, clean]);
                      setCustomTag("");
                    }
                  }}
                  className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2 text-[11px] hover:bg-[var(--bg-elevated)]"
                >
                  +
                </button>
              </div>
            </div>

            {/* Notes */}
            <div>
              <div className="mb-1 text-[10px] font-semibold uppercase text-[var(--text-muted)]">
                Заметки трейдера (Markdown)
              </div>
              <textarea
                rows={4}
                value={notesDraft}
                onChange={(e) => setNotesDraft(e.target.value)}
                placeholder="Разбор входа, контекст рынка, ошибки..."
                className="w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-2 text-[11px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-blue)]"
              />
            </div>

            <div className="pt-1">
              <AsyncButton
                size="sm"
                loading={savingNote}
                loadingText="Сохранение..."
                onClick={() => void handleSaveAnnotation()}
              >
                <Save className="mr-1.5 size-3.5" />
                Сохранить заметку
              </AsyncButton>
            </div>
          </TradeExecutionInspector>
        ) : null}
      </div>
        </>
      )}
    </TerminalPageShell>
  );
}
