import { observeResizeRaf } from "@/lib/motion";
import { useEffect, useMemo, useRef, useState } from "react";

import * as echarts from "@/lib/echarts";
import { Maximize2, Minimize2, RotateCcw } from "lucide-react";

import { ChartSkeleton } from "@/components/core";
import { apiRequest } from "@/framework/api-client";
import { usePreferencesStore } from "@/stores/preferences/preferences-provider";

export interface GraphLayerMeta {
  id: string;
  label: string;
  color: string;
  source: string;
}

export interface CapitalGraphNode {
  id: string;
  name: string;
  entity_type: string;
  layer: string;
  ticker?: string;
  sector?: string;
  aum_b?: number;
  holder_kind?: string;
  value_usd?: number;
  lei?: string;
  isin?: string;
}

export interface CapitalGraphEdge {
  source: string;
  target: string;
  layer: string;
  relation: string;
  weight: number;
  qoq_pct?: number;
  value_usd?: number;
  value_label?: string;
}

export interface CapitalGraphResponse {
  query: string;
  center_node_id: string | null;
  active_layers: string[];
  layers_meta: GraphLayerMeta[];
  nodes: CapitalGraphNode[];
  edges: CapitalGraphEdge[];
  crypto_treasuries?: Array<{
    entity: string;
    ticker: string;
    holder_kind: string;
    asset: string;
    holdings: number;
    value_usd: number;
    pct_supply: number;
  }>;
  updated_at_utc: string;
}

interface Ownership13FGraphProps {
  activeQuery: string;
  onSelectEntity: (entity: string) => void;
  onClearQuery: () => void;
}

const DEFAULT_LAYERS = [
  "13f",
  "crypto_treasuries",
  "supply_chain",
  "credit_ma",
  "gleif_lei",
  "usaspending",
  "vc_raises",
];

const LAYER_COLORS: Record<string, string> = {
  "13f": "#3B82F6",
  crypto_treasuries: "#F59E0B",
  supply_chain: "#10B981",
  credit_ma: "#A855F7",
  gleif_lei: "#06B6D4",
  usaspending: "#EF4444",
  vc_raises: "#EC4899",
};

const ENTITY_TYPE_LABELS: Record<string, string> = {
  fund: "Институциональный фонд",
  company: "Публичная компания",
  crypto_asset: "Криптоактив",
  treasury_holder: "Крипто-казна / ETF / Гос.",
  supplier: "Поставщик",
  private_ai: "Частная AI-компания",
  subsidiary: "Дочерняя компания",
  holding: "Холдинг (LEI)",
  bank: "Инвестбанк",
  gov_agency: "Госведомство США",
  vc_fund: "Венчурный фонд (VC)",
  crypto_protocol: "Крипто-протокол",
};

function fmtUsd(v?: number): string {
  if (!v || !Number.isFinite(v)) return "—";
  if (v >= 1e9) return `$${(v / 1e9).toFixed(2)}B`;
  if (v >= 1e6) return `$${(v / 1e6).toFixed(1)}M`;
  return `$${v.toLocaleString("en-US")}`;
}

