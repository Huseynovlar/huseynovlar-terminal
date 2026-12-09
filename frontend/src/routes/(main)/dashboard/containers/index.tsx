import { type DragEvent, useCallback, useEffect, useMemo, useState } from "react";

import { createFileRoute, Link } from "@tanstack/react-router";
import {
  Archive,
  ArchiveRestore,
  Copy,
  FileUp,
  KeyRound,
  Pencil,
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
  DataTable,
  type DataTableColumn,
  PageHeader,
  TerminalModal,
  useRequire2FA,
} from "@/components/core";
import {
  DockerNodeBadge,
  DockerNodeFilterBar,
  type DockerNodeStatus,
  DockerOfflineNodesBanner,
} from "@/components/pro/DockerNodeBadge";
import { ContainerUiToggleButton } from "@/components/pro/ContainerUiToggleButton";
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
  registered?: boolean;
  node_id?: string;
  node_name?: string;
  is_remote?: boolean;
  node_location?: string | null;
  image?: string;
  state?: string;
  status?: string;
  uptime_label?: string;
  cpu_pct?: number | null;
  mem_mb?: number | null;
  mem_limit_mb?: number | null;
  mem_pct?: number | null;
  net_io_label?: string | null;
  stats_history?: Array<{ cpu: number; ram: number }>;
  docker_reachable?: boolean;
  auto_heal_enabled?: boolean;
  watchdog_threshold_sec?: number;
  drop_connected?: boolean;
  drop_token_prefix?: string | null;
  drop_install_cmd?: string;
  connected_to_ingest?: boolean;
  is_archived?: boolean;
}

interface AccountOption {
  id: string;
  name: string;
  mt5_login: string;
  currency?: string;
  is_demo?: boolean;
}

interface LogsModalTarget {
  name: string;
  nodeId?: string;
  nodeName?: string;
  isRemote?: boolean;
  nodeLocation?: string | null;
}

