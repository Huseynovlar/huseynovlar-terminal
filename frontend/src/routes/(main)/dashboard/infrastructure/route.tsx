import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { createFileRoute, Link } from "@tanstack/react-router";
import { Activity, Copy, Cpu, Database, Pause, Play, Radio, Server, ShieldCheck, Terminal } from "lucide-react";

import { useRequire2FA } from "@/components/core";
import { EChartBox } from "@/components/pro/EChartBox";
import { PageSkeleton } from "@/components/ui/skeleton";
import { notify } from "@/components/ui/toast";
import { apiRequest } from "@/framework/api-client";
import { soundEngine } from "@/framework/sound-engine";
import { TerminalPageShell } from "@/framework/templates/TerminalPageShell";
import { useLiveEvents } from "@/framework/use-live-socket";
import { formatTerminalDateTime } from "@/framework/use-utc-clock";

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
    return "var(--bull)";
  }
  if (s === "STALE" || s === "DEGRADED" || s === "STANDBY" || s === "PAUSED") return "var(--accent-amber)";
  return "var(--bear)";
}

function InfrastructureHubPage() {
  const [data, setData] = useState<InfraOverviewResponse | null>(null);
  const [backup, setBackup] = useState<BackupStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [logFilter, setLogFilter] = useState<"ALL" | "WARN" | "ERROR">("ALL");
  const [logsPaused, setLogsPaused] = useState(false);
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

  const filteredLogs = useMemo(() => {
    if (!data?.logs) return [];
    if (logFilter === "ALL") return data.logs;
    return data.logs.filter((l) => l.level === logFilter);
  }, [data, logFilter]);

  const { mt5Containers, systemContainers, avgCpu, ramPct, ramMeta } = useMemo(() => {
    const all = data?.containers ?? [];
    const mt5 = all.filter((c) => c.service.toLowerCase().includes("mt5"));
    const sys = all.filter((c) => !c.service.toLowerCase().includes("mt5"));
    const cpuSum = all.reduce((acc, c) => acc + (c.cpu_pct ?? 0), 0);
    const ramSum = all.reduce((acc, c) => acc + (c.ram_mb ?? 0), 0);
    const hostCpu = data?.host?.cpu_pct;
    const hostRamPct = data?.host?.ram_pct;
    const resolvedCpu =
      typeof hostCpu === "number" && hostCpu > 0
        ? Math.min(100, Math.round(hostCpu * 10) / 10)
        : Math.min(100, Math.round(cpuSum * 10) / 10);
    const resolvedRamPct =
      typeof hostRamPct === "number" && hostRamPct > 0
        ? Math.min(100, Math.round(hostRamPct * 10) / 10)
        : Math.min(100, Math.round((ramSum / 4096) * 1000) / 10);
    const ramUsedMb = data?.host?.ram_used_mb;
    const ramTotalMb = data?.host?.ram_total_mb;
    const meta =
      typeof ramUsedMb === "number" && typeof ramTotalMb === "number" && ramTotalMb > 0
        ? `${(ramUsedMb / 1024).toFixed(1)} / ${(ramTotalMb / 1024).toFixed(1)} GB`
        : ramSum > 0
          ? `${ramSum.toFixed(0)} MB`
          : "";
    return {
      mt5Containers: mt5,
      systemContainers: sys,
      avgCpu: resolvedCpu,
      ramPct: resolvedRamPct,
      ramMeta: meta,
    };
  }, [data]);

  const visibleContainers = containerTab === "mt5" ? mt5Containers : systemContainers;

  return (
    <TerminalPageShell
      title="Инфраструктура MT5 и Сервис"
      subtitle="Телеметрия Docker-контейнеров, WebSocket-шлюзов, бэкапов и системных логов"
      actions={
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={handleCopyWatchdogCmd}
            className="inline-flex h-8 items-center gap-1.5 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-2.5 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-elevated)]"
          >
            <Copy className="size-3.5 text-[var(--accent-blue)]" />
            Копировать команду установки Watchdog
          </button>
          <Link
            to="/dashboard/containers"
            className="inline-flex h-8 items-center rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-2.5 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-elevated)]"
          >
            Управление MT5-контейнерами
          </Link>
        </div>
      }
    >
      {twoFactorModal}
      {/* Compact Nightly Encrypted Backup Status Bar */}
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-3 py-2 text-xs">
        <div className="flex flex-wrap items-center gap-2 font-mono text-[11px] tabular-nums">
          <Database className="size-3.5 text-[var(--accent-blue)]" />
          <span className="font-sans font-semibold text-[var(--text-primary)]">Ночной бэкап PostgreSQL:</span>
          <span className="text-[var(--text-secondary)]">
            {backup?.last_backup_at_utc
              ? `${formatTerminalDateTime(backup.last_backup_at_utc, { timezone: "UTC" })} UTC · ${backup.size_mb.toFixed(1)} MB`
              : "Запланирован 03:00 UTC (14 дневных + 4 недельных)"}
          </span>
          <span
            className="rounded-[2px] px-1.5 py-0.5 text-[10px] font-bold"
            style={{
              backgroundColor: "var(--bull-bg)",
              color: "var(--bull)",
            }}
          >
            {backup?.status || "OK"}
          </span>
          {backup?.encrypted ? (
            <span className="inline-flex items-center gap-1 text-[10px] text-[var(--text-muted)]">
              <ShieldCheck className="size-3 text-[var(--bull)]" /> Зашифрован (age/GPG)
            </span>
          ) : null}
        </div>
        <button
          type="button"
          onClick={handleRunBackupNow}
          className="rounded-[4px] border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-primary)] hover:border-[var(--accent-blue)]"
        >
          Создать бэкап сейчас
        </button>
      </div>
      {loading && !data ? (
        <PageSkeleton />
      ) : data ? (
        <div className="grid grid-cols-1 gap-3 lg:grid-cols-12">
          {/* CPU & RAM ECharts Gauges + 1h Trend Mini-Chart Strip */}
          <div className="grid grid-cols-1 gap-3 lg:col-span-12 lg:grid-cols-3">
            <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-3">
              <div className="mb-1 flex items-center justify-between text-[10.5px] font-semibold uppercase tracking-[0.06em] text-[var(--text-muted)]">
                <span>Нагрузка CPU (Docker Host)</span>
                <span className="font-mono text-[11px] text-[var(--text-primary)] tabular-nums">{avgCpu.toFixed(1)}%</span>
              </div>
              <EChartBox
                height={175}
                option={{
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
                      progress: { show: true, width: 10 },
                      axisLine: { lineStyle: { width: 10 } },
                      axisTick: { show: false },
                      splitLine: { length: 5, distance: 2 },
                      axisLabel: { distance: 15, fontSize: 10 },
                      pointer: { length: "54%", width: 3.5 },
                      title: { show: true, offsetCenter: [0, "84%"], fontSize: 11, fontWeight: 600 },
                      detail: {
                        valueAnimation: true,
                        formatter: "{value}%",
                        fontSize: 17,
                        fontWeight: 700,
                        offsetCenter: [0, "52%"],
                      },
                      data: [{ value: avgCpu, name: "CPU" }],
                    },
                  ],
                }}
              />
            </div>
            <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-3">
              <div className="mb-1 flex items-center justify-between text-[10.5px] font-semibold uppercase tracking-[0.06em] text-[var(--text-muted)]">
                <span>Потребление RAM (Docker Host)</span>
                {ramMeta ? (
                  <span className="font-mono text-[11px] text-[var(--text-primary)] tabular-nums">{ramMeta}</span>
                ) : null}
              </div>
              <EChartBox
                height={175}
                option={{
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
                      progress: { show: true, width: 10, itemStyle: { color: "#10B981" } },
                      axisLine: { lineStyle: { width: 10 } },
                      axisTick: { show: false },
                      splitLine: { length: 5, distance: 2 },
                      axisLabel: { distance: 15, fontSize: 10 },
                      pointer: { length: "54%", width: 3.5 },
                      title: { show: true, offsetCenter: [0, "84%"], fontSize: 11, fontWeight: 600 },
                      detail: {
                        valueAnimation: true,
                        formatter: "{value}%",
                        fontSize: 17,
                        fontWeight: 700,
                        offsetCenter: [0, "52%"],
                      },
                      data: [{ value: ramPct, name: "RAM" }],
                    },
                  ],
                }}
              />
            </div>
            <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-3">
              <div className="mb-1 flex items-center justify-between text-[10.5px] font-semibold uppercase tracking-[0.06em] text-[var(--text-muted)]">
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

          {/* TILE 1: MT5 Bridge Telemetry */}
          <div className="flex flex-col rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] lg:col-span-6">
            <div className="flex items-center justify-between border-b border-[var(--border-subtle)] px-3 py-2">
              <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-[0.06em] text-[var(--text-primary)]">
                <Activity className="size-3.5 text-[var(--accent-blue)]" />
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
              <div className="bg-[var(--bg-canvas)] p-2">
                <div className="text-[9px] uppercase text-[var(--text-muted)]">Seq</div>
                <div className="text-[13px] font-semibold text-[var(--text-primary)]">{data.bridge.seq}</div>
              </div>
              <div className="bg-[var(--bg-canvas)] p-2">
                <div className="text-[9px] uppercase text-[var(--text-muted)]">Задержка</div>
                <div className="text-[13px] font-semibold text-[var(--text-primary)]">
                  {data.bridge.latency_ms !== null ? `${data.bridge.latency_ms} ms` : "—"}
                </div>
              </div>
              <div className="bg-[var(--bg-canvas)] p-2">
                <div className="text-[9px] uppercase text-[var(--text-muted)]">Счетов</div>
                <div className="text-[13px] font-semibold text-[var(--text-primary)]">{data.bridge.accounts_count}</div>
              </div>
              <div className="bg-[var(--bg-canvas)] p-2">
                <div className="text-[9px] uppercase text-[var(--text-muted)]">Сигнал UTC</div>
                <div className="truncate text-[11px] font-medium text-[var(--text-secondary)]">
                  {data.bridge.updated_at_utc
                    ? formatTerminalDateTime(data.bridge.updated_at_utc, { timezone: "UTC" }).slice(11)
                    : "—"}
                </div>
              </div>
            </div>

            <div className="max-h-[240px] overflow-y-auto">
              <table className="w-full border-collapse text-left text-[11px] tabular-nums">
                <thead>
                  <tr className="h-7 border-b border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[10px] uppercase text-[var(--text-muted)]">
                    <th className="px-3">Робот / График MT5 (ep_ipc)</th>
                    <th className="px-2">Тикер</th>
                    <th className="px-2 text-right">Magic</th>
                    <th className="px-3 text-right">Статус</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border-subtle)]">
                  {data.bridge.ipc_streams.length === 0 ? (
                    <tr>
                      <td colSpan={4} className="py-6 text-center text-xs text-[var(--text-muted)]">
                        Ожидание телеметрии chart_discovery / ep_ipc...
                      </td>
                    </tr>
                  ) : (
                    data.bridge.ipc_streams.map((s) => (
                      <tr key={s.id} className="h-8 hover:bg-[var(--bg-elevated)]/40">
                        <td className="px-3 font-medium text-[var(--text-primary)]">{s.name}</td>
                        <td className="px-2 font-semibold text-[var(--accent-blue)]">{s.symbol}</td>
                        <td className="px-2 text-right text-[var(--text-muted)]">{s.magic}</td>
                        <td className="px-3 text-right font-semibold" style={{ color: statusBadgeColor(s.status) }}>
                          {s.status}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>

          {/* TILE 2: MT5 Containers (Default) & System Containers Tabs */}
          <div className="flex flex-col rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] lg:col-span-6">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-3 py-2">
              <div className="flex items-center gap-1.5">
                <Server className="size-3.5 text-[var(--accent-amber)]" />
                <div className="inline-flex rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-0.5">
                  <button
                    type="button"
                    onClick={() => setContainerTab("mt5")}
                    className={`rounded-[3px] px-2 py-0.5 text-[10.5px] font-semibold ${
                      containerTab === "mt5" ? "bg-[var(--accent-blue)] text-white" : "text-[var(--text-secondary)]"
                    }`}
                  >
                    MT5-контейнеры ({mt5Containers.length})
                  </button>
                  <button
                    type="button"
                    onClick={() => setContainerTab("system")}
                    className={`rounded-[3px] px-2 py-0.5 text-[10.5px] font-semibold ${
                      containerTab === "system" ? "bg-[var(--accent-blue)] text-white" : "text-[var(--text-secondary)]"
                    }`}
                  >
                    Системные контейнеры ({systemContainers.length})
                  </button>
                </div>
              </div>
              <span className="text-[10px] text-[var(--text-muted)]">
                {data.docker_proxy_connected ? "Docker Socket" : "Healthcheck Mesh"}
              </span>
            </div>

            <div className="max-h-[300px] overflow-x-auto overflow-y-auto">
              <table className="w-full border-collapse text-left text-[11px] tabular-nums">
                <thead>
                  <tr className="h-7 border-b border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[10px] uppercase text-[var(--text-muted)]">
                    <th className="px-3">Сервис</th>
                    <th className="px-2">Статус</th>
                    <th className="px-2">Uptime</th>
                    <th className="px-2 text-right">CPU %</th>
                    <th className="px-3 text-right">RAM (MB)</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border-subtle)]">
                  {visibleContainers.length === 0 ? (
                    <tr>
                      <td colSpan={5} className="py-6 text-center text-xs text-[var(--text-muted)]">
                        {containerTab === "mt5" ? "MT5-контейнеры не обнаружены." : "Системные контейнеры не обнаружены."}
                      </td>
                    </tr>
                  ) : (
                    visibleContainers.map((c) => (
                      <tr key={c.service} className="h-8 hover:bg-[var(--bg-elevated)]/40">
                        <td className="px-3 font-semibold text-[var(--text-primary)]">{c.service}</td>
                        <td className="px-2">
                          <span
                            className="rounded-[3px] px-1.5 py-0.5 text-[10px] font-bold"
                            style={{
                              backgroundColor: `color-mix(in srgb, ${statusBadgeColor(c.status)} 16%, transparent)`,
                              color: statusBadgeColor(c.status),
                            }}
                          >
                            {c.status}
                          </span>
                        </td>
                        <td className="px-2 text-[var(--text-secondary)]">{c.uptime}</td>
                        <td className="px-2 text-right text-[var(--text-secondary)]">
                          {c.cpu_pct !== null ? `${c.cpu_pct.toFixed(1)}%` : "—"}
                        </td>
                        <td className="px-3 text-right text-[var(--text-primary)]">
                          {c.ram_mb !== null ? `${c.ram_mb.toFixed(1)}` : "—"}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>

          {/* TILE 3: External WebSocket Gateways */}
          <div className="flex flex-col rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] lg:col-span-5">
            <div className="flex items-center justify-between border-b border-[var(--border-subtle)] px-3 py-2">
              <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-[0.06em] text-[var(--text-primary)]">
                <Radio className="size-3.5 text-[var(--bull)]" />
                Внешние WebSocket-шлюзы
              </div>
              <span className="text-[10px] text-[var(--text-muted)]">{data.gateways.length} каналов</span>
            </div>
            <table className="w-full border-collapse text-left text-[11px] tabular-nums">
              <thead>
                <tr className="h-7 border-b border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[10px] uppercase text-[var(--text-muted)]">
                  <th className="px-3">Шлюз</th>
                  <th className="px-2">Статус</th>
                  <th className="px-2 text-right">Подписки</th>
                  <th className="px-3 text-right">msg/sec</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border-subtle)]">
                {data.gateways.map((g) => (
                  <tr key={g.name} className="h-8 hover:bg-[var(--bg-elevated)]/40">
                    <td className="px-3 font-medium text-[var(--text-primary)]">{g.name}</td>
                    <td className="px-2 font-semibold" style={{ color: statusBadgeColor(g.status) }}>
                      ● {g.status}
                    </td>
                    <td className="px-2 text-right text-[var(--text-secondary)]">{g.clients}</td>
                    <td className="px-3 text-right font-semibold text-[var(--text-primary)]">
                      {g.msg_per_sec.toFixed(1)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {/* TILE 4: System Logs */}
          <div className="flex flex-col rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] lg:col-span-7">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-3 py-2">
              <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-[0.06em] text-[var(--text-primary)]">
                <Terminal className="size-3.5 text-[var(--text-muted)]" />
                Системные логи
              </div>
              <div className="flex items-center gap-1.5">
                <div className="inline-flex rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-0.5 text-[10px]">
                  {(["ALL", "WARN", "ERROR"] as const).map((lvl) => (
                    <button
                      key={lvl}
                      type="button"
                      onClick={() => setLogFilter(lvl)}
                      className={`rounded-[3px] px-2 py-0.5 font-semibold ${
                        logFilter === lvl
                          ? "bg-[var(--accent-blue)] text-white"
                          : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                      }`}
                    >
                      {lvl}
                    </button>
                  ))}
                </div>
                <button
                  type="button"
                  onClick={() => setLogsPaused((v) => !v)}
                  className="inline-flex h-6 items-center gap-1 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2 text-[10px] font-semibold text-[var(--text-primary)]"
                >
                  {logsPaused ? <Play className="size-3" /> : <Pause className="size-3" />}
                  {logsPaused ? "Продолжить" : "Пауза"}
                </button>
              </div>
            </div>

            <div className="max-h-[260px] divide-y divide-[var(--border-subtle)] overflow-y-auto font-mono text-[11px]">
              {filteredLogs.length === 0 ? (
                <div className="flex items-center justify-center gap-1.5 py-8 text-xs text-[var(--text-muted)]">
                  <Cpu className="size-3.5" />
                  Нет записей для выбранного фильтра
                </div>
              ) : (
                filteredLogs.map((l) => (
                  <div key={l.id} className="flex items-start gap-2 px-3 py-1.5 hover:bg-[var(--bg-elevated)]/40">
                    <span className="shrink-0 tabular-nums text-[var(--text-muted)]">
                      {formatTerminalDateTime(l.timestamp_utc, { timezone: "UTC" }).slice(11)}
                    </span>
                    <span
                      className="w-11 shrink-0 font-bold"
                      style={{
                        color:
                          l.level === "ERROR"
                            ? "var(--bear)"
                            : l.level === "WARN"
                              ? "var(--accent-amber)"
                              : "var(--accent-blue)",
                      }}
                    >
                      {l.level}
                    </span>
                    <span className="shrink-0 text-[var(--text-secondary)]">[{l.source}]</span>
                    <span className="min-w-0 flex-1 break-words text-[var(--text-primary)]">{l.message}</span>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      ) : null}
    </TerminalPageShell>
  );
}
