import { registerOverlay, type OverlayFigure } from "klinecharts";
import { executionIndex, separateLabels } from "./chart-overlay-utils";

export interface PriceBadge {
  label: string;
  color: string;
  background: string;
  value: number;
  textColor?: string;
  lineColor?: string;
  dash?: number[];
  dashed: boolean;
  edgeLabel?: boolean;
}

let tradeOverlaysRegistered = false;
export function ensureTradeOverlays() {
  if (tradeOverlaysRegistered) return;
  tradeOverlaysRegistered = true;
  registerOverlay<{ isBuy: boolean; period: number }>({
    name: "mt5DealSegment",
    totalStep: 3,
    createPointFigures: ({ chart, overlay }) => {
      const coordinates = overlay.points.map((point) =>
        chart.convertToPixel(
          {
            dataIndex: executionIndex(chart.getDataList(), point.timestamp!, overlay.extendData!.period),
            value: point.value,
          },
          { paneId: "candle_pane" },
        ),
      );
      if (coordinates.length !== 2) return [];
      return [
        {
          type: "line",
          attrs: { coordinates },
          styles: {
            style: "dashed",
            dashedValue: [3, 3],
            size: 1,
            color: overlay.extendData?.isBuy ? "#3b82f6" : "#ef4444",
          },
        },
      ];
    },
  });
  registerOverlay<{ up: boolean; description: string; period: number }>({
    name: "mt5TradeArrow",
    totalStep: 2,
    createPointFigures: ({ chart, overlay }) => {
      const point = overlay.points[0];
      if (!point) return [];
      const p = chart.convertToPixel(
        {
          dataIndex: executionIndex(chart.getDataList(), point.timestamp!, overlay.extendData!.period),
          value: point.value,
        },
        { paneId: "candle_pane" },
      ) as { x: number; y: number };
      if (!p) return [];
      const up = overlay.extendData?.up;
      return [
        {
          type: "polygon",
          attrs: {
            coordinates: [
              { x: p.x, y: p.y },
              { x: p.x - 5, y: p.y + (up ? 9 : -9) },
              { x: p.x + 5, y: p.y + (up ? 9 : -9) },
            ],
          },
          styles: { style: "stroke_fill", color: up ? "#3b82f6" : "#ef4444", borderColor: "#FFFFFF", borderSize: 1 },
        },
      ];
    },
    onMouseEnter: ({ chart, overlay }) => {
      chart.getDom()?.setAttribute("title", overlay.extendData?.description ?? "");
    },
    onMouseLeave: ({ chart }) => {
      chart.getDom()?.removeAttribute("title");
    },
    performEventPressedMove: () => {},
  });
  // Recompute collisions on every pan, zoom and resize. Overlays never scale candles.
  registerOverlay<PriceBadge[]>({
    name: "mt5PriceBadge",
    totalStep: 2,
    createPointFigures: ({ chart, overlay, bounding }) => {
      const rows = (overlay.extendData ?? [])
        .map((d) => ({
          d,
          y: (chart.convertToPixel({ value: d.value }, { paneId: "candle_pane" }) as { y: number }).y,
        }))
        .filter(({ d, y }) => Number.isFinite(y) && (d.edgeLabel || (y >= 10 && y <= bounding.height - 10)));
      const labels = separateLabels(rows.map(({ y }) => Math.max(10, Math.min(bounding.height - 10, y))));
      const offset = Math.max(0, ...labels.map((y) => y - (bounding.height - 10)));
      const figures: OverlayFigure[] = [];
      rows.forEach(({ d, y }, i) => {
        if (y >= 0 && y <= bounding.height) figures.push({
          type: "line",
          attrs: {
            coordinates: [
              { x: 0, y },
              { x: bounding.width, y },
            ],
          },
          styles: { color: d.color, size: 1, style: d.dashed ? "dashed" : "solid", dashedValue: d.dash ?? [3, 3] },
        });
        figures.push({
          type: "text",
          attrs: { x: bounding.width - 4, y: Math.max(10, labels[i]! - offset), text: `${y < 0 ? "↑ " : y > bounding.height ? "↓ " : ""}${d.label}`, align: "right", baseline: "middle" },
          styles: {
            style: "stroke_fill",
            color: d.textColor ?? d.color,
            backgroundColor: d.background,
            borderColor: d.color,
            borderSize: 1,
            borderRadius: 2,
            size: 11,
            weight: 600,
            family: "IBM Plex Mono, monospace",
            paddingLeft: 6,
            paddingRight: 6,
            paddingTop: 3,
            paddingBottom: 3,
          },
        });
      });
      return figures;
    },
  });
}
