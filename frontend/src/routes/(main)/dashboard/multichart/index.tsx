import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { createFileRoute } from "@tanstack/react-router";
import type { KLineData } from "klinecharts";
import {
  Check,
  Clock,
  Crosshair,
  FolderCog,
  History,
  Link2,
  Pencil,
  Plus,
  RefreshCcw,
  Trash2,
  ZoomIn,
} from "lucide-react";

import { ChartSkeleton, ConfirmDialog, DropSelect, TerminalModal } from "@/components/core";
import { BarReplayBar, type ReplaySpeed } from "@/components/multichart/BarReplayBar";
import {
  ChartCell,
  type ChartCellConfig,
  type ChartTimeframe,
  type CrosshairSyncEvent,
  type PaperTradeOverlay,
  type ZoomSyncEvent,
} from "@/components/multichart/ChartCell";
import { notify } from "@/components/ui/toast";
import { canonicalMarketSymbol } from "@/framework/open-market-ws";
import { soundEngine } from "@/framework/sound-engine";
import { useMarketListStream } from "@/framework/use-market-list-stream";
import { formatSignedUsd } from "@/lib/format-currency";

export const Route = createFileRoute("/(main)/dashboard/multichart/")({
  component: MultiChartCockpitPage,
});

type LayoutId = "1x1" | "1x2" | "2x2" | "3x2" | "4x2";

interface LayoutDef {
  id: LayoutId;
  label: string;
  count: number;
  gridClass: string;
}

const LAYOUTS: LayoutDef[] = [
  { id: "1x1", label: "1×1", count: 1, gridClass: "grid-cols-1 grid-rows-1" },
  { id: "1x2", label: "1×2", count: 2, gridClass: "grid-cols-2 grid-rows-1" },
  { id: "2x2", label: "2×2", count: 4, gridClass: "grid-cols-2 grid-rows-2" },
  { id: "3x2", label: "3×2", count: 6, gridClass: "grid-cols-3 grid-rows-2" },
  { id: "4x2", label: "4×2", count: 8, gridClass: "grid-cols-4 grid-rows-2" },
];

interface MultiChartPreset {
  id: string;
  label: string;
  builtin?: boolean;
  layout: LayoutId;
  syncSymbol: boolean;
  syncTimeframe: boolean;
  syncCrosshair: boolean;
  syncZoom?: boolean;
  cells: Array<{ symbol: string; timeframe: ChartTimeframe }>;
}

const BUILTIN_PRESETS: MultiChartPreset[] = [
  {
    id: "flagship_4",
    label: "Флагманы (XAU / OIL / USTEC / BTC)",
    builtin: true,
    layout: "2x2",
    syncSymbol: false,
    syncTimeframe: false,
    syncCrosshair: true,
    syncZoom: false,
    cells: [
      { symbol: "XAUUSD", timeframe: "M15" },
      { symbol: "USOIL", timeframe: "M15" },
      { symbol: "USTEC", timeframe: "M15" },
      { symbol: "BTCUSD", timeframe: "M15" },
    ],
  },
  {
    id: "gold_mtf",
    label: "Золото Multi-TF (M5/M15/H1/H4)",
    builtin: true,
    layout: "2x2",
    syncSymbol: true,
    syncTimeframe: false,
    syncCrosshair: true,
    syncZoom: false,
    cells: [
      { symbol: "XAUUSD", timeframe: "M5" },
      { symbol: "XAUUSD", timeframe: "M15" },
      { symbol: "XAUUSD", timeframe: "H1" },
      { symbol: "XAUUSD", timeframe: "H4" },
    ],
  },
  {
    id: "indices_dxy",
    label: "Индексы и DXY",
    builtin: true,
    layout: "2x2",
    syncSymbol: false,
    syncTimeframe: true,
    syncCrosshair: true,
    syncZoom: false,
    cells: [
      { symbol: "USTEC", timeframe: "M15" },
      { symbol: "US500", timeframe: "M15" },
      { symbol: "DXY", timeframe: "M15" },
      { symbol: "XAUUSD", timeframe: "M15" },
    ],
  },
  {
    id: "crypto_majors",
    label: "Крипто-мажоры",
    builtin: true,
    layout: "2x2",
    syncSymbol: false,
    syncTimeframe: true,
    syncCrosshair: true,
    syncZoom: false,
    cells: [
      { symbol: "BTCUSD", timeframe: "M15" },
      { symbol: "ETHUSD", timeframe: "M15" },
      { symbol: "SOLUSD", timeframe: "M15" },
      { symbol: "BNBUSD", timeframe: "M15" },
    ],
  },
];

const CUSTOM_PRESETS_KEY = "ht_multichart_presets_v2";
const DEFAULT_FILL_SYMBOLS = ["XAUUSD", "USOIL", "USTEC", "BTCUSD", "ETHUSD", "US500", "EURUSD", "DXY"];

