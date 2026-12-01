import assert from "node:assert/strict";
import test from "node:test";

import { getChartPalette, getEChartsBaseTheme, getKLineChartThemeStyles } from "../lib/chart-theme.ts";
import { formatCurrency, formatSignedUsd, formatUsd } from "../lib/format-currency.ts";

test("formatCurrency / formatUsd / formatSignedUsd always include $ sign", () => {
  assert.equal(formatUsd(1240.5), "$1,240.50");
  assert.equal(formatSignedUsd(45.2), "+$45.20");
  assert.equal(formatSignedUsd(-12), "-$12.00");
  assert.equal(formatSignedUsd(0), "$0.00");
  assert.equal(formatCurrency(1250000, { compact: true }), "$1.25M");
  assert.equal(formatUsd(999, 2, true), "$••••");
});

test("chart-theme switches Dark <-> Light tokens cleanly with transparent ECharts canvas", () => {
  const dark = getChartPalette("dark");
  const light = getChartPalette("light");

  assert.equal(dark.bgPanel, "#11161F");
  assert.equal(light.bgPanel, "#FFFFFF");
  assert.equal(light.bull, "#059669");
  assert.equal(light.bear, "#E11D48");

  const echartsDark = getEChartsBaseTheme("dark");
  const echartsLight = getEChartsBaseTheme("light");
  assert.equal(echartsDark.backgroundColor, "transparent");
  assert.equal(echartsLight.backgroundColor, "transparent");
  assert.equal(echartsLight.tooltip.backgroundColor, "#FFFFFF");
  assert.equal(echartsDark.tooltip.backgroundColor, "#11161F");

  const klineLight = getKLineChartThemeStyles("light");
  assert.equal(klineLight.grid.horizontal.color, "#E2E8F0");
  assert.equal(klineLight.candle.bar.upColor, "#059669");
  assert.equal(klineLight.candle.bar.downColor, "#E11D48");
});
