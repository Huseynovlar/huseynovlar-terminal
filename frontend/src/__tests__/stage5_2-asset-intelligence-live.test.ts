import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  createTickThrottle,
  intelligenceContextKey,
  mergeTickIntoBars,
  resolveIntelligenceFreshness,
  timeframeToMs,
} from "../framework/asset-intelligence-live.ts";

const bar = (time: number, o: number, h: number, l: number, c: number) => ({ time, open: o, high: h, low: l, close: c, volume: 5 });

test("tick inside forming candle updates close/high/low only", () => {
  const bars = [bar(0, 1, 2, 1, 1.5), bar(300_000, 1.5, 2, 1.4, 1.6)];
  const out = mergeTickIntoBars(bars, 2.5, 310_000, timeframeToMs("M5"))!;
  assert.equal(out.length, 2);
  assert.equal(out[1]!.close, 2.5);
  assert.equal(out[1]!.high, 2.5);
  assert.equal(out[1]!.open, 1.5);
  assert.equal(bars[1]!.close, 1.6, "input not mutated");
});

test("tick after bar end opens a new candle; stale tick and invalid input are ignored", () => {
  const bars = [bar(0, 1, 2, 1, 1.5)];
  const next = mergeTickIntoBars(bars, 3, 700_000, 300_000)!;
  assert.equal(next.length, 2);
  assert.equal(next[1]!.time, 600_000);
  assert.equal(next[1]!.volume, 0);
  assert.equal(mergeTickIntoBars(bars, 0, 10, 300_000), bars);
  assert.equal(mergeTickIntoBars(bars, NaN, 10, 300_000), bars);
  assert.equal(mergeTickIntoBars(bars, 3, -5, 300_000), bars);
  assert.equal(mergeTickIntoBars(bars, 3, 10, null), bars);
  assert.equal(mergeTickIntoBars(null, 3, 10, 300_000), null);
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
