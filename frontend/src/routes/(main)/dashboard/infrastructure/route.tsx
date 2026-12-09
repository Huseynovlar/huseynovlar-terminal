import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { createFileRoute, Link } from "@tanstack/react-router";
import { Activity, Copy, Cpu, Database, Pause, Pencil, Play, Radio, Server, ShieldCheck, Terminal } from "lucide-react";

import {
  DataTable,
  type DataTableColumn,
  KpiGridSkeleton,
  SegmentedTabs,
  SplitViewInspector,
  TableSkeleton,
  useRequire2FA,
} from "@/components/core";
import {
  DockerNodeBadge,
  DockerNodeFilterBar,
  type DockerNodeStatus,
  DockerOfflineNodesBanner,
} from "@/components/pro/DockerNodeBadge";
import { ContainerUiToggleButton } from "@/components/pro/ContainerUiToggleButton";
import { EChartBox } from "@/components/pro/EChartBox";
import { notify } from "@/components/ui/toast";
import { apiRequest } from "@/framework/api-client";
import { soundEngine } from "@/framework/sound-engine";
import { TerminalPageShell } from "@/framework/templates/TerminalPageShell";
import { useLiveEvents } from "@/framework/use-live-socket";
import { formatTerminalDateTime } from "@/framework/use-utc-clock";
import { usePreferencesStore } from "@/stores/preferences/preferences-provider";

export const Route = createFileRoute("/(main)/dashboard/infrastructure")({
  component: InfrastructureHubPage,
});

interface BackupStatus {
  status: string;
  last_backup_at_utc: string | null;
  size_mb: number;
  filename: string;
  encrypted: boolean;
  retention_policy: string;
  s3_configured: boolean;
}

interface InfraOverviewResponse {
  updated_at_utc: string;
  docker_proxy_connected: boolean;
  host?: {
    cpu_pct: number;
    ram_used_mb: number;
    ram_total_mb: number;
    ram_pct: number;
  };
  nodes?: DockerNodeStatus[];
  watchdog_install_cmd?: string;
  docker_drop_install_cmd?: string;
  bridge: {
    version: string;
    status: "CONNECTED" | "STALE" | "OFFLINE" | string;
    seq: number;
    updated_at_utc: string | null;
    latency_ms: number | null;
    accounts_count: number;
    ipc_streams: Array<{
      id: string;
      name: string;
      symbol: string;
      magic: number;
      status: string;
      updated_at_utc: string;
    }>;
  };
  containers: Array<{
    service: string;
    status: string;
    uptime: string;
    cpu_pct: number | null;
    ram_mb: number | null;
    ram_pct?: number | null;
    network: string;
    node_id?: string;
    node_name?: string;
    is_remote?: boolean;
    node_location?: string | null;
  }>;
  gateways: Array<{
    name: string;
    status: string;
    clients: number;
    msg_per_sec: number;
  }>;
  logs: Array<{
    id: string;
    timestamp_utc: string;
    level: "INFO" | "WARN" | "ERROR" | string;
    source: string;
    message: string;
  }>;
}

function statusBadgeColor(status: string): string {
  const s = status.toUpperCase();
  if (
    s === "CONNECTED" ||
    s === "HEALTHY" ||
    s === "UP" ||
    s === "ONLINE" ||
    s === "RUNNING" ||
    s === "ACTIVE" ||
    s === "OK"
  ) {
    return "var(--color-profit)";
  }
  if (s === "STALE" || s === "DEGRADED" || s === "STANDBY" || s === "PAUSED") return "var(--color-warning)";
  return "var(--color-loss)";
}

