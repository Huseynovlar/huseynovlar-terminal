import * as echartsCore from "echarts/core";
import {
  BarChart,
  CandlestickChart,
  GaugeChart,
  GraphChart,
  HeatmapChart,
  LineChart,
  PieChart,
  ScatterChart,
  TreemapChart,
} from "echarts/charts";
import {
  AxisPointerComponent,
  DataZoomComponent,
  GraphicComponent,
  GridComponent,
  LegendComponent,
  MarkAreaComponent,
  MarkLineComponent,
  MarkPointComponent,
  TitleComponent,
  TooltipComponent,
  VisualMapComponent,
} from "echarts/components";
import { CanvasRenderer } from "echarts/renderers";

echartsCore.use([
  LineChart,
  BarChart,
  CandlestickChart,
  GaugeChart,
  TreemapChart,
  HeatmapChart,
  GraphChart,
  PieChart,
  ScatterChart,
  GridComponent,
  TooltipComponent,
  LegendComponent,
  TitleComponent,
  DataZoomComponent,
  MarkLineComponent,
  MarkAreaComponent,
  MarkPointComponent,
  VisualMapComponent,
  GraphicComponent,
  AxisPointerComponent,
  CanvasRenderer,
]);

import { getEChartsAnimationOption, isReducedMotionEnabled } from "@/lib/motion";

export const init: typeof echartsCore.init = (...args) => {
  const chart = echartsCore.init(...args);
  const rawSetOption = chart.setOption.bind(chart);
  chart.setOption = ((option: Parameters<typeof rawSetOption>[0], ...rest: unknown[]) => {
    if (option && typeof option === "object" && !Array.isArray(option)) {
      const reduced = isReducedMotionEnabled();
      const anim = getEChartsAnimationOption({ initialMs: 480, updateMs: 300 });
      const merged = reduced
        ? { ...option, animation: false, animationDuration: 0, animationDurationUpdate: 0 }
        : { ...anim, ...option };
      return (rawSetOption as (...a: unknown[]) => void)(merged, ...rest);
    }
    return (rawSetOption as (...a: unknown[]) => void)(option, ...rest);
  }) as typeof chart.setOption;
  return chart;
};

export const connect = echartsCore.connect;
export const disconnect = echartsCore.disconnect;
export const getInstanceByDom = echartsCore.getInstanceByDom;
export const graphic = echartsCore.graphic;
export const use = echartsCore.use;
export const registerTheme = echartsCore.registerTheme;
export const dispose = echartsCore.dispose;

export type { ECElementEvent, ECharts, EChartsOption, SeriesOption } from "echarts";