function loadPresets(): MultiChartPreset[] {
  if (typeof window === "undefined") return BUILTIN_PRESETS;
  try {
    const raw = window.localStorage.getItem(CUSTOM_PRESETS_KEY);
    if (!raw) return BUILTIN_PRESETS;
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed) && parsed.length > 0) return parsed;
  } catch {
    // ignore
  }
  return BUILTIN_PRESETS;
}

function persistPresets(list: MultiChartPreset[]) {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(CUSTOM_PRESETS_KEY, JSON.stringify(list));
  } catch {
    // ignore
  }
}

function toDatetimeLocalUtc(tsMs: number): string {
  if (!Number.isFinite(tsMs) || tsMs <= 0) return "";
  return new Date(tsMs).toISOString().slice(0, 16);
}

function parseDatetimeLocalUtc(val: string): number | null {
  if (!val) return null;
  const ms = Date.parse(val.endsWith("Z") ? val : `${val}:00Z`);
  return Number.isFinite(ms) ? ms : null;
}

function buildCellsForCount(
  count: number,
  seed: Array<{ symbol: string; timeframe: ChartTimeframe }>,
): ChartCellConfig[] {
  return Array.from({ length: count }, (_, idx) => {
    const src = seed[idx];
    return {
      id: `cell-${idx + 1}`,
      symbol: src?.symbol || DEFAULT_FILL_SYMBOLS[idx % DEFAULT_FILL_SYMBOLS.length],
      timeframe: src?.timeframe || "M15",
      indicators: [],
      showMt5Zones: false,
    };
  });
}

function parseInitialConfig() {
  if (typeof window === "undefined") {
    return {
      layout: "2x2" as LayoutId,
      cells: buildCellsForCount(4, BUILTIN_PRESETS[0].cells),
      syncSymbol: false,
      syncTimeframe: false,
      syncCrosshair: true,
      syncZoom: false,
    };
  }
  const params = new URLSearchParams(window.location.search);
  const symsParam = params.get("symbols");
  const singleSym = params.get("symbol");
  const tfsParam = params.get("tfs");

  if (singleSym && tfsParam) {
    const tfs = tfsParam
      .split(",")
      .map((t) => t.trim().toUpperCase())
      .filter((t): t is ChartTimeframe => ["M1", "M5", "M15", "H1", "H4", "D1"].includes(t));
    const count = Math.min(8, Math.max(1, tfs.length || 4));
    const layout: LayoutId = count <= 1 ? "1x1" : count <= 2 ? "1x2" : count <= 4 ? "2x2" : count <= 6 ? "3x2" : "4x2";
    return {
      layout,
      cells: buildCellsForCount(
        count,
        tfs.map((tf) => ({ symbol: singleSym.toUpperCase(), timeframe: tf })),
      ),
      syncSymbol: params.get("syncSymbol") !== "0",
      syncTimeframe: false,
      syncCrosshair: params.get("syncCrosshair") !== "0",
      syncZoom: false,
    };
  }

  if (symsParam) {
    const syms = symsParam
      .split(",")
      .map((s) => s.trim().toUpperCase())
      .filter(Boolean);
    const count = Math.min(8, Math.max(1, syms.length));
    const layout: LayoutId = count <= 1 ? "1x1" : count <= 2 ? "1x2" : count <= 4 ? "2x2" : count <= 6 ? "3x2" : "4x2";
    return {
      layout,
      cells: buildCellsForCount(
        count,
        syms.map((s) => ({ symbol: s, timeframe: "M15" as ChartTimeframe })),
      ),
      syncSymbol: false,
      syncTimeframe: true,
      syncCrosshair: true,
      syncZoom: false,
    };
  }

  return {
    layout: "2x2" as LayoutId,
    cells: buildCellsForCount(4, BUILTIN_PRESETS[0].cells),
    syncSymbol: false,
    syncTimeframe: false,
    syncCrosshair: true,
    syncZoom: false,
  };
}

