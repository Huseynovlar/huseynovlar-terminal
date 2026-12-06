import { registerOverlay, type OverlayFigure } from "klinecharts";
import { executionIndex, separateLabels } from "./chart-overlay-utils";

export interface PriceBadge {
  label: string;
  color: string;
  background: string;
  value: number;
  textColor?: string;
  borderColor?: string;
  lineColor?: string;
  dash?: number[];
  dashed: boolean;
}

let tradeOverlaysRegistered = false;
export function ensureTradeOverlays() {
  if (tradeOverlaysRegistered) return;
  tradeOverlaysRegistered = true;
  registerOverlay<{ isBuy: boolean; period: number; focused?: boolean; dimmed?: boolean; color?: string }>({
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
      const ext = overlay.extendData;
      const isBuy = Boolean(ext?.isBuy);
      const focused = Boolean(ext?.focused);
      const dimmed = Boolean(ext?.dimmed);
      const baseColor = ext?.color ?? (isBuy ? "#3b82f6" : "#ef4444");
      const dimmedColor = isBuy ? "rgba(59, 130, 246, 0.28)" : "rgba(239, 68, 68, 0.28)";
      return [
        {
          type: "line",
          attrs: { coordinates: [coordinates[0], coordinates[1]] },
          styles: focused
            ? {
                style: "solid",
                size: 2,
                color: baseColor,
              }
            : {
                style: "dashed",
                dashedValue: [3, 3],
                size: 1,
                color: dimmed ? dimmedColor : baseColor,
              },
        },
      ];
    },
  });
  registerOverlay<{
    up: boolean;
    description: string;
    period: number;
    focused?: boolean;
    dimmed?: boolean;
    color?: string;
    badgeText?: string;
    badgeBg?: string;
    badgeBorder?: string;
    badgePosition?: "above" | "below";
  }>({
    name: "mt5TradeArrow",
    totalStep: 2,
    createPointFigures: ({ chart, overlay, bounding }) => {
      const point = overlay.points[0];
      if (!point) return [];
      const p = chart.convertToPixel(
        {
          dataIndex: executionIndex(chart.getDataList(), point.timestamp!, overlay.extendData!.period),
          value: point.value,
        },
        { paneId: "candle_pane" },
      ) as { x: number; y: number };
      if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.y)) return [];
      const ext = overlay.extendData;
      const up = Boolean(ext?.up);
      const focused = Boolean(ext?.focused);
      const dimmed = Boolean(ext?.dimmed);
      const halfW = focused ? 6 : 5;
      const arrowH = focused ? 11 : 9;
      const baseColor = ext?.color ?? (up ? "#3b82f6" : "#ef4444");
      const dimmedColor = up ? "rgba(59, 130, 246, 0.28)" : "rgba(239, 68, 68, 0.28)";
      const figures: OverlayFigure[] = [
        {
          type: "polygon",
          attrs: {
            coordinates: [
              { x: p.x, y: p.y },
              { x: p.x - halfW, y: p.y + (up ? arrowH : -arrowH) },
              { x: p.x + halfW, y: p.y + (up ? arrowH : -arrowH) },
            ],
          },
          styles: {
            style: "stroke_fill",
            color: dimmed ? dimmedColor : baseColor,
            borderColor: dimmed ? "rgba(255, 255, 255, 0.3)" : "#FFFFFF",
            borderSize: focused ? 1.5 : 1,
          },
        },
      ];

      if (focused && ext?.badgeText) {
        const pos = ext.badgePosition ?? (up ? "below" : "above");
        const rawY = p.y + (pos === "below" ? arrowH + 12 : -(arrowH + 12));
        const clampedY = Math.max(14, Math.min(bounding.height - 14, rawY));
        const clampedX = Math.max(46, Math.min(bounding.width - 46, p.x));
        figures.push({
          type: "text",
          attrs: {
            x: clampedX,
            y: clampedY,
            text: ext.badgeText,
            align: "center",
            baseline: "middle",
          },
          styles: {
            style: "stroke_fill",
            color: "#FFFFFF",
            backgroundColor: ext.badgeBg ?? baseColor,
            borderColor: ext.badgeBorder ?? "#FFFFFF",
            borderSize: 1,
            borderRadius: 2,
            size: 10,
            weight: 600,
            family: "IBM Plex Mono, monospace",
            paddingLeft: 5,
            paddingRight: 5,
            paddingTop: 2,
            paddingBottom: 2,
          },
        });
      }

      return figures;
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
        .filter(({ y }) => Number.isFinite(y) && y >= 10 && y <= bounding.height - 10);
      const labels = separateLabels(rows.map(({ y }) => y), 16);
      const figures: OverlayFigure[] = [];
      rows.forEach(({ d, y }, i) => {
        figures.push({
          type: "line",
          attrs: {
            coordinates: [
              { x: 0, y },
              { x: bounding.width, y },
            ],
          },
          styles: {
            color: d.lineColor ?? d.color,
            size: 1,
            style: d.dashed ? "dashed" : "solid",
            dashedValue: d.dash ?? [4, 4],
          },
        });
        figures.push({
          type: "text",
          attrs: { x: bounding.width - 3, y: labels[i], text: d.label, align: "right", baseline: "middle" },
          styles: {
            style: "stroke_fill",
            color: d.textColor ?? d.color,
            backgroundColor: d.background,
            borderColor: d.borderColor ?? d.color,
            borderSize: 1,
            borderRadius: 2,
            size: 10,
            weight: 600,
            family: "IBM Plex Mono, monospace",
            paddingLeft: 4,
            paddingRight: 4,
            paddingTop: 1.5,
            paddingBottom: 1.5,
          },
        });
      });
      return figures;
    },
  });
}
