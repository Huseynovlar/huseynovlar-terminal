import { type DragEvent, useCallback, useEffect, useState } from "react";

import { createFileRoute, Link } from "@tanstack/react-router";
import {
  Copy,
  FileUp,
  KeyRound,
  Play,
  Plus,
  RotateCcw,
  Send,
  Server,
  Shield,
  Square,
  Terminal,
  Trash2,
  Upload,
} from "lucide-react";

import {
  ConfirmDialog,
  PageHeader,
  TableSkeleton,
  TerminalModal,
  useRequire2FA,
} from "@/components/core";
import { notify } from "@/components/ui/toast";
import { apiRequest, apiRequestPaged, getAccessToken } from "@/framework/api-client";
import { useLiveEvents } from "@/framework/use-live-socket";

export const Route = createFileRoute("/(main)/dashboard/containers/")({
  component: ContainersListPage,
});

interface ContainerItem {
  id: string;
  docker_id?: string;
  name: string;
  container_name?: string;
  display_name?: string;
  host_label?: string;
  image?: string;
  state?: string;
  status?: string;
  uptime_label?: string;
  cpu_pct?: number | null;
  mem_mb?: number | null;
  mem_limit_mb?: number | null;
  mem_pct?: number | null;
  net_io_label?: string | null;
  auto_heal_enabled?: boolean;
  watchdog_threshold_sec?: number;
  drop_connected?: boolean;
  drop_token_prefix?: string | null;
  drop_install_cmd?: string;
  connected_to_ingest?: boolean;
}

interface AccountOption {
  id: string;
  name: string;
  mt5_login: string;
  currency?: string;
  is_demo?: boolean;
}

