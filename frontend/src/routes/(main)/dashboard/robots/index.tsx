import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { createFileRoute } from "@tanstack/react-router";
import * as echarts from "@/lib/echarts";
import {
  AlertOctagon,
  Archive,
  ArchiveRestore,
  Bot,
  Check,
  Copy,
  Download,
  KeyRound,
  Layers,
  Pencil,
  Plus,
  Radio,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";

import {
  AssetIcon,
  ChartSkeleton,
  ConfirmDialog,
  type ContextMenuItem,
  DataTable,
  DropSelect,
  EnvModeSwitcher,
  KpiGridSkeleton,
  PageHeader,
  TableSkeleton,
  TerminalModal,
  TwoFactorChallenge,
  type TwoFactorResult,
  useContextMenu,
} from "@/components/core";
import { PageTabs } from "@/design-system";
import { CompetingRisksPanel } from "@/components/analytics/CompetingRisksPanel";
import { KillSwitchModal } from "@/components/robots/KillSwitchModal";
import { MultiBacktestCombinerModal, RobotDriftTab } from "@/components/robots/RobotBacktestAndCombiner";
import { RobotRejectionsTab } from "@/components/robots/RobotRejectionsTab";
import { notify } from "@/components/ui/toast";
import { apiRequest, apiRequestRaw } from "@/framework/api-client";
import { useTerminalStore } from "@/framework/terminal-store";
import { useAiPageContext } from "@/framework/use-ai-page-context";
import { useLiveEvents } from "@/framework/use-live-socket";
import { getEChartsBaseTheme } from "@/lib/chart-theme";
import { exportFile } from "@/lib/export-file";
import { localizeRobotStatus } from "@/lib/status-labels";
import { usePreferencesStore } from "@/stores/preferences/preferences-provider";

interface BrokerItem {
  id: string;
  name: string;
}

interface AccountItem {
  monitoring_only?: boolean;
  id: string;
  mt5_login: string;
  name: string;
  broker_id: string;
  broker_name: string;
  display_label: string;
  terminal_connected: boolean;
  last_ping_ms: number;
  last_heartbeat_at?: string | null;
  last_seen_at?: string | null;
}

interface RobotRow {
  id: string;
  account_id: string;
  account_name: string;
  account_login: string;
  account_display: string;
  broker_id: string;
  broker_name: string;
  broker_color: string;
  account_ping_ms: number;
  account_connected: boolean;
  account_heartbeat_age_sec?: number | null;
  magic_number: number;
  name: string;
  robot_type: "BRIDGE" | "EA";
  is_bridge: boolean;
  symbol: string;
  timeframe: string;
  program_name: string;
  version: string;
  strategy_notes: string;
  live_status: string;
  health_state?: "online" | "paused" | "stale" | "offline";
  live_state_json: Record<string, unknown>;
  last_execution_ms: number;
  last_heartbeat_at?: string | null;
  heartbeat_age_sec?: number | null;
  is_online: boolean;
  is_active: boolean;
  is_archived?: boolean;
  stats: {
    open_positions_count: number;
    open_volume_lots: number;
    floating_pnl_usd: number;
    today_pnl_usd: number;
    total_pnl_usd: number;
    total_trades: number;
    win_rate_pct: number;
    profit_factor: number;
  };
}

interface RobotDetail extends RobotRow {
  account_broker_balance?: string | null;
  account_currency?: string;
  equity_curve: Array<{ time_sec: number; date: string; cum_pnl_usd: number; trade_pnl_usd?: number }>;
  open_positions: Array<{
    position_ticket: number;
    symbol: string;
    side: string;
    volume: number;
    open_price: number;
    current_price: number;
    profit_usd: number;
  }>;
  recent_deals: Array<{
    id: string;
    mt5_deal_ticket: number;
    symbol: string;
    side: string;
    entry: string;
    volume: number;
    price: number;
    net_profit_usd: number;
    time_msc: number;
  }>;
}

interface DiscoveredItem {
  id: string;
  account_id: string;
  account_login: string;
  account_display: string;
  magic_number: number;
  ea_name: string;
  symbol: string;
  timeframe: string;
  discovery_source: string;
  last_seen_at: string;
}

export const Route = createFileRoute("/(main)/dashboard/robots/")({
  component: RobotsAndBridgesPage,
});

function fmtSignedUsd(v: number): string {
  const n = Number(v || 0);
  const sign = n > 0 ? "+" : n < 0 ? "-" : "";
  return `${sign}$${Math.abs(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function readParam(key: string): string {
  if (typeof window === "undefined") return "";
  return new URLSearchParams(window.location.search).get(key) ?? "";
}

function setParam(key: string, val: string): void {
  if (typeof window === "undefined") return;
  const u = new URL(window.location.href);
  if (val) u.searchParams.set(key, val);
  else u.searchParams.delete(key);
  window.history.replaceState(null, "", u.toString());
}

function RobotsAndBridgesPage() {
  const theme = usePreferencesStore((s) => s.resolvedThemeMode);
  const ctxMenu = useContextMenu();

  const [brokerFilter, setBrokerFilter] = useState(() => readParam("broker"));
  const [accountFilter, setAccountFilter] = useState(() => readParam("account"));
  const [search, setSearch] = useState(() => readParam("q"));
  const [typeFilter, setTypeFilter] = useState<"all" | "bridge" | "ea">(() => {
    const t = readParam("type");
    return t === "bridge" || t === "ea" ? t : "all";
  });
  const [nowSec, setNowSec] = useState(() => Math.floor(Date.now() / 1000));

  useEffect(() => {
    const id = window.setInterval(() => {
      if (document.visibilityState === "hidden") return;
      setNowSec(Math.floor(Date.now() / 1000));
    }, 5000);
    const onVisibility = () => {
      if (document.visibilityState === "visible") setNowSec(Math.floor(Date.now() / 1000));
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.clearInterval(id);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, []);

  const [brokers, setBrokers] = useState<BrokerItem[]>([]);
  const [accounts, setAccounts] = useState<AccountItem[]>([]);
  const [robots, setRobots] = useState<RobotRow[]>([]);
  const [discovered, setDiscovered] = useState<DiscoveredItem[]>([]);
  const [loading, setLoading] = useState(true);

  // Selected robot inline inspector (Overview + Equity Curve | Backtest & Drift)
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<RobotDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailTab, setDetailTab] = useState<"equity" | "drift">("equity");
  const [pageTab, setPageTab] = useState<"robots" | "rejections" | "competing_risks">(() => {
    if (typeof window === "undefined") return "robots";
    const t = new URLSearchParams(window.location.search).get("tab");
    if (t === "rejections") return "rejections";
    if (t === "competing_risks") return "competing_risks";
    return "robots";
  });
  const equityChartRef = useRef<HTMLDivElement | null>(null);

  // Create / Edit Robot or Bridge Modal
  const [formOpen, setFormOpen] = useState(false);
  const [editingRobot, setEditingRobot] = useState<RobotRow | null>(null);
  const [form, setForm] = useState({
    account_id: "",
    robot_type: "EA" as "BRIDGE" | "EA",
    magic_number: "",
    name: "",
    symbol: "",
    timeframe: "M5",
    version: "1.0",
    strategy_notes: "",
  });
  const [saving, setSaving] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<RobotRow | null>(null);

  // Kill Switch & Combiner Modals
  const [killSwitchOpen, setKillSwitchOpen] = useState(false);
  const [combinerOpen, setCombinerOpen] = useState(false);

  // Bridge Key 2FA actions
  const [twoFaAction, setTwoFaAction] = useState<{
    kind: "reveal" | "download_set" | "rotate";
    accountId: string;
    accountLogin: string;
  } | null>(null);
  const [twoFaBusy, setTwoFaBusy] = useState(false);
  const [twoFaError, setTwoFaError] = useState<string | null>(null);
  const [revealedKey, setRevealedKey] = useState<{
    accountId: string;
    mt5Login: string;
    apiKey: string;
    secondsLeft: number;
  } | null>(null);
  const [copiedKey, setCopiedKey] = useState(false);

  const ledgerPrivacy = useTerminalStore(s => s.privacyMode);
  const envMode = useTerminalStore((s) => s.envMode);

  const loadMeta = useCallback(async () => {
    try {
      const [bRes, aRes, dRes] = await Promise.all([
        apiRequest<BrokerItem[]>("/brokers"),
        apiRequest<AccountItem[]>(`/accounts?env=${encodeURIComponent(envMode)}`),
        apiRequest<DiscoveredItem[]>("/robots/discovered"),
      ]);
      setBrokers(Array.isArray(bRes) ? bRes : []);
      setAccounts(Array.isArray(aRes) ? aRes.filter((account) => !account.monitoring_only) : []);
      setDiscovered(Array.isArray(dRes) ? dRes : []);
    } catch {
      // ignore
    }
  }, [envMode]);

  const [showArchived, setShowArchived] = useState(false);

  const loadRobots = useCallback(async () => {
    setLoading(true);
    try {
      const qs = new URLSearchParams({ include_bridges: "true", include_archived: "true", env: envMode });
      if (brokerFilter) qs.set("broker", brokerFilter);
      if (accountFilter) qs.set("account_id", accountFilter);
      if (search.trim()) qs.set("q", search.trim());
      const res = await apiRequest<RobotRow[]>(`/robots?${qs.toString()}`);
      setRobots(Array.isArray(res) ? res : []);
    } catch {
      setRobots([]);
    } finally {
      setLoading(false);
    }
  }, [brokerFilter, accountFilter, envMode, search]);

  const handleArchiveRobot = useCallback(
    async (robot: RobotRow, isArchived: boolean) => {
      try {
        await apiRequest(`/robots/${robot.id}/archive`, {
          method: "PATCH",
          body: JSON.stringify({ is_archived: isArchived }),
        });
        await loadRobots();
      } catch {
        // ignore
      }
    },
    [loadRobots],
  );

  const loadDetail = useCallback(async (id: string) => {
    setDetailLoading(true);
    try {
      const res = await apiRequest<RobotDetail>(`/robots/${id}`);
      setDetail(res);
    } catch {
      setDetail(null);
    } finally {
      setDetailLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadMeta();
  }, [loadMeta]);

  useEffect(() => {
    void loadRobots();
  }, [loadRobots]);

  useEffect(() => {
    if (selectedId) void loadDetail(selectedId);
    else setDetail(null);
  }, [selectedId, loadDetail]);

  // Listen for global KILL SWITCH event from Command Bar
  useEffect(() => {
    const onOpenKs = () => setKillSwitchOpen(true);
    window.addEventListener("ht:open-kill-switch", onOpenKs);
    return () => window.removeEventListener("ht:open-kill-switch", onOpenKs);
  }, []);

  // 60s countdown for revealed Bridge key
  useEffect(() => {
    if (!revealedKey) return;
    if (revealedKey.secondsLeft <= 0) {
      setRevealedKey(null);
      return;
    }
    const t = window.setTimeout(() => {
      setRevealedKey((prev) => (prev ? { ...prev, secondsLeft: prev.secondsLeft - 1 } : null));
    }, 1000);
    return () => window.clearTimeout(t);
  }, [revealedKey]);

  // Zero-Reload live updates via /ws/account (lossless filtered event bus)
  useLiveEvents(
    ["robot_state", "robot_state_update", "account_update", "robot_telemetry", "ea_telemetry_update", "entity.changed", "trade_event", "ledger.updated"],
    (evt) => {
      const nowIso = new Date().toISOString();
      if (evt.type === "robot_state" || evt.type === "robot_state_update") {
        const d = (evt.data ?? {}) as Record<string, unknown>;
        const rid = String(d.robot_id ?? "");
        if (rid) {
          setRobots((prev) =>
            prev.map((r) =>
              r.id === rid
                ? {
                    ...r,
                    live_status: String(d.live_status ?? r.live_status),
                    health_state: d.live_status === "OFFLINE" ? "offline" : d.live_status === "RUNNING" ? "online" : "paused",
                    last_execution_ms: Number(d.last_execution_ms ?? r.last_execution_ms),
                    last_heartbeat_at: nowIso,
                    heartbeat_age_sec: 0,
                    is_online: d.live_status !== "OFFLINE",
                    live_state_json: (d.live_state_json as Record<string, unknown>) ?? r.live_state_json,
                  }
                : r,
            ),
          );
        }
      } else if (
        evt.type === "account_update" ||
        evt.type === "robot_telemetry" ||
        evt.type === "ea_telemetry_update"
      ) {
        const d = (evt.data ?? {}) as Record<string, unknown>;
        const aid = String(d.account_id ?? "");
        const ping = Number(d.ping_ms ?? d.last_ping_ms ?? 0);
        if (aid) {
          const nextOnline = typeof d.terminal_connected === "boolean" ? d.terminal_connected : undefined;
          setAccounts((prev) =>
            prev.map((a) => {
              if (a.id !== aid) return a;
              const online = nextOnline ?? a.terminal_connected;
              return {
                ...a,
                terminal_connected: online,
                last_ping_ms: online ? (ping > 0 ? ping : a.last_ping_ms) : 0,
                last_heartbeat_at: nowIso,
              };
            }),
          );
          setRobots((prev) =>
            prev.map((r) => {
              if (r.account_id !== aid) return r;
              const online = nextOnline ?? r.account_connected ?? false;
              return {
                ...r,
                account_connected: online,
                account_ping_ms: online ? (ping > 0 ? ping : r.account_ping_ms) : 0,
                ...(r.is_bridge || r.robot_type === "BRIDGE"
                  ? {
                      last_heartbeat_at: nowIso,
                      heartbeat_age_sec: 0,
                      is_online: online,
                      live_status: online ? "RUNNING" : "OFFLINE",
                    }
                  : {}),
              };
            }),
          );
        }
      } else if (evt.type === "entity.changed") {
        const ent = String((evt.data as Record<string, unknown>)?.entity ?? "");
        if (ent === "robot" || ent === "discovered_robot" || ent === "account" || ent === "broker") {
          void loadRobots();
          void loadMeta();
          if (selectedId) void loadDetail(selectedId);
        }
      } else if (evt.type === "trade_event" || evt.type === "ledger.updated") {
        void loadRobots();
        if (selectedId) void loadDetail(selectedId);
      }
    },
  );

  // ECharts Equity Curve by Magic (USD with $ sign)
  useEffect(() => {
    if (!equityChartRef.current || !detail || detailTab !== "equity") return;
    const inst = echarts.init(equityChartRef.current);
    const pts = detail.equity_curve ?? [];
    const base = getEChartsBaseTheme(theme === "light" ? "light" : "dark");
    const lastVal = pts.length > 0 ? pts[pts.length - 1].cum_pnl_usd : 0;
    const color = lastVal >= 0 ? "#10B981" : "#F43F5E";

    inst.setOption({
      ...base,
      backgroundColor: "transparent",
      tooltip: {
        ...base.tooltip,
        trigger: "axis",
        formatter: (params: unknown) => {
          const arr = Array.isArray(params) ? params : [params];
          const p = arr[0] as { name?: string; value?: number } | undefined;
          if (!p) return "";
          return `<div style="font-family:'IBM Plex Mono';font-size:11px"><div>${p.name ?? ""}</div><div><b>${fmtSignedUsd(Number(p.value ?? 0))}</b></div></div>`;
        },
      },
      grid: { left: 60, right: 16, top: 14, bottom: 24 },
      xAxis: {
        type: "category",
        data: pts.map((p) => p.date),
        axisLabel: { fontSize: 10, fontFamily: "IBM Plex Mono" },
      },
      yAxis: {
        type: "value",
        axisLabel: {
          fontSize: 10,
          fontFamily: "IBM Plex Mono",
          formatter: (v: number) => `${v < 0 ? "-" : ""}$${Math.abs(v).toLocaleString("en-US")}`,
        },
      },
      series: [
        {
          name: `Magic #${detail.magic_number} (USD)`,
          type: "line",
          smooth: true,
          showSymbol: pts.length <= 25,
          data: pts.map((p) => p.cum_pnl_usd),
          lineStyle: { width: 2, color },
          areaStyle: { color: lastVal >= 0 ? "rgba(16,185,129,0.12)" : "rgba(244,63,94,0.12)" },
        },
      ],
    });
    const onResize = () => inst.resize();
    window.addEventListener("resize", onResize);
    return () => {
      window.removeEventListener("resize", onResize);
      inst.dispose();
    };
  }, [detail, detailTab, theme]);

  const computeAgeSec = useCallback(
    (iso?: string | null, fallbackAge?: number | null): number | null => {
      if (iso) {
        const ms = Date.parse(iso);
        if (Number.isFinite(ms)) {
          return Math.max(0, nowSec - Math.floor(ms / 1000));
        }
      }
      return typeof fallbackAge === "number" ? fallbackAge : null;
    },
    [nowSec],
  );

  const activeRobots = useMemo(() => robots.filter((r) => !r.is_archived), [robots]);
  const archivedRobots = useMemo(() => robots.filter((r) => Boolean(r.is_archived)), [robots]);

  // Group EAs under their Account + Bridge (always include all active MT5 accounts so Bridges are never hidden)
  const grouped = useMemo(() => {
    const byAcc = new Map<string, { account?: AccountItem; bridge?: RobotRow; eas: RobotRow[] }>();
    for (const acc of accounts) {
      if (brokerFilter && acc.broker_id !== brokerFilter) continue;
      if (accountFilter && acc.id !== accountFilter) continue;
      if (search.trim()) {
        const qLow = search.trim().toLowerCase();
        const matchesAcc =
          (acc.name || "").toLowerCase().includes(qLow) ||
          (acc.mt5_login || "").toLowerCase().includes(qLow) ||
          (acc.broker_name || "").toLowerCase().includes(qLow);
        if (!matchesAcc && !activeRobots.some((r) => r.account_id === acc.id)) continue;
      }
      byAcc.set(acc.id, { account: acc, eas: [] });
    }
    for (const r of activeRobots) {
      const entry = byAcc.get(r.account_id) ?? {
        account: accounts.find((a) => a.id === r.account_id),
        eas: [],
      };
      if (r.is_bridge || r.robot_type === "BRIDGE") {
        entry.bridge = r;
      } else {
        entry.eas.push(r);
      }
      byAcc.set(r.account_id, entry);
    }
    return Array.from(byAcc.entries())
      .map(([accountId, g]) => {
        const bridgeAge = computeAgeSec(
          g.bridge?.last_heartbeat_at ?? g.account?.last_heartbeat_at ?? g.account?.last_seen_at,
          g.bridge?.heartbeat_age_sec ?? g.bridge?.account_heartbeat_age_sec,
        );
        const bridgeHealth: "online" | "stale" | "offline" =
          bridgeAge !== null && bridgeAge <= 30
            ? "online"
            : bridgeAge !== null && bridgeAge <= 90
              ? "stale"
              : "offline";
        const connected = bridgeHealth !== "offline" && (g.bridge?.account_connected ?? g.account?.terminal_connected ?? bridgeAge !== null);
        return {
          accountId,
          account: g.account,
          bridge: g.bridge,
          eas: g.eas,
          displayLabel:
            g.bridge?.account_display ||
            g.eas[0]?.account_display ||
            g.account?.display_label ||
            accountId,
          login: g.bridge?.account_login || g.eas[0]?.account_login || g.account?.mt5_login || "",
          connected,
          bridgeHealth,
          bridgeAgeSec: bridgeAge,
          pingMs: connected ? (g.bridge?.account_ping_ms || g.account?.last_ping_ms || g.bridge?.last_execution_ms || 0) : 0,
          seq: Number((g.bridge?.live_state_json as Record<string, unknown>)?.seq ?? 0),
        };
      })
      .filter((g) => {
        if (typeFilter === "ea") return g.eas.length > 0;
        return true;
      });
  }, [activeRobots, accounts, brokerFilter, accountFilter, search, typeFilter, computeAgeSec]);

  const eaOnly = useMemo(() => activeRobots.filter((r) => !r.is_bridge && r.robot_type !== "BRIDGE"), [activeRobots]);
  const bridgesOnly = useMemo(() => grouped, [grouped]);

  const totals = useMemo(() => {
    const todayPnl = eaOnly.reduce((s, r) => s + (r.stats?.today_pnl_usd || 0), 0);
    const totalPnl = eaOnly.reduce((s, r) => s + (r.stats?.total_pnl_usd || 0), 0);
    const openPos = eaOnly.reduce((s, r) => s + (r.stats?.open_positions_count || 0), 0);
    const onlineEas = eaOnly.filter((r) => {
      const age = computeAgeSec(r.last_heartbeat_at, r.heartbeat_age_sec);
      return r.live_status === "RUNNING" && (age !== null ? age <= 60 : r.is_online);
    }).length;
    const onlineBridges = grouped.filter((g) => g.bridgeHealth !== "offline").length;
    return { todayPnl, totalPnl, openPos, onlineEas, onlineBridges };
  }, [eaOnly, grouped, computeAgeSec]);

  useAiPageContext(
    "/robots",
    {
      type_filter: typeFilter,
      bridges_total: bridgesOnly.length,
      bridges_online: totals.onlineBridges,
      robots_total: eaOnly.length,
      robots_online: totals.onlineEas,
      today_pnl_usd: totals.todayPnl,
      total_pnl_usd: totals.totalPnl,
      open_positions: totals.openPos,
      offline_robots: eaOnly.filter((r) => !r.is_online).map((r) => ({ name: r.name, symbol: r.symbol, magic: r.magic_number })),
    },
    { entityLabel: "Торговые роботы и Мосты" },
  );

  const openCreateModal = (preset?: Partial<typeof form>) => {
    setEditingRobot(null);
    setForm({
      account_id: preset?.account_id ?? accounts[0]?.id ?? "",
      robot_type: preset?.robot_type ?? "EA",
      magic_number: preset?.magic_number ?? "",
      name: preset?.name ?? "",
      symbol: preset?.symbol ?? "",
      timeframe: preset?.timeframe ?? "M5",
      version: preset?.version ?? "1.0",
      strategy_notes: preset?.strategy_notes ?? "",
    });
    setFormOpen(true);
  };

  const openEditModal = (r: RobotRow) => {
    setEditingRobot(r);
    setForm({
      account_id: r.account_id,
      robot_type: r.is_bridge ? "BRIDGE" : "EA",
      magic_number: String(r.magic_number),
      name: r.name,
      symbol: r.symbol,
      timeframe: r.timeframe || "M5",
      version: r.version || "1.0",
      strategy_notes: r.strategy_notes || "",
    });
    setFormOpen(true);
  };

  const handleSaveRobot = async () => {
    if (!form.account_id || !form.name.trim()) {
      notify.error("Укажите счёт и название");
      return;
    }
    const magic = form.robot_type === "BRIDGE" ? Number(form.magic_number || 0) : Number(form.magic_number);
    if (!Number.isFinite(magic) || magic < 0) {
      notify.error("Укажите корректный Magic Number");
      return;
    }
    setSaving(true);
    try {
      if (editingRobot) {
        await apiRequest(`/robots/${editingRobot.id}`, {
          method: "PATCH",
          body: JSON.stringify({
            name: form.name.trim(),
            robot_type: form.robot_type,
            symbol: form.symbol.trim().toUpperCase(),
            timeframe: form.timeframe.trim().toUpperCase(),
            version: form.version.trim() || "1.0",
            strategy_notes: form.strategy_notes.trim(),
          }),
        });
        notify.success("Запись обновлена");
      } else {
        const created = await apiRequest<RobotRow & { bridge_api_key?: string }>("/robots", {
          method: "POST",
          body: JSON.stringify({
            account_id: form.account_id,
            magic_number: magic,
            name: form.name.trim(),
            robot_type: form.robot_type,
            symbol: form.symbol.trim().toUpperCase(),
            timeframe: form.timeframe.trim().toUpperCase(),
            version: form.version.trim() || "1.0",
            strategy_notes: form.strategy_notes.trim(),
          }),
        });
        notify.success(form.robot_type === "BRIDGE" ? "Мост MT5 создан" : "Торговый робот добавлен");
        // Immediately show Bridge Ingest Key + .set download modal when creating a new Bridge
        if (form.robot_type === "BRIDGE" && created.bridge_api_key) {
          setRevealedKey({
            accountId: created.account_id,
            mt5Login: created.account_login,
            apiKey: created.bridge_api_key,
            secondsLeft: 60,
          });
        }
      }
      setFormOpen(false);
      await loadRobots();
      await loadMeta();
    } catch (e) {
      notify.error(e instanceof Error ? e.message : "Ошибка сохранения");
    } finally {
      setSaving(false);
    }
  };

  const handleDeleteRobot = async () => {
    if (!deleteTarget) return;
    try {
      await apiRequest(`/robots/${deleteTarget.id}`, { method: "DELETE" });
      notify.success(`Удалено: ${deleteTarget.name}`);
      if (selectedId === deleteTarget.id) setSelectedId(null);
      setDeleteTarget(null);
      await loadRobots();
    } catch (e) {
      notify.error(e instanceof Error ? e.message : "Ошибка удаления");
    }
  };

  const handleIgnoreDiscovered = async (item: DiscoveredItem) => {
    try {
      await apiRequest(`/robots/discovered/${item.id}/ignore`, { method: "POST" });
      notify.success(`Magic #${item.magic_number} добавлен в игнор`);
      await loadMeta();
    } catch (e) {
      notify.error(e instanceof Error ? e.message : "Ошибка");
    }
  };

  const execute2faBridgeAction = async (res: TwoFactorResult) => {
    if (!twoFaAction) return;
    setTwoFaBusy(true);
    setTwoFaError(null);
    const { kind, accountId, accountLogin } = twoFaAction;
    try {
      const payload = {
        totp_code: res.method === "totp" ? res.code : undefined,
        biometric_signature: res.method === "biometric" ? res.biometricSignature : undefined,
      };
      if (kind === "reveal") {
        const data = await apiRequest<{ account_id: string; mt5_login: string; api_key: string; expires_in_sec: number }>(
          `/accounts/${accountId}/reveal-key`,
          { method: "POST", body: JSON.stringify(payload) },
        );
        setTwoFaAction(null);
        setRevealedKey({
          accountId: data.account_id,
          mt5Login: data.mt5_login,
          apiKey: data.api_key,
          secondsLeft: data.expires_in_sec || 60,
        });
      } else if (kind === "download_set") {
        const resp = await apiRequestRaw(`/accounts/${accountId}/bridge-set`, {
          method: "POST",
          body: JSON.stringify(payload),
        });
        if (!resp.ok) throw new Error("Не удалось скачать .set файл (проверьте 2FA)");
        const blob = await resp.blob();
        await exportFile(blob, `MT5Bridge_${accountLogin}.set`, "application/octet-stream");
        notify.success(`Файл MT5Bridge_${accountLogin}.set сохранён (UTF-16LE)`);
        setTwoFaAction(null);
      } else if (kind === "rotate") {
        const rot = await apiRequest<{ id: string; mt5_login: string; api_key?: string }>(
          `/accounts/${accountId}/rotate-key`,
          { method: "POST", body: JSON.stringify(payload) },
        );
        notify.success("Ключ моста перевыпущен");
        setTwoFaAction(null);
        if (rot.api_key) {
          setRevealedKey({
            accountId: rot.id,
            mt5Login: rot.mt5_login,
            apiKey: rot.api_key,
            secondsLeft: 60,
          });
        }
      }
    } catch (e) {
      setTwoFaError(e instanceof Error ? e.message : "Ошибка 2FA");
    } finally {
      setTwoFaBusy(false);
    }
  };

  const buildContextMenuItems = (kind: "bridge" | "ea", row: RobotRow): ContextMenuItem[] => {
    const base: ContextMenuItem[] = [
      { id: "edit", label: "Редактировать", onSelect: () => openEditModal(row) },
    ];
    if (kind === "bridge") {
      base.push(
        {
          id: "reveal",
          label: "Показать ключ моста (2FA)",
          onSelect: () => setTwoFaAction({ kind: "reveal", accountId: row.account_id, accountLogin: row.account_login }),
        },
        {
          id: "set",
          label: "Скачать .set для MT5 (UTF-16LE)",
          onSelect: () => setTwoFaAction({ kind: "download_set", accountId: row.account_id, accountLogin: row.account_login }),
        },
        {
          id: "rotate",
          label: "Перевыпустить ключ (2FA)",
          onSelect: () => setTwoFaAction({ kind: "rotate", accountId: row.account_id, accountLogin: row.account_login }),
        },
      );
    } else {
      base.push({
        id: "drift",
        label: "Бэктест и Дрифт",
        onSelect: () => {
          setSelectedId(row.id);
          setDetailTab("drift");
        },
      });
    }
    base.push({ id: "del", label: "Удалить", danger: true, onSelect: () => setDeleteTarget(row) });
    return base;
  };

  return (
    <div className="flex flex-col gap-[var(--panel-gap)]">
      <PageHeader
        title="Торговые роботы и Мосты MT5"
        actions={
          <div className="flex flex-wrap items-center gap-1.5">
            <EnvModeSwitcher />
            <button
              type="button"
              data-no-press="true"
              onClick={() => openCreateModal({ robot_type: "EA" })}
              className="inline-flex h-[var(--control-sm)] items-center gap-1.5 rounded-[var(--radius-control)] border border-[var(--color-primary)] bg-[var(--color-primary)] px-3 text-[12px] font-medium text-[var(--text-on-primary)] transition-colors duration-[var(--motion-micro)] hover:bg-[var(--color-primary-hover)]"
            >
              <Plus className="size-3.5" />
              Добавить Робот / Мост
            </button>
          </div>
        }
        toolbar={
          <PageTabs
            value={pageTab}
            onChange={(v) => {
              setPageTab(v);
              setParam("tab", v === "robots" ? "" : v);
            }}
            items={[
              { id: "robots", label: `Роботы и Мосты (${robots.length})` },
              { id: "rejections", label: "Фильтры и отказы" },
              { id: "competing_risks", label: "Вероятность SL/TP" },
            ]}
            aria-label="Разделы торговых роботов"
          />
        }
      />

      {pageTab === "rejections" ? (
        <RobotRejectionsTab accountId={accountFilter || undefined} />
      ) : pageTab === "competing_risks" ? (
        <CompetingRisksPanel accountId={accountFilter || undefined} />
      ) : (
        <>
      {/* Physically separated Emergency Kill Switch Zone */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-[4px] border border-[var(--color-loss)]/35 border-l-2 border-l-[var(--color-loss)] bg-[var(--bg-surface)] px-3 py-1.5 text-[11px]">
        <div className="flex items-center gap-2 text-[var(--text-secondary)]">
          <AlertOctagon className="size-3.5 shrink-0 text-[var(--color-loss)]" />
          <span>
            <strong className="text-[var(--text-primary)]">Аварийный контур MT5:</strong> ручная остановка роботов, перевод в безубыток или аварийное закрытие позиций (с подтверждением 2FA).
          </span>
        </div>
        <button
          type="button"
          onClick={() => setKillSwitchOpen(true)}
          className="ht-pressable inline-flex h-[var(--control-sm)] shrink-0 items-center gap-1.5 rounded-[4px] border border-[var(--color-loss)] bg-[var(--bg-flash-down)] px-2.5 text-xs font-semibold text-[var(--color-loss)] hover:bg-[var(--color-loss)] hover:text-white"
        >
          <AlertOctagon className="size-3.5" />
          Kill Switch
        </button>
      </div>

      {/* Discovered EAs Staging Banner (No phantom auto-insert) */}
      {discovered.length > 0 ? (
        <div className="flex flex-col gap-1.5 rounded-[4px] border border-[var(--color-primary)] bg-[var(--bg-surface)] p-2.5">
          <div className="flex items-center gap-1.5 text-xs font-semibold text-[var(--text-primary)]">
            <Sparkles className="size-3.5 text-[var(--color-primary)]" />
            <span>Обнаружены новые EA: {discovered.length}</span>
            <span className="text-[11px] font-normal text-[var(--text-secondary)]">
              (Подтвердите добавление или проигнорируйте — автосоздание фантомов отключено)
            </span>
          </div>
          <div className="flex flex-col gap-1">
            {discovered.map((d) => (
              <div
                key={d.id}
                className="flex flex-wrap items-center justify-between gap-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2.5 py-1.5 text-xs"
              >
                <div className="flex flex-wrap items-center gap-2 font-mono tabular-nums">
                  <span className="font-sans font-semibold text-[var(--text-primary)]">{d.ea_name}</span>
                  <span className="text-[var(--color-primary)]">Magic #{d.magic_number}</span>
                  <span className="text-[var(--text-secondary)]">
                    {d.symbol || "—"} {d.timeframe ? `· ${d.timeframe}` : ""}
                  </span>
                  <span className="text-[var(--text-secondary)]">{d.account_display}</span>
                </div>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() =>
                      openCreateModal({
                        account_id: d.account_id,
                        robot_type: "EA",
                        magic_number: String(d.magic_number),
                        name: d.ea_name,
                        symbol: d.symbol,
                        timeframe: d.timeframe || "M5",
                      })
                    }
                    className="h-6 rounded-[4px] bg-[var(--color-profit)] px-2.5 text-[11px] font-medium text-white hover:opacity-90"
                  >
                    Добавить
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleIgnoreDiscovered(d)}
                    className="h-6 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 text-[11px] text-[var(--text-secondary)] hover:text-[var(--color-loss)]"
                  >
                    Игнорировать
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>
      ) : null}

      {/* Filters Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5">
        <div className="flex flex-wrap items-center gap-2">
          {/* Type segmented filter: Все | Мосты | Роботы */}
          <div className="inline-flex h-[var(--control-sm)] items-center rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-0.5 text-[11px]">
            {(
              [
                { id: "all", label: "Все" },
                { id: "bridge", label: "Мосты" },
                { id: "ea", label: "Роботы" },
              ] as const
            ).map((opt) => (
              <button
                key={opt.id}
                type="button"
                onClick={() => {
                  setShowArchived(false);
                  setTypeFilter(opt.id);
                  setParam("type", opt.id === "all" ? "" : opt.id);
                }}
                className={`h-6 rounded-[3px] px-2.5 font-medium transition-colors ${
                  !showArchived && typeFilter === opt.id
                    ? "bg-[var(--color-primary)] text-white"
                    : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                }`}
              >
                {opt.label}
              </button>
            ))}
            <button
              type="button"
              onClick={() => setShowArchived(true)}
              className={`inline-flex h-6 items-center gap-1 rounded-[3px] px-2.5 font-medium transition-colors ${
                showArchived
                  ? "bg-[var(--color-primary)] text-white"
                  : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              }`}
            >
              <Archive className="size-3" />
              <span>Архив ({archivedRobots.length})</span>
            </button>
          </div>

          <div className="w-[170px]">
            <DropSelect
              className="h-[var(--control-sm)] text-xs"
              value={brokerFilter}
              onValueChange={(v) => {
                setBrokerFilter(v);
                setParam("broker", v);
              }}
              placeholder="Все брокеры"
              options={[{ value: "", label: "Все брокеры" }, ...brokers.map((b) => ({ value: b.id, label: b.name }))]}
            />
          </div>
          <div className="w-[210px]">
            <DropSelect
              className="h-[var(--control-sm)] text-xs"
              value={accountFilter}
              onValueChange={(v) => {
                setAccountFilter(v);
                setParam("account", v);
              }}
              placeholder="Все счета"
              options={[
                { value: "", label: "Все счета" },
                ...accounts.map((a) => ({ value: a.id, label: a.display_label || `#${a.mt5_login}` })),
              ]}
            />
          </div>
          <input
            type="text"
            value={search}
            onChange={(e) => {
              setSearch(e.target.value);
              setParam("q", e.target.value);
            }}
            placeholder="Поиск по имени, Magic, символу..."
            className="h-[var(--control-sm)] w-[210px] rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-secondary)]"
          />
        </div>
        <div className="font-mono text-[11px] text-[var(--text-secondary)] tabular-nums">
          Мостов онлайн: {totals.onlineBridges}/{bridgesOnly.length} · Роботов (EA): {totals.onlineEas}/{eaOnly.length}
        </div>
      </div>

      {/* KPI Strip */}
      {loading && robots.length === 0 ? (
        <KpiGridSkeleton count={4} />
      ) : (
        <div className="grid grid-cols-2 gap-1 md:grid-cols-4">
          <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5">
            <div className="text-[10px] uppercase tracking-wider text-[var(--text-secondary)]">Мосты / Роботы онлайн</div>
            <div className="mt-0.5 flex items-center gap-2 font-mono text-sm font-semibold text-[var(--text-primary)] tabular-nums">
              <span>Мосты: {totals.onlineBridges}/{bridgesOnly.length}</span>
              <span className="text-[var(--text-secondary)]">·</span>
              <span>EA: {totals.onlineEas}/{eaOnly.length}</span>
            </div>
          </div>
          <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5">
            <div className="text-[10px] uppercase tracking-wider text-[var(--text-secondary)]">PnL сегодня (UTC)</div>
            <div
              className={`mt-0.5 font-mono text-sm font-semibold tabular-nums ${
                totals.todayPnl >= 0 ? "text-[var(--color-profit)]" : "text-[var(--color-loss)]"
              }`}
            >
              {fmtSignedUsd(totals.todayPnl)}
            </div>
          </div>
          <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5">
            <div className="text-[10px] uppercase tracking-wider text-[var(--text-secondary)]">Накопленный PnL</div>
            <div
              className={`mt-0.5 font-mono text-sm font-semibold tabular-nums ${
                totals.totalPnl >= 0 ? "text-[var(--color-profit)]" : "text-[var(--color-loss)]"
              }`}
            >
              {fmtSignedUsd(totals.totalPnl)}
            </div>
          </div>
          <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5">
            <div className="text-[10px] uppercase tracking-wider text-[var(--text-secondary)]">Открытых позиций EA</div>
            <div className="mt-0.5 font-mono text-sm font-semibold text-[var(--text-primary)] tabular-nums">
              {totals.openPos}
            </div>
          </div>
        </div>
      )}

      {/* Grouped Hierarchy: Account + Bridge -> Trading Robots (EA) */}
      <div className="flex flex-col gap-2">
        {loading ? (
          <div className="overflow-hidden rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)]">
            <TableSkeleton rows={6} columns={9} borderless showFilterBar={false} />
          </div>
        ) : showArchived ? (
          <DataTable
            tableId="robots-archived"
            data={archivedRobots}
            getRowId={(r) => r.id}
            paginate
            emptyText="Архив пуст — архивированные роботы и мосты появятся здесь и полностью исключаются из уведомлений."
            toolbarLeft={
              <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-[var(--text-primary)]">
                <Archive className="size-3.5 text-[var(--text-secondary)]" />
                <span>Архив роботов и мостов ({archivedRobots.length})</span>
              </span>
            }
            columns={[
              {
                id: "name",
                header: "Название",
                sortable: true,
                sortValue: (r) => r.name,
                render: (r) => (
                  <div className="flex items-center gap-1.5 font-medium text-[var(--text-primary)]">
                    {r.is_bridge || r.robot_type === "BRIDGE" ? (
                      <Radio className="size-3.5 text-[var(--text-secondary)]" />
                    ) : (
                      <Bot className="size-3.5 text-[var(--text-secondary)]" />
                    )}
                    <span>{r.name}</span>
                    <span className="rounded-[2px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-1 font-mono text-[9px] uppercase text-[var(--text-secondary)]">
                      {r.is_bridge || r.robot_type === "BRIDGE" ? "Мост" : "EA"}
                    </span>
                  </div>
                ),
              },
              {
                id: "account",
                header: "Счёт",
                render: (r) => <span className="font-mono text-[11px] text-[var(--text-secondary)]">{r.account_display}</span>,
              },
              {
                id: "symbol",
                header: "Символ",
                render: (r) => <span className="font-mono text-[11px] text-[var(--text-secondary)]">{r.symbol || "—"}</span>,
              },
              {
                id: "actions",
                header: "Действия",
                align: "right",
                render: (r) => (
                  <div className="inline-flex items-center gap-1" onClick={(e) => e.stopPropagation()}>
                    <button
                      type="button"
                      onClick={() => void handleArchiveRobot(r, false)}
                      className="inline-flex h-6 items-center gap-1 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 text-[11px] font-medium text-[var(--color-profit)] hover:border-[var(--color-profit)]"
                    >
                      <ArchiveRestore className="size-3" /> Восстановить
                    </button>
                    <button
                      type="button"
                      title="Удалить навсегда"
                      onClick={() => setDeleteTarget(r)}
                      className="rounded-[4px] border border-[var(--border-subtle)] p-1 text-[var(--text-secondary)] hover:border-[var(--color-loss)] hover:text-[var(--color-loss)]"
                    >
                      <Trash2 className="size-3.5" />
                    </button>
                  </div>
                ),
              },
            ]}
          />
        ) : grouped.length === 0 ? (
          <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-8 text-center text-xs text-[var(--text-secondary)]">
            Роботы и мосты не найдены. Нажмите «Добавить Робот / Мост», чтобы зарегистрировать Мост MT5 или торговый EA.
          </div>
        ) : (
          grouped.map((g) => {
            const bridgeAgeLabel =
              g.bridgeAgeSec === null
                ? "нет сигнала"
                : g.bridgeAgeSec < 60
                  ? `${g.bridgeAgeSec}с назад`
                  : g.bridgeAgeSec < 3600
                    ? `${Math.floor(g.bridgeAgeSec / 60)}м назад`
                    : `${Math.floor(g.bridgeAgeSec / 3600)}ч назад`;
            const bridgeStatusClass =
              g.bridgeHealth === "online"
                ? "border border-[var(--color-profit)]/40 bg-[var(--bg-flash-up)] text-[var(--color-profit)]"
                : g.bridgeHealth === "stale"
                  ? "border border-orange-500/40 bg-orange-500/15 text-orange-500"
                  : "border border-[var(--color-loss)]/40 bg-[var(--bg-flash-down)] text-[var(--color-loss)]";
            const bridgeStatusText =
              g.bridgeHealth === "online"
                ? `Подключён · пинг ${g.pingMs}ms · ${bridgeAgeLabel}`
                : g.bridgeHealth === "stale"
                  ? `Задержка · пинг ${g.pingMs}ms · ${bridgeAgeLabel}`
                  : `Офлайн / Упал · ${bridgeAgeLabel}`;

            const bridgeToolbarLeft = (
              <div
                onContextMenu={(e) => {
                  if (g.bridge) ctxMenu.openMenu(e, buildContextMenuItems("bridge", g.bridge), g.bridge.name);
                }}
                className="flex flex-wrap items-center gap-2"
              >
                <Radio
                  className={`size-3.5 ${
                    g.bridgeHealth === "online"
                      ? "text-[var(--color-profit)]"
                      : g.bridgeHealth === "stale"
                        ? "text-orange-500"
                        : "text-[var(--color-loss)]"
                  }`}
                />
                <span className="rounded-[2px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-0.5 font-mono text-[9.5px] font-semibold uppercase text-[var(--text-secondary)]">
                  Мост (Bridge)
                </span>
                <span className="font-mono text-xs font-bold text-[var(--text-primary)]">
                  {g.bridge?.name || `Мост #${g.login || g.displayLabel}`}
                </span>
                <span className="font-mono text-[11px] text-[var(--text-secondary)]">{g.displayLabel}</span>
                <span
                  className={`rounded-[2px] px-1.5 py-0.5 font-mono text-[10px] font-semibold tabular-nums ${bridgeStatusClass}`}
                >
                  {bridgeStatusText}
                </span>
                {g.seq > 0 ? (
                  <span className="font-mono text-[10px] text-[var(--text-secondary)] tabular-nums">seq {g.seq}</span>
                ) : null}
                <span className="font-mono text-[11px] text-[var(--text-secondary)]">→ EA: {g.eas.length}</span>
              </div>
            );

            const bridgeToolbarRight = (
              <div className="flex flex-wrap items-center gap-1">
                <button
                  type="button"
                  onClick={() => setTwoFaAction({ kind: "reveal", accountId: g.accountId, accountLogin: g.login })}
                  className="inline-flex h-[var(--control-sm)] items-center gap-1 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 text-[11px] font-medium text-[var(--text-primary)] hover:border-[var(--border-active)]"
                >
                  <KeyRound className="size-3" /> Показать ключ
                </button>
                <button
                  type="button"
                  onClick={() => setTwoFaAction({ kind: "download_set", accountId: g.accountId, accountLogin: g.login })}
                  className="inline-flex h-[var(--control-sm)] items-center gap-1 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 text-[11px] font-medium text-[var(--color-primary)] hover:border-[var(--border-active)]"
                >
                  <Download className="size-3" /> Скачать .set для MT5
                </button>
                <button
                  type="button"
                  onClick={() => setTwoFaAction({ kind: "rotate", accountId: g.accountId, accountLogin: g.login })}
                  className="inline-flex h-[var(--control-sm)] items-center gap-1 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 text-[11px] font-medium text-[var(--color-warning)] hover:border-[var(--border-active)]"
                >
                  <RefreshCw className="size-3" /> Перевыпустить
                </button>
                {g.bridge ? (
                  <>
                    <button
                      type="button"
                      title="Редактировать Мост"
                      onClick={() => openEditModal(g.bridge!)}
                      className="inline-flex h-[var(--control-sm)] items-center justify-center rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 text-[var(--text-secondary)] hover:border-[var(--border-active)] hover:text-[var(--text-primary)]"
                    >
                      <Pencil className="size-3" />
                    </button>
                    <button
                      type="button"
                      title="В архив / Отключить мост"
                      onClick={() => void handleArchiveRobot(g.bridge!, true)}
                      className="inline-flex h-[var(--control-sm)] items-center gap-1 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 text-[11px] font-medium text-[var(--text-secondary)] hover:border-[var(--border-active)] hover:text-[var(--text-primary)]"
                    >
                      <Archive className="size-3" /> В архив
                    </button>
                    <button
                      type="button"
                      title="Удалить мост"
                      onClick={() => setDeleteTarget(g.bridge!)}
                      className="inline-flex h-[var(--control-sm)] items-center gap-1 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 text-[11px] font-medium text-[var(--color-loss)] hover:border-[var(--color-loss)]"
                    >
                      <Trash2 className="size-3" /> Удалить мост
                    </button>
                  </>
                ) : null}
              </div>
            );

            return (
              <div key={g.accountId}>
                {typeFilter === "bridge" ? (
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-3 py-2">
                    {bridgeToolbarLeft}
                    {bridgeToolbarRight}
                  </div>
                ) : (
                  <DataTable
                    tableId="robots-by-bridge"
                    data={g.eas}
                    getRowId={(r) => r.id}
                    emptyText="Под этим мостом пока нет зарегистрированных торговых роботов (EA)"
                    onRowClick={(r) => setSelectedId(selectedId === r.id ? null : r.id)}
                    getRowContextMenu={(r) => buildContextMenuItems("ea", r)}
                    rowClassName={(r) => (selectedId === r.id ? "bg-[var(--bg-toolbar)]" : "")}
                    toolbarLeft={bridgeToolbarLeft}
                    toolbarRight={bridgeToolbarRight}
                    columns={[
                      {
                        id: "name",
                        header: "Торговый робот (EA)",
                        sortable: true,
                        sortValue: (r) => r.name,
                        render: (r) => (
                          <div className="flex items-center gap-1.5 font-medium text-[var(--text-primary)]">
                            <Bot className="size-3.5 text-[var(--color-primary)]" />
                            <span>{r.name}</span>
                            <span className="rounded-[2px] bg-[var(--bg-toolbar)] px-1 font-mono text-[9px] text-[var(--text-secondary)]">
                              v{r.version}
                            </span>
                          </div>
                        ),
                      },
                      {
                        id: "magic_number",
                        header: "Magic",
                        align: "right",
                        numeric: true,
                        sortable: true,
                        sortValue: (r) => r.magic_number,
                        render: (r) => <span className="font-mono text-[var(--text-secondary)] tabular-nums">#{r.magic_number}</span>,
                      },
                      {
                        id: "symbol",
                        header: "Символ / ТФ",
                        sortable: true,
                        sortValue: (r) => r.symbol || "",
                        render: (r) => (
                          <span className="inline-flex items-center gap-1.5 font-mono text-[var(--text-primary)]">
                            {r.symbol ? <AssetIcon symbol={r.symbol} size={15} /> : null}
                            <span>
                              {r.symbol || "—"} {r.timeframe ? `· ${r.timeframe}` : ""}
                            </span>
                          </span>
                        ),
                      },
                      {
                        id: "status",
                        header: "Статус",
                        sortable: true,
                        sortValue: (r) => r.live_status || "",
                        render: (r) => {
                          const ageSec = computeAgeSec(r.last_heartbeat_at, r.heartbeat_age_sec);
                          const isOffline = ageSec === null ? !r.is_online : ageSec > 60 || r.live_status === "OFFLINE";
                          const isStale = false;
                          const rawLocalized = localizeRobotStatus(r.live_status);
                          const isPaused =
                            !isOffline &&
                            !isStale &&
                            (["Вне сессии", "Фильтр новостей", "Фильтр спреда", "Пауза", "Остановлен"].includes(rawLocalized) ||
                              r.health_state === "paused");
                          const statusLabel = isOffline
                            ? "Офлайн"
                            : isStale
                              ? "Задержка"
                              : isPaused
                                ? rawLocalized
                                : rawLocalized === "Офлайн"
                                  ? "Офлайн"
                                  : rawLocalized || "Работает";
                          const statusBadgeClass = isOffline
                            ? "border border-[var(--color-loss)]/40 bg-[var(--bg-flash-down)] text-[var(--color-loss)]"
                            : isStale
                              ? "border border-orange-500/40 bg-orange-500/15 text-orange-500"
                              : isPaused
                                ? "border border-[var(--color-warning)]/40 bg-amber-500/15 text-[var(--color-warning)]"
                                : "border border-[var(--color-profit)]/40 bg-[var(--bg-flash-up)] text-[var(--color-profit)]";
                          return (
                            <span className={`inline-flex items-center gap-1 rounded-[2px] px-1.5 py-0.5 text-[10px] font-semibold ${statusBadgeClass}`}>
                              {statusLabel}
                            </span>
                          );
                        },
                      },
                      {
                        id: "ping",
                        header: "Пинг / Сигнал",
                        align: "right",
                        numeric: true,
                        sortable: true,
                        sortValue: (r) => r.last_execution_ms || r.account_ping_ms || 0,
                        render: (r) => {
                          const ageSec = computeAgeSec(r.last_heartbeat_at, r.heartbeat_age_sec);
                          const isOffline = ageSec === null ? !r.is_online : ageSec > 90;
                          const isStale = !isOffline && ageSec !== null && ageSec > 30;
                          const pingVal = r.last_execution_ms || r.account_ping_ms || 0;
                          const ageText =
                            ageSec === null
                              ? "—"
                              : ageSec < 60
                                ? `${ageSec}с назад`
                                : ageSec < 3600
                                  ? `${Math.floor(ageSec / 60)}м назад`
                                  : `${Math.floor(ageSec / 3600)}ч назад`;
                          return (
                            <span className="font-mono text-[11px] text-[var(--text-secondary)] tabular-nums">
                              <span>{pingVal > 0 ? `${pingVal}ms` : "—"}</span>
                              <span className="mx-1 text-[var(--text-secondary)]">·</span>
                              <span className={isOffline ? "text-[var(--color-loss)]" : isStale ? "text-orange-500" : "text-[var(--text-secondary)]"}>
                                {ageText}
                              </span>
                            </span>
                          );
                        },
                      },
                      {
                        id: "positions",
                        header: "Позиции / Лот",
                        align: "right",
                        numeric: true,
                        sortable: true,
                        sortValue: (r) => r.stats.open_positions_count,
                        render: (r) => (
                          <span className="font-mono text-[var(--text-secondary)] tabular-nums">
                            {r.stats.open_positions_count} / {r.stats.open_volume_lots.toFixed(2)}
                          </span>
                        ),
                      },
                      {
                        id: "today_pnl_usd",
                        header: "Сегодня ($)",
                        align: "right",
                        numeric: true,
                        sortable: true,
                        sortValue: (r) => r.stats.today_pnl_usd,
                        render: (r) => (
                          <span
                            className={`font-mono font-semibold tabular-nums ${
                              r.stats.today_pnl_usd >= 0 ? "text-[var(--color-profit)]" : "text-[var(--color-loss)]"
                            }`}
                          >
                            {fmtSignedUsd(r.stats.today_pnl_usd)}
                          </span>
                        ),
                      },
                      {
                        id: "total_pnl_usd",
                        header: "Всего ($)",
                        align: "right",
                        numeric: true,
                        sortable: true,
                        sortValue: (r) => r.stats.total_pnl_usd,
                        render: (r) => (
                          <span
                            className={`font-mono font-semibold tabular-nums ${
                              r.stats.total_pnl_usd >= 0 ? "text-[var(--color-profit)]" : "text-[var(--color-loss)]"
                            }`}
                          >
                            {fmtSignedUsd(r.stats.total_pnl_usd)}
                          </span>
                        ),
                      },
                      {
                        id: "wr_pf",
                        header: "WR% / PF",
                        align: "right",
                        numeric: true,
                        sortable: true,
                        sortValue: (r) => r.stats.win_rate_pct,
                        render: (r) => (
                          <span className="font-mono text-[var(--text-secondary)] tabular-nums">
                            {r.stats.win_rate_pct.toFixed(0)}% / {r.stats.profit_factor.toFixed(2)}
                          </span>
                        ),
                      },
                      {
                        id: "actions",
                        header: "Действия",
                        align: "right",
                        render: (r) => (
                          <div className="inline-flex items-center gap-1" onClick={(e) => e.stopPropagation()}>
                            <button
                              type="button"
                              title="Редактировать"
                              onClick={() => openEditModal(r)}
                              className="rounded-[4px] border border-[var(--border-subtle)] p-1 text-[var(--text-secondary)] hover:bg-[var(--bg-toolbar)] hover:text-[var(--text-primary)]"
                            >
                              <Pencil className="size-3.5" />
                            </button>
                            <button
                              type="button"
                              title="В архив / Отключить"
                              onClick={() => void handleArchiveRobot(r, true)}
                              className="rounded-[4px] border border-[var(--border-subtle)] p-1 text-[var(--text-secondary)] hover:bg-[var(--bg-toolbar)] hover:text-[var(--text-primary)]"
                            >
                              <Archive className="size-3.5" />
                            </button>
                            <button
                              type="button"
                              title="Удалить"
                              onClick={() => setDeleteTarget(r)}
                              className="rounded-[4px] border border-[var(--border-subtle)] p-1 text-[var(--color-loss)] hover:bg-[var(--bg-flash-down)]"
                            >
                              <Trash2 className="size-3.5" />
                            </button>
                          </div>
                        ),
                      },
                    ]}
                  />
                )}
              </div>
            );
          })
        )}
      </div>

      {/* Inline Robot Inspector: Equity Curve (Magic #... USD) & Backtest Drift */}
      {selectedId ? (
        <div className="flex flex-col gap-2.5 rounded-[4px] border border-[var(--border-active)] bg-[var(--bg-surface)] p-3">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] pb-2">
            <div className="flex items-center gap-2">
              <span className="text-xs font-bold text-[var(--text-primary)]">{detail?.name ?? "Робот"}</span>
              {detail ? (
                <span className="font-mono text-xs text-[var(--text-secondary)]">
                  {detail.account_broker_balance !== undefined && <span className="financial-number">
                    Баланс счёта {ledgerPrivacy ? "••••" : detail.account_broker_balance == null ? "—" :
                      `${detail.account_broker_balance} ${detail.account_currency}`} · </span>}
                  Magic #{detail.magic_number} · {detail.account_display} · {detail.symbol}
                </span>
              ) : null}
            </div>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => setDetailTab("equity")}
                className={`h-[var(--control-sm)] rounded-[4px] px-2.5 text-xs font-medium ${
                  detailTab === "equity"
                    ? "bg-[var(--color-primary)] text-white"
                    : "border border-[var(--border-subtle)] text-[var(--text-secondary)]"
                }`}
              >
                Кривая доходности (USD)
              </button>
              <button
                type="button"
                onClick={() => setDetailTab("drift")}
                className={`h-[var(--control-sm)] rounded-[4px] px-2.5 text-xs font-medium ${
                  detailTab === "drift"
                    ? "bg-[var(--color-primary)] text-white"
                    : "border border-[var(--border-subtle)] text-[var(--text-secondary)]"
                }`}
              >
                Бэктест и Дрифт
              </button>
              <button
                type="button"
                onClick={() => setSelectedId(null)}
                className="rounded-[4px] p-1 text-[var(--text-secondary)] hover:bg-[var(--bg-toolbar)]"
              >
                <X className="size-4" />
              </button>
            </div>
          </div>

          {detailLoading ? (
            <ChartSkeleton height={220} />
          ) : detail && detailTab === "equity" ? (
            <div className="flex flex-col gap-2">
              <div className="flex items-center justify-between">
                <span className="font-mono text-[11px] font-semibold uppercase tracking-wider text-[var(--text-secondary)]">
                  КРИВАЯ ДОХОДНОСТИ MAGIC #{detail.magic_number} (USD)
                </span>
                <span className="font-mono text-xs text-[var(--text-secondary)] tabular-nums">
                  Сделок: {detail.stats.total_trades} · Win Rate: {detail.stats.win_rate_pct}% · PF:{" "}
                  {detail.stats.profit_factor} · Net:{" "}
                  <strong className={detail.stats.total_pnl_usd >= 0 ? "text-[var(--color-profit)]" : "text-[var(--color-loss)]"}>
                    {fmtSignedUsd(detail.stats.total_pnl_usd)}
                  </strong>
                </span>
              </div>
              {detail.equity_curve.length === 0 ? (
                <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] p-6 text-center text-xs text-[var(--text-secondary)]">
                  Нет закрытых сделок по Magic #{detail.magic_number} на этом счёте
                </div>
              ) : (
                <div ref={equityChartRef} className="h-[220px] w-full" />
              )}
            </div>
          ) : detail && detailTab === "drift" ? (
            <div className="space-y-2">
              <div className="flex items-center justify-between gap-2">
                <span className="font-mono text-[10.5px] font-semibold uppercase tracking-wider text-[var(--text-secondary)]">
                  История прогонов и сравнение с Live
                </span>
                <button
                  type="button"
                  onClick={() => setCombinerOpen(true)}
                  className="ht-pressable inline-flex h-[var(--control-sm)] items-center gap-1.5 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2.5 text-[11px] font-medium text-[var(--text-primary)] hover:border-[var(--color-primary)]"
                >
                  <Layers className="size-3.5 text-[var(--color-primary)]" />
                  Склейка бэктестов
                </button>
              </div>
              <RobotDriftTab robotId={detail.id} robotName={detail.name} />
            </div>
          ) : null}
        </div>
      ) : null}
        </>
      )}

      {/* Modal: Create / Edit Robot or Bridge (Explicit Type Switch) */}
      <TerminalModal
        open={formOpen}
        onClose={() => setFormOpen(false)}
        title={editingRobot ? `Редактировать: ${editingRobot.name}` : "Новый Мост (Bridge) или Торговый робот (EA)"}
        size="md"
      >
        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
          {/* Explicit Type Toggle: Bridge vs Trading Robot */}
          <div className="sm:col-span-2">
            <label className="mb-1 block text-[11px] font-medium text-[var(--text-secondary)]">Тип сущности</label>
            <div className="grid grid-cols-2 gap-1.5">
              {(
                [
                  { id: "EA", label: "Торговый робот (EA)" },
                  { id: "BRIDGE", label: "Мост (Bridge)" },
                ] as const
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() =>
                    setForm((f) => ({
                      ...f,
                      robot_type: opt.id,
                      magic_number: opt.id === "BRIDGE" ? "0" : f.magic_number,
                    }))
                  }
                  className={`h-8 rounded-[4px] border text-xs font-medium ${
                    form.robot_type === opt.id
                      ? "border-[var(--color-primary)] bg-[var(--color-primary)] text-white"
                      : "border-[var(--border-subtle)] bg-[var(--bg-toolbar)] text-[var(--text-secondary)]"
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>

          <div className="sm:col-span-2">
            <label className="mb-1 block text-[11px] font-medium text-[var(--text-secondary)]">Счёт MT5</label>
            <DropSelect
              disabled={Boolean(editingRobot)}
              value={form.account_id}
              onValueChange={(v) => setForm((f) => ({ ...f, account_id: v }))}
              placeholder="Выберите счёт"
              options={accounts.map((a) => ({ value: a.id, label: a.display_label || `#${a.mt5_login}` }))}
            />
          </div>

          <div>
            <label className="mb-1 block text-[11px] font-medium text-[var(--text-secondary)]">Название</label>
            <input
              type="text"
              value={form.name}
              onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))}
              placeholder={form.robot_type === "BRIDGE" ? "MT5 Bridge #253752700" : "GoldScalper Pro"}
              className="h-8 w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 text-xs text-[var(--text-primary)]"
            />
          </div>

          <div>
            <label className="mb-1 block text-[11px] font-medium text-[var(--text-secondary)]">Magic Number</label>
            <input
              type="number"
              disabled={Boolean(editingRobot)}
              value={form.magic_number}
              onChange={(e) => setForm((f) => ({ ...f, magic_number: e.target.value }))}
              placeholder="20268009"
              className="h-8 w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 font-mono text-xs text-[var(--text-primary)] disabled:opacity-60"
            />
          </div>

          <div>
            <label className="mb-1 block text-[11px] font-medium text-[var(--text-secondary)]">Символ</label>
            <input
              type="text"
              value={form.symbol}
              onChange={(e) => setForm((f) => ({ ...f, symbol: e.target.value.toUpperCase() }))}
              placeholder="XAUUSD"
              className="h-8 w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 font-mono text-xs text-[var(--text-primary)]"
            />
          </div>

          <div>
            <label className="mb-1 block text-[11px] font-medium text-[var(--text-secondary)]">Таймфрейм</label>
            <DropSelect
              value={form.timeframe}
              onValueChange={(v) => setForm((f) => ({ ...f, timeframe: v }))}
              options={["M1", "M5", "M15", "M30", "H1", "H4", "D1"].map((tf) => ({ value: tf, label: tf }))}
            />
          </div>

          <div className="sm:col-span-2">
            <label className="mb-1 block text-[11px] font-medium text-[var(--text-secondary)]">Заметка по стратегии</label>
            <input
              type="text"
              value={form.strategy_notes}
              onChange={(e) => setForm((f) => ({ ...f, strategy_notes: e.target.value }))}
              placeholder="Краткое описание логики"
              className="h-8 w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 text-xs text-[var(--text-primary)]"
            />
          </div>

          <div className="flex items-center justify-end gap-2 pt-2 sm:col-span-2">
            <button
              type="button"
              onClick={() => setFormOpen(false)}
              className="h-8 rounded-[4px] border border-[var(--border-subtle)] px-3 text-xs text-[var(--text-secondary)]"
            >
              Отмена
            </button>
            <button
              type="button"
              disabled={saving}
              onClick={() => void handleSaveRobot()}
              className="h-8 rounded-[4px] bg-[var(--color-primary)] px-3.5 text-xs font-medium text-white disabled:opacity-50"
            >
              {editingRobot ? "Сохранить" : "Создать"}
            </button>
          </div>
        </div>
      </TerminalModal>

      {/* Bridge Ingest Key Modal (60s TTL + 1-click Copy & Download .set UTF-16LE) */}
      <TerminalModal
        open={Boolean(revealedKey)}
        onClose={() => setRevealedKey(null)}
        title={`Ключ подключения моста MT5 #${revealedKey?.mt5Login ?? ""}`}
        size="md"
      >
        {revealedKey ? (
          <div className="flex flex-col gap-3">
            <div className="flex items-center gap-1.5 text-xs text-[var(--text-secondary)]">
              <ShieldCheck className="size-4 text-[var(--color-profit)]" />
              <span>
                Ключ скрывается автоматически через{" "}
                <strong className="font-mono text-[var(--text-primary)]">{revealedKey.secondsLeft}s</strong>
              </span>
            </div>
            <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5 font-mono text-xs break-all text-[var(--text-primary)]">
              {revealedKey.apiKey}
            </div>
            <div className="flex flex-wrap items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => {
                  void navigator.clipboard.writeText(revealedKey.apiKey);
                  setCopiedKey(true);
                  setTimeout(() => setCopiedKey(false), 1200);
                }}
                className="inline-flex h-8 items-center gap-1.5 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-3 text-xs font-medium text-[var(--text-primary)]"
              >
                {copiedKey ? <Check className="size-3.5 text-[var(--color-profit)]" /> : <Copy className="size-3.5" />}
                {copiedKey ? "Скопировано" : "Копировать ключ"}
              </button>
              <button
                type="button"
                onClick={() =>
                  setTwoFaAction({
                    kind: "download_set",
                    accountId: revealedKey.accountId,
                    accountLogin: revealedKey.mt5Login,
                  })
                }
                className="inline-flex h-8 items-center gap-1.5 rounded-[4px] bg-[var(--color-primary)] px-3 text-xs font-medium text-white"
              >
                <Download className="size-3.5" />
                Скачать готовый .set файл для MT5
              </button>
            </div>
          </div>
        ) : null}
      </TerminalModal>

      <TwoFactorChallenge
        open={Boolean(twoFaAction)}
        onClose={() => {
          setTwoFaAction(null);
          setTwoFaError(null);
        }}
        title={
          twoFaAction?.kind === "reveal"
            ? "Показать ключ подключения моста MT5"
            : twoFaAction?.kind === "download_set"
              ? "Скачать .set для MT5 (UTF-16LE)"
              : "Перевыпустить ключ моста MT5"
        }
        description="Действие записывается в Audit Log. Подтвердите через 2FA или Touch ID."
        loading={twoFaBusy}
        error={twoFaError}
        onVerify={execute2faBridgeAction}
      />

      <KillSwitchModal
        open={killSwitchOpen}
        onClose={() => setKillSwitchOpen(false)}
        brokers={brokers}
        accounts={accounts}
        robots={eaOnly}
      />

      <MultiBacktestCombinerModal open={combinerOpen} onClose={() => setCombinerOpen(false)} />

      <ConfirmDialog
        open={Boolean(deleteTarget)}
        onClose={() => setDeleteTarget(null)}
        title={
          deleteTarget?.is_bridge || deleteTarget?.robot_type === "BRIDGE"
            ? "Удалить мост MT5?"
            : "Удалить запись?"
        }
        description={
          deleteTarget?.is_bridge || deleteTarget?.robot_type === "BRIDGE"
            ? `Удалить мост «${deleteTarget?.name ?? ""}»? Привязанные торговые роботы (EA) потеряют телеметрию до повторного подключения моста. История сделок в Журнале сохранится.`
            : `Удалить «${deleteTarget?.name ?? ""}»? История сделок в Журнале сохранится.`
        }
        confirmLabel={
          deleteTarget?.is_bridge || deleteTarget?.robot_type === "BRIDGE" ? "Удалить мост" : "Удалить"
        }
        destructive
        onConfirm={handleDeleteRobot}
      />

      {ctxMenu.contextMenuNode}
    </div>
  );
}
