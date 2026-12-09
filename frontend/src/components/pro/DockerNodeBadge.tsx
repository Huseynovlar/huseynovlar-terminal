import { AlertTriangle, Network, Server } from "lucide-react";

export interface DockerNodeStatus {
  id: string;
  name: string;
  is_remote: boolean;
  location?: string | null;
  status: "online" | "offline" | string;
  error?: string | null;
  containers_count: number;
  cpu_pct: number | null;
  ram_used_gb: number | null;
  ram_total_gb: number | null;
  ram_pct?: number | null;
}

interface DockerNodeBadgeProps {
  nodeName?: string | null;
  nodeId?: string | null;
  isRemote?: boolean;
  location?: string | null;
}

export function DockerNodeBadge({ nodeName, nodeId, isRemote, location }: DockerNodeBadgeProps) {
  const label = (nodeName || nodeId || "huseynovlar-main").trim();
  const title = location ? `${label} (${location})` : label;

  if (isRemote) {
    return (
      <span
        title={title}
        className="inline-flex shrink-0 items-center gap-1 rounded-[2px] px-1.5 py-0.5 font-mono text-[10px] font-semibold tracking-[0.02em] whitespace-nowrap"
        style={{
          backgroundColor: "color-mix(in srgb, var(--color-primary) 14%, transparent)",
          border: "1px solid color-mix(in srgb, var(--color-primary) 45%, transparent)",
          color: "var(--color-primary)",
        }}
      >
        <Network className="size-2.5 shrink-0" />
        <span>REMOTE · {label}</span>
      </span>
    );
  }

  return (
    <span
      title={title}
      className="inline-flex shrink-0 items-center gap-1 rounded-[2px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-1.5 py-0.5 font-mono text-[10px] font-medium text-[var(--text-secondary)] whitespace-nowrap"
    >
      <Server className="size-2.5 shrink-0 opacity-75" />
      <span>{label}</span>
    </span>
  );
}

interface DockerNodeFilterBarProps {
  nodes: DockerNodeStatus[];
  selectedNodeId: string;
  onChange: (nodeId: string) => void;
  totalCount: number;
  countsByNodeId?: Record<string, number>;
}

export function DockerNodeFilterBar({
  nodes,
  selectedNodeId,
  onChange,
  totalCount,
  countsByNodeId,
}: DockerNodeFilterBarProps) {
  if (nodes.length === 0) return null;

  return (
    <div
      role="tablist"
      aria-label="Фильтр по Docker-нодам"
      className="inline-flex flex-wrap items-center gap-0.5 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-0.5"
    >
      <button
        type="button"
        role="tab"
        aria-selected={selectedNodeId === "all"}
        onClick={() => onChange("all")}
        className={`inline-flex h-6 items-center gap-1.5 rounded-[3px] px-2 font-sans text-[10px] tabular-nums transition-colors ${
          selectedNodeId === "all"
            ? "bg-[var(--color-primary)] font-semibold text-[var(--text-on-primary)]"
            : "font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
        }`}
      >
        <span>Все</span>
        <span className="opacity-80">({totalCount})</span>
      </button>

      {nodes.map((node) => {
        const active = selectedNodeId === node.id;
        const isOnline = node.status === "online";
        const count = countsByNodeId ? (countsByNodeId[node.id] ?? 0) : node.containers_count;
        return (
          <button
            key={node.id}
            type="button"
            role="tab"
            aria-selected={active}
            onClick={() => onChange(node.id)}
            title={node.error ? `${node.name}: ${node.error}` : `${node.name} (${node.status})`}
            className={`inline-flex h-6 items-center gap-1.5 rounded-[3px] px-2 font-sans text-[10px] tabular-nums transition-colors ${
              active
                ? "bg-[var(--color-primary)] font-semibold text-[var(--text-on-primary)]"
                : "font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            }`}
          >
            <span
              className="size-1.5 shrink-0 rounded-full"
              style={{ backgroundColor: isOnline ? "#10b981" : "#ef4444" }}
            />
            <span>{node.name}</span>
            <span className="opacity-80">({count})</span>
          </button>
        );
      })}
    </div>
  );
}

interface DockerOfflineNodesBannerProps {
  nodes: DockerNodeStatus[];
}

export function DockerOfflineNodesBanner({ nodes }: DockerOfflineNodesBannerProps) {
  const offline = nodes.filter((n) => n.status === "offline");
  if (offline.length === 0) return null;

  return (
    <div
      role="status"
      className="flex flex-wrap items-center gap-2 rounded-[4px] px-3 py-1.5 text-xs"
      style={{
        backgroundColor: "color-mix(in srgb, var(--color-warning) 12%, transparent)",
        border: "1px solid color-mix(in srgb, var(--color-warning) 45%, transparent)",
        color: "var(--text-primary)",
      }}
    >
      <AlertTriangle className="size-3.5 shrink-0 text-[var(--color-warning)]" />
      <span className="font-semibold text-[var(--color-warning)]">
        {offline.length === 1 ? "Нода недоступна:" : "Недоступные ноды:"}
      </span>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-[11px]">
        {offline.map((node) => (
          <span key={node.id} className="inline-flex items-center gap-1.5">
            <span className="size-1.5 shrink-0 rounded-full" style={{ backgroundColor: "#ef4444" }} />
            <span className="font-semibold text-[var(--text-primary)]">{node.name}</span>
            {node.error ? <span className="text-[var(--text-secondary)]">({node.error})</span> : null}
          </span>
        ))}
      </div>
    </div>
  );
}
