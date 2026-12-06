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

export const init = echartsCore.init;
export const connect = echartsCore.connect;
export const disconnect = echartsCore.disconnect;
export const getInstanceByDom = echartsCore.getInstanceByDom;
export const graphic = echartsCore.graphic;
export const use = echartsCore.use;
export const registerTheme = echartsCore.registerTheme;
export const dispose = echartsCore.dispose;

export type { ECElementEvent, ECharts, EChartsOption, SeriesOption } from "echarts";