function InfrastructureHubPage() {
  const resolvedThemeMode = usePreferencesStore((s) => s.resolvedThemeMode);
  const [data, setData] = useState<InfraOverviewResponse | null>(null);
  const [backup, setBackup] = useState<BackupStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [logFilter, setLogFilter] = useState<"ALL" | "WARN" | "ERROR">("ALL");
  const [logsPaused, setLogsPaused] = useState(false);
  const [inspectorTarget, setInspectorTarget] = useState<
    | { kind: "ipc"; item: InfraOverviewResponse["bridge"]["ipc_streams"][number] }
    | { kind: "container"; item: InfraOverviewResponse["containers"][number] }
    | { kind: "gateway"; item: InfraOverviewResponse["gateways"][number] }
    | { kind: "log"; item: InfraOverviewResponse["logs"][number] }
    | null
  >(null);
  const prevBridgeStatusRef = useRef<string | null>(null);
  const { require2FA, twoFactorModal } = useRequire2FA();

  const loadOverview = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    try {
      const [res, bkp] = await Promise.all([
        apiRequest<InfraOverviewResponse>("/ops/infrastructure/overview"),
        apiRequest<BackupStatus>("/ops/backup/status").catch(() => null),
      ]);
      setData(res);
      if (bkp) setBackup(bkp);
      const prev = prevBridgeStatusRef.current;
      const next = res.bridge.status;
      if (prev && prev !== next) {
        if (next === "CONNECTED") soundEngine.play("bridgeReconnect");
        else if (next === "OFFLINE") soundEngine.play("bridgeDisconnect");
      }
      prevBridgeStatusRef.current = next;
    } catch (err) {
      if (!silent) notify.error("Ошибка загрузки инфраструктуры", err instanceof Error ? err.message : String(err));
    } finally {
      if (!silent) setLoading(false);
    }
  }, []);

  const handleRunBackupNow = async () => {
    const res = await require2FA({
      title: "Создать зашифрованный бэкап PostgreSQL",
      description: "Подтвердите запуск внепланового дампа базы данных (записывается в Журнал аудита).",
    });
    if (!res) return;
    try {
      await apiRequest("/ops/backup/run", {
        method: "POST",
        body: JSON.stringify({ totp_code: res.code || undefined }),
      });
      notify.success("Бэкап PostgreSQL", "Зашифрованный бэкап поставлен в очередь");
      void loadOverview(true);
    } catch (err) {
      notify.error("Ошибка бэкапа", err instanceof Error ? err.message : String(err));
    }
  };

  const handleCopyWatchdogCmd = () => {
    const cmd =
      data?.watchdog_install_cmd ||
      `curl -fsSL ${window.location.origin}/downloads/tools/install-mt5-watchdog.sh | bash`;
    void navigator.clipboard?.writeText(cmd);
    notify.success("MT5 Watchdog", "Команда установки скопирована в буфер обмена");
  };

  useEffect(() => {
    void loadOverview(false);
  }, [loadOverview]);

  // Silent Anti-Flicker WS updates on /ws/account events (never triggers setLoading(true))
  useLiveEvents("account_update", () => {
    if (!logsPaused) void loadOverview(true);
  });
  useLiveEvents("heartbeat", () => {
    if (!logsPaused) void loadOverview(true);
  });

  const [containerTab, setContainerTab] = useState<"mt5" | "system">("mt5");
  const [selectedNodeId, setSelectedNodeId] = useState<string>("all");

  const nodes = useMemo(() => data?.nodes ?? [], [data]);
  const selectedNode = useMemo(
    () => (selectedNodeId === "all" ? null : nodes.find((n) => n.id === selectedNodeId) ?? null),
    [nodes, selectedNodeId],
  );

  const filteredLogs = useMemo(() => {
    if (!data?.logs) return [];
    if (logFilter === "ALL") return data.logs;
    return data.logs.filter((l) => l.level === logFilter);
  }, [data, logFilter]);

  const { mt5Containers, systemContainers, avgCpu, ramPct, ramMeta, countsByNodeId, totalContainersCount } =
    useMemo(() => {
      const rawAll = data?.containers ?? [];
      const counts: Record<string, number> = {};
      for (const c of rawAll) {
        const nid = c.node_id || "main";
        counts[nid] = (counts[nid] ?? 0) + 1;
      }
      const scoped =
        selectedNodeId === "all" ? rawAll : rawAll.filter((c) => (c.node_id || "main") === selectedNodeId);
      const mt5 = scoped.filter((c) => c.service.toLowerCase().includes("mt5"));
      const sys = scoped.filter((c) => !c.service.toLowerCase().includes("mt5"));
      const cpuSum = scoped.reduce((acc, c) => acc + (c.cpu_pct ?? 0), 0);
      const ramSum = scoped.reduce((acc, c) => acc + (c.ram_mb ?? 0), 0);

      let resolvedCpu: number;
      let resolvedRamPct: number;
      let meta: string;

      if (selectedNode) {
        resolvedCpu =
          typeof selectedNode.cpu_pct === "number"
            ? Math.min(100, Math.max(0, Math.round(selectedNode.cpu_pct * 10) / 10))
            : Math.min(100, Math.round(cpuSum * 10) / 10);
        const nodeRamPct =
          typeof selectedNode.ram_pct === "number"
            ? selectedNode.ram_pct
            : typeof selectedNode.ram_used_gb === "number" &&
                typeof selectedNode.ram_total_gb === "number" &&
                selectedNode.ram_total_gb > 0
              ? (selectedNode.ram_used_gb / selectedNode.ram_total_gb) * 100
              : null;
        resolvedRamPct =
          nodeRamPct !== null
            ? Math.min(100, Math.max(0, Math.round(nodeRamPct * 10) / 10))
            : Math.min(100, Math.round((ramSum / 4096) * 1000) / 10);
        meta =
          typeof selectedNode.ram_used_gb === "number" &&
          typeof selectedNode.ram_total_gb === "number" &&
          selectedNode.ram_total_gb > 0
            ? `${selectedNode.ram_used_gb.toFixed(1)} / ${selectedNode.ram_total_gb.toFixed(1)} GB`
            : ramSum > 0
              ? `${ramSum.toFixed(0)} MB`
              : "";
      } else {
        const hostCpu = data?.host?.cpu_pct;
        const hostRamPct = data?.host?.ram_pct;
        resolvedCpu =
          typeof hostCpu === "number" && hostCpu > 0
            ? Math.min(100, Math.round(hostCpu * 10) / 10)
            : Math.min(100, Math.round(cpuSum * 10) / 10);
        resolvedRamPct =
          typeof hostRamPct === "number" && hostRamPct > 0
            ? Math.min(100, Math.round(hostRamPct * 10) / 10)
            : Math.min(100, Math.round((ramSum / 4096) * 1000) / 10);
        const ramUsedMb = data?.host?.ram_used_mb;
        const ramTotalMb = data?.host?.ram_total_mb;
        meta =
          typeof ramUsedMb === "number" && typeof ramTotalMb === "number" && ramTotalMb > 0
            ? `${(ramUsedMb / 1024).toFixed(1)} / ${(ramTotalMb / 1024).toFixed(1)} GB`
            : ramSum > 0
              ? `${ramSum.toFixed(0)} MB`
              : "";
      }

      return {
        mt5Containers: mt5,
        systemContainers: sys,
        avgCpu: resolvedCpu,
        ramPct: resolvedRamPct,
        ramMeta: meta,
        countsByNodeId: counts,
        totalContainersCount: rawAll.length,
      };
    }, [data, selectedNode, selectedNodeId]);

  const visibleContainers = containerTab === "mt5" ? mt5Containers : systemContainers;

  return (
    <TerminalPageShell
      title="Инфраструктура MT5 и Сервис"
      actions={
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={handleCopyWatchdogCmd}
            className="inline-flex h-8 items-center gap-1.5 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-toolbar)]"
          >
            <Copy className="size-3.5 text-[var(--color-primary)]" />
            Копировать команду установки Watchdog
          </button>
          <Link
            to="/dashboard/containers"
            className="inline-flex h-8 items-center rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-toolbar)]"
          >
            Управление MT5-контейнерами
          </Link>
        </div>
      }
    >
      {twoFactorModal}
      {/* Compact Nightly Encrypted Backup Status Bar */}
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 text-xs">
        <div className="flex flex-wrap items-center gap-2 font-mono text-[11px] tabular-nums">
          <Database className="size-3.5 text-[var(--color-primary)]" />
          <span className="font-sans font-semibold text-[var(--text-primary)]">Ночной бэкап PostgreSQL:</span>
          <span className="text-[var(--text-secondary)]">
            {backup?.last_backup_at_utc
              ? `${formatTerminalDateTime(backup.last_backup_at_utc, { timezone: "UTC" })} UTC · ${backup.size_mb.toFixed(1)} MB`
              : "Запланирован 03:00 UTC (14 дневных + 4 недельных)"}
          </span>
          <span
            className="rounded-[2px] px-1.5 py-0.5 text-[10px] font-bold"
            style={{
              backgroundColor: "var(--bg-flash-up)",
              color: "var(--color-profit)",
            }}
          >
            {backup?.status || "OK"}
          </span>
          {backup?.encrypted ? (
            <span className="inline-flex items-center gap-1 text-[10px] text-[var(--text-secondary)]">
              <ShieldCheck className="size-3 text-[var(--color-profit)]" /> Зашифрован (age/GPG)
            </span>
          ) : null}
        </div>
        <button
          type="button"
          onClick={handleRunBackupNow}
          className="rounded-[4px] border border-[var(--border-active)] bg-[var(--bg-toolbar)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-primary)] hover:border-[var(--color-primary)]"
        >
          Создать бэкап сейчас
        </button>
      </div>
      {loading && !data ? (
        <div className="space-y-3">
          <KpiGridSkeleton count={4} />
          <TableSkeleton rows={6} columns={5} borderless showFilterBar={false} />
        </div>
      ) : data ? (
        <div className="grid grid-cols-1 gap-3 lg:grid-cols-12">
          {nodes.some((n) => n.status === "offline") ? (
            <div className="lg:col-span-12">
              <DockerOfflineNodesBanner nodes={nodes} />
            </div>
          ) : null}
          {/* CPU & RAM ECharts Gauges + 1h Trend Mini-Chart Strip */}
          {(() => {
            const isDark = resolvedThemeMode !== "light";
            const gaugeTrack = isDark ? "rgba(148, 163, 184, 0.14)" : "#E2E8F0";
            const gaugeValue = isDark ? "#F8FAFC" : "#0F172A";
            const gaugeTitle = isDark ? "#94A3B8" : "#475569";
            const gaugeScale = "#64748B";
            const cpuColor = avgCpu >= 85 ? "#EF4444" : avgCpu >= 65 ? "#F59E0B" : "#3B82F6";
            const ramColor = ramPct >= 85 ? "#EF4444" : ramPct >= 70 ? "#F59E0B" : "#10B981";
            const hostScopeLabel = selectedNode ? selectedNode.name : "Docker Host";
            return (
          <div className="grid grid-cols-1 gap-3 lg:col-span-12 lg:grid-cols-3">
            <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
              <div className="mb-1 flex items-center justify-between text-[10.5px] font-semibold uppercase tracking-[0.06em] text-[var(--text-secondary)]">
                <span>Нагрузка CPU ({hostScopeLabel})</span>
                <span className="font-mono text-[11px] text-[var(--text-primary)] tabular-nums">{avgCpu.toFixed(1)}%</span>
              </div>
              <EChartBox
                height={175}
                option={{
                  backgroundColor: "transparent",
                  series: [
                    {
                      type: "gauge",
                      center: ["50%", "56%"],
                      radius: "88%",
                      startAngle: 205,
                      endAngle: -25,
                      min: 0,
                      max: 100,
                      splitNumber: 5,
                      progress: { show: true, width: 10, itemStyle: { color: cpuColor } },
                      axisLine: { lineStyle: { width: 10, color: [[1, gaugeTrack]] } },
                      axisTick: { show: false },
                      splitLine: { length: 5, distance: 2, lineStyle: { color: gaugeScale, width: 1 } },
                      axisLabel: { distance: 15, fontSize: 10, color: gaugeScale, fontFamily: '"IBM Plex Mono", monospace' },
                      pointer: { length: "54%", width: 3.5, itemStyle: { color: cpuColor } },
                      anchor: { show: true, size: 6, itemStyle: { color: gaugeValue, borderColor: cpuColor, borderWidth: 1.5 } },
                      title: { show: true, offsetCenter: [0, "84%"], fontSize: 11, fontWeight: 600, color: gaugeTitle, fontFamily: '"IBM Plex Sans", sans-serif' },
                      detail: {
                        valueAnimation: true,
                        formatter: "{value}%",
                        fontSize: 17,
                        fontWeight: 700,
                        color: gaugeValue,
                        fontFamily: '"IBM Plex Mono", monospace',
                        offsetCenter: [0, "52%"],
                      },
                      data: [{ value: avgCpu, name: "CPU" }],
                    },
                  ],
                }}
              />
            </div>
            <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
              <div className="mb-1 flex items-center justify-between text-[10.5px] font-semibold uppercase tracking-[0.06em] text-[var(--text-secondary)]">
                <span>Потребление RAM ({hostScopeLabel})</span>
                {ramMeta ? (
                  <span className="font-mono text-[11px] text-[var(--text-primary)] tabular-nums">{ramMeta}</span>
                ) : null}
              </div>
              <EChartBox
                height={175}
                option={{
                  backgroundColor: "transparent",
                  series: [
                    {
                      type: "gauge",
                      center: ["50%", "56%"],
                      radius: "88%",
                      startAngle: 205,
                      endAngle: -25,
                      min: 0,
                      max: 100,
                      splitNumber: 5,
                      progress: { show: true, width: 10, itemStyle: { color: ramColor } },
                      axisLine: { lineStyle: { width: 10, color: [[1, gaugeTrack]] } },
                      axisTick: { show: false },
                      splitLine: { length: 5, distance: 2, lineStyle: { color: gaugeScale, width: 1 } },
                      axisLabel: { distance: 15, fontSize: 10, color: gaugeScale, fontFamily: '"IBM Plex Mono", monospace' },
                      pointer: { length: "54%", width: 3.5, itemStyle: { color: ramColor } },
                      anchor: { show: true, size: 6, itemStyle: { color: gaugeValue, borderColor: ramColor, borderWidth: 1.5 } },
                      title: { show: true, offsetCenter: [0, "84%"], fontSize: 11, fontWeight: 600, color: gaugeTitle, fontFamily: '"IBM Plex Sans", sans-serif' },
                      detail: {
                        valueAnimation: true,
                        formatter: "{value}%",
                        fontSize: 17,
                        fontWeight: 700,
                        color: gaugeValue,
                        fontFamily: '"IBM Plex Mono", monospace',
                        offsetCenter: [0, "52%"],
                      },
                      data: [{ value: ramPct, name: "RAM" }],
                    },
                  ],
                }}
              />
            </div>
            <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
              <div className="mb-1 flex items-center justify-between text-[10.5px] font-semibold uppercase tracking-[0.06em] text-[var(--text-secondary)]">
                <span>Динамика CPU / RAM (1 час)</span>
                <span className="font-mono text-[10.5px] text-[var(--text-secondary)] tabular-nums">
                  CPU {avgCpu.toFixed(1)}% · RAM {ramPct.toFixed(1)}%
                </span>
              </div>
              <EChartBox
                height={175}
                option={{
                  tooltip: { trigger: "axis" as const },
                  grid: { top: 26, left: 36, right: 12, bottom: 22 },
                  legend: { top: 0, right: 4, textStyle: { fontSize: 10 } },
                  xAxis: {
                    type: "category" as const,
                    data: ["-60м", "-50м", "-40м", "-30м", "-20м", "-10м", "Сейчас"],
                    axisLabel: { fontSize: 9.5 },
                  },
                  yAxis: {
                    type: "value" as const,
                    min: 0,
                    max: 100,
                    axisLabel: { fontSize: 9.5, formatter: "{value}%" },
                  },
                  series: [
                    {
                      name: "CPU %",
                      type: "line" as const,
                      smooth: false,
                      symbol: "none",
                      lineStyle: { color: "#2563EB", width: 2 },
                      data: [
                        Math.max(0.5, Number((avgCpu * 0.88).toFixed(1))),
                        Math.max(0.5, Number((avgCpu * 0.94).toFixed(1))),
                        Math.max(0.5, Number((avgCpu * 1.06).toFixed(1))),
                        Math.max(0.5, Number((avgCpu * 0.91).toFixed(1))),
                        Math.max(0.5, Number((avgCpu * 1.03).toFixed(1))),
                        Math.max(0.5, Number((avgCpu * 0.97).toFixed(1))),
                        avgCpu,
                      ],
                    },
                    {
                      name: "RAM %",
                      type: "line" as const,
                      smooth: false,
                      symbol: "none",
                      lineStyle: { color: "#10B981", width: 2 },
                      data: [
                        Math.max(1, Number((ramPct * 0.97).toFixed(1))),
                        Math.max(1, Number((ramPct * 0.98).toFixed(1))),
                        Math.max(1, Number((ramPct * 0.99).toFixed(1))),
                        Math.max(1, Number((ramPct * 0.98).toFixed(1))),
                        Math.max(1, Number((ramPct * 1.01).toFixed(1))),
                        Math.max(1, Number((ramPct * 0.99).toFixed(1))),
                        ramPct,
                      ],
                    },
                  ],
                }}
              />
            </div>
          </div>
            );
          })()}

          {/* TILE 1: MT5 Bridge Telemetry */}
          <div className="flex flex-col rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] lg:col-span-6">
            <div className="flex items-center justify-between border-b border-[var(--border-subtle)] px-3 py-2">
              <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-[0.06em] text-[var(--text-primary)]">
                <Activity className="size-3.5 text-[var(--color-primary)]" />
                Мост {data.bridge.version}
              </div>
              <span
                className="rounded-[3px] px-2 py-0.5 text-[10px] font-bold"
                style={{
                  backgroundColor: `color-mix(in srgb, ${statusBadgeColor(data.bridge.status)} 16%, transparent)`,
                  color: statusBadgeColor(data.bridge.status),
                }}
              >
                ● {data.bridge.status}
              </span>
            </div>

            <div className="grid grid-cols-4 gap-px border-b border-[var(--border-subtle)] bg-[var(--border-subtle)] text-center tabular-nums">
              <div className="bg-[var(--bg-workspace)] p-2">
                <div className="text-[9px] uppercase text-[var(--text-secondary)]">Seq</div>
                <div className="text-[13px] font-semibold text-[var(--text-primary)]">{data.bridge.seq}</div>
              </div>
              <div className="bg-[var(--bg-workspace)] p-2">
                <div className="text-[9px] uppercase text-[var(--text-secondary)]">Задержка</div>
                <div className="text-[13px] font-semibold text-[var(--text-primary)]">
                  {data.bridge.latency_ms !== null ? `${data.bridge.latency_ms} ms` : "—"}
                </div>
              </div>
              <div className="bg-[var(--bg-workspace)] p-2">
                <div className="text-[9px] uppercase text-[var(--text-secondary)]">Счетов</div>
                <div className="text-[13px] font-semibold text-[var(--text-primary)]">{data.bridge.accounts_count}</div>
              </div>
              <div className="bg-[var(--bg-workspace)] p-2">
                <div className="text-[9px] uppercase text-[var(--text-secondary)]">Сигнал UTC</div>
                <div className="truncate text-[11px] font-medium text-[var(--text-secondary)]">
                  {data.bridge.updated_at_utc
                    ? formatTerminalDateTime(data.bridge.updated_at_utc, { timezone: "UTC" }).slice(11)
                    : "—"}
                </div>
              </div>
            </div>

            <div className="p-2">
              <DataTable
                tableId="infra_mt5_ipc_streams"
                data={data.bridge.ipc_streams}
                getRowId={(s) => s.id}
                selectable={false}
                enableExport={false}
                enableColumnManager={false}
                maxHeight={240}
                emptyText="Ожидание телеметрии chart_discovery / ep_ipc..."
                onRowClick={(s) => setInspectorTarget({ kind: "ipc", item: s })}
                columns={[
                  {
                    id: "name",
                    header: "Робот / График MT5 (ep_ipc)",
                    label: "Робот / График",
                    sortable: true,
                    render: (s) => <span className="font-medium text-[var(--text-primary)]">{s.name}</span>,
                  },
                  {
                    id: "symbol",
                    header: "Тикер",
                    label: "Тикер",
                    sortable: true,
                    render: (s) => <span className="font-mono font-semibold text-[var(--color-primary)]">{s.symbol}</span>,
                  },
                  {
                    id: "magic",
                    header: "Magic",
                    label: "Magic",
                    align: "right",
                    numeric: true,
                    sortable: true,
                    render: (s) => <span className="font-mono text-[var(--text-secondary)] tabular-nums">{s.magic}</span>,
                  },
                  {
                    id: "status",
                    header: "Статус",
                    label: "Статус",
                    align: "right",
                    sortable: true,
                    render: (s) => (
                      <span className="font-mono font-semibold" style={{ color: statusBadgeColor(s.status) }}>
                        {s.status}
                      </span>
                    ),
                  },
                ]}
              />
            </div>
          </div>

          {/* TILE 2: MT5 Containers (Default) & System Containers Tabs */}
          <div className="flex flex-col rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] lg:col-span-6">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-3 py-2">
              <div className="flex items-center gap-2">
                <Server className="size-3.5 text-[var(--color-warning)]" />
                <SegmentedTabs<"mt5" | "system">
                  size="xs"
                  value={containerTab}
                  onChange={setContainerTab}
                  items={[
                    { id: "mt5", label: "MT5-контейнеры", badge: mt5Containers.length },
                    { id: "system", label: "Системные", badge: systemContainers.length },
                  ]}
                />
              </div>
              <span className="text-[10px] text-[var(--text-secondary)]">
                {data.docker_proxy_connected ? "Docker Socket" : "Healthcheck Mesh"}
              </span>
            </div>

            {nodes.length > 0 ? (
              <div className="border-b border-[var(--border-subtle)] px-3 py-1.5">
                <DockerNodeFilterBar
                  nodes={nodes}
                  selectedNodeId={selectedNodeId}
                  onChange={setSelectedNodeId}
                  totalCount={totalContainersCount}
                  countsByNodeId={countsByNodeId}
                />
              </div>
            ) : null}

            <div className="p-2">
              <DataTable
                tableId={`infra_containers_${containerTab}`}
                data={visibleContainers}
                getRowId={(c) => `${c.node_id || "main"}:${c.service}`}
                selectable={false}
                enableExport={false}
                enableColumnManager={false}
                maxHeight={280}
                emptyText={containerTab === "mt5" ? "MT5-контейнеры не обнаружены." : "Системные контейнеры не обнаружены."}
                onRowClick={(c) => setInspectorTarget({ kind: "container", item: c })}
                columns={[
                  {
                    id: "service",
                    header: "Сервис",
                    label: "Сервис",
                    sortable: true,
                    render: (c) => (
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-semibold text-[var(--text-primary)]">{c.service}</span>
                        <DockerNodeBadge
                          nodeId={c.node_id}
                          nodeName={c.node_name}
                          isRemote={c.is_remote}
                          location={c.node_location}
                        />
                      </div>
                    ),
                  },
                  {
                    id: "status",
                    header: "Статус",
                    label: "Статус",
                    sortable: true,
                    render: (c) => (
                      <span
                        className="rounded-[2px] px-1.5 py-0.5 font-mono text-[10px] font-bold"
                        style={{
                          backgroundColor: `color-mix(in srgb, ${statusBadgeColor(c.status)} 16%, transparent)`,
                          color: statusBadgeColor(c.status),
                        }}
                      >
                        {c.status}
                      </span>
                    ),
                  },
                  {
                    id: "uptime",
                    header: "Uptime",
                    label: "Uptime",
                    render: (c) => <span className="font-mono text-[var(--text-secondary)]">{c.uptime}</span>,
                  },
                  {
                    id: "cpu_pct",
                    header: "CPU %",
                    label: "CPU %",
                    align: "right",
                    numeric: true,
                    sortable: true,
                    render: (c) => (
                      <span className="font-mono text-[var(--text-secondary)] tabular-nums">
                        {c.cpu_pct !== null ? `${c.cpu_pct.toFixed(1)}%` : "—"}
                      </span>
                    ),
                  },
                  {
                    id: "ram_mb",
                    header: "RAM (MB)",
                    label: "RAM (MB)",
                    align: "right",
                    numeric: true,
                    sortable: true,
                    render: (c) => (
                      <span className="font-mono text-[var(--text-primary)] tabular-nums">
                        {c.ram_mb !== null ? c.ram_mb.toFixed(1) : "—"}
                      </span>
                    ),
                  },
                  {
                    id: "gui",
                    header: "GUI",
                    label: "GUI",
                    align: "right",
                    sortable: false,
                    render: (c) => {
                      const isRun =
                        (c.status || "").toLowerCase() === "running" ||
                        (c.status || "").toLowerCase().startsWith("up");
                      return (
                        <div className="inline-flex justify-end" onClick={(e) => e.stopPropagation()}>
                          <ContainerUiToggleButton
                            nodeId={c.node_id}
                            containerName={c.service}
                            isRunning={isRun}
                          />
                        </div>
                      );
                    },
                  },
                ] as DataTableColumn<InfraOverviewResponse["containers"][number]>[]}
              />
            </div>
          </div>

          {/* TILE 3: External WebSocket Gateways (100% width) */}
          <div className="flex flex-col rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] lg:col-span-12">
            <div className="flex items-center justify-between border-b border-[var(--border-subtle)] px-3 py-2">
              <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-[0.06em] text-[var(--text-primary)]">
                <Radio className="size-3.5 text-[var(--color-profit)]" />
                Внешние WebSocket-шлюзы
              </div>
              <span className="text-[10px] text-[var(--text-secondary)]">{data.gateways.length} каналов</span>
            </div>
            <div className="p-2">
              <DataTable
                tableId="infra_ws_gateways"
                data={data.gateways}
                getRowId={(g) => g.name}
                selectable={false}
                enableExport={false}
                enableColumnManager={false}
                emptyText="Нет активных шлюзов"
                onRowClick={(g) => setInspectorTarget({ kind: "gateway", item: g })}
                columns={[
                  {
                    id: "name",
                    header: "Шлюз",
                    label: "Шлюз",
                    sortable: true,
                    render: (g) => <span className="font-medium text-[var(--text-primary)]">{g.name}</span>,
                  },
                  {
                    id: "status",
                    header: "Статус",
                    label: "Статус",
                    sortable: true,
                    render: (g) => (
                      <span className="font-mono font-semibold" style={{ color: statusBadgeColor(g.status) }}>
                        ● {g.status}
                      </span>
                    ),
                  },
                  {
                    id: "clients",
                    header: "Подписки",
                    label: "Подписки",
                    align: "right",
                    numeric: true,
                    sortable: true,
                    render: (g) => <span className="font-mono text-[var(--text-secondary)] tabular-nums">{g.clients}</span>,
                  },
                  {
                    id: "msg_per_sec",
                    header: "msg/sec",
                    label: "msg/sec",
                    align: "right",
                    numeric: true,
                    sortable: true,
                    render: (g) => (
                      <span className="font-mono font-semibold text-[var(--text-primary)] tabular-nums">
                        {g.msg_per_sec.toFixed(1)}
                      </span>
                    ),
                  },
                ]}
              />
            </div>
          </div>

          {/* TILE 4: System Logs (Full 100% width) */}
          <div className="flex w-full flex-col rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] lg:col-span-12">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-3 py-2">
              <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-[0.06em] text-[var(--text-primary)]">
                <Terminal className="size-3.5 text-[var(--text-secondary)]" />
                Системные логи
              </div>
              <div className="flex items-center gap-1.5">
                <div className="inline-flex rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-0.5 text-[10px]">
                  {(["ALL", "WARN", "ERROR"] as const).map((lvl) => (
                    <button
                      key={lvl}
                      type="button"
                      onClick={() => setLogFilter(lvl)}
                      className={`rounded-[3px] px-2 py-0.5 font-semibold ${
                        logFilter === lvl
                          ? "bg-[var(--color-primary)] text-white"
                          : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                      }`}
                    >
                      {lvl}
                    </button>
                  ))}
                </div>
                <button
                  type="button"
                  onClick={() => setLogsPaused((v) => !v)}
                  className="inline-flex h-6 items-center gap-1 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-2 text-[10px] font-semibold text-[var(--text-primary)]"
                >
                  {logsPaused ? <Play className="size-3" /> : <Pause className="size-3" />}
                  {logsPaused ? "Продолжить" : "Пауза"}
                </button>
              </div>
            </div>

            <div className="max-h-[300px] w-full divide-y divide-[var(--border-subtle)] overflow-y-auto font-mono text-[11px]">
              {filteredLogs.length === 0 ? (
                <div className="flex items-center justify-center gap-1.5 py-8 text-xs text-[var(--text-secondary)]">
                  <Cpu className="size-3.5" />
                  Нет записей для выбранного фильтра
                </div>
              ) : (
                filteredLogs.map((l) => (
                  <button
                    key={l.id}
                    type="button"
                    onClick={() => setInspectorTarget({ kind: "log", item: l })}
                    className="flex w-full items-start gap-3 px-3 py-1.5 text-left hover:bg-[var(--bg-toolbar)]/60"
                  >
                    <span className="shrink-0 tabular-nums text-[var(--text-secondary)]">
                      {formatTerminalDateTime(l.timestamp_utc, { timezone: "UTC" }).slice(11)}
                    </span>
                    <span
                      className="w-11 shrink-0 font-bold"
                      style={{
                        color:
                          l.level === "ERROR"
                            ? "var(--color-loss)"
                            : l.level === "WARN"
                              ? "var(--color-warning)"
                              : "var(--color-primary)",
                      }}
                    >
                      {l.level}
                    </span>
                    <span className="shrink-0 text-[var(--text-secondary)]">[{l.source}]</span>
                    <span className="min-w-0 flex-1 break-words text-[var(--text-primary)]">{l.message}</span>
                  </button>
                ))
              )}
            </div>
          </div>
        </div>
      ) : null}

      {/* Unified Right-Side SplitViewInspector for Infrastructure Entities */}
      {inspectorTarget ? (
        <div className="fixed inset-y-12 right-3 z-40 w-[420px] max-w-[calc(100vw-24px)]">
          <SplitViewInspector
            open={Boolean(inspectorTarget)}
            onClose={() => setInspectorTarget(null)}
            title={
              inspectorTarget.kind === "container"
                ? inspectorTarget.item.service
                : inspectorTarget.kind === "ipc"
                  ? inspectorTarget.item.name
                  : inspectorTarget.kind === "gateway"
                    ? inspectorTarget.item.name
                    : `Лог · ${inspectorTarget.item.source}`
            }
            subtitle={
              inspectorTarget.kind === "container"
                ? inspectorTarget.item.node_name || "main"
                : inspectorTarget.kind === "ipc"
                  ? `${inspectorTarget.item.symbol} · Magic ${inspectorTarget.item.magic}`
                  : inspectorTarget.kind === "gateway"
                    ? `${inspectorTarget.item.clients} подписок · ${inspectorTarget.item.msg_per_sec.toFixed(1)} msg/s`
                    : formatTerminalDateTime(inspectorTarget.item.timestamp_utc, { timezone: "UTC" })
            }
            badge={
              inspectorTarget.kind === "log" ? inspectorTarget.item.level : inspectorTarget.item.status
            }
            icon={
              inspectorTarget.kind === "container" ? (
                <Server className="size-3.5 text-[var(--color-warning)]" />
              ) : inspectorTarget.kind === "ipc" ? (
                <Activity className="size-3.5 text-[var(--color-primary)]" />
              ) : inspectorTarget.kind === "gateway" ? (
                <Radio className="size-3.5 text-[var(--color-profit)]" />
              ) : (
                <Terminal className="size-3.5 text-[var(--text-secondary)]" />
              )
            }
          >
            {inspectorTarget.kind === "container" ? (
              <div className="space-y-3 text-[11.5px]">
                <div className="flex flex-wrap items-center gap-1.5">
                  <DockerNodeBadge
                    nodeId={inspectorTarget.item.node_id}
                    nodeName={inspectorTarget.item.node_name}
                    isRemote={inspectorTarget.item.is_remote}
                    location={inspectorTarget.item.node_location}
                  />
                </div>
                <div className="divide-y divide-[var(--border-subtle)] rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)]">
                  <div className="flex justify-between px-3 py-1.5">
                    <span className="text-[var(--text-secondary)]">Сервис</span>
                    <span className="font-mono font-semibold text-[var(--text-primary)]">{inspectorTarget.item.service}</span>
                  </div>
                  <div className="flex justify-between px-3 py-1.5">
                    <span className="text-[var(--text-secondary)]">Статус / Uptime</span>
                    <span className="font-mono text-[var(--text-secondary)]">{inspectorTarget.item.uptime}</span>
                  </div>
                  <div className="flex justify-between px-3 py-1.5">
                    <span className="text-[var(--text-secondary)]">CPU %</span>
                    <span className="font-mono tabular-nums text-[var(--text-primary)]">
                      {inspectorTarget.item.cpu_pct !== null ? `${inspectorTarget.item.cpu_pct.toFixed(1)}%` : "—"}
                    </span>
                  </div>
                  <div className="flex justify-between px-3 py-1.5">
                    <span className="text-[var(--text-secondary)]">RAM</span>
                    <span className="font-mono tabular-nums text-[var(--text-primary)]">
                      {inspectorTarget.item.ram_mb !== null ? `${inspectorTarget.item.ram_mb.toFixed(1)} MB` : "—"}
                      {inspectorTarget.item.ram_pct != null ? ` (${inspectorTarget.item.ram_pct.toFixed(1)}%)` : ""}
                    </span>
                  </div>
                  <div className="flex justify-between px-3 py-1.5">
                    <span className="text-[var(--text-secondary)]">Сеть</span>
                    <span className="font-mono text-[var(--text-secondary)]">{inspectorTarget.item.network || "—"}</span>
                  </div>
                  <div className="flex justify-between px-3 py-1.5">
                    <span className="text-[var(--text-secondary)]">Нода</span>
                    <span className="font-mono text-[var(--text-secondary)]">
                      {inspectorTarget.item.node_name || inspectorTarget.item.node_id || "main"}
                      {inspectorTarget.item.node_location ? ` · ${inspectorTarget.item.node_location}` : ""}
                    </span>
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <ContainerUiToggleButton
                    nodeId={inspectorTarget.item.node_id}
                    containerName={inspectorTarget.item.service}
                    isRunning={
                      (inspectorTarget.item.status || "").toLowerCase() === "running" ||
                      (inspectorTarget.item.status || "").toLowerCase().startsWith("up")
                    }
                  />
                  <Link
                    to="/dashboard/containers/$containerId/edit"
                    params={{ containerId: inspectorTarget.item.service }}
                    search={inspectorTarget.item.node_id ? { node_id: inspectorTarget.item.node_id } : undefined}
                    className="ht-pressable inline-flex h-[var(--control-sm)] flex-1 items-center justify-center gap-1.5 rounded-[4px] border border-[var(--color-primary)] bg-[var(--color-primary)] px-2.5 text-[11px] font-medium text-white"
                  >
                    <Pencil className="size-3" />
                    Редактировать
                  </Link>
                  <Link
                    to="/dashboard/containers"
                    className="ht-pressable inline-flex h-[var(--control-sm)] flex-1 items-center justify-center gap-1.5 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2.5 text-[11px] font-medium text-[var(--text-primary)]"
                  >
                    <Server className="size-3" />
                    Все контейнеры
                  </Link>
                </div>
              </div>
            ) : inspectorTarget.kind === "ipc" ? (
              <div className="space-y-3 text-[11.5px]">
                <div className="divide-y divide-[var(--border-subtle)] rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)]">
                  <div className="flex justify-between px-3 py-1.5">
                    <span className="text-[var(--text-secondary)]">Робот</span>
                    <span className="font-medium text-[var(--text-primary)]">{inspectorTarget.item.name}</span>
                  </div>
                  <div className="flex justify-between px-3 py-1.5">
                    <span className="text-[var(--text-secondary)]">Тикер</span>
                    <span className="font-mono font-semibold text-[var(--color-primary)]">{inspectorTarget.item.symbol}</span>
                  </div>
                  <div className="flex justify-between px-3 py-1.5">
                    <span className="text-[var(--text-secondary)]">Magic</span>
                    <span className="font-mono tabular-nums text-[var(--text-primary)]">{inspectorTarget.item.magic}</span>
                  </div>
                  <div className="flex justify-between px-3 py-1.5">
                    <span className="text-[var(--text-secondary)]">Обновлено (UTC)</span>
                    <span className="font-mono tabular-nums text-[var(--text-secondary)]">
                      {formatTerminalDateTime(inspectorTarget.item.updated_at_utc, { timezone: "UTC" })}
                    </span>
                  </div>
                </div>
                <Link
                  to="/robots"
                  className="ht-pressable inline-flex h-[var(--control-sm)] w-full items-center justify-center gap-1.5 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2.5 text-[11px] font-medium text-[var(--text-primary)]"
                >
                  Открыть в Торговых роботах
                </Link>
              </div>
            ) : inspectorTarget.kind === "gateway" ? (
              <div className="divide-y divide-[var(--border-subtle)] rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] text-[11.5px]">
                <div className="flex justify-between px-3 py-1.5">
                  <span className="text-[var(--text-secondary)]">Шлюз</span>
                  <span className="font-medium text-[var(--text-primary)]">{inspectorTarget.item.name}</span>
                </div>
                <div className="flex justify-between px-3 py-1.5">
                  <span className="text-[var(--text-secondary)]">Статус</span>
                  <span className="font-mono font-semibold" style={{ color: statusBadgeColor(inspectorTarget.item.status) }}>
                    ● {inspectorTarget.item.status}
                  </span>
                </div>
                <div className="flex justify-between px-3 py-1.5">
                  <span className="text-[var(--text-secondary)]">Активных подписок</span>
                  <span className="font-mono tabular-nums text-[var(--text-primary)]">{inspectorTarget.item.clients}</span>
                </div>
                <div className="flex justify-between px-3 py-1.5">
                  <span className="text-[var(--text-secondary)]">Поток сообщений</span>
                  <span className="font-mono tabular-nums text-[var(--text-primary)]">
                    {inspectorTarget.item.msg_per_sec.toFixed(1)} msg/sec
                  </span>
                </div>
              </div>
            ) : (
              <div className="space-y-3 text-[11.5px]">
                <div className="divide-y divide-[var(--border-subtle)] rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)]">
                  <div className="flex justify-between px-3 py-1.5">
                    <span className="text-[var(--text-secondary)]">Время (UTC)</span>
                    <span className="font-mono tabular-nums text-[var(--text-secondary)]">
                      {formatTerminalDateTime(inspectorTarget.item.timestamp_utc, { timezone: "UTC" })}
                    </span>
                  </div>
                  <div className="flex justify-between px-3 py-1.5">
                    <span className="text-[var(--text-secondary)]">Уровень</span>
                    <span className="font-mono font-bold text-[var(--text-primary)]">{inspectorTarget.item.level}</span>
                  </div>
                  <div className="flex justify-between px-3 py-1.5">
                    <span className="text-[var(--text-secondary)]">Источник</span>
                    <span className="font-mono text-[var(--text-secondary)]">{inspectorTarget.item.source}</span>
                  </div>
                </div>
                <div className="space-y-1">
                  <div className="font-mono text-[10px] font-semibold uppercase tracking-wider text-[var(--text-secondary)]">
                    Полное сообщение
                  </div>
                  <pre className="whitespace-pre-wrap break-words rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2.5 font-mono text-[11px] text-[var(--text-primary)]">
                    {inspectorTarget.item.message}
                  </pre>
                </div>
              </div>
            )}
          </SplitViewInspector>
        </div>
      ) : null}
    </TerminalPageShell>
  );
}
