import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  computeBarDerivedMetrics,
  createTickThrottle,
  intelligenceContextKey,
  recordCanonicalBar,
  resolveIntelligenceFreshness,
} from "../framework/asset-intelligence-live.ts";

test("canonical revisions replace the current candle; rollover retains the final extremes and volumes", () => {
  const first = { time: 300, open: 100, high: 104, low: 99, close: 102, tick_volume: 8, real_volume: 4 };
  const history = [first];
  const update = { ...first, timestamp: 300_000, high: 108, tick_volume: 12 };
  recordCanonicalBar(history, update);
  recordCanonicalBar(history, update);
  recordCanonicalBar(history, { ...update, timestamp: 900_000, open: 103 });
  recordCanonicalBar(history, { ...update, timestamp: 300_000, high: 999 });
  assert.deepEqual(history.map(b => [b.time, b.high, b.tick_volume, b.real_volume]), [[300,108,12,4],[900,108,12,4]]);
  assert.equal(first.high, 104);
});

test("freshness: LIVE only with connected feed + recent tick; disconnect keeps values as STALE", () => {
  const now = 1_000_000;
  assert.equal(resolveIntelligenceFreshness({ feedHealth: "live", lastTickAt: now - 1000, hasValue: true, nowMs: now }), "LIVE");
  assert.equal(resolveIntelligenceFreshness({ feedHealth: "reconnecting", lastTickAt: now - 1000, hasValue: true, nowMs: now }), "STALE");
  assert.equal(resolveIntelligenceFreshness({ feedHealth: "live", lastTickAt: now - 60_000, hasValue: true, nowMs: now }), "STALE");
  assert.equal(resolveIntelligenceFreshness({ feedHealth: "live", lastTickAt: null, hasValue: true, nowMs: now }), "SNAPSHOT");
  assert.equal(resolveIntelligenceFreshness({ feedHealth: "stale", lastTickAt: null, hasValue: false, nowMs: now }), "NO_DATA");
});

test("context key separates symbol and account", () => {
  assert.notEqual(intelligenceContextKey("btcusd", "A"), intelligenceContextKey("BTCUSD", "B"));
  assert.equal(intelligenceContextKey("btcusd", "A"), intelligenceContextKey("BTCUSD", "A"));
});

test("throttle coalesces bursts to leading + trailing and cancel drops pending", async () => {
  const seen: number[] = [];
  const t = createTickThrottle<number>((v) => seen.push(v), 50);
  for (let i = 1; i <= 100; i++) t.push(i);
  assert.deepEqual(seen, [1]);
  await new Promise((r) => setTimeout(r, 80));
  assert.deepEqual(seen, [1, 100]);
  t.push(7);
  t.push(8);
  t.cancel();
  await new Promise((r) => setTimeout(r, 80));
  assert.deepEqual(seen, [1, 100]);
});

const view = readFileSync(new URL("../components/terminal/AssetTerminalView.tsx", import.meta.url), "utf8");
const panel = readFileSync(new URL("../components/terminal/AssetIntelligencePanel.tsx", import.meta.url), "utf8");

test("no separate WSS / hub subscription for Asset Intelligence; single market stream", () => {
  assert.equal((view.match(/useMarketStream\(/g) ?? []).length, 1);
  assert.ok(!/new WebSocket|marketWsHub\.subscribe/.test(panel));
  assert.ok(!/new WebSocket/.test(view));
  assert.ok(!/apiRequest|fetch\(/.test(panel), "panel performs no REST");
});

test("context switch resets bars/live tick; throttled tick path; panel memoized", () => {
  assert.ok(view.includes("setLatestBars(null)"));
  assert.ok(view.includes("setLiveTick(null)"));
  assert.ok(view.includes("tickThrottle.push"));
  assert.ok(panel.includes("React.memo(AssetIntelligencePanelImpl)"));
});

test("MTF refresh is periodic and visibility-gated, not per tick", () => {
  assert.ok(view.includes("INTELLIGENCE_MTF_REFRESH_MS"));
  assert.ok(view.includes('document.visibilityState !== "visible"'));
});

test("UTC VWAP resets on Unix-second bundle boundary and uses only tick volume", () => {
  const midnight = Date.UTC(2026, 11, 9) / 1000;
  const bars = [10, 20, 30].map((price, i) => ({
    time: midnight + (i - 1) * 60, high: price, low: price, open: price, close: price,
    real_volume: 900, tick_volume: i === 2 ? 3 : 1,
  }));
  assert.equal(computeBarDerivedMetrics(bars).vwap, 27.5);
  assert.equal(computeBarDerivedMetrics(bars).prevClose, 10);
  assert.equal(computeBarDerivedMetrics(bars.slice(1)).prevClose, null);
  assert.equal(computeBarDerivedMetrics(bars.map(b => ({ ...b, tick_volume: 0 }))).vwap, null);
});