export function Ownership13FGraph({ activeQuery, onSelectEntity, onClearQuery }: Ownership13FGraphProps) {
  const isDark = usePreferencesStore((s) => s.resolvedThemeMode) !== "light";
  const [layoutMode, setLayoutMode] = useState<"force" | "circular">("force");
  const [enabledLayers, setEnabledLayers] = useState<string[]>(DEFAULT_LAYERS);
  const [graphData, setGraphData] = useState<CapitalGraphResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [selectedEdge, setSelectedEdge] = useState<CapitalGraphEdge | null>(null);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const chartContainerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!isFullscreen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setIsFullscreen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [isFullscreen]);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    const qs = new URLSearchParams();
    if (activeQuery.trim()) qs.set("q", activeQuery.trim());
    qs.set("layers", enabledLayers.join(","));
    apiRequest<CapitalGraphResponse>(`/institutional/ownership/graph?${qs.toString()}`)
      .then((res) => {
        if (!alive) return;
        setGraphData(res);
        setSelectedNodeId(res.center_node_id ?? res.nodes[0]?.id ?? null);
        setSelectedEdge(null);
      })
      .catch(() => {
        if (alive) setGraphData(null);
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [activeQuery, enabledLayers]);

  const toggleLayer = (layerId: string) => {
    setEnabledLayers((prev) => {
      if (prev.includes(layerId)) {
        if (prev.length === 1) return prev; // keep at least 1 active layer
        return prev.filter((x) => x !== layerId);
      }
      return [...prev, layerId];
    });
  };

  useEffect(() => {
    const el = chartContainerRef.current;
    if (!el || !graphData) return;

    const existing = echarts.getInstanceByDom(el);
    if (existing) existing.dispose();
    const chart = echarts.init(el, undefined, { renderer: "canvas" });
    const textColor = isDark ? "#E2E8F0" : "#0F172A";
    const borderCol = isDark ? "#0B0E14" : "#FFFFFF";
    const tooltipBg = isDark ? "#11161F" : "#FFFFFF";
    const tooltipBorder = isDark ? "#263042" : "#CBD5E1";

    const layerIdxMap = new Map(graphData.layers_meta.map((m, i) => [m.id, i]));
    const degreeMap = new Map<string, number>();
    for (const e of graphData.edges) {
      degreeMap.set(e.source, (degreeMap.get(e.source) ?? 0) + 1);
      degreeMap.set(e.target, (degreeMap.get(e.target) ?? 0) + 1);
    }

    const nodes = graphData.nodes.map((n) => {
      const deg = degreeMap.get(n.id) ?? 1;
      const isCenter = graphData.center_node_id === n.id || selectedNodeId === n.id;
      const color = LAYER_COLORS[n.layer] ?? "#3B82F6";
      return {
        id: n.id,
        name: n.name,
        category: layerIdxMap.get(n.layer) ?? 0,
        symbolSize: isCenter ? 34 : Math.max(18, Math.min(30, 16 + deg * 2.4)),
        itemStyle: {
          color,
          borderColor: isCenter ? (isDark ? "#F8FAFC" : "#0F172A") : borderCol,
          borderWidth: isCenter ? 2.5 : 1.5,
        },
        label: {
          show: true,
          position: "right" as const,
          color: textColor,
          fontSize: isCenter ? 11 : 10,
          fontFamily: "IBM Plex Mono, monospace",
          fontWeight: isCenter ? 700 : 500,
          formatter: () => (n.ticker ? `${n.ticker}` : n.name.slice(0, 16)),
        },
      };
    });

    const links = graphData.edges.map((e) => {
      const col = LAYER_COLORS[e.layer] ?? "#64748B";
      return {
        source: e.source,
        target: e.target,
        value: e.weight,
        edgeMeta: e,
        lineStyle: {
          width: Math.max(1.2, Math.min(5, e.weight * 0.45)),
          color: col,
          curveness: 0.16,
          opacity: 0.72,
        },
      };
    });

    chart.setOption(
      {
        animation: false,
        backgroundColor: "transparent",
        tooltip: {
          trigger: "item",
          backgroundColor: tooltipBg,
          borderColor: tooltipBorder,
          borderWidth: 1,
          textStyle: { color: textColor, fontSize: 11, fontFamily: "IBM Plex Mono, monospace" },
          formatter: (params: unknown) => {
            const p = params as {
              dataType?: string;
              data?: { id?: string; name?: string; edgeMeta?: CapitalGraphEdge };
            };
            if (p.dataType === "edge" && p.data?.edgeMeta) {
              const em = p.data.edgeMeta;
              return `<b>${em.source} → ${em.target}</b><br/>${em.relation}<br/>${em.value_label ?? ""}`;
            }
            const node = graphData.nodes.find((x) => x.id === p.data?.id);
            if (!node) return p.data?.name ?? "";
            const typeLabel = ENTITY_TYPE_LABELS[node.entity_type] ?? node.entity_type;
            return `<b>${node.name}</b>${node.ticker ? ` (${node.ticker})` : ""}<br/>${typeLabel}<br/>Клик → Ego-Network и фильтр таблиц`;
          },
        },
        series: [
          {
            type: "graph",
            layout: layoutMode,
            roam: true,
            draggable: true,
            top: 16,
            bottom: 16,
            left: 24,
            right: 24,
            edgeSymbol: ["none", "arrow"],
            edgeSymbolSize: [4, 7],
            categories: graphData.layers_meta.map((m) => ({
              name: m.label,
              itemStyle: { color: m.color },
            })),
            force: {
              repulsion: 240,
              gravity: 0.08,
              edgeLength: [70, 145],
              layoutAnimation: false,
            },
            circular: { rotateLabel: false },
            emphasis: { focus: "adjacency" },
            data: nodes,
            links,
          },
        ],
      },
      true,
    );

    chart.on("click", (params: unknown) => {
      const p = params as { dataType?: string; data?: { id?: string; edgeMeta?: CapitalGraphEdge } };
      if (p.dataType === "node" && p.data?.id) {
        const node = graphData.nodes.find((n) => n.id === p.data?.id);
        setSelectedNodeId(p.data.id);
        setSelectedEdge(null);
        if (node) {
          onSelectEntity(node.ticker || node.id);
        }
      } else if (p.dataType === "edge" && p.data?.edgeMeta) {
        setSelectedEdge(p.data.edgeMeta);
      }
    });

    const stopResize = observeResizeRaf(el, () => chart.resize());
    return () => {
      stopResize();
      chart.dispose();
    };
  }, [graphData, isDark, layoutMode, selectedNodeId, onSelectEntity]);

  const inspectedNode = useMemo(
    () => graphData?.nodes.find((n) => n.id === selectedNodeId) ?? null,
    [graphData, selectedNodeId],
  );

  const inspectedEdges = useMemo(() => {
    if (!graphData || !inspectedNode) return [];
    return graphData.edges.filter((e) => e.source === inspectedNode.id || e.target === inspectedNode.id);
  }, [graphData, inspectedNode]);

  return (
    <div
      className={
        isFullscreen
          ? "fixed inset-0 z-50 flex flex-col overflow-hidden bg-[var(--bg-workspace)] p-3"
          : "min-w-0 overflow-hidden rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)]"
      }
    >
      <div
        className={
          isFullscreen
            ? "flex min-h-0 flex-1 flex-col overflow-hidden rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)]"
            : "contents"
        }
      >
      {/* Header + 7 Layer Toggle Chips */}
      <div className="space-y-2 border-b border-[var(--border-subtle)] px-3 py-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="min-w-0">
            <h3 className="text-[11px] font-semibold uppercase tracking-[0.06em] text-[var(--text-primary)]">
              Граф связей капитала (7 слоёв · Zoom / Drag / Ego-Network)
            </h3>
          </div>
          <div className="flex shrink-0 flex-wrap items-center gap-1.5">
            {activeQuery ? (
              <button
                type="button"
                onClick={onClearQuery}
                className="inline-flex h-6 items-center gap-1 rounded-[3px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-2 text-[10px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              >
                <RotateCcw className="size-3" />
                Весь рынок
              </button>
            ) : null}
            <div className="flex rounded-[3px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-0.5 text-[10px]">
              <button
                type="button"
                onClick={() => setLayoutMode("force")}
                className={`rounded-[2px] px-2 py-0.5 font-semibold ${
                  layoutMode === "force" ? "bg-[var(--color-primary)] text-white" : "text-[var(--text-secondary)]"
                }`}
              >
                Force
              </button>
              <button
                type="button"
                onClick={() => setLayoutMode("circular")}
                className={`rounded-[2px] px-2 py-0.5 font-semibold ${
                  layoutMode === "circular" ? "bg-[var(--color-primary)] text-white" : "text-[var(--text-secondary)]"
                }`}
              >
                Circular
              </button>
            </div>
            <button
              type="button"
              onClick={() => setIsFullscreen((v) => !v)}
              title={isFullscreen ? "Свернуть (Esc)" : "На весь экран"}
              className="inline-flex h-6 items-center gap-1 rounded-[3px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-2 text-[10px] font-medium text-[var(--text-secondary)] hover:border-[var(--color-primary)] hover:text-[var(--text-primary)]"
            >
              {isFullscreen ? <Minimize2 className="size-3" /> : <Maximize2 className="size-3" />}
              <span>{isFullscreen ? "Свернуть" : "На весь экран"}</span>
            </button>
          </div>
        </div>

        {/* 7 Layer Filter Chips (outside canvas so nodes NEVER overlap legend!) */}
        <div className="flex flex-wrap items-center gap-1.5">
          {(graphData?.layers_meta ?? [
            { id: "13f", label: "Фонды 13F/13D", color: "#3B82F6", source: "SEC EDGAR" },
            { id: "crypto_treasuries", label: "Крипто-казны", color: "#F59E0B", source: "CoinGecko" },
            { id: "supply_chain", label: "Supply Chain", color: "#10B981", source: "10-K" },
            { id: "credit_ma", label: "Кредиты и M&A", color: "#A855F7", source: "8-K" },
            { id: "gleif_lei", label: "Холдинги (LEI)", color: "#06B6D4", source: "GLEIF" },
            { id: "usaspending", label: "Госконтракты США", color: "#EF4444", source: "USAspending" },
            { id: "vc_raises", label: "VC и Крипто-раунды", color: "#EC4899", source: "DefiLlama" },
          ]).map((lyr) => {
            const active = enabledLayers.includes(lyr.id);
            return (
              <button
                key={lyr.id}
                type="button"
                onClick={() => toggleLayer(lyr.id)}
                className={`inline-flex h-6 items-center gap-1.5 rounded-[3px] border px-2 text-[10.5px] font-medium transition-colors ${
                  active
                    ? "border-[var(--border-active)] bg-[var(--bg-toolbar)] text-[var(--text-primary)]"
                    : "border-[var(--border-subtle)] bg-[var(--bg-workspace)] text-[var(--text-secondary)] opacity-60"
                }`}
              >
                <span className="size-2 shrink-0 rounded-full" style={{ backgroundColor: lyr.color }} />
                <span>{lyr.label}</span>
              </button>
            );
          })}
        </div>
      </div>

      {/* Main Graph Canvas (Left 8 cols) + Node/Edge Inspector (Right 4 cols) */}
      <div
        className={`grid grid-cols-1 divide-y divide-[var(--border-subtle)] lg:grid-cols-12 lg:divide-x lg:divide-y-0 ${
          isFullscreen ? "min-h-0 flex-1" : ""
        }`}
      >
        <div className="relative min-w-0 lg:col-span-8">
          <div ref={chartContainerRef} className={isFullscreen ? "h-full min-h-[480px] w-full" : "h-[400px] w-full"} />
          {loading ? (
            <div className="absolute inset-0 z-10 bg-[var(--bg-surface)] p-3">
              <ChartSkeleton height={376} />
            </div>
          ) : null}
        </div>

        {/* Right Side Inspector */}
        <div
          className={`flex min-w-0 flex-col bg-[var(--bg-workspace)] lg:col-span-4 ${
            isFullscreen ? "h-full min-h-0" : "h-[400px]"
          }`}
        >
          <div className="flex h-8 shrink-0 items-center justify-between border-b border-[var(--border-subtle)] px-3 text-[10px] font-semibold uppercase tracking-[0.06em] text-[var(--text-secondary)]">
            <span>Инспектор узла / связи</span>
            <span className="font-mono tabular-nums">
              {graphData ? `${graphData.nodes.length} узл. · ${graphData.edges.length} св.` : "—"}
            </span>
          </div>

          <div className="min-h-0 flex-1 space-y-2.5 overflow-y-auto p-3 text-[11px]">
            {selectedEdge ? (
              <div className="space-y-1.5 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5">
                <div className="text-[10px] font-semibold uppercase text-[var(--color-primary)]">
                  Выбранная связь ({selectedEdge.relation})
                </div>
                <div className="font-mono text-xs font-semibold text-[var(--text-primary)]">
                  {selectedEdge.source} → {selectedEdge.target}
                </div>
                {selectedEdge.value_label ? (
                  <div className="font-mono text-[11px] text-[var(--text-secondary)]">{selectedEdge.value_label}</div>
                ) : null}
                {selectedEdge.value_usd ? (
                  <div className="font-mono text-[11px] font-semibold text-[var(--color-profit)]">
                    Сумма: {fmtUsd(selectedEdge.value_usd)}
                  </div>
                ) : null}
              </div>
            ) : null}

            {inspectedNode ? (
              <>
                <div className="space-y-1 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate text-xs font-semibold text-[var(--text-primary)]">
                      {inspectedNode.name}
                    </span>
                    {inspectedNode.ticker ? (
                      <span className="shrink-0 rounded-[2px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-1.5 py-0.5 font-mono text-[10px] font-semibold text-[var(--color-primary)]">
                        {inspectedNode.ticker}
                      </span>
                    ) : null}
                  </div>
                  <div className="text-[10.5px] text-[var(--text-secondary)]">
                    {ENTITY_TYPE_LABELS[inspectedNode.entity_type] ?? inspectedNode.entity_type}
                    {inspectedNode.sector ? ` · ${inspectedNode.sector}` : ""}
                  </div>
                  {inspectedNode.aum_b ? (
                    <div className="font-mono text-[10.5px] tabular-nums text-[var(--text-secondary)]">
                      AUM: ${inspectedNode.aum_b.toLocaleString("en-US")}B
                    </div>
                  ) : null}
                  {inspectedNode.lei ? (
                    <div className="font-mono text-[10px] text-[var(--text-secondary)]">LEI: {inspectedNode.lei}</div>
                  ) : null}
                  {inspectedNode.isin ? (
                    <div className="font-mono text-[10px] text-[var(--text-secondary)]">ISIN: {inspectedNode.isin}</div>
                  ) : null}
                </div>

                <div className="space-y-1">
                  <div className="text-[10px] font-semibold uppercase tracking-[0.05em] text-[var(--text-secondary)]">
                    Связи ({inspectedEdges.length})
                  </div>
                  <div className="space-y-1">
                    {inspectedEdges.slice(0, 14).map((e, idx) => (
                      <div
                        key={`${e.source}-${e.target}-${e.layer}-${idx}`}
                        className="rounded-[3px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1.5"
                      >
                        <div className="flex items-center justify-between gap-1 text-[10.5px]">
                          <span className="truncate font-mono font-semibold text-[var(--text-primary)]">
                            {e.source} → {e.target}
                          </span>
                          <span
                            className="shrink-0 rounded-[2px] px-1 py-0.2 text-[9px] font-semibold text-white"
                            style={{ backgroundColor: LAYER_COLORS[e.layer] ?? "#3B82F6" }}
                          >
                            {e.relation}
                          </span>
                        </div>
                        {e.value_label ? (
                          <div className="mt-0.5 font-mono text-[10px] tabular-nums text-[var(--text-secondary)]">
                            {e.value_label}
                          </div>
                        ) : null}
                      </div>
                    ))}
                  </div>
                </div>
              </>
            ) : (
              <div className="flex h-full items-center justify-center text-center text-[11px] text-[var(--text-secondary)]">
                Кликните на любой узел или стрелку графа для просмотра связей
              </div>
            )}
          </div>
        </div>
      </div>
      </div>
    </div>
  );
}