function ContainersListPage() {
  const [containers, setContainers] = useState<ContainerItem[]>([]);
  const [accounts, setAccounts] = useState<AccountOption[]>([]);
  const [search, setSearch] = useState("");
  const [loading, setLoading] = useState(true);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<ContainerItem | null>(null);

  // Selected container detail view (beautiful institutional view + live WSS sparklines)
  const [selectedName, setSelectedName] = useState<string | null>(null);
  const [statsHistory, setStatsHistory] = useState<Record<string, Array<{ cpu: number; ram: number }>>>({});
  const [lastWssAt, setLastWssAt] = useState<string | null>(null);
  const [detailLogs, setDetailLogs] = useState("");
  const [detailLogsTail, setDetailLogsTail] = useState<100 | 300 | 500>(300);
  const [detailLogFilter, setDetailLogFilter] = useState("");
  const [detailLogsLoading, setDetailLogsLoading] = useState(false);

  // Logs modal
  const [logsTarget, setLogsTarget] = useState<string | null>(null);
  const [logsText, setLogsText] = useState("");

  // Drop Token modal
  const [tokenModalTarget, setTokenModalTarget] = useState<ContainerItem | null>(null);
  const [revealedToken, setRevealedToken] = useState<string | null>(null);
  const [installCmd, setInstallCmd] = useState<string>("");

  // Docker Drop transfer modal (3 sources: system | file | snippets)
  const [dropTarget, setDropTarget] = useState<ContainerItem | null>(null);
  const [dropTab, setDropTab] = useState<"system" | "file" | "snippets">("system");
  const [sysAccountId, setSysAccountId] = useState("");
  const [sysSourceKind, setSysSourceKind] = useState<"bridge_set" | "bridge_key">("bridge_set");
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [snippets, setSnippets] = useState<Array<{ label: string; content: string; is_secret: boolean }>>([
    { label: "Параметры MT5", content: "", is_secret: false },
  ]);
  const [snippetTtl, setSnippetTtl] = useState<15 | 60 | 1440>(15);
  const [dragOverId, setDragOverId] = useState<string | null>(null);

  const { require2FA, twoFactorModal } = useRequire2FA();

  const loadAll = useCallback(
    async (silent = false) => {
      if (!silent) setLoading(true);
      try {
        const qs = search.trim() ? `?q=${encodeURIComponent(search.trim())}` : "";
        const [cRes, aList] = await Promise.all([
          apiRequestPaged<ContainerItem>(`/ops/containers${qs}`, 1, 100).catch(() => ({
            items: [] as ContainerItem[],
            total: 0,
          })),
          apiRequest<AccountOption[]>("/accounts?env=all").catch(() => [] as AccountOption[]),
        ]);
        setContainers(cRes.items);
        setStatsHistory((prev) => {
          const next = { ...prev };
          for (const item of cRes.items) {
            const key = item.container_name || item.name;
            const list = next[key] ? [...next[key]] : [];
            if (list.length === 0) {
              list.push({ cpu: Number(item.cpu_pct ?? 0), ram: Number(item.mem_pct ?? 0) });
              next[key] = list;
            }
          }
          return next;
        });
        const accs = Array.isArray(aList) ? aList : [];
        setAccounts(accs);
        setSysAccountId((prev) => prev || accs[0]?.id || "");
      } finally {
        if (!silent) setLoading(false);
      }
    },
    [search],
  );

  const loadDetailLogs = useCallback(async (cname: string, tail: number) => {
    setDetailLogsLoading(true);
    try {
      const res = await apiRequest<{ logs: string }>(
        `/ops/containers/${encodeURIComponent(cname)}/logs?tail=${tail}`,
      );
      setDetailLogs(res.logs || "(логи пусты)");
    } catch (err) {
      setDetailLogs(err instanceof Error ? err.message : String(err));
    } finally {
      setDetailLogsLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadAll(false);
  }, [loadAll]);

  useEffect(() => {
    if (selectedName) {
      void loadDetailLogs(selectedName, detailLogsTail);
    }
  }, [selectedName, detailLogsTail, loadDetailLogs]);

  // Zero-Reload updates via /ws/account: live container stats every 5s + instant drop.status
  useLiveEvents(["container_event", "entity.changed"], () => void loadAll(true));
  useLiveEvents("drop.status", (ev) => {
    const d = (ev?.data ?? {}) as { container_id?: string; connected?: boolean };
    if (!d.container_id) return;
    setContainers((prev) =>
      prev.map((c) =>
        c.id === d.container_id || c.name === d.container_id || c.container_name === d.container_id
          ? { ...c, drop_connected: Boolean(d.connected) }
          : c,
      ),
    );
  });
  useLiveEvents("containers.stats", (ev) => {
    const d = (ev?.data ?? {}) as {
      ts?: string;
      items?: Array<{
        id?: string;
        container_name: string;
        status?: string;
        cpu_percent?: number;
        memory_mb?: number;
        memory_limit_mb?: number;
        memory_pct?: number;
        net_io_label?: string;
        uptime_label?: string;
        drop_connected?: boolean;
      }>;
    };
    const items = Array.isArray(d.items) ? d.items : [];
    if (items.length === 0) return;
    if (d.ts) setLastWssAt(d.ts);
    const byName = new Map(items.map((it) => [it.container_name, it]));
    setContainers((prev) =>
      prev.map((c) => {
        const key = c.container_name || c.name;
        const live = byName.get(key);
        if (!live) return c;
        return {
          ...c,
          state: live.status ?? c.state,
          cpu_pct: live.cpu_percent ?? c.cpu_pct,
          mem_mb: live.memory_mb ?? c.mem_mb,
          mem_limit_mb: live.memory_limit_mb ?? c.mem_limit_mb,
          mem_pct: live.memory_pct ?? c.mem_pct,
          net_io_label: live.net_io_label ?? c.net_io_label,
          uptime_label: live.uptime_label ?? c.uptime_label,
          drop_connected: live.drop_connected ?? c.drop_connected,
        };
      }),
    );
    setStatsHistory((prev) => {
      const next = { ...prev };
      for (const live of items) {
        const arr = next[live.container_name] ? [...next[live.container_name]] : [];
        arr.push({ cpu: Number(live.cpu_percent ?? 0), ram: Number(live.memory_pct ?? 0) });
        if (arr.length > 30) arr.splice(0, arr.length - 30);
        next[live.container_name] = arr;
      }
      return next;
    });
  });

  const runAction = async (name: string, action: "start" | "stop" | "restart") => {
    setBusyKey(`${name}:${action}`);
    try {
      await apiRequest(`/ops/containers/${encodeURIComponent(name)}/${action}`, { method: "POST" });
      notify.success("Docker", `${name} → ${action.toUpperCase()}`);
      await loadAll(true);
    } catch (err) {
      notify.error("Ошибка Docker", err instanceof Error ? err.message : String(err));
    } finally {
      setBusyKey(null);
    }
  };

  const toggleAutoHeal = async (c: ContainerItem) => {
    const next = !c.auto_heal_enabled;
    try {
      await apiRequest(`/ops/containers/${encodeURIComponent(c.id || c.name)}`, {
        method: "PATCH",
        body: JSON.stringify({ auto_heal_enabled: next }),
      });
      notify.success("MT5 Watchdog", `${c.display_name || c.name}: Auto-Heal ${next ? "включён" : "выключен"}`);
      await loadAll(true);
    } catch (err) {
      notify.error("Ошибка", err instanceof Error ? err.message : String(err));
    }
  };

  const openLogs = async (cname: string) => {
    setLogsTarget(cname);
    setLogsText("Загрузка логов…");
    try {
      const res = await apiRequest<{ logs: string }>(`/ops/containers/${encodeURIComponent(cname)}/logs?tail=250`);
      setLogsText(res.logs || "(логи пусты)");
    } catch (err) {
      setLogsText(err instanceof Error ? err.message : String(err));
    }
  };

  const handleRevealDropToken = async (c: ContainerItem, rotate = false) => {
    const res = await require2FA({
      title: rotate ? "Перевыпустить Drop Token" : "Показать Drop Token",
      description: `Контейнер ${c.display_name || c.name} — токен изолирован строго на входящие этого контейнера.`,
    });
    if (!res) return;
    try {
      const endpoint = rotate ? "rotate" : "reveal";
      const data = await apiRequest<{ drop_token: string; install_cmd: string }>(
        `/ops/containers/${encodeURIComponent(c.id || c.name)}/drop-token/${endpoint}`,
        {
          method: "POST",
          body: JSON.stringify({ totp_code: res.code || undefined }),
        },
      );
      setTokenModalTarget(c);
      setRevealedToken(data.drop_token);
      setInstallCmd(data.install_cmd);
      void loadAll(true);
    } catch (err) {
      notify.error("Ошибка Drop Token", err instanceof Error ? err.message : String(err));
    }
  };

  const handleSendSystem = async () => {
    if (!dropTarget || !sysAccountId) return;
    const res = await require2FA({
      title: "Передать в контейнер (Из системы)",
      description: `Контейнер: ${dropTarget.display_name || dropTarget.name}`,
    });
    if (!res) return;
    try {
      await apiRequest(`/ops/containers/${encodeURIComponent(dropTarget.id || dropTarget.name)}/drop/system`, {
        method: "POST",
        body: JSON.stringify({
          source_kind: sysSourceKind,
          account_id: sysAccountId,
          url_mode: "internal",
          totp_code: res.code || undefined,
        }),
      });
      notify.success("Docker Drop", "Системный объект передан в контейнер");
      setDropTarget(null);
    } catch (err) {
      notify.error("Ошибка передачи", err instanceof Error ? err.message : String(err));
    }
  };

  const handleSendFile = async () => {
    if (!dropTarget || !selectedFile) return;
    const res = await require2FA({
      title: "Передать файл в _inbox контейнера",
      description: `${selectedFile.name} (${(selectedFile.size / 1024).toFixed(1)} KB) → ${dropTarget.display_name || dropTarget.name}`,
    });
    if (!res) return;
    try {
      const fd = new FormData();
      fd.append("file", selectedFile);
      if (res.code) fd.append("totp_code", res.code);
      const token = getAccessToken();
      const resp = await fetch(`/api/v1/ops/containers/${encodeURIComponent(dropTarget.id || dropTarget.name)}/drop/file`, {
        method: "POST",
        headers: token ? { Authorization: `Bearer ${token}` } : undefined,
        credentials: "include",
        body: fd,
      });
      if (!resp.ok) {
        const errJson = (await resp.json().catch(() => ({}))) as { detail?: string };
        throw new Error(errJson.detail || `HTTP ${resp.status}`);
      }
      notify.success("Docker Drop", `Файл ${selectedFile.name} передан в _inbox (SHA-256 проверен)`);
      setSelectedFile(null);
      setDropTarget(null);
    } catch (err) {
      notify.error("Ошибка передачи файла", err instanceof Error ? err.message : String(err));
    }
  };

  const handleSendSnippets = async () => {
    if (!dropTarget) return;
    const valid = snippets.filter((s) => s.label.trim() && s.content.trim());
    if (valid.length === 0) return;
    const res = await require2FA({
      title: "Передать тексты (Сниппеты)",
      description: `${valid.length} блок(ов), TTL ${snippetTtl} мин → ${dropTarget.display_name || dropTarget.name}`,
    });
    if (!res) return;
    try {
      await apiRequest(`/ops/containers/${encodeURIComponent(dropTarget.id || dropTarget.name)}/drop/snippets`, {
        method: "POST",
        body: JSON.stringify({
          snippets: valid,
          ttl_minutes: snippetTtl,
          totp_code: res.code || undefined,
        }),
      });
      notify.success("Docker Drop", `Передано сниппетов: ${valid.length}`);
      setDropTarget(null);
    } catch (err) {
      notify.error("Ошибка передачи", err instanceof Error ? err.message : String(err));
    }
  };

  const handlePurgeSnippets = async (c: ContainerItem) => {
    try {
      await apiRequest(`/ops/containers/${encodeURIComponent(c.id || c.name)}/drop/purge`, { method: "POST" });
      notify.info("Docker Drop", "Команда drop.purge отправлена в контейнер");
    } catch (err) {
      notify.error("Ошибка", err instanceof Error ? err.message : String(err));
    }
  };

  const handleRowDrop = (e: DragEvent<HTMLTableRowElement>, c: ContainerItem) => {
    e.preventDefault();
    setDragOverId(null);
    const f = e.dataTransfer.files?.[0];
    if (f) {
      setDropTarget(c);
      setDropTab("file");
      setSelectedFile(f);
    }
  };

  const handleDelete = async () => {
    if (!deleteTarget) return;
    try {
      await apiRequest(`/ops/containers/${encodeURIComponent(deleteTarget.id || deleteTarget.name)}`, {
        method: "DELETE",
      });
      notify.success("Контейнер удалён", deleteTarget.display_name || deleteTarget.name);
      setDeleteTarget(null);
      await loadAll(true);
    } catch (err) {
      notify.error("Ошибка", err instanceof Error ? err.message : String(err));
    }
  };

  const selectedContainer = selectedName
    ? containers.find((c) => (c.container_name || c.name) === selectedName) ?? null
    : null;

  const renderSparkline = (values: number[], stroke: string) => {
    const pts = values.length >= 2 ? values : [values[0] ?? 0, values[0] ?? 0];
    const maxV = Math.max(1, ...pts);
    const minV = Math.min(0, ...pts);
    const span = Math.max(0.5, maxV - minV);
    const w = 120;
    const h = 28;
    const coords = pts
      .map((v, i) => {
        const x = (i / Math.max(1, pts.length - 1)) * w;
        const y = h - 2 - ((v - minV) / span) * (h - 4);
        return `${x.toFixed(1)},${y.toFixed(1)}`;
      })
      .join(" ");
    return (
      <svg viewBox={`0 0 ${w} ${h}`} className="h-7 w-28 shrink-0 overflow-visible">
        <polyline fill="none" stroke={stroke} strokeWidth="1.5" points={coords} />
      </svg>
    );
  };

  return (
    <div className="space-y-3">
      {selectedContainer ? (
        (() => {
          const cname = selectedContainer.container_name || selectedContainer.name;
          const isRunning =
            (selectedContainer.state || "").toLowerCase() === "running" ||
            (selectedContainer.status || "").toLowerCase().startsWith("up");
          const hist = statsHistory[cname] ?? [];
          const cpuSeries = hist.map((p) => p.cpu);
          const ramSeries = hist.map((p) => p.ram);
          const filteredLogs = detailLogFilter.trim()
            ? detailLogs
                .split("\n")
                .filter((line) => line.toLowerCase().includes(detailLogFilter.trim().toLowerCase()))
                .join("\n")
            : detailLogs;

          return (
            <>
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-3 py-2">
                <div className="flex items-center gap-2.5">
                  <button
                    type="button"
                    onClick={() => setSelectedName(null)}
                    className="inline-flex h-7 items-center gap-1 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 text-[11px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                  >
                    ← Назад к контейнерам
                  </button>
                  <div className="flex items-center gap-2">
                    <Server className="size-4 text-[var(--accent-blue)]" />
                    <div>
                      <div className="flex items-center gap-2">
                        <span className="text-sm font-semibold text-[var(--text-primary)]">
                          {selectedContainer.display_name || cname}
                        </span>
                        <span
                          className="rounded-[2px] px-1.5 py-0.5 font-mono text-[10px] font-bold uppercase"
                          style={{
                            backgroundColor: isRunning ? "var(--bull-bg)" : "var(--bg-elevated)",
                            color: isRunning ? "var(--bull)" : "var(--text-muted)",
                          }}
                        >
                          {isRunning ? "RUNNING" : selectedContainer.state || "STOPPED"}
                        </span>
                        <span className="inline-flex items-center gap-1 rounded-[2px] border border-[var(--bull)]/40 bg-[var(--bull-bg)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--bull)]">
                          ● WSS Live
                        </span>
                      </div>
                      <div className="font-mono text-[10.5px] text-[var(--text-muted)]">
                        {cname} · {selectedContainer.host_label || "huseynovlar-main"}
                        {selectedContainer.image ? ` · ${selectedContainer.image}` : ""}
                      </div>
                    </div>
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => {
                      setDropTarget(selectedContainer);
                      setDropTab("system");
                    }}
                    className="inline-flex h-7 items-center gap-1 rounded-[4px] bg-[var(--accent-blue)] px-2.5 text-[11px] font-medium text-white"
                  >
                    <Send className="size-3.5" />
                    Передать в контейнер
                  </button>
                  {!isRunning ? (
                    <button
                      type="button"
                      disabled={busyKey === `${cname}:start`}
                      onClick={() => void runAction(cname, "start")}
                      className="inline-flex h-7 items-center gap-1 rounded-[4px] border border-[var(--bull)]/50 bg-[var(--bull-bg)] px-2.5 text-[11px] font-medium text-[var(--bull)]"
                    >
                      <Play className="size-3" />
                      Запустить
                    </button>
                  ) : null}
                  <button
                    type="button"
                    disabled={busyKey === `${cname}:restart`}
                    onClick={() => void runAction(cname, "restart")}
                    className="inline-flex h-7 items-center gap-1 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 text-[11px] font-medium text-[var(--text-primary)]"
                  >
                    <RotateCcw className="size-3" />
                    Перезапустить
                  </button>
                  {isRunning ? (
                    <button
                      type="button"
                      disabled={busyKey === `${cname}:stop`}
                      onClick={() => void runAction(cname, "stop")}
                      className="inline-flex h-7 items-center gap-1 rounded-[4px] border border-[var(--bear)]/50 bg-[var(--bear-bg)] px-2.5 text-[11px] font-medium text-[var(--bear)]"
                    >
                      <Square className="size-3" />
                      Стоп
                    </button>
                  ) : null}
                </div>
              </div>

              {/* 4 Live KPI Cards */}
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-4">
                <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-3">
                  <div className="flex items-center justify-between">
                    <span className="font-mono text-[10px] uppercase tracking-wider text-[var(--text-muted)]">
                      CPU Load (WSS)
                    </span>
                    <span className="font-mono text-[10px] text-[var(--text-muted)]">{hist.length} тик.</span>
                  </div>
                  <div className="mt-1.5 flex items-end justify-between gap-2">
                    <div className="font-mono text-xl font-semibold tabular-nums text-[var(--text-primary)]">
                      {(selectedContainer.cpu_pct ?? 0).toFixed(1)}%
                    </div>
                    {renderSparkline(cpuSeries, "var(--accent-blue)")}
                  </div>
                </div>

                <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-3">
                  <div className="flex items-center justify-between">
                    <span className="font-mono text-[10px] uppercase tracking-wider text-[var(--text-muted)]">
                      RAM (MB / %)
                    </span>
                    <span className="font-mono text-[10px] tabular-nums text-[var(--text-muted)]">
                      {selectedContainer.mem_limit_mb ? `/ ${Math.round(selectedContainer.mem_limit_mb)} MB` : ""}
                    </span>
                  </div>
                  <div className="mt-1.5 flex items-end justify-between gap-2">
                    <div>
                      <div className="font-mono text-xl font-semibold tabular-nums text-[var(--text-primary)]">
                        {Math.round(selectedContainer.mem_mb ?? 0)} MB
                      </div>
                      <div className="font-mono text-[10.5px] tabular-nums text-[var(--text-secondary)]">
                        {(selectedContainer.mem_pct ?? 0).toFixed(1)}% лимита
                      </div>
                    </div>
                    {renderSparkline(ramSeries, "var(--bull)")}
                  </div>
                </div>

                <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-3">
                  <span className="font-mono text-[10px] uppercase tracking-wider text-[var(--text-muted)]">
                    Сетевой I/O (RX / TX)
                  </span>
                  <div className="mt-2 font-mono text-base font-semibold tabular-nums text-[var(--text-primary)]">
                    {selectedContainer.net_io_label || "0.0 MB / 0.0 MB"}
                  </div>
                  <div className="mt-1 font-mono text-[10px] text-[var(--text-muted)]">
                    Сеть: exness_mt5_ingest {selectedContainer.connected_to_ingest ? "· OK" : ""}
                  </div>
                </div>

                <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-3">
                  <div className="flex items-center justify-between">
                    <span className="font-mono text-[10px] uppercase tracking-wider text-[var(--text-muted)]">
                      Uptime & Auto-Heal
                    </span>
                    <button
                      type="button"
                      onClick={() => void toggleAutoHeal(selectedContainer)}
                      className={`inline-flex items-center gap-1 rounded-[3px] border px-1.5 py-0.5 font-mono text-[10px] font-semibold ${
                        selectedContainer.auto_heal_enabled
                          ? "border-[var(--bull)]/50 bg-[var(--bull-bg)] text-[var(--bull)]"
                          : "border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[var(--text-muted)]"
                      }`}
                    >
                      <Shield className="size-2.5" />
                      {selectedContainer.auto_heal_enabled ? "ВКЛ" : "ВЫКЛ"}
                    </button>
                  </div>
                  <div className="mt-2 font-mono text-lg font-semibold tabular-nums text-[var(--text-primary)]">
                    {selectedContainer.uptime_label || "—"}
                  </div>
                  <div className="mt-0.5 font-mono text-[10px] text-[var(--text-muted)]">
                    Порог Watchdog: {selectedContainer.watchdog_threshold_sec || 180} сек
                  </div>
                </div>
              </div>

              {/* 2-Column Body: Profile & Docker Drop (Left 4) + Live Logs Console (Right 8) */}
              <div className="grid grid-cols-1 gap-3 lg:grid-cols-12">
                <div className="space-y-3 lg:col-span-4">
                  <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-3">
                    <div className="border-b border-[var(--border-subtle)] pb-2 text-xs font-semibold text-[var(--text-primary)]">
                      Huseynovlar Docker Drop
                    </div>
                    <div className="mt-2.5 space-y-2 text-xs">
                      <div className="flex items-center justify-between">
                        <span className="text-[var(--text-muted)]">Статус клиента</span>
                        <span
                          className="font-mono text-[11px] font-semibold"
                          style={{
                            color: selectedContainer.drop_connected ? "var(--bull)" : "var(--text-muted)",
                          }}
                        >
                          ● {selectedContainer.drop_connected ? "Drop: Подключён" : "Офлайн"}
                        </span>
                      </div>
                      <div className="flex items-center justify-between">
                        <span className="text-[var(--text-muted)]">Токен</span>
                        <span className="font-mono text-[11px] text-[var(--text-secondary)]">
                          {selectedContainer.drop_token_prefix || "не выпущен"}
                        </span>
                      </div>
                      <div className="flex items-center justify-between">
                        <span className="text-[var(--text-muted)]">Входящая папка</span>
                        <span className="font-mono text-[11px] text-[var(--text-secondary)]">/home/trader/_inbox</span>
                      </div>
                      <div className="flex flex-wrap gap-1.5 pt-2">
                        <button
                          type="button"
                          onClick={() => void handleRevealDropToken(selectedContainer, false)}
                          className="inline-flex h-7 items-center gap-1 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 text-[11px] font-medium text-[var(--text-primary)]"
                        >
                          <KeyRound className="size-3" />
                          Drop Token
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            const cmd =
                              selectedContainer.drop_install_cmd ||
                              `curl -fsSL ${window.location.origin}/downloads/tools/install-docker-drop.sh | bash`;
                            void navigator.clipboard?.writeText(cmd);
                            notify.success("Docker Drop", "Команда установки скопирована");
                          }}
                          className="inline-flex h-7 items-center gap-1 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 text-[11px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                        >
                          <Copy className="size-3" />
                          Установщик
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setDropTarget(selectedContainer);
                            setDropTab("snippets");
                          }}
                          className="inline-flex h-7 items-center gap-1 rounded-[4px] border border-[var(--accent-blue)]/50 bg-[var(--bg-elevated)] px-2.5 text-[11px] font-medium text-[var(--accent-blue)]"
                        >
                          <Send className="size-3" />
                          Сниппеты
                        </button>
                      </div>
                    </div>
                  </div>

                  <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-3">
                    <div className="border-b border-[var(--border-subtle)] pb-2 text-xs font-semibold text-[var(--text-primary)]">
                      Телеметрия и параметры узла
                    </div>
                    <div className="mt-2.5 space-y-1.5 font-mono text-[11px]">
                      <div className="flex justify-between gap-2">
                        <span className="text-[var(--text-muted)]">Docker Name</span>
                        <span className="text-[var(--text-primary)]">{cname}</span>
                      </div>
                      <div className="flex justify-between gap-2">
                        <span className="text-[var(--text-muted)]">Узел / Хост</span>
                        <span className="text-[var(--text-primary)]">
                          {selectedContainer.host_label || "huseynovlar-main"}
                        </span>
                      </div>
                      <div className="flex justify-between gap-2">
                        <span className="text-[var(--text-muted)]">Последний WSS</span>
                        <span className="tabular-nums text-[var(--text-secondary)]">
                          {lastWssAt ? new Date(lastWssAt).toLocaleTimeString("ru-RU") : "ожидание…"}
                        </span>
                      </div>
                    </div>
                  </div>
                </div>

                <div className="flex flex-col overflow-hidden rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] lg:col-span-8">
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-2">
                    <div className="flex items-center gap-1.5 text-xs font-semibold text-[var(--text-primary)]">
                      <Terminal className="size-3.5 text-[var(--accent-blue)]" />
                      <span>Логи контейнера</span>
                      {detailLogsLoading ? (
                        <span className="font-mono text-[10px] text-[var(--text-muted)]">загрузка…</span>
                      ) : null}
                    </div>
                    <div className="flex items-center gap-1.5">
                      <input
                        type="text"
                        value={detailLogFilter}
                        onChange={(e) => setDetailLogFilter(e.target.value)}
                        placeholder="Фильтр по строкам…"
                        className="h-6 w-40 rounded-[3px] border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2 font-mono text-[11px] text-[var(--text-primary)] outline-none focus:border-[var(--accent-blue)]"
                      />
                      {([100, 300, 500] as const).map((n) => (
                        <button
                          key={n}
                          type="button"
                          onClick={() => setDetailLogsTail(n)}
                          className={`h-6 rounded-[3px] border px-2 font-mono text-[10px] ${
                            detailLogsTail === n
                              ? "border-[var(--accent-blue)] bg-[var(--accent-blue)] text-white"
                              : "border-[var(--border-subtle)] bg-[var(--bg-panel)] text-[var(--text-muted)]"
                          }`}
                        >
                          {n}
                        </button>
                      ))}
                      <button
                        type="button"
                        onClick={() => {
                          void navigator.clipboard?.writeText(filteredLogs);
                          notify.success("Логи", "Скопировано в буфер обмена");
                        }}
                        className="inline-flex h-6 items-center gap-1 rounded-[3px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] px-2 font-mono text-[10px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                      >
                        <Copy className="size-3" />
                        Копировать
                      </button>
                    </div>
                  </div>
                  <div className="bg-[var(--bg-panel)] p-2.5">
                    <pre className="pro-scroll h-[380px] overflow-auto rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-input)] p-3 font-mono text-[11px] leading-relaxed text-[var(--text-primary)] select-text">
                      {filteredLogs || "(логи пусты)"}
                    </pre>
                  </div>
                </div>
              </div>
            </>
          );
        })()
      ) : (
        <>
          <PageHeader
            title="Docker-контейнеры MT5 и Docker Drop"
            badge={`${containers.length}`}
            showBack
            backTo="/infrastructure"
            actions={
              <div className="flex items-center gap-2">
                <span className="inline-flex h-7 items-center gap-1 rounded-[4px] border border-[var(--bull)]/40 bg-[var(--bull-bg)] px-2 font-mono text-[10px] font-semibold text-[var(--bull)]">
                  ● WSS Live
                </span>
                <input
                  type="text"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="Поиск контейнера…"
                  className="h-7 w-48 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2 font-mono text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent-blue)]"
                />
                <Link
                  to="/dashboard/containers/new"
                  className="inline-flex h-7 items-center gap-1 rounded-[4px] bg-[var(--accent-blue)] px-2.5 text-[11px] font-medium text-white"
                >
                  <Plus className="size-3.5" />
                  Добавить контейнер
                </Link>
              </div>
            }
          />

          <div className="overflow-hidden rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)]">
            {loading && containers.length === 0 ? (
              <div className="p-3">
                <TableSkeleton rows={4} columns={8} />
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full border-collapse text-xs">
                  <thead className="border-b border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[10.5px] uppercase text-[var(--text-muted)]">
                    <tr className="h-8">
                      <th className="px-3 text-left font-medium">Имя</th>
                      <th className="px-2 text-left font-medium">Статус</th>
                      <th className="px-2 text-right font-medium">CPU %</th>
                      <th className="px-2 text-right font-medium">RAM (MB / %)</th>
                      <th className="px-2 text-right font-medium">Net I/O</th>
                      <th className="px-2 text-right font-medium">Uptime</th>
                      <th className="px-2 text-center font-medium">Auto-Heal</th>
                      <th className="px-2 text-left font-medium">Docker Drop</th>
                      <th className="px-3 text-right font-medium">Действия</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--border-subtle)]">
                    {containers.length === 0 ? (
                      <tr>
                        <td colSpan={9} className="py-8 text-center text-xs text-[var(--text-muted)]">
                          Контейнеры MT5 не зарегистрированы
                        </td>
                      </tr>
                    ) : (
                      containers.map((c) => {
                        const cname = c.container_name || c.name;
                        const isRunning =
                          (c.state || "").toLowerCase() === "running" ||
                          (c.status || "").toLowerCase().startsWith("up");
                        return (
                          <tr
                            key={c.id || cname}
                            onDragOver={(e) => {
                              e.preventDefault();
                              setDragOverId(c.id || cname);
                            }}
                            onDragLeave={() => setDragOverId(null)}
                            onDrop={(e) => handleRowDrop(e, c)}
                            className={`h-10 transition-colors hover:bg-[var(--bg-elevated)]/60 ${
                              dragOverId === (c.id || cname) ? "bg-[var(--accent-blue)]/15" : ""
                            }`}
                          >
                            <td className="px-3 text-left">
                              <button
                                type="button"
                                onClick={() => setSelectedName(cname)}
                                className="group text-left"
                              >
                                <div className="flex items-center gap-1.5 font-medium text-[var(--text-primary)] group-hover:text-[var(--accent-blue)]">
                                  <Server className="size-3.5 text-[var(--accent-blue)]" />
                                  <span>{c.display_name || cname}</span>
                                </div>
                                <div className="font-mono text-[10px] text-[var(--text-muted)]">
                                  {cname} · {c.host_label || "vps-main"}
                                </div>
                              </button>
                            </td>
                        <td className="px-2 text-left">
                          <span
                            className="inline-flex items-center gap-1 rounded-[2px] px-1.5 py-0.5 font-mono text-[10px] font-bold uppercase"
                            style={{
                              backgroundColor: isRunning ? "var(--bull-bg)" : "var(--bg-elevated)",
                              color: isRunning ? "var(--bull)" : "var(--text-muted)",
                            }}
                          >
                            {isRunning ? "RUNNING" : c.state || "STOPPED"}
                          </span>
                        </td>
                        <td className="px-2 text-right font-mono tabular-nums text-[var(--text-primary)]">
                          {c.cpu_pct != null ? `${c.cpu_pct.toFixed(1)}%` : "0.0%"}
                        </td>
                        <td className="px-2 text-right font-mono tabular-nums text-[var(--text-primary)]">
                          {c.mem_mb != null
                            ? `${Math.round(c.mem_mb)} MB (${(c.mem_pct ?? 0).toFixed(1)}%)`
                            : "0 MB (0.0%)"}
                        </td>
                        <td className="px-2 text-right font-mono tabular-nums text-[var(--text-secondary)]">
                          {c.net_io_label || "0.0 MB / 0.0 MB"}
                        </td>
                        <td className="px-2 text-right font-mono tabular-nums text-[var(--text-secondary)]">
                          {c.uptime_label || "—"}
                        </td>
                        <td className="px-2 text-center">
                          <button
                            type="button"
                            onClick={() => void toggleAutoHeal(c)}
                            className={`inline-flex items-center gap-1 rounded-[3px] border px-1.5 py-0.5 font-mono text-[10px] font-semibold ${
                              c.auto_heal_enabled
                                ? "border-[var(--bull)]/50 bg-[var(--bull-bg)] text-[var(--bull)]"
                                : "border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[var(--text-muted)]"
                            }`}
                          >
                            <Shield className="size-2.5" />
                            {c.auto_heal_enabled ? "ВКЛ" : "ВЫКЛ"}
                          </button>
                        </td>
                        <td className="px-2 text-left">
                          <div className="flex items-center gap-1.5">
                            <span
                              className="inline-flex items-center gap-1 font-mono text-[10px] font-semibold"
                              style={{ color: c.drop_connected ? "var(--bull)" : "var(--text-muted)" }}
                            >
                              ● {c.drop_connected ? "Drop: Подключён" : "Офлайн"}
                            </span>
                            <button
                              type="button"
                              onClick={() => handleRevealDropToken(c, false)}
                              title="Показать / перевыпустить Drop Token"
                              className="rounded-[3px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-1 text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                            >
                              <KeyRound className="size-3" />
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                const cmd =
                                  c.drop_install_cmd ||
                                  `curl -fsSL ${window.location.origin}/downloads/tools/install-docker-drop.sh | bash`;
                                void navigator.clipboard?.writeText(cmd);
                                notify.success("Docker Drop", "Команда установки скопирована");
                              }}
                              title="Копировать команду установки Docker Drop"
                              className="rounded-[3px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-1 text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                            >
                              <Copy className="size-3" />
                            </button>
                          </div>
                        </td>
                        <td className="px-3 text-right">
                          <div className="inline-flex items-center justify-end gap-1">
                            <button
                              type="button"
                              onClick={() => {
                                setDropTarget(c);
                                setDropTab("system");
                              }}
                              className="inline-flex h-6 items-center gap-1 rounded-[3px] border border-[var(--accent-blue)]/50 bg-[var(--bg-elevated)] px-2 text-[10.5px] font-medium text-[var(--accent-blue)] hover:bg-[var(--accent-blue)] hover:text-white"
                            >
                              <Send className="size-3" />
                              Передать
                            </button>
                            {/* Section 2.2: Hide 'Запустить' for running containers */}
                            {!isRunning ? (
                              <button
                                type="button"
                                disabled={busyKey === `${cname}:start`}
                                onClick={() => void runAction(cname, "start")}
                                className="inline-flex h-6 items-center gap-1 rounded-[3px] border border-[var(--bull)]/50 bg-[var(--bull-bg)] px-2 text-[10.5px] font-medium text-[var(--bull)]"
                              >
                                <Play className="size-3" />
                                Запустить
                              </button>
                            ) : null}
                            <button
                              type="button"
                              disabled={busyKey === `${cname}:restart`}
                              onClick={() => void runAction(cname, "restart")}
                              className="inline-flex h-6 items-center gap-1 rounded-[3px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2 text-[10.5px] text-[var(--text-primary)] hover:border-[var(--border-strong)]"
                            >
                              <RotateCcw className="size-3" />
                              Перезапустить
                            </button>
                            {isRunning ? (
                              <button
                                type="button"
                                disabled={busyKey === `${cname}:stop`}
                                onClick={() => void runAction(cname, "stop")}
                                className="inline-flex h-6 items-center gap-1 rounded-[3px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2 text-[10.5px] text-[var(--bear)] hover:border-[var(--bear)]"
                              >
                                <Square className="size-2.5" />
                                Стоп
                              </button>
                            ) : null}
                            <button
                              type="button"
                              onClick={() => void openLogs(cname)}
                              className="inline-flex h-6 items-center gap-1 rounded-[3px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2 text-[10.5px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                            >
                              <Terminal className="size-3" />
                              Логи
                            </button>
                            <button
                              type="button"
                              onClick={() => setDeleteTarget(c)}
                              className="rounded-[3px] p-1 text-[var(--text-muted)] hover:text-[var(--bear)]"
                              title="Удалить из реестра"
                            >
                              <Trash2 className="size-3.5" />
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        )}
      </div>
        </>
      )}

      {twoFactorModal}

      {/* Logs Modal */}
      <TerminalModal
        open={Boolean(logsTarget)}
        onClose={() => setLogsTarget(null)}
        title={`Логи контейнера · ${logsTarget || ""}`}
        size="lg"
      >
        <pre className="pro-scroll max-h-[60vh] overflow-auto rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3 font-mono text-[11px] whitespace-pre-wrap text-[var(--text-primary)] select-text">
          {logsText}
        </pre>
      </TerminalModal>

      {/* Drop Token Modal */}
      <TerminalModal
        open={Boolean(tokenModalTarget)}
        onClose={() => {
          setTokenModalTarget(null);
          setRevealedToken(null);
        }}
        title={`Drop Token · ${tokenModalTarget?.display_name || tokenModalTarget?.name || ""}`}
        size="md"
      >
        <div className="space-y-3 text-xs">
          <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-2.5 font-mono break-all select-text">
            {revealedToken || "—"}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => {
                if (revealedToken) {
                  void navigator.clipboard?.writeText(revealedToken);
                  notify.success("Drop Token скопирован");
                }
              }}
              className="rounded-[4px] bg-[var(--accent-blue)] px-3 py-1.5 text-xs font-medium text-white"
            >
              Копировать токен
            </button>
            <button
              type="button"
              onClick={() => {
                if (tokenModalTarget) handleRevealDropToken(tokenModalTarget, true);
              }}
              className="rounded-[4px] border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-1.5 text-xs font-medium text-[var(--text-primary)]"
            >
              Перевыпустить токен
            </button>
            <button
              type="button"
              onClick={() => {
                void navigator.clipboard?.writeText(installCmd);
                notify.success("Команда установки скопирована");
              }}
              className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-1.5 text-xs text-[var(--text-secondary)]"
            >
              Копировать команду установки
            </button>
          </div>
        </div>
      </TerminalModal>

      {/* Docker Drop Transfer Modal (3 Sources — Section 9.3) */}
      <TerminalModal
        open={Boolean(dropTarget)}
        onClose={() => setDropTarget(null)}
        title={`Передать в контейнер · ${dropTarget?.display_name || dropTarget?.name || ""}`}
        size="md"
      >
        <div className="space-y-3 text-xs">
          <div className="grid grid-cols-3 gap-1 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-1">
            {(
              [
                { id: "system", label: "Из системы (1 клик)" },
                { id: "file", label: "Кастомный файл" },
                { id: "snippets", label: "Тексты (Сниппеты)" },
              ] as const
            ).map((t) => (
              <button
                key={t.id}
                type="button"
                onClick={() => setDropTab(t.id)}
                className={`rounded-[3px] px-2 py-1.5 text-[11px] font-medium ${
                  dropTab === t.id
                    ? "bg-[var(--bg-panel)] text-[var(--text-primary)] ring-1 ring-[var(--border-strong)]"
                    : "text-[var(--text-muted)]"
                }`}
              >
                {t.label}
              </button>
            ))}
          </div>

          {dropTab === "system" ? (
            <div className="space-y-2.5">
              <div>
                <label className="mb-1 block text-[11px] text-[var(--text-muted)]">Счёт MT5</label>
                <select
                  value={sysAccountId}
                  onChange={(e) => setSysAccountId(e.target.value)}
                  className="h-8 w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2 text-xs text-[var(--text-primary)]"
                >
                  {accounts.map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.name} (#{a.mt5_login}
                      {a.is_demo ? " · ДЕМО" : ""})
                    </option>
                  ))}
                </select>
              </div>
              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={() => setSysSourceKind("bridge_set")}
                  className={`rounded-[4px] border p-2 text-left ${
                    sysSourceKind === "bridge_set"
                      ? "border-[var(--accent-blue)] bg-[var(--bg-elevated)]"
                      : "border-[var(--border-subtle)]"
                  }`}
                >
                  <div className="font-semibold">Готовый .set MT5 Bridge</div>
                  <div className="text-[10px] text-[var(--text-muted)]">UTF-16LE с предзаполненным ключом</div>
                </button>
                <button
                  type="button"
                  onClick={() => setSysSourceKind("bridge_key")}
                  className={`rounded-[4px] border p-2 text-left ${
                    sysSourceKind === "bridge_key"
                      ? "border-[var(--accent-blue)] bg-[var(--bg-elevated)]"
                      : "border-[var(--border-subtle)]"
                  }`}
                >
                  <div className="font-semibold">Bridge Ingest Key</div>
                  <div className="text-[10px] text-[var(--text-muted)]">Секретный сниппет (TTL 15 мин)</div>
                </button>
              </div>
              <button
                type="button"
                onClick={handleSendSystem}
                className="w-full rounded-[4px] bg-[var(--accent-blue)] py-2 text-xs font-semibold text-white"
              >
                Передать в контейнер (2FA)
              </button>
            </div>
          ) : dropTab === "file" ? (
            <div className="space-y-2.5">
              <label className="flex cursor-pointer flex-col items-center justify-center gap-1.5 rounded-[4px] border border-dashed border-[var(--border-strong)] bg-[var(--bg-canvas)] p-6 text-center">
                <Upload className="size-5 text-[var(--accent-blue)]" />
                <span className="font-medium text-[var(--text-primary)]">
                  {selectedFile ? `${selectedFile.name} (${(selectedFile.size / 1024).toFixed(1)} KB)` : "Выберите или перетащите файл"}
                </span>
                <span className="font-mono text-[10px] text-[var(--text-muted)]">
                  .ex5, .mq5, .mqh, .set, .csv, .txt, .json · до 25 MB · SHA-256
                </span>
                <input
                  type="file"
                  className="hidden"
                  accept=".ex5,.mq5,.mqh,.set,.csv,.txt,.json"
                  onChange={(e) => setSelectedFile(e.target.files?.[0] || null)}
                />
              </label>
              <button
                type="button"
                disabled={!selectedFile}
                onClick={handleSendFile}
                className="inline-flex w-full items-center justify-center gap-1.5 rounded-[4px] bg-[var(--accent-blue)] py-2 text-xs font-semibold text-white disabled:opacity-50"
              >
                <FileUp className="size-3.5" />
                Отправить файл в _inbox (2FA)
              </button>
            </div>
          ) : (
            <div className="space-y-2.5">
              <div className="flex items-center justify-between">
                <span className="text-[11px] text-[var(--text-muted)]">Время жизни (TTL):</span>
                <div className="flex items-center gap-1">
                  {([15, 60, 1440] as const).map((m) => (
                    <button
                      key={m}
                      type="button"
                      onClick={() => setSnippetTtl(m)}
                      className={`rounded-[3px] border px-2 py-0.5 font-mono text-[10px] ${
                        snippetTtl === m
                          ? "border-[var(--accent-blue)] bg-[var(--bg-elevated)] text-[var(--text-primary)]"
                          : "border-[var(--border-subtle)] text-[var(--text-muted)]"
                      }`}
                    >
                      {m === 15 ? "15 мин" : m === 60 ? "1 час" : "24 часа"}
                    </button>
                  ))}
                </div>
              </div>
              <div className="max-h-56 space-y-2 overflow-y-auto">
                {snippets.map((s, idx) => (
                  <div key={idx} className="space-y-1 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-2">
                    <div className="flex items-center gap-2">
                      <input
                        type="text"
                        value={s.label}
                        onChange={(e) =>
                          setSnippets((prev) => prev.map((x, i) => (i === idx ? { ...x, label: e.target.value } : x)))
                        }
                        placeholder="Подпись блока"
                        className="h-7 flex-1 rounded-[3px] border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2 text-xs"
                      />
                      <label className="flex items-center gap-1 text-[10px] text-[var(--text-muted)]">
                        <input
                          type="checkbox"
                          checked={s.is_secret}
                          onChange={(e) =>
                            setSnippets((prev) =>
                              prev.map((x, i) => (i === idx ? { ...x, is_secret: e.target.checked } : x)),
                            )
                          }
                        />
                        Секрет
                      </label>
                    </div>
                    <textarea
                      rows={2}
                      value={s.content}
                      onChange={(e) =>
                        setSnippets((prev) => prev.map((x, i) => (i === idx ? { ...x, content: e.target.value } : x)))
                      }
                      placeholder="Текст или параметры…"
                      className="w-full rounded-[3px] border border-[var(--border-subtle)] bg-[var(--bg-input)] p-1.5 font-mono text-[11px]"
                    />
                  </div>
                ))}
              </div>
              <div className="flex items-center justify-between gap-2">
                <button
                  type="button"
                  onClick={() => setSnippets((prev) => [...prev, { label: `Блок #${prev.length + 1}`, content: "", is_secret: false }])}
                  className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 py-1 text-[11px]"
                >
                  + Добавить блок
                </button>
                {dropTarget ? (
                  <button
                    type="button"
                    onClick={() => void handlePurgeSnippets(dropTarget)}
                    className="rounded-[4px] border border-[var(--bear)]/50 px-2.5 py-1 text-[11px] text-[var(--bear)]"
                  >
                    Очистить в контейнере (purge)
                  </button>
                ) : null}
              </div>
              <button
                type="button"
                onClick={handleSendSnippets}
                className="w-full rounded-[4px] bg-[var(--accent-blue)] py-2 text-xs font-semibold text-white"
              >
                Отправить тексты в контейнер (2FA)
              </button>
            </div>
          )}
        </div>
      </TerminalModal>

      <ConfirmDialog
        open={Boolean(deleteTarget)}
        onClose={() => setDeleteTarget(null)}
        title="Удалить контейнер из реестра"
        description={`Удалить ${deleteTarget?.display_name || deleteTarget?.name || ""}?`}
        confirmLabel="Удалить"
        destructive
        onConfirm={handleDelete}
      />
    </div>
  );
}