function ContainersListPage() {
  const [containers, setContainers] = useState<ContainerItem[]>([]);
  const [nodes, setNodes] = useState<DockerNodeStatus[]>([]);
  const [selectedNodeId, setSelectedNodeId] = useState<string>("all");
  const [accounts, setAccounts] = useState<AccountOption[]>([]);
  const [search, setSearch] = useState("");
  const [loading, setLoading] = useState(true);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<ContainerItem | null>(null);

  // Selected container detail view (beautiful institutional view + live WSS sparklines)
  const [selectedRef, setSelectedRef] = useState<{ name: string; nodeId?: string } | null>(null);
  const [statsHistory, setStatsHistory] = useState<Record<string, Array<{ cpu: number; ram: number }>>>({});
  const [lastWssAt, setLastWssAt] = useState<string | null>(null);
  const [detailLogs, setDetailLogs] = useState("");
  const [detailLogsTail, setDetailLogsTail] = useState<100 | 300 | 500>(300);
  const [detailLogFilter, setDetailLogFilter] = useState("");
  const [detailLogsLoading, setDetailLogsLoading] = useState(false);

  // Logs modal
  const [logsTarget, setLogsTarget] = useState<LogsModalTarget | null>(null);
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

  const [showArchivedContainers, setShowArchivedContainers] = useState(false);

  // Edit container modal (alias / host group / watchdog / archive)
  const [editTarget, setEditTarget] = useState<ContainerItem | null>(null);
  const [editDisplayName, setEditDisplayName] = useState("");
  const [editHostLabel, setEditHostLabel] = useState("");
  const [editWatchdogSec, setEditWatchdogSec] = useState("180");
  const [editArchived, setEditArchived] = useState(false);
  const [editSaving, setEditSaving] = useState(false);

  const openEditModal = (c: ContainerItem) => {
    setEditTarget(c);
    setEditDisplayName(c.display_name || c.container_name || c.name);
    setEditHostLabel(c.host_label || c.node_name || "huseynovlar-main");
    setEditWatchdogSec(String(c.watchdog_threshold_sec || 180));
    setEditArchived(Boolean(c.is_archived));
  };

  const loadAll = useCallback(
    async (silent = false) => {
      if (!silent) setLoading(true);
      try {
        const params = new URLSearchParams({ include_archived: "true" });
        if (search.trim()) params.set("q", search.trim());
        const qs = `?${params.toString()}`;
        const [cRes, nRes, aList] = await Promise.all([
          apiRequestPaged<ContainerItem>(`/ops/containers${qs}`, 1, 100).catch(() => ({
            items: [] as ContainerItem[],
            total: 0,
          })),
          apiRequest<{ nodes?: DockerNodeStatus[] }>("/ops/nodes").catch(() => ({
            nodes: [] as DockerNodeStatus[],
          })),
          apiRequest<AccountOption[]>("/accounts?env=all").catch(() => [] as AccountOption[]),
        ]);
        setContainers(cRes.items);
        if (Array.isArray(nRes.nodes)) setNodes(nRes.nodes);
        setStatsHistory((prev) => {
          const next = { ...prev };
          for (const item of cRes.items) {
            const cname = item.container_name || item.name;
            const key = `${item.node_id || "main"}:${cname}`;
            const serverHist = Array.isArray(item.stats_history) ? item.stats_history : [];
            const existing = next[key] ?? [];
            if (serverHist.length > 0) {
              next[key] = serverHist.length >= existing.length ? serverHist.slice(-40) : existing;
            } else if (existing.length === 0) {
              next[key] =
                item.cpu_pct != null || item.mem_pct != null
                  ? [{ cpu: Number(item.cpu_pct ?? 0), ram: Number(item.mem_pct ?? 0) }]
                  : [];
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

  const loadDetailLogs = useCallback(async (cname: string, tail: number, nodeId?: string) => {
    setDetailLogsLoading(true);
    try {
      const qs = new URLSearchParams({ tail: String(tail) });
      if (nodeId) qs.set("node_id", nodeId);
      const res = await apiRequest<{ logs: string }>(
        `/ops/containers/${encodeURIComponent(cname)}/logs?${qs.toString()}`,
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
    if (selectedRef) {
      void loadDetailLogs(selectedRef.name, detailLogsTail, selectedRef.nodeId);
    }
  }, [selectedRef, detailLogsTail, loadDetailLogs]);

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
        node_id?: string;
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
    const byNodeName = new Map(items.map((it) => [`${it.node_id || "main"}:${it.container_name}`, it]));
    const byName = new Map(items.map((it) => [it.container_name, it]));
    setContainers((prev) =>
      prev.map((c) => {
        const cname = c.container_name || c.name;
        const cNode = c.node_id || "main";
        const live = byNodeName.get(`${cNode}:${cname}`) ?? (!c.is_remote ? byName.get(cname) : undefined);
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
        const key = `${live.node_id || "main"}:${live.container_name}`;
        const arr = next[key] ? [...next[key]] : [];
        arr.push({ cpu: Number(live.cpu_percent ?? 0), ram: Number(live.memory_pct ?? 0) });
        if (arr.length > 40) arr.splice(0, arr.length - 40);
        next[key] = arr;
      }
      return next;
    });
  });

  const runAction = async (name: string, action: "start" | "stop" | "restart", nodeId?: string) => {
    setBusyKey(`${nodeId || "main"}:${name}:${action}`);
    try {
      const qs = nodeId ? `?node_id=${encodeURIComponent(nodeId)}` : "";
      await apiRequest(`/ops/containers/${encodeURIComponent(name)}/${action}${qs}`, { method: "POST" });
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
    const cname = c.container_name || c.name;
    const targetKey = c.registered ? c.id : cname;
    const nodeQs = c.node_id ? `?node_id=${encodeURIComponent(c.node_id)}` : "";
    try {
      await apiRequest(`/ops/containers/${encodeURIComponent(targetKey)}${nodeQs}`, {
        method: "PATCH",
        body: JSON.stringify({
          auto_heal_enabled: next,
          display_name: c.display_name || cname,
          host_label: c.node_id || c.host_label || "main",
        }),
      });
      notify.success("MT5 Watchdog", `${c.display_name || cname}: Auto-Heal ${next ? "включён" : "выключен"}`);
      await loadAll(true);
    } catch (err) {
      notify.error("Ошибка", err instanceof Error ? err.message : String(err));
    }
  };

  const openLogs = async (c: ContainerItem) => {
    const cname = c.container_name || c.name;
    setLogsTarget({
      name: cname,
      nodeId: c.node_id,
      nodeName: c.node_name,
      isRemote: c.is_remote,
      nodeLocation: c.node_location,
    });
    setLogsText("Загрузка логов…");
    try {
      const qs = new URLSearchParams({ tail: "250" });
      if (c.node_id) qs.set("node_id", c.node_id);
      const res = await apiRequest<{ logs: string }>(
        `/ops/containers/${encodeURIComponent(cname)}/logs?${qs.toString()}`,
      );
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

  const handleRowDrop = (e: DragEvent<HTMLElement>, c: ContainerItem) => {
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
      const nodeQs = deleteTarget.node_id ? `?node_id=${encodeURIComponent(deleteTarget.node_id)}` : "";
      await apiRequest(`/ops/containers/${encodeURIComponent(deleteTarget.id || deleteTarget.name)}${nodeQs}`, {
        method: "DELETE",
      });
      notify.success("Контейнер удалён", deleteTarget.display_name || deleteTarget.name);
      setDeleteTarget(null);
      await loadAll(true);
    } catch (err) {
      notify.error("Ошибка", err instanceof Error ? err.message : String(err));
    }
  };

  const selectedContainer = selectedRef
    ? containers.find(
        (c) =>
          (c.container_name || c.name) === selectedRef.name &&
          (!selectedRef.nodeId || (c.node_id || "main") === selectedRef.nodeId),
      ) ?? null
    : null;

  const { countsByNodeId, filteredContainers, activeCount, archivedCount } = useMemo(() => {
    const byArchive = containers.filter((c) => {
      const archived = Boolean(c.is_archived);
      return showArchivedContainers ? archived : !archived;
    });
    const counts: Record<string, number> = {};
    for (const c of byArchive) {
      const nid = c.node_id || "main";
      counts[nid] = (counts[nid] ?? 0) + 1;
    }
    const filtered =
      selectedNodeId === "all" ? byArchive : byArchive.filter((c) => (c.node_id || "main") === selectedNodeId);
    const activeCnt = containers.filter((c) => !c.is_archived).length;
    const archivedCnt = containers.filter((c) => Boolean(c.is_archived)).length;
    return {
      countsByNodeId: counts,
      filteredContainers: filtered,
      activeCount: activeCnt,
      archivedCount: archivedCnt,
    };
  }, [containers, selectedNodeId, showArchivedContainers]);

  const renderSparkline = (values: number[], stroke: string, gradId: string) => {
    const pts = values.length >= 2 ? values : [values[0] ?? 0, values[0] ?? 0];
    const rawMax = Math.max(...pts);
    const rawMin = Math.min(...pts);
    const spread = rawMax - rawMin;
    const pad = spread > 0.2 ? spread * 0.2 : Math.max(0.5, rawMax * 0.15);
    const minV = Math.max(0, rawMin - pad);
    const maxV = Math.max(minV + 0.5, rawMax + pad);
    const span = maxV - minV;
    const w = 132;
    const h = 36;
    const padX = 3;
    const padY = 4;
    const innerW = w - padX * 2;
    const innerH = h - padY * 2;
    const coordsArr = pts.map((v, i) => {
      const x = padX + (i / Math.max(1, pts.length - 1)) * innerW;
      const y = padY + innerH - ((v - minV) / span) * innerH;
      return { x, y };
    });
    const linePath = coordsArr
      .map((pt, i) => `${i === 0 ? "M" : "L"}${pt.x.toFixed(1)},${pt.y.toFixed(1)}`)
      .join(" ");
    const lastPt = coordsArr[coordsArr.length - 1]!;
    const firstPt = coordsArr[0]!;
    const areaPath = `${linePath} L${lastPt.x.toFixed(1)},${(h - 1).toFixed(1)} L${firstPt.x.toFixed(1)},${(h - 1).toFixed(1)} Z`;
    const midY = (padY + innerH / 2).toFixed(1);
    return (
      <svg viewBox={`0 0 ${w} ${h}`} className="h-9 w-32 shrink-0 overflow-visible">
        <defs>
          <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor={stroke} stopOpacity="0.22" />
            <stop offset="100%" stopColor={stroke} stopOpacity="0.0" />
          </linearGradient>
        </defs>
        <line
          x1={padX}
          y1={midY}
          x2={w - padX}
          y2={midY}
          stroke="var(--border-subtle)"
          strokeDasharray="2 3"
          strokeWidth="1"
        />
        <path d={areaPath} fill={`url(#${gradId})`} />
        <path
          d={linePath}
          fill="none"
          stroke={stroke}
          strokeWidth="1.75"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <circle cx={lastPt.x} cy={lastPt.y} r="4.5" fill={stroke} fillOpacity="0.2" />
        <circle cx={lastPt.x} cy={lastPt.y} r="2.3" fill={stroke} />
      </svg>
    );
  };

  return (
    <div
      data-layout-kind={selectedContainer ? undefined : "fixed"}
      className={selectedContainer ? "space-y-3" : "flex h-full min-h-0 flex-col gap-3 overflow-hidden"}
    >
      {selectedContainer ? (
        (() => {
          const cname = selectedContainer.container_name || selectedContainer.name;
          const cNodeId = selectedContainer.node_id || "main";
          const isRunning =
            (selectedContainer.state || "").toLowerCase() === "running" ||
            (selectedContainer.status || "").toLowerCase().startsWith("up");
          const liveHist = statsHistory[`${cNodeId}:${cname}`];
          const serverHist = Array.isArray(selectedContainer.stats_history) ? selectedContainer.stats_history : [];
          const hist =
            liveHist && liveHist.length >= serverHist.length
              ? liveHist
              : serverHist.length > 0
                ? serverHist
                : liveHist ?? [];
          const cpuSeries = hist.map((p) => p.cpu);
          const ramSeries = hist.map((p) => p.ram);
          const cleanImage =
            selectedContainer.image && !selectedContainer.image.trim().toLowerCase().startsWith("sha256:")
              ? selectedContainer.image.trim()
              : "";
          const filteredLogs = detailLogFilter.trim()
            ? detailLogs
                .split("\n")
                .filter((line) => line.toLowerCase().includes(detailLogFilter.trim().toLowerCase()))
                .join("\n")
            : detailLogs;

          return (
            <>
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 xl:flex-nowrap">
                <div className="flex min-w-0 flex-1 items-center gap-2.5">
                  <button
                    type="button"
                    onClick={() => setSelectedRef(null)}
                    className="inline-flex h-[var(--control-sm)] shrink-0 items-center gap-1 whitespace-nowrap rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2.5 text-[11px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                  >
                    ← Назад к контейнерам
                  </button>
                  <div className="flex min-w-0 flex-1 items-center gap-2">
                    <Server className="size-4 shrink-0 text-[var(--color-primary)]" />
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="truncate text-sm font-semibold text-[var(--text-primary)]">
                          {selectedContainer.display_name || cname}
                        </span>
                        <DockerNodeBadge
                          nodeId={selectedContainer.node_id}
                          nodeName={selectedContainer.node_name || selectedContainer.host_label}
                          isRemote={selectedContainer.is_remote}
                          location={selectedContainer.node_location}
                        />
                        <span
                          className="shrink-0 rounded-[2px] px-1.5 py-0.5 font-mono text-[10px] font-bold uppercase"
                          style={{
                            backgroundColor: isRunning ? "var(--bg-flash-up)" : "var(--bg-toolbar)",
                            color: isRunning ? "var(--color-profit)" : "var(--text-secondary)",
                          }}
                        >
                          {isRunning ? "RUNNING" : selectedContainer.state || "STOPPED"}
                        </span>
                      </div>
                      <div
                        className="truncate font-mono text-[10.5px] text-[var(--text-secondary)]"
                        title={
                          cleanImage
                            ? `${cname} · ${selectedContainer.node_name || selectedContainer.host_label || "huseynovlar-main"} · ${cleanImage}`
                            : `${cname} · ${selectedContainer.node_name || selectedContainer.host_label || "huseynovlar-main"}`
                        }
                      >
                        {cname} · {selectedContainer.node_name || selectedContainer.host_label || "huseynovlar-main"}
                        {cleanImage ? ` · ${cleanImage}` : ""}
                      </div>
                    </div>
                  </div>
                </div>

                <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => openEditModal(selectedContainer)}
                    className="ht-pressable inline-flex h-[var(--control-sm)] items-center gap-1 whitespace-nowrap rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2.5 text-[11px] font-medium text-[var(--text-primary)] hover:border-[var(--color-primary)]"
                  >
                    <Pencil className="size-3" />
                    Редактировать
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setDropTarget(selectedContainer);
                      setDropTab("system");
                    }}
                    className="inline-flex h-[var(--control-sm)] items-center gap-1 whitespace-nowrap rounded-[4px] bg-[var(--color-primary)] px-2.5 text-[11px] font-medium text-white"
                  >
                    <Send className="size-3.5" />
                    Передать в контейнер
                  </button>
                  <ContainerUiToggleButton
                    nodeId={selectedContainer.node_id}
                    containerName={cname}
                    isRunning={isRunning}
                  />
                  {!isRunning ? (
                    <button
                      type="button"
                      disabled={busyKey === `${cNodeId}:${cname}:start`}
                      onClick={() => void runAction(cname, "start", selectedContainer.node_id)}
                      className="inline-flex h-[var(--control-sm)] items-center gap-1 whitespace-nowrap rounded-[4px] border border-[var(--color-profit)]/50 bg-[var(--bg-flash-up)] px-2.5 text-[11px] font-medium text-[var(--color-profit)]"
                    >
                      <Play className="size-3" />
                      Запустить
                    </button>
                  ) : null}
                  <button
                    type="button"
                    disabled={busyKey === `${cNodeId}:${cname}:restart`}
                    onClick={() => void runAction(cname, "restart", selectedContainer.node_id)}
                    className="inline-flex h-[var(--control-sm)] items-center gap-1 whitespace-nowrap rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2.5 text-[11px] font-medium text-[var(--text-primary)]"
                  >
                    <RotateCcw className="size-3" />
                    Перезапустить
                  </button>
                  {isRunning ? (
                    <button
                      type="button"
                      disabled={busyKey === `${cNodeId}:${cname}:stop`}
                      onClick={() => void runAction(cname, "stop", selectedContainer.node_id)}
                      className="inline-flex h-[var(--control-sm)] items-center gap-1 whitespace-nowrap rounded-[4px] border border-[var(--color-loss)]/50 bg-[var(--bg-flash-down)] px-2.5 text-[11px] font-medium text-[var(--color-loss)]"
                    >
                      <Square className="size-3" />
                      Стоп
                    </button>
                  ) : null}
                </div>
              </div>

              {/* 4 Live KPI Cards */}
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-4">
                <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
                  <div className="flex items-center justify-between">
                    <span className="font-mono text-[10px] uppercase tracking-wider text-[var(--text-secondary)]">
                      CPU Load (WSS)
                    </span>
                    <span className="font-mono text-[10px] text-[var(--text-secondary)]">{hist.length} тик.</span>
                  </div>
                  <div className="mt-1.5 flex items-end justify-between gap-2">
                    <div className="font-mono text-xl font-semibold tabular-nums text-[var(--text-primary)]">
                      {(selectedContainer.cpu_pct ?? 0).toFixed(1)}%
                    </div>
                    {renderSparkline(cpuSeries, "var(--color-primary)", "container-cpu-grad")}
                  </div>
                </div>

                <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
                  <div className="flex items-center justify-between">
                    <span className="font-mono text-[10px] uppercase tracking-wider text-[var(--text-secondary)]">
                      RAM (MB / %)
                    </span>
                    <span className="font-mono text-[10px] tabular-nums text-[var(--text-secondary)]">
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
                    {renderSparkline(ramSeries, "var(--color-profit)", "container-ram-grad")}
                  </div>
                </div>

                <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
                  <span className="font-mono text-[10px] uppercase tracking-wider text-[var(--text-secondary)]">
                    Сетевой I/O (RX / TX)
                  </span>
                  <div className="mt-2 font-mono text-base font-semibold tabular-nums text-[var(--text-primary)]">
                    {selectedContainer.net_io_label || "0.0 MB / 0.0 MB"}
                  </div>
                  <div className="mt-1 font-mono text-[10px] text-[var(--text-secondary)]">
                    Сеть: exness_mt5_ingest {selectedContainer.connected_to_ingest ? "· OK" : ""}
                  </div>
                </div>

                <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
                  <div className="flex items-center justify-between">
                    <span className="font-mono text-[10px] uppercase tracking-wider text-[var(--text-secondary)]">
                      Uptime & Auto-Heal
                    </span>
                    <button
                      type="button"
                      onClick={() => void toggleAutoHeal(selectedContainer)}
                      className={`inline-flex items-center gap-1 rounded-[3px] border px-1.5 py-0.5 font-mono text-[10px] font-semibold ${
                        selectedContainer.auto_heal_enabled
                          ? "border-[var(--color-profit)]/50 bg-[var(--bg-flash-up)] text-[var(--color-profit)]"
                          : "border-[var(--border-subtle)] bg-[var(--bg-workspace)] text-[var(--text-secondary)]"
                      }`}
                    >
                      <Shield className="size-2.5" />
                      {selectedContainer.auto_heal_enabled ? "ВКЛ" : "ВЫКЛ"}
                    </button>
                  </div>
                  <div className="mt-2 font-mono text-base font-semibold tabular-nums text-[var(--text-primary)]">
                    {selectedContainer.uptime_label && selectedContainer.uptime_label !== "—"
                      ? selectedContainer.uptime_label
                      : isRunning
                        ? "Запущен"
                        : selectedContainer.docker_reachable === false
                          ? "Нода офлайн"
                          : "Не запущен на хосте"}
                  </div>
                  <div className="mt-0.5 font-mono text-[10px] text-[var(--text-secondary)]">
                    Порог Watchdog: {selectedContainer.watchdog_threshold_sec || 180} сек · {selectedContainer.node_name || cNodeId}
                  </div>
                </div>
              </div>

              {/* 2-Column Body: Profile & Docker Drop (Left 4) + Live Logs Console (Right 8) */}
              <div className="grid grid-cols-1 gap-3 lg:grid-cols-12">
                <div className="space-y-3 lg:col-span-4">
                  <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
                    <div className="border-b border-[var(--border-subtle)] pb-2 text-xs font-semibold text-[var(--text-primary)]">
                      Huseynovlar Docker Drop
                    </div>
                    <div className="mt-2.5 space-y-2 text-xs">
                      <div className="flex items-center justify-between">
                        <span className="text-[var(--text-secondary)]">Статус клиента</span>
                        <span
                          className="font-mono text-[11px] font-semibold"
                          style={{
                            color: selectedContainer.drop_connected ? "var(--color-profit)" : "var(--text-secondary)",
                          }}
                        >
                          ● {selectedContainer.drop_connected ? "Drop: Подключён" : "Офлайн"}
                        </span>
                      </div>
                      <div className="flex items-center justify-between">
                        <span className="text-[var(--text-secondary)]">Токен</span>
                        <span className="font-mono text-[11px] text-[var(--text-secondary)]">
                          {selectedContainer.drop_token_prefix || "не выпущен"}
                        </span>
                      </div>
                      <div className="flex items-center justify-between">
                        <span className="text-[var(--text-secondary)]">Входящая папка</span>
                        <span className="font-mono text-[11px] text-[var(--text-secondary)]">/home/trader/_inbox</span>
                      </div>
                      <div className="flex flex-wrap gap-1.5 pt-2">
                        <button
                          type="button"
                          onClick={() => void handleRevealDropToken(selectedContainer, false)}
                          className="inline-flex h-[var(--control-sm)] items-center gap-1 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2.5 text-[11px] font-medium text-[var(--text-primary)]"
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
                          className="inline-flex h-[var(--control-sm)] items-center gap-1 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2.5 text-[11px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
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
                          className="inline-flex h-[var(--control-sm)] items-center gap-1 rounded-[4px] border border-[var(--color-primary)]/50 bg-[var(--bg-toolbar)] px-2.5 text-[11px] font-medium text-[var(--color-primary)]"
                        >
                          <Send className="size-3" />
                          Сниппеты
                        </button>
                      </div>
                    </div>
                  </div>

                  <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
                    <div className="border-b border-[var(--border-subtle)] pb-2 text-xs font-semibold text-[var(--text-primary)]">
                      Телеметрия и параметры узла
                    </div>
                    <div className="mt-2.5 space-y-1.5 font-mono text-[11px]">
                      <div className="flex justify-between gap-2">
                        <span className="text-[var(--text-secondary)]">Docker Name</span>
                        <span className="text-[var(--text-primary)]">{cname}</span>
                      </div>
                      <div className="flex justify-between gap-2">
                        <span className="text-[var(--text-secondary)]">Узел / Хост</span>
                        <span className="text-[var(--text-primary)]">
                          {selectedContainer.host_label || "huseynovlar-main"}
                        </span>
                      </div>
                      <div className="flex justify-between gap-2">
                        <span className="text-[var(--text-secondary)]">Последний WSS</span>
                        <span className="tabular-nums text-[var(--text-secondary)]">
                          {lastWssAt ? new Date(lastWssAt).toLocaleTimeString("ru-RU") : "ожидание…"}
                        </span>
                      </div>
                    </div>
                  </div>
                </div>

                <div className="flex flex-col overflow-hidden rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] lg:col-span-8">
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-3 py-2">
                    <div className="flex flex-wrap items-center gap-1.5 text-xs font-semibold text-[var(--text-primary)]">
                      <Terminal className="size-3.5 text-[var(--color-primary)]" />
                      <span>Логи контейнера</span>
                      <DockerNodeBadge
                        nodeId={selectedContainer.node_id}
                        nodeName={selectedContainer.node_name || selectedContainer.host_label}
                        isRemote={selectedContainer.is_remote}
                        location={selectedContainer.node_location}
                      />
                      {detailLogsLoading ? (
                        <span className="font-mono text-[10px] text-[var(--text-secondary)]">загрузка…</span>
                      ) : null}
                    </div>
                    <div className="flex items-center gap-1.5">
                      <input
                        type="text"
                        value={detailLogFilter}
                        onChange={(e) => setDetailLogFilter(e.target.value)}
                        placeholder="Фильтр по строкам…"
                        className="h-6 w-40 rounded-[3px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 font-mono text-[11px] text-[var(--text-primary)] outline-none focus:border-[var(--color-primary)]"
                      />
                      {([100, 300, 500] as const).map((n) => (
                        <button
                          key={n}
                          type="button"
                          onClick={() => setDetailLogsTail(n)}
                          className={`h-6 rounded-[3px] border px-2 font-mono text-[10px] ${
                            detailLogsTail === n
                              ? "border-[var(--color-primary)] bg-[var(--color-primary)] text-white"
                              : "border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)]"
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
                        className="inline-flex h-6 items-center gap-1 rounded-[3px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 font-mono text-[10px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                      >
                        <Copy className="size-3" />
                        Копировать
                      </button>
                    </div>
                  </div>
                  <div className="bg-[var(--bg-surface)] p-2.5">
                    <pre className="pro-scroll h-[380px] overflow-auto rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 font-mono text-[11px] leading-relaxed text-[var(--text-primary)] select-text">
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
            title="Docker-контейнеры MT5"
            badge={`${containers.length}`}
            showBack
            backTo="/infrastructure"
            actions={
              <div className="flex items-center gap-1.5">
                <input
                  type="text"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="Поиск контейнера…"
                  className="h-[var(--control-sm)] w-48 rounded-[var(--radius-control)] border border-[var(--border-default)] bg-[var(--bg-surface)] px-2.5 text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--focus-ring)]"
                />
                <Link
                  to="/dashboard/containers/new"
                  className="inline-flex h-[var(--control-sm)] items-center gap-1.5 rounded-[var(--radius-control)] border border-[var(--color-primary)] bg-[var(--color-primary)] px-2.5 text-[12px] font-medium text-[var(--text-on-primary)] transition-colors duration-[var(--motion-micro)] hover:bg-[var(--color-primary-hover)]"
                >
                  <Plus className="size-3.5" />
                  Добавить контейнер
                </Link>
              </div>
            }
          />

          <DockerOfflineNodesBanner nodes={nodes} />

          <DataTable<ContainerItem>
            tableId="docker_containers_management"
            className="min-h-0 flex-1"
            data={filteredContainers}
            loading={loading && containers.length === 0}
            skeletonRows={5}
            selectable={false}
            paginate
            enableColumnManager
            enableExport
            emptyText={showArchivedContainers ? "Архив контейнеров пуст" : "Контейнеры MT5 не зарегистрированы"}
            toolbarLeft={
              <div className="flex flex-wrap items-center gap-2">
                <div className="inline-flex h-[var(--control-sm)] items-center rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-0.5 text-[11px]">
                  <button
                    type="button"
                    onClick={() => setShowArchivedContainers(false)}
                    className={`h-6 rounded-[3px] px-2.5 font-medium transition-colors ${
                      !showArchivedContainers
                        ? "bg-[var(--color-primary)] text-white"
                        : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                    }`}
                  >
                    Активные ({activeCount})
                  </button>
                  <button
                    type="button"
                    onClick={() => setShowArchivedContainers(true)}
                    className={`inline-flex h-6 items-center gap-1 rounded-[3px] px-2.5 font-medium transition-colors ${
                      showArchivedContainers
                        ? "bg-[var(--color-primary)] text-white"
                        : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                    }`}
                  >
                    <Archive className="size-3" />
                    <span>Архив ({archivedCount})</span>
                  </button>
                </div>
                <DockerNodeFilterBar
                  nodes={nodes}
                  selectedNodeId={selectedNodeId}
                  onChange={setSelectedNodeId}
                  totalCount={showArchivedContainers ? archivedCount : activeCount}
                  countsByNodeId={countsByNodeId}
                />
              </div>
            }
            getRowId={(c) => `${c.node_id || "main"}:${c.id || c.container_name || c.name}`}
            onRowClick={(c) => setSelectedRef({ name: c.container_name || c.name, nodeId: c.node_id })}
            columns={[
              {
                id: "id",
                header: "ID",
                label: "ID",
                defaultWidth: 80,
                render: (c) => (
                  <span className="font-mono text-[11px] text-[var(--text-secondary)] tabular-nums">
                    {String(c.docker_id || c.id || "").slice(0, 8) || "—"}
                  </span>
                ),
                exportValue: (c) => c.docker_id || c.id || "",
              },
              {
                id: "name",
                header: "Имя",
                label: "Имя",
                sortable: true,
                render: (c) => {
                  const cname = c.container_name || c.name;
                  return (
                    <div
                      onDragOver={(e) => {
                        e.preventDefault();
                        setDragOverId(c.id || cname);
                      }}
                      onDragLeave={() => setDragOverId(null)}
                      onDrop={(e) => handleRowDrop(e, c)}
                      className={dragOverId === (c.id || cname) ? "rounded-[2px] bg-[var(--color-primary)]/15 px-1" : ""}
                    >
                      <div className="flex flex-wrap items-center gap-1.5 font-medium text-[var(--text-primary)]">
                        <Server className="size-3.5 shrink-0 text-[var(--color-primary)]" />
                        <span>{c.display_name || cname}</span>
                        <DockerNodeBadge
                          nodeId={c.node_id}
                          nodeName={c.node_name || c.host_label}
                          isRemote={c.is_remote}
                          location={c.node_location}
                        />
                      </div>
                      <div className="font-mono text-[10px] text-[var(--text-secondary)]">
                        {cname}
                        {c.node_location ? ` · ${c.node_location}` : ""}
                      </div>
                    </div>
                  );
                },
                exportValue: (c) => c.display_name || c.container_name || c.name,
              },
              {
                id: "status",
                header: "Статус",
                label: "Статус",
                sortable: true,
                render: (c) => {
                  const isRunning =
                    (c.state || "").toLowerCase() === "running" ||
                    (c.status || "").toLowerCase().startsWith("up");
                  return (
                    <span
                      className="inline-flex items-center gap-1 rounded-[2px] px-1.5 py-0.5 font-mono text-[10px] font-bold uppercase"
                      style={{
                        backgroundColor: isRunning ? "var(--bg-flash-up)" : "var(--bg-toolbar)",
                        color: isRunning ? "var(--color-profit)" : "var(--text-secondary)",
                      }}
                    >
                      {isRunning ? "RUNNING" : c.state || "STOPPED"}
                    </span>
                  );
                },
                exportValue: (c) => c.state || c.status || "STOPPED",
              },
              {
                id: "cpu_pct",
                header: "CPU %",
                label: "CPU %",
                align: "right",
                numeric: true,
                sortable: true,
                render: (c) => (
                  <span className="font-mono tabular-nums text-[var(--text-primary)]">
                    {c.cpu_pct != null ? `${c.cpu_pct.toFixed(1)}%` : "0.0%"}
                  </span>
                ),
                exportValue: (c) => c.cpu_pct ?? 0,
              },
              {
                id: "mem_mb",
                header: "RAM (MB / %)",
                label: "RAM (MB / %)",
                align: "right",
                numeric: true,
                sortable: true,
                render: (c) => (
                  <span className="font-mono tabular-nums text-[var(--text-primary)]">
                    {c.mem_mb != null
                      ? `${Math.round(c.mem_mb)} MB (${(c.mem_pct ?? 0).toFixed(1)}%)`
                      : "0 MB (0.0%)"}
                  </span>
                ),
                exportValue: (c) => c.mem_mb ?? 0,
              },
              {
                id: "net_io",
                header: "Net I/O",
                label: "Net I/O",
                align: "right",
                render: (c) => (
                  <span className="font-mono tabular-nums text-[var(--text-secondary)]">
                    {c.net_io_label || "0.0 MB / 0.0 MB"}
                  </span>
                ),
                exportValue: (c) => c.net_io_label || "",
              },
              {
                id: "uptime",
                header: "Uptime",
                label: "Uptime",
                align: "right",
                render: (c) => (
                  <span className="font-mono tabular-nums text-[var(--text-secondary)]">
                    {c.uptime_label || "—"}
                  </span>
                ),
                exportValue: (c) => c.uptime_label || "",
              },
              {
                id: "auto_heal",
                header: "Auto-Heal",
                label: "Auto-Heal",
                align: "center",
                render: (c) => (
                  <div onClick={(e) => e.stopPropagation()}>
                    <button
                      type="button"
                      onClick={() => void toggleAutoHeal(c)}
                      className={`inline-flex items-center gap-1 rounded-[3px] border px-1.5 py-0.5 font-mono text-[10px] font-semibold ${
                        c.auto_heal_enabled
                          ? "border-[var(--color-profit)]/50 bg-[var(--bg-flash-up)] text-[var(--color-profit)]"
                          : "border-[var(--border-subtle)] bg-[var(--bg-workspace)] text-[var(--text-secondary)]"
                      }`}
                    >
                      <Shield className="size-2.5" />
                      {c.auto_heal_enabled ? "ВКЛ" : "ВЫКЛ"}
                    </button>
                  </div>
                ),
                exportValue: (c) => (c.auto_heal_enabled ? "ON" : "OFF"),
              },
              {
                id: "docker_drop",
                header: "Docker Drop",
                label: "Docker Drop",
                render: (c) => (
                  <div className="flex items-center gap-1.5" onClick={(e) => e.stopPropagation()}>
                    <span
                      className="inline-flex items-center gap-1 font-mono text-[10px] font-semibold"
                      style={{ color: c.drop_connected ? "var(--color-profit)" : "var(--text-secondary)" }}
                    >
                      ● {c.drop_connected ? "Drop: Подключён" : "Офлайн"}
                    </span>
                    <button
                      type="button"
                      onClick={() => handleRevealDropToken(c, false)}
                      title="Показать / перевыпустить Drop Token"
                      className="rounded-[3px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] p-1 text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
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
                      className="rounded-[3px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] p-1 text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                    >
                      <Copy className="size-3" />
                    </button>
                  </div>
                ),
                exportValue: (c) => (c.drop_connected ? "Connected" : "Offline"),
              },
              {
                id: "actions",
                header: "Действия",
                label: "Действия",
                align: "right",
                sortable: false,
                render: (c) => {
                  const cname = c.container_name || c.name;
                  const cNodeId = c.node_id || "main";
                  const nodeQs = c.node_id ? `?node_id=${encodeURIComponent(c.node_id)}` : "";
                  const isRunning =
                    (c.state || "").toLowerCase() === "running" ||
                    (c.status || "").toLowerCase().startsWith("up");
                  return (
                    <div className="inline-flex items-center justify-end gap-1" onClick={(e) => e.stopPropagation()}>
                      <ContainerUiToggleButton
                        nodeId={c.node_id}
                        containerName={cname}
                        isRunning={isRunning}
                      />
                      <button
                        type="button"
                        onClick={() => openEditModal(c)}
                        title="Редактировать контейнер"
                        className="inline-flex h-6 items-center gap-1 rounded-[3px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2 text-[10.5px] font-medium text-[var(--text-primary)] hover:border-[var(--color-primary)]"
                      >
                        <Pencil className="size-3" />
                        Редактировать
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setDropTarget(c);
                          setDropTab("system");
                        }}
                        className="inline-flex h-6 items-center gap-1 rounded-[3px] border border-[var(--color-primary)]/50 bg-[var(--bg-toolbar)] px-2 text-[10.5px] font-medium text-[var(--color-primary)] hover:bg-[var(--color-primary)] hover:text-white"
                      >
                        <Send className="size-3" />
                        Передать
                      </button>
                      {!isRunning ? (
                        <button
                          type="button"
                          disabled={busyKey === `${cNodeId}:${cname}:start`}
                          onClick={() => void runAction(cname, "start", c.node_id)}
                          className="inline-flex h-6 items-center gap-1 rounded-[3px] border border-[var(--color-profit)]/50 bg-[var(--bg-flash-up)] px-2 text-[10.5px] font-medium text-[var(--color-profit)]"
                        >
                          <Play className="size-3" />
                          Запустить
                        </button>
                      ) : null}
                      <button
                        type="button"
                        disabled={busyKey === `${cNodeId}:${cname}:restart`}
                        onClick={() => void runAction(cname, "restart", c.node_id)}
                        className="inline-flex h-6 items-center gap-1 rounded-[3px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2 text-[10.5px] text-[var(--text-primary)] hover:border-[var(--border-active)]"
                      >
                        <RotateCcw className="size-3" />
                        Перезапустить
                      </button>
                      {isRunning ? (
                        <button
                          type="button"
                          disabled={busyKey === `${cNodeId}:${cname}:stop`}
                          onClick={() => void runAction(cname, "stop", c.node_id)}
                          className="inline-flex h-6 items-center gap-1 rounded-[3px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2 text-[10.5px] text-[var(--color-loss)] hover:border-[var(--color-loss)]"
                        >
                          <Square className="size-2.5" />
                          Стоп
                        </button>
                      ) : null}
                      <button
                        type="button"
                        onClick={() => void openLogs(c)}
                        className="inline-flex h-6 items-center gap-1 rounded-[3px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2 text-[10.5px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                      >
                        <Terminal className="size-3" />
                        Логи
                      </button>
                      {c.is_archived ? (
                        <button
                          type="button"
                          onClick={async () => {
                            const archiveKey = c.registered ? c.id : cname;
                            try {
                              await apiRequest(`/ops/containers/${encodeURIComponent(archiveKey)}/archive${nodeQs}`, {
                                method: "PATCH",
                                body: JSON.stringify({ is_archived: false }),
                              });
                              notify.success("Контейнер восстановлен из архива");
                              void loadAll(true);
                            } catch (err) {
                              notify.error("Ошибка архивации", err instanceof Error ? err.message : String(err));
                            }
                          }}
                          className="rounded-[3px] p-1 text-[var(--color-profit)] hover:bg-[var(--bg-flash-up)]"
                          title="Восстановить из архива"
                        >
                          <ArchiveRestore className="size-3.5" />
                        </button>
                      ) : (
                        <button
                          type="button"
                          onClick={async () => {
                            const archiveKey = c.registered ? c.id : cname;
                            try {
                              await apiRequest(`/ops/containers/${encodeURIComponent(archiveKey)}/archive${nodeQs}`, {
                                method: "PATCH",
                                body: JSON.stringify({ is_archived: true }),
                              });
                              notify.success("Контейнер перенесён в архив");
                              void loadAll(true);
                            } catch (err) {
                              notify.error("Ошибка архивации", err instanceof Error ? err.message : String(err));
                            }
                          }}
                          className="rounded-[3px] p-1 text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                          title="В архив / Отключить"
                        >
                          <Archive className="size-3.5" />
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => setDeleteTarget(c)}
                        className="rounded-[3px] p-1 text-[var(--text-secondary)] hover:text-[var(--color-loss)]"
                        title="Удалить из реестра"
                      >
                        <Trash2 className="size-3.5" />
                      </button>
                    </div>
                  );
                },
              },
            ] as DataTableColumn<ContainerItem>[]}
          />
        </>
      )}

      {twoFactorModal}

      {/* Logs Modal */}
      <TerminalModal
        open={Boolean(logsTarget)}
        onClose={() => setLogsTarget(null)}
        title={
          logsTarget
            ? `Логи контейнера · ${logsTarget.name} · ${
                logsTarget.isRemote
                  ? `REMOTE · ${logsTarget.nodeName || logsTarget.nodeId || ""}`
                  : logsTarget.nodeName || logsTarget.nodeId || "huseynovlar-main"
              }`
            : "Логи контейнера"
        }
        size="lg"
      >
        {logsTarget ? (
          <div className="mb-2 flex items-center justify-between gap-2">
            <DockerNodeBadge
              nodeId={logsTarget.nodeId}
              nodeName={logsTarget.nodeName}
              isRemote={logsTarget.isRemote}
              location={logsTarget.nodeLocation}
            />
            <span className="font-mono text-[10.5px] text-[var(--text-secondary)]">{logsTarget.name}</span>
          </div>
        ) : null}
        <pre className="pro-scroll max-h-[60vh] overflow-auto rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-3 font-mono text-[11px] whitespace-pre-wrap text-[var(--text-primary)] select-text">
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
          <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2.5 font-mono break-all select-text">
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
              className="rounded-[4px] bg-[var(--color-primary)] px-3 py-1.5 text-xs font-medium text-white"
            >
              Копировать токен
            </button>
            <button
              type="button"
              onClick={() => {
                if (tokenModalTarget) handleRevealDropToken(tokenModalTarget, true);
              }}
              className="rounded-[4px] border border-[var(--border-active)] bg-[var(--bg-toolbar)] px-3 py-1.5 text-xs font-medium text-[var(--text-primary)]"
            >
              Перевыпустить токен
            </button>
            <button
              type="button"
              onClick={() => {
                void navigator.clipboard?.writeText(installCmd);
                notify.success("Команда установки скопирована");
              }}
              className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-3 py-1.5 text-xs text-[var(--text-secondary)]"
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
          <div className="grid grid-cols-3 gap-1 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-1">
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
                    ? "bg-[var(--bg-surface)] text-[var(--text-primary)] ring-1 ring-[var(--border-active)]"
                    : "text-[var(--text-secondary)]"
                }`}
              >
                {t.label}
              </button>
            ))}
          </div>

          {dropTab === "system" ? (
            <div className="space-y-2.5">
              <div>
                <label className="mb-1 block text-[11px] text-[var(--text-secondary)]">Счёт MT5</label>
                <select
                  value={sysAccountId}
                  onChange={(e) => setSysAccountId(e.target.value)}
                  className="h-8 w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 text-xs text-[var(--text-primary)]"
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
                      ? "border-[var(--color-primary)] bg-[var(--bg-toolbar)]"
                      : "border-[var(--border-subtle)]"
                  }`}
                >
                  <div className="font-semibold">Готовый .set MT5 Bridge</div>
                  <div className="text-[10px] text-[var(--text-secondary)]">UTF-16LE с предзаполненным ключом</div>
                </button>
                <button
                  type="button"
                  onClick={() => setSysSourceKind("bridge_key")}
                  className={`rounded-[4px] border p-2 text-left ${
                    sysSourceKind === "bridge_key"
                      ? "border-[var(--color-primary)] bg-[var(--bg-toolbar)]"
                      : "border-[var(--border-subtle)]"
                  }`}
                >
                  <div className="font-semibold">Bridge Ingest Key</div>
                  <div className="text-[10px] text-[var(--text-secondary)]">Секретный сниппет (TTL 15 мин)</div>
                </button>
              </div>
              <button
                type="button"
                onClick={handleSendSystem}
                className="w-full rounded-[4px] bg-[var(--color-primary)] py-2 text-xs font-semibold text-white"
              >
                Передать в контейнер (2FA)
              </button>
            </div>
          ) : dropTab === "file" ? (
            <div className="space-y-2.5">
              <label className="flex cursor-pointer flex-col items-center justify-center gap-1.5 rounded-[4px] border border-dashed border-[var(--border-active)] bg-[var(--bg-workspace)] p-6 text-center">
                <Upload className="size-5 text-[var(--color-primary)]" />
                <span className="font-medium text-[var(--text-primary)]">
                  {selectedFile ? `${selectedFile.name} (${(selectedFile.size / 1024).toFixed(1)} KB)` : "Выберите или перетащите файл"}
                </span>
                <span className="font-mono text-[10px] text-[var(--text-secondary)]">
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
                className="inline-flex w-full items-center justify-center gap-1.5 rounded-[4px] bg-[var(--color-primary)] py-2 text-xs font-semibold text-white disabled:opacity-50"
              >
                <FileUp className="size-3.5" />
                Отправить файл в _inbox (2FA)
              </button>
            </div>
          ) : (
            <div className="space-y-2.5">
              <div className="flex items-center justify-between">
                <span className="text-[11px] text-[var(--text-secondary)]">Время жизни (TTL):</span>
                <div className="flex items-center gap-1">
                  {([15, 60, 1440] as const).map((m) => (
                    <button
                      key={m}
                      type="button"
                      onClick={() => setSnippetTtl(m)}
                      className={`rounded-[3px] border px-2 py-0.5 font-mono text-[10px] ${
                        snippetTtl === m
                          ? "border-[var(--color-primary)] bg-[var(--bg-toolbar)] text-[var(--text-primary)]"
                          : "border-[var(--border-subtle)] text-[var(--text-secondary)]"
                      }`}
                    >
                      {m === 15 ? "15 мин" : m === 60 ? "1 час" : "24 часа"}
                    </button>
                  ))}
                </div>
              </div>
              <div className="max-h-56 space-y-2 overflow-y-auto">
                {snippets.map((s, idx) => (
                  <div key={idx} className="space-y-1 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-2">
                    <div className="flex items-center gap-2">
                      <input
                        type="text"
                        value={s.label}
                        onChange={(e) =>
                          setSnippets((prev) => prev.map((x, i) => (i === idx ? { ...x, label: e.target.value } : x)))
                        }
                        placeholder="Подпись блока"
                        className="h-[var(--control-sm)] flex-1 rounded-[3px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 text-xs"
                      />
                      <label className="flex items-center gap-1 text-[10px] text-[var(--text-secondary)]">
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
                      className="w-full rounded-[3px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-1.5 font-mono text-[11px]"
                    />
                  </div>
                ))}
              </div>
              <div className="flex items-center justify-between gap-2">
                <button
                  type="button"
                  onClick={() => setSnippets((prev) => [...prev, { label: `Блок #${prev.length + 1}`, content: "", is_secret: false }])}
                  className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2.5 py-1 text-[11px]"
                >
                  + Добавить блок
                </button>
                {dropTarget ? (
                  <button
                    type="button"
                    onClick={() => void handlePurgeSnippets(dropTarget)}
                    className="rounded-[4px] border border-[var(--color-loss)]/50 px-2.5 py-1 text-[11px] text-[var(--color-loss)]"
                  >
                    Очистить в контейнере (purge)
                  </button>
                ) : null}
              </div>
              <button
                type="button"
                onClick={handleSendSnippets}
                className="w-full rounded-[4px] bg-[var(--color-primary)] py-2 text-xs font-semibold text-white"
              >
                Отправить тексты в контейнер (2FA)
              </button>
            </div>
          )}
        </div>
      </TerminalModal>

      <TerminalModal
        open={Boolean(editTarget)}
        onClose={() => setEditTarget(null)}
        title={`Редактировать контейнер · ${editTarget?.container_name || editTarget?.name || ""}`}
        size="md"
        footer={
          <>
            <button
              type="button"
              disabled={editSaving}
              onClick={() => setEditTarget(null)}
              className="ht-pressable h-8 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-3 text-[12px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
            >
              Отмена
            </button>
            <button
              type="button"
              disabled={editSaving}
              onClick={async () => {
                if (!editTarget) return;
                setEditSaving(true);
                try {
                  const cname = editTarget.container_name || editTarget.name;
                  const targetKey = editTarget.registered ? editTarget.id : cname;
                  const editNodeQs = editTarget.node_id ? `?node_id=${encodeURIComponent(editTarget.node_id)}` : "";
                  const threshold = Math.max(60, Number.parseInt(editWatchdogSec, 10) || 180);
                  await apiRequest(`/ops/containers/${encodeURIComponent(targetKey)}${editNodeQs}`, {
                    method: "PATCH",
                    body: JSON.stringify({
                      display_name: editDisplayName.trim() || cname,
                      host_label: editHostLabel.trim() || editTarget.node_id || editTarget.node_name || "main",
                      watchdog_threshold_sec: threshold,
                    }),
                  });
                  if (Boolean(editTarget.is_archived) !== editArchived) {
                    await apiRequest(`/ops/containers/${encodeURIComponent(targetKey)}/archive${editNodeQs}`, {
                      method: "PATCH",
                      body: JSON.stringify({ is_archived: editArchived }),
                    }).catch(() => undefined);
                  }
                  notify.success("Контейнер обновлён", editDisplayName.trim() || targetKey);
                  setEditTarget(null);
                  await loadAll(true);
                } catch (err) {
                  notify.error("Ошибка сохранения", err instanceof Error ? err.message : String(err));
                } finally {
                  setEditSaving(false);
                }
              }}
              className="ht-pressable h-8 rounded-[4px] border border-[var(--color-primary)] bg-[var(--color-primary)] px-3 text-[12px] font-medium text-white disabled:opacity-50"
            >
              {editSaving ? "Сохранение…" : "Сохранить"}
            </button>
          </>
        }
      >
        <div className="space-y-3 text-xs">
          {editTarget?.is_remote ? (
            <div className="flex items-center gap-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-2.5 py-1.5">
              <DockerNodeBadge
                nodeId={editTarget.node_id}
                nodeName={editTarget.node_name || editTarget.host_label}
                isRemote={editTarget.is_remote}
                location={editTarget.node_location}
              />
              <span className="font-mono text-[10.5px] text-[var(--text-secondary)]">
                Удалённая нода NetBird ({editTarget.node_name || editTarget.node_id})
              </span>
            </div>
          ) : null}
          <div className="space-y-1">
            <label className="text-[11px] font-medium text-[var(--text-secondary)]">Алиас / Название</label>
            <input
              type="text"
              value={editDisplayName}
              onChange={(e) => setEditDisplayName(e.target.value)}
              className="h-8 w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--color-primary)]"
              placeholder="Например, MT5 XAU Prime"
            />
          </div>
          <div className="space-y-1">
            <label className="text-[11px] font-medium text-[var(--text-secondary)]">Группа / Нода (Host Label)</label>
            <input
              type="text"
              value={editHostLabel}
              onChange={(e) => setEditHostLabel(e.target.value)}
              className="h-8 w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 font-mono text-xs text-[var(--text-primary)] outline-none focus:border-[var(--color-primary)]"
              placeholder="huseynovlar-main"
            />
          </div>
          <div className="space-y-1">
            <label className="text-[11px] font-medium text-[var(--text-secondary)]">Порог Watchdog (сек)</label>
            <input
              type="number"
              min={30}
              max={3600}
              value={editWatchdogSec}
              onChange={(e) => setEditWatchdogSec(e.target.value)}
              className="h-8 w-full rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 font-mono text-xs tabular-nums text-[var(--text-primary)] outline-none focus:border-[var(--color-primary)]"
            />
          </div>
          <label className="flex cursor-pointer items-center justify-between rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-3 py-2">
            <div>
              <div className="font-medium text-[var(--text-primary)]">Архивировать контейнер</div>
              <div className="text-[10.5px] text-[var(--text-secondary)]">Скрыть из активного списка по умолчанию</div>
            </div>
            <input
              type="checkbox"
              checked={editArchived}
              onChange={(e) => setEditArchived(e.target.checked)}
              className="size-4 accent-[var(--color-primary)]"
            />
          </label>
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