function MultiChartCockpitPage() {
  const initial = useMemo(() => parseInitialConfig(), []);

  const [layout, setLayout] = useState<LayoutId>(initial.layout);
  const [layoutSwitching, setLayoutSwitching] = useState(false);
  const [cells, setCells] = useState<ChartCellConfig[]>(initial.cells);
  const [activeCellId, setActiveCellId] = useState<string>(initial.cells[0]?.id || "cell-1");
  const [maximizedCellId, setMaximizedCellId] = useState<string | null>(null);

  // Sync toggles
  const [syncCrosshair, setSyncCrosshair] = useState(initial.syncCrosshair);
  const [syncSymbol, setSyncSymbol] = useState(initial.syncSymbol);
  const [syncTimeframe, setSyncTimeframe] = useState(initial.syncTimeframe);
  const [syncZoom, setSyncZoom] = useState(initial.syncZoom);

  // Sync broadcast events
  const [crosshairEvent, setCrosshairEvent] = useState<CrosshairSyncEvent | null>(null);
  const [zoomEvent, setZoomEvent] = useState<ZoomSyncEvent | null>(null);

  // Presets & Preset Manager Modal
  const [presets, setPresets] = useState<MultiChartPreset[]>(() => loadPresets());
  const [selectedPresetId, setSelectedPresetId] = useState<string>("gold_mtf");
  const [presetModalOpen, setPresetModalOpen] = useState(false);
  const [newPresetName, setNewPresetName] = useState("");
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [deleteTarget, setDeleteTarget] = useState<MultiChartPreset | null>(null);

  // Bar Replay state with explicit From -> To range
  const [replayActive, setReplayActive] = useState(false);
  const [replayPlaying, setReplayPlaying] = useState(false);
  const [replayPickingStart, setReplayPickingStart] = useState(false);
  const [replaySpeed, setReplaySpeed] = useState<ReplaySpeed>(1);
  const [replayStartIdx, setReplayStartIdx] = useState(0);
  const [replayEndIdx, setReplayEndIdx] = useState(0);
  const [replayBarIdx, setReplayBarIdx] = useState(0);
  const [fromUtcIso, setFromUtcIso] = useState("");
  const [toUtcIso, setToUtcIso] = useState("");
  const barsByCellRef = useRef<Record<string, KLineData[]>>({});

  // Paper Trading state inside Replay
  const [paperBalance, setPaperBalance] = useState(10_000);
  const [paperRealized, setPaperRealized] = useState(0);
  const [paperTrade, setPaperTrade] = useState<PaperTradeOverlay | null>(null);

  // Single /ws/market multiplexer for all unique symbols in the grid (auto-unsubscribes on unmount)
  const uniqueSymbols = useMemo(
    () => (replayActive ? [] : Array.from(new Set(cells.map((c) => c.symbol)))),
    [cells, replayActive],
  );
  const liveQuotes = useMarketListStream(uniqueSymbols, { throttleMs: 16 });

  const activeCell = useMemo(
    () => cells.find((c) => c.id === activeCellId) ?? cells[0],
    [cells, activeCellId],
  );

  const activeBars = barsByCellRef.current[activeCell?.id || ""] || [];
  const replayStartTs = replayActive && activeBars.length > 0 ? (activeBars[Math.min(replayStartIdx, activeBars.length - 1)]?.timestamp ?? null) : null;
  const replayCurrentBar = replayActive && activeBars.length > 0 ? activeBars[Math.min(replayBarIdx, activeBars.length - 1)] : null;
  const replayCursorTs = replayCurrentBar?.timestamp ?? null;
  const replayCurrentPrice = replayCurrentBar?.close ?? 0;

  const unrealizedPnlUsd = useMemo(() => {
    if (!paperTrade || replayCurrentPrice <= 0) return 0;
    const pctMove =
      paperTrade.side === "BUY"
        ? (replayCurrentPrice - paperTrade.entryPrice) / paperTrade.entryPrice
        : (paperTrade.entryPrice - replayCurrentPrice) / paperTrade.entryPrice;
    return pctMove * 10_000;
  }, [paperTrade, replayCurrentPrice]);

  // Automatic SL / TP hit check during Bar Replay stepping
  useEffect(() => {
    if (!replayActive || !paperTrade || !replayCurrentBar) return;
    const { high, low } = replayCurrentBar;
    let closedAt: number | null = null;
    let reason = "";
    if (paperTrade.side === "BUY") {
      if (low <= paperTrade.slPrice) {
        closedAt = paperTrade.slPrice;
        reason = "Stop-Loss";
      } else if (high >= paperTrade.tpPrice) {
        closedAt = paperTrade.tpPrice;
        reason = "Take-Profit";
      }
    } else {
      if (high >= paperTrade.slPrice) {
        closedAt = paperTrade.slPrice;
        reason = "Stop-Loss";
      } else if (low <= paperTrade.tpPrice) {
        closedAt = paperTrade.tpPrice;
        reason = "Take-Profit";
      }
    }
    if (closedAt !== null) {
      const pctMove =
        paperTrade.side === "BUY"
          ? (closedAt - paperTrade.entryPrice) / paperTrade.entryPrice
          : (paperTrade.entryPrice - closedAt) / paperTrade.entryPrice;
      const pnl = pctMove * 10_000;
      setPaperBalance((b) => b + pnl);
      setPaperRealized((r) => r + pnl);
      setPaperTrade(null);
      soundEngine.play(pnl >= 0 ? "tradeProfit" : "tradeLoss");
      notify.info(`Bar Replay ${reason}`, formatSignedUsd(pnl));
    }
  }, [replayActive, paperTrade, replayCurrentBar]);

  // Replay timer loop respecting rangeEndIdx
  useEffect(() => {
    if (!replayActive || !replayPlaying) return;
    const delayMs = Math.max(80, Math.round(900 / replaySpeed));
    const timer = window.setInterval(() => {
      setReplayBarIdx((idx) => {
        const total = barsByCellRef.current[activeCell?.id || ""]?.length ?? 0;
        const limitIdx = Math.min(Math.max(0, total - 1), replayEndIdx || Math.max(0, total - 1));
        if (total === 0 || idx >= limitIdx) {
          setReplayPlaying(false);
          return limitIdx;
        }
        return idx + 1;
      });
    }, delayMs);
    return () => window.clearInterval(timer);
  }, [replayActive, replayPlaying, replaySpeed, replayEndIdx, activeCell?.id]);

  const triggerLayoutTransition = (fn: () => void) => {
    setLayoutSwitching(true);
    fn();
    window.setTimeout(() => setLayoutSwitching(false), 120);
  };

  const handleLayoutChange = (nextLayout: LayoutId) => {
    const def = LAYOUTS.find((l) => l.id === nextLayout);
    if (!def) return;
    triggerLayoutTransition(() => {
      setLayout(nextLayout);
      setMaximizedCellId(null);
      setCells((prev) =>
        buildCellsForCount(
          def.count,
          prev.map((c) => ({ symbol: c.symbol, timeframe: c.timeframe })),
        ),
      );
    });
  };

  const handleChangeSymbol = (cellId: string, symbol: string) => {
    setCells((prev) => prev.map((c) => (syncSymbol || c.id === cellId ? { ...c, symbol } : c)));
  };

  const handleChangeTimeframe = (cellId: string, timeframe: ChartTimeframe) => {
    setCells((prev) => prev.map((c) => (syncTimeframe || c.id === cellId ? { ...c, timeframe } : c)));
  };

  const handleToggleIndicator = (cellId: string, ind: string) => {
    setCells((prev) =>
      prev.map((c) => {
        if (c.id !== cellId) return c;
        const exists = c.indicators.includes(ind);
        return {
          ...c,
          indicators: exists ? c.indicators.filter((x) => x !== ind) : [...c.indicators, ind],
        };
      }),
    );
  };

  const handleToggleMt5Zones = (cellId: string) => {
    setCells((prev) => prev.map((c) => (c.id === cellId ? { ...c, showMt5Zones: !c.showMt5Zones } : c)));
  };

  const handleCloseCell = (cellId: string) => {
    if (cells.length <= 1) return;
    const remaining = cells.filter((c) => c.id !== cellId);
    setCells(remaining);
    if (maximizedCellId === cellId) setMaximizedCellId(null);
    if (activeCellId === cellId && remaining[0]) setActiveCellId(remaining[0].id);
    const nextLayout: LayoutId =
      remaining.length <= 1 ? "1x1" : remaining.length <= 2 ? "1x2" : remaining.length <= 4 ? "2x2" : "3x2";
    setLayout(nextLayout);
  };

  const handleApplyPreset = (presetId: string) => {
    const found = presets.find((p) => p.id === presetId);
    if (!found) return;
    triggerLayoutTransition(() => {
      setSelectedPresetId(found.id);
      setLayout(found.layout);
      setMaximizedCellId(null);
      setSyncSymbol(found.syncSymbol);
      setSyncTimeframe(found.syncTimeframe);
      setSyncCrosshair(found.syncCrosshair);
      if (typeof found.syncZoom === "boolean") setSyncZoom(found.syncZoom);
      const def = LAYOUTS.find((l) => l.id === found.layout);
      setCells(buildCellsForCount(def?.count ?? 4, found.cells));
    });
  };

  const handleSaveNewPreset = () => {
    const trimmed = newPresetName.trim() || `Раскладка ${layout} (${cells.map((c) => c.symbol).slice(0, 2).join("/")})`;
    const nextPreset: MultiChartPreset = {
      id: `custom-${Date.now()}`,
      label: trimmed,
      layout,
      syncSymbol,
      syncTimeframe,
      syncCrosshair,
      syncZoom,
      cells: cells.map((c) => ({ symbol: c.symbol, timeframe: c.timeframe })),
    };
    const next = [...presets, nextPreset];
    setPresets(next);
    persistPresets(next);
    setSelectedPresetId(nextPreset.id);
    setNewPresetName("");
    soundEngine.play("entityCreated");
    notify.success("Раскладка сохранена", trimmed);
  };

  const handleUpdatePresetCurrentView = (id: string) => {
    const next = presets.map((p) =>
      p.id === id
        ? {
            ...p,
            layout,
            syncSymbol,
            syncTimeframe,
            syncCrosshair,
            syncZoom,
            cells: cells.map((c) => ({ symbol: c.symbol, timeframe: c.timeframe })),
          }
        : p,
    );
    setPresets(next);
    persistPresets(next);
    soundEngine.play("settingsSaved");
    const target = next.find((p) => p.id === id);
    notify.success("Раскладка обновлена текущим видом", target?.label || id);
  };

  const handleConfirmRename = (id: string) => {
    const trimmed = renameDraft.trim();
    if (!trimmed) {
      setRenamingId(null);
      return;
    }
    const next = presets.map((p) => (p.id === id ? { ...p, label: trimmed } : p));
    setPresets(next);
    persistPresets(next);
    setRenamingId(null);
    soundEngine.play("settingsSaved");
    notify.success("Раскладка переименована", trimmed);
  };

  const handleDeletePreset = () => {
    if (!deleteTarget) return;
    const next = presets.filter((p) => p.id !== deleteTarget.id);
    const safeNext = next.length > 0 ? next : BUILTIN_PRESETS;
    setPresets(safeNext);
    persistPresets(safeNext);
    if (selectedPresetId === deleteTarget.id) {
      setSelectedPresetId(safeNext[0].id);
    }
    soundEngine.play("entityDeleted");
    notify.success("Раскладка удалена", deleteTarget.label);
    setDeleteTarget(null);
  };

  const handleToggleReplay = () => {
    if (replayActive) {
      setReplayActive(false);
      setReplayPlaying(false);
      setReplayPickingStart(false);
      setPaperTrade(null);
      notify.info("Bar Replay завершён", `Итоговый PnL: ${formatSignedUsd(paperRealized)}`);
      return;
    }
    const bars = barsByCellRef.current[activeCell?.id || ""] || [];
    const startIdx = Math.max(20, Math.floor(bars.length * 0.6));
    const endIdx = Math.max(startIdx, bars.length - 1);
    const clampedStart = Math.min(startIdx, Math.max(0, bars.length - 1));
    setReplayStartIdx(clampedStart);
    setReplayEndIdx(endIdx);
    setReplayBarIdx(clampedStart);
    setFromUtcIso(bars[clampedStart] ? toDatetimeLocalUtc(bars[clampedStart].timestamp) : "");
    setToUtcIso(bars[endIdx] ? toDatetimeLocalUtc(bars[endIdx].timestamp) : "");
    setReplayActive(true);
    setReplayPlaying(false);
    setReplayPickingStart(false);
    setPaperBalance(10_000);
    setPaperRealized(0);
    setPaperTrade(null);
    soundEngine.play("levelClick");
  };

  const handleReplayBarsReady = useCallback((cellId: string, bars: KLineData[]) => {
    barsByCellRef.current[cellId] = bars;
  }, []);

  const handleChangeFromUtc = (iso: string) => {
    setFromUtcIso(iso);
    const ms = parseDatetimeLocalUtc(iso);
    const bars = barsByCellRef.current[activeCell?.id || ""] || [];
    if (ms === null || bars.length === 0) return;
    const idx = bars.findIndex((b) => b.timestamp >= ms);
    const safeIdx = idx >= 5 ? idx : Math.min(bars.length - 1, 5);
    setReplayStartIdx(safeIdx);
    setReplayBarIdx(safeIdx);
    if (replayEndIdx < safeIdx) setReplayEndIdx(bars.length - 1);
    setReplayPlaying(false);
  };

  const handleChangeToUtc = (iso: string) => {
    setToUtcIso(iso);
    const ms = parseDatetimeLocalUtc(iso);
    const bars = barsByCellRef.current[activeCell?.id || ""] || [];
    if (ms === null || bars.length === 0) return;
    let idx = bars.length - 1;
    for (let i = bars.length - 1; i >= 0; i--) {
      if (bars[i].timestamp <= ms) {
        idx = i;
        break;
      }
    }
    const safeEnd = Math.max(replayStartIdx, idx);
    setReplayEndIdx(safeEnd);
    if (replayBarIdx > safeEnd) setReplayBarIdx(safeEnd);
  };

  const handleSeekProgress = (pct: number) => {
    const span = Math.max(0, replayEndIdx - replayStartIdx);
    const target = Math.round(replayStartIdx + (pct / 100) * span);
    setReplayBarIdx(Math.max(replayStartIdx, Math.min(replayEndIdx, target)));
  };

  const handleReplayPickStart = useCallback(
    (ts: number) => {
      const bars = barsByCellRef.current[activeCell?.id || ""] || [];
      const foundIdx = bars.findIndex((b) => b.timestamp >= ts);
      if (foundIdx >= 5) {
        setReplayStartIdx(foundIdx);
        setReplayBarIdx(foundIdx);
        if (replayEndIdx < foundIdx) setReplayEndIdx(bars.length - 1);
        setFromUtcIso(toDatetimeLocalUtc(bars[foundIdx].timestamp));
        setReplayPickingStart(false);
        setReplayPlaying(false);
        notify.info("Стартовая линия установлена", `Свеча #${foundIdx + 1} из ${bars.length}`);
      }
    },
    [activeCell?.id, replayEndIdx],
  );

  const handleStepForward = useCallback(() => {
    setReplayBarIdx((idx) => {
      const total = barsByCellRef.current[activeCell?.id || ""]?.length ?? 0;
      const limit = Math.min(Math.max(0, total - 1), replayEndIdx || Math.max(0, total - 1));
      return Math.min(limit, idx + 1);
    });
  }, [activeCell?.id, replayEndIdx]);

  const openPaperPosition = (side: "BUY" | "SELL") => {
    if (replayCurrentPrice <= 0 || paperTrade) return;
    const slDist = replayCurrentPrice * 0.005;
    const tpDist = replayCurrentPrice * 0.01;
    setPaperTrade({
      side,
      entryPrice: replayCurrentPrice,
      slPrice: side === "BUY" ? replayCurrentPrice - slDist : replayCurrentPrice + slDist,
      tpPrice: side === "BUY" ? replayCurrentPrice + tpDist : replayCurrentPrice - tpDist,
    });
    soundEngine.play("orderOpened");
  };

  const closePaperPosition = () => {
    if (!paperTrade) return;
    const pnl = unrealizedPnlUsd;
    setPaperBalance((b) => b + pnl);
    setPaperRealized((r) => r + pnl);
    setPaperTrade(null);
    soundEngine.play(pnl >= 0 ? "tradeProfit" : "tradeLoss");
  };

  const currentLayoutDef = LAYOUTS.find((l) => l.id === layout) ?? LAYOUTS[2];
  const visibleCells = maximizedCellId ? cells.filter((c) => c.id === maximizedCellId) : cells;

  return (
    <div
      data-content-padding="false"
      data-layout-kind="multipane"
      className="flex h-full min-h-0 w-full flex-1 flex-col overflow-hidden bg-[var(--bg-workspace)] text-[var(--text-primary)]"
    >
      {/* 40px Top Control Bar (v1.3: 32px Compact controls) */}
      <div className="flex h-[var(--page-toolbar-height)] shrink-0 items-center justify-between gap-2 border-b border-[var(--border-default)] bg-[var(--bg-toolbar)] px-2.5">
        <div className="flex items-center gap-2">
          {/* Layout Picker (1x1..4x2) */}
          <div className="flex h-[var(--control-sm)] items-center gap-0.5 rounded-[var(--radius-control)] border border-[var(--border-default)] bg-[var(--bg-control)] p-0.5">
            {LAYOUTS.map((l) => (
              <button
                key={l.id}
                type="button"
                onClick={() => handleLayoutChange(l.id)}
                className={`h-full rounded-[3px] px-2 text-[12px] font-medium transition-colors duration-[var(--motion-micro)] ${
                  layout === l.id
                    ? "bg-[var(--color-primary)] text-[var(--text-on-primary)]"
                    : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                }`}
              >
                {l.label}
              </button>
            ))}
          </div>

          {/* Sync Controls */}
          <div className="hidden items-center gap-1 md:flex">
            {(
              [
                { key: "cross", label: "Crosshair", active: syncCrosshair, toggle: () => setSyncCrosshair((v) => !v), icon: Crosshair },
                { key: "sym", label: "Symbol", active: syncSymbol, toggle: () => setSyncSymbol((v) => !v), icon: Link2 },
                { key: "tf", label: "Timeframe", active: syncTimeframe, toggle: () => setSyncTimeframe((v) => !v), icon: Clock },
                { key: "zoom", label: "Синхр. времени", active: syncZoom, toggle: () => setSyncZoom((v) => !v), icon: ZoomIn },
              ] as const
            ).map((item) => {
              const Icon = item.icon;
              return (
                <button
                  key={item.key}
                  type="button"
                  onClick={item.toggle}
                  className={`flex h-[var(--control-sm)] items-center gap-1.5 rounded-[var(--radius-control)] border px-2.5 text-[12px] font-medium transition-colors duration-[var(--motion-micro)] ${
                    item.active
                      ? "border-[var(--color-primary)] bg-[var(--bg-selected)] text-[var(--text-primary)]"
                      : "border-[var(--border-default)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  <Icon className="size-3.5" />
                  <span>{item.label}</span>
                </button>
              );
            })}
          </div>
        </div>

        {/* Presets Manager & Bar Replay */}
        <div className="flex items-center gap-1.5">
          {maximizedCellId ? (
            <button
              type="button"
              onClick={() => setMaximizedCellId(null)}
              className="flex h-[var(--control-sm)] items-center gap-1.5 rounded-[var(--radius-control)] border border-[var(--color-primary)] bg-[var(--color-primary)] px-2.5 text-[12px] font-medium text-[var(--text-on-primary)]"
              title="Восстановить раскладку (Esc)"
            >
              <span>Выйти из Focus</span>
            </button>
          ) : null}

          <div className="w-52">
            <DropSelect
              value={selectedPresetId}
              onValueChange={handleApplyPreset}
              options={presets.map((p) => ({ value: p.id, label: p.label }))}
              placeholder="Раскладки..."
              className="h-[var(--control-sm)] text-[12px]"
            />
          </div>

          <button
            type="button"
            onClick={() => setPresetModalOpen(true)}
            title="Управление пресетами раскладок"
            className="flex h-[var(--control-sm)] items-center gap-1.5 rounded-[var(--radius-control)] border border-[var(--border-default)] bg-[var(--bg-surface)] px-2.5 text-[12px] font-medium text-[var(--text-secondary)] hover:border-[var(--border-active)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            <FolderCog className="size-3.5" />
            <span className="hidden sm:inline">Раскладки</span>
          </button>

          <button
            type="button"
            onClick={handleToggleReplay}
            className={`flex h-[var(--control-sm)] items-center gap-1.5 rounded-[var(--radius-control)] border px-2.5 text-[12px] font-medium transition-colors duration-[var(--motion-micro)] ${
              replayActive
                ? "border-[var(--color-warning)] bg-[var(--bg-selected)] text-[var(--color-warning)]"
                : "border-[var(--border-default)] bg-[var(--bg-surface)] text-[var(--text-primary)] hover:border-[var(--color-warning)]"
            }`}
          >
            <History className="size-3.5" />
            <span>Bar Replay</span>
          </button>
        </div>
      </div>

      {/* Zero-Scroll Chart Grid (Full Viewport Stretch) */}
      <div
        className={`grid min-h-0 flex-1 gap-1 p-1 ${
          maximizedCellId ? "grid-cols-1 grid-rows-1" : currentLayoutDef.gridClass
        }`}
      >
        {layoutSwitching
          ? Array.from({ length: maximizedCellId ? 1 : currentLayoutDef.count }).map((_, i) => (
              <ChartSkeleton key={i} height="100%" />
            ))
          : visibleCells.map((cell) => {
              const canon = canonicalMarketSymbol(cell.symbol);
              const q = liveQuotes[canon];
              return (
                <ChartCell
                  key={cell.id}
                  cell={cell}
                  isActive={activeCell?.id === cell.id}
                  isMaximized={maximizedCellId === cell.id}
                  canClose={cells.length > 1 && !maximizedCellId}
                  liveQuote={q ? { price: q.price, changePct: q.changePct, source: q.source } : undefined}
                  syncCrosshair={syncCrosshair}
                  syncZoom={syncZoom}
                  crosshairEvent={crosshairEvent}
                  zoomEvent={zoomEvent}
                  onBroadcastCrosshair={setCrosshairEvent}
                  onBroadcastZoom={setZoomEvent}
                  replayActive={replayActive}
                  replayPickingStart={replayPickingStart}
                  replayStartTs={replayStartTs}
                  replayCursorTs={replayCursorTs}
                  paperTrade={paperTrade}
                  onReplayBarsReady={handleReplayBarsReady}
                  onReplayPickStart={handleReplayPickStart}
                  onSelect={() => setActiveCellId(cell.id)}
                  onChangeSymbol={(sym) => handleChangeSymbol(cell.id, sym)}
                  onChangeTimeframe={(tf) => handleChangeTimeframe(cell.id, tf)}
                  onToggleIndicator={(ind) => handleToggleIndicator(cell.id, ind)}
                  onToggleMt5Zones={() => handleToggleMt5Zones(cell.id)}
                  onToggleMaximize={() =>
                    setMaximizedCellId((cur) => (cur === cell.id ? null : cell.id))
                  }
                  onClose={() => handleCloseCell(cell.id)}
                />
              );
            })}
      </div>

      {/* Floating 100% Opaque Bar Replay Control Bar */}
      {replayActive && activeCell && (
        <BarReplayBar
          symbol={`${activeCell.symbol} · ${activeCell.timeframe}`}
          playing={replayPlaying}
          pickingStart={replayPickingStart}
          speed={replaySpeed}
          barIndex={replayBarIdx + 1}
          rangeStartIdx={replayStartIdx}
          rangeEndIdx={replayEndIdx}
          totalBars={activeBars.length}
          currentPrice={replayCurrentPrice}
          currentTs={replayCursorTs}
          fromUtcIso={fromUtcIso}
          toUtcIso={toUtcIso}
          balanceUsd={paperBalance}
          realizedPnlUsd={paperRealized}
          openTrade={paperTrade}
          unrealizedPnlUsd={unrealizedPnlUsd}
          onChangeFromUtc={handleChangeFromUtc}
          onChangeToUtc={handleChangeToUtc}
          onSeekProgress={handleSeekProgress}
          onTogglePickStart={() => setReplayPickingStart((v) => !v)}
          onTogglePlay={() => setReplayPlaying((v) => !v)}
          onStepForward={handleStepForward}
          onChangeSpeed={setReplaySpeed}
          onPaperBuy={() => openPaperPosition("BUY")}
          onPaperSell={() => openPaperPosition("SELL")}
          onPaperClose={closePaperPosition}
          onExit={handleToggleReplay}
        />
      )}

      {/* Layout Presets Manager Modal (<TerminalModal />) */}
      <TerminalModal
        open={presetModalOpen}
        onClose={() => {
          setPresetModalOpen(false);
          setRenamingId(null);
        }}
        title="Менеджер пресетов раскладок"
        subtitle="Сохранение, переименование, обновление текущим видом и удаление раскладок Мультиграфика"
        size="lg"
      >
        <div className="space-y-3">
          {/* Save new preset row */}
          <div className="flex items-center gap-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] p-2">
            <input
              type="text"
              value={newPresetName}
              onChange={(e) => setNewPresetName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") handleSaveNewPreset();
              }}
              placeholder={`Название новой раскладки (${layout})...`}
              className="h-[var(--control-sm)] flex-1 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-secondary)] focus:border-[var(--color-primary)] focus:outline-none"
            />
            <button
              type="button"
              onClick={handleSaveNewPreset}
              className="inline-flex h-[var(--control-sm)] items-center gap-1 rounded-[4px] bg-[var(--color-primary)] px-2.5 text-xs font-semibold text-white hover:opacity-90"
            >
              <Plus className="size-3.5" />
              Сохранить текущий вид
            </button>
          </div>

          {/* List of presets */}
          <div className="divide-y divide-[var(--border-subtle)] rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
            {presets.map((p) => {
              const isSelected = p.id === selectedPresetId;
              const isRenaming = renamingId === p.id;
              return (
                <div
                  key={p.id}
                  className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs"
                >
                  <div className="flex min-w-0 flex-1 items-center gap-2">
                    <span className="rounded-[2px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-1.5 py-0.5 font-mono text-[10px] font-semibold text-[var(--text-secondary)]">
                      {p.layout}
                    </span>
                    {isRenaming ? (
                      <div className="flex flex-1 items-center gap-1">
                        <input
                          type="text"
                          value={renameDraft}
                          onChange={(e) => setRenameDraft(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") handleConfirmRename(p.id);
                            if (e.key === "Escape") setRenamingId(null);
                          }}
                          autoFocus
                          className="h-6 flex-1 rounded-[4px] border border-[var(--color-primary)] bg-[var(--bg-surface)] px-2 text-xs text-[var(--text-primary)] focus:outline-none"
                        />
                        <button
                          type="button"
                          onClick={() => handleConfirmRename(p.id)}
                          className="inline-flex h-6 items-center gap-1 rounded-[4px] bg-[var(--color-profit)] px-2 text-[10.5px] font-semibold text-white"
                        >
                          <Check className="size-3" />
                          OK
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        onClick={() => {
                          handleApplyPreset(p.id);
                          setPresetModalOpen(false);
                        }}
                        className="truncate text-left font-medium text-[var(--text-primary)] hover:text-[var(--color-primary)]"
                      >
                        {p.label}
                        {isSelected && (
                          <span className="ml-1.5 rounded-[2px] bg-[var(--color-primary)]/15 px-1 py-0.5 font-mono text-[9px] font-bold text-[var(--color-primary)]">
                            АКТИВЕН
                          </span>
                        )}
                      </button>
                    )}
                  </div>

                  <div className="flex shrink-0 items-center gap-1">
                    <button
                      type="button"
                      onClick={() => {
                        setRenamingId(p.id);
                        setRenameDraft(p.label);
                      }}
                      title="Переименовать"
                      className="inline-flex h-6 items-center gap-1 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2 text-[10.5px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                    >
                      <Pencil className="size-3" />
                      <span>Переименовать</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => handleUpdatePresetCurrentView(p.id)}
                      title="Обновить текущим видом"
                      className="inline-flex h-6 items-center gap-1 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2 text-[10.5px] text-[var(--text-secondary)] hover:text-[var(--color-primary)]"
                    >
                      <RefreshCcw className="size-3" />
                      <span>Обновить</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setDeleteTarget(p)}
                      title="Удалить пресет"
                      className="inline-flex h-6 items-center gap-1 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2 text-[10.5px] text-[var(--text-secondary)] hover:border-[var(--color-loss)] hover:text-[var(--color-loss)]"
                    >
                      <Trash2 className="size-3" />
                      <span>Удалить</span>
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      </TerminalModal>

      {/* Confirm Delete Preset Dialog */}
      <ConfirmDialog
        open={Boolean(deleteTarget)}
        onClose={() => setDeleteTarget(null)}
        title="Удалить пресет раскладки?"
        description={
          deleteTarget
            ? `Пресет «${deleteTarget.label}» (${deleteTarget.layout}) будет удалён из сохранённых раскладок.`
            : ""
        }
        confirmLabel="Удалить"
        destructive
        onConfirm={handleDeletePreset}
      />
    </div>
  );
}
