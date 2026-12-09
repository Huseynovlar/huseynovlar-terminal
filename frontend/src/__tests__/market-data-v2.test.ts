import assert from "node:assert/strict";
import fs from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC_ROOT = path.resolve(__dirname, "..");

registerHooks({
  resolve(specifier, context, nextResolve) {
    let target = specifier;
    if (target.startsWith("@/")) {
      target = path.join(SRC_ROOT, target.slice(2));
    } else if ((target.startsWith("./") || target.startsWith("../")) && context.parentURL?.startsWith("file:")) {
      const parentDir = path.dirname(fileURLToPath(context.parentURL));
      target = path.resolve(parentDir, target);
    } else {
      return nextResolve(specifier, context);
    }
    const candidates = [
      target,
      `${target}.ts`,
      `${target}.tsx`,
      path.join(target, "index.ts"),
      path.join(target, "index.tsx"),
    ];
    for (const candidate of candidates) {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return { url: pathToFileURL(candidate).href, shortCircuit: true };
      }
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    const result = nextLoad(url, context);
    if (url.startsWith("file:") && (url.endsWith(".ts") || url.endsWith(".tsx")) && result.source) {
      const text =
        typeof result.source === "string"
          ? result.source
          : new TextDecoder().decode(result.source as ArrayBuffer | ArrayBufferView);
      if (text.includes("import.meta.env")) {
        return {
          ...result,
          source: text.replaceAll("import.meta.env", "({ VITE_API_BASE_URL: '/api/v1', MODE: 'test', DEV: false })"),
        };
      }
    }
    return result;
  },
});

// Deterministic browser + Tauri IPC mock environment
let nextRafId = 1;
const rafMap = new Map<number, () => void>();
function flushAllRaf() {
  const entries = Array.from(rafMap.entries());
  rafMap.clear();
  for (const [, cb] of entries) cb();
}

const tauriInvokes: Array<{ cmd: string; args?: Record<string, unknown> }> = [];
const tauriEventHandlers = new Map<string, Array<(payload: unknown) => void>>();
let mockWindowLabel = "main";
let mockOwnerLabel = "main";
let mockTauriEnabled = false;

class MockWebSocket {
  static OPEN = 1;
  static CONNECTING = 0;
  static CLOSED = 3;
  static instances: MockWebSocket[] = [];
  readyState = MockWebSocket.OPEN;
  sent: Array<Record<string, unknown>> = [];
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(_url: string) {
    MockWebSocket.instances.push(this);
    queueMicrotask(() => this.onopen?.());
  }
  send(raw: string) {
    this.sent.push(JSON.parse(raw) as Record<string, unknown>);
  }
  close() {
    this.readyState = MockWebSocket.CLOSED;
    this.onclose?.();
  }
}

const g = globalThis as unknown as Record<string, unknown>;
g.WebSocket = MockWebSocket;
g.performance = { now: () => Date.now() };
g.localStorage = {
  getItem: () => null,
  setItem: () => {},
  removeItem: () => {},
};
g.document = {
  hidden: false,
  visibilityState: "visible",
  addEventListener: () => {},
  removeEventListener: () => {},
};

const tauriInternals = {
  transformCallback: (cb: (payload: unknown) => void) => {
    const id = Math.floor(Math.random() * 1_000_000);
    (tauriInternals as unknown as { _cbs: Map<number, (payload: unknown) => void> })._cbs.set(id, cb);
    return id;
  },
  _cbs: new Map<number, (payload: unknown) => void>(),
  invoke: async (cmd: string, args?: Record<string, unknown>) => {
    tauriInvokes.push({ cmd, args });
    if (cmd === "get_desktop_window_label") return mockWindowLabel;
    if (cmd === "get_desktop_transport_owner") return mockOwnerLabel;
    if (cmd === "plugin:event|listen" && args?.event && typeof args.handler === "number") {
      const evtName = String(args.event);
      const cb = (tauriInternals as unknown as { _cbs: Map<number, (payload: unknown) => void> })._cbs.get(
        args.handler,
      );
      if (cb) {
        const list = tauriEventHandlers.get(evtName) ?? [];
        list.push((payload) => cb({ payload }));
        tauriEventHandlers.set(evtName, list);
      }
      return 1;
    }
    return null;
  },
};

g.window = {
  location: { protocol: "https:", host: "terminal.huseynovlar.org", pathname: "/portfolio" },
  localStorage: {
    getItem: () => null,
    setItem: () => {},
    removeItem: () => {},
  },
  sessionStorage: {
    getItem: () => null,
    setItem: () => {},
    removeItem: () => {},
  },
  addEventListener: () => {},
  removeEventListener: () => {},
  setTimeout: ((fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
    const t = globalThis.setTimeout(fn, ms, ...args);
    t.unref?.();
    return t;
  }) as unknown as typeof setTimeout,
  clearTimeout: globalThis.clearTimeout.bind(globalThis),
  setInterval: ((fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
    const t = globalThis.setInterval(fn, ms, ...args);
    t.unref?.();
    return t;
  }) as unknown as typeof setInterval,
  clearInterval: globalThis.clearInterval.bind(globalThis),
  requestAnimationFrame: (cb: () => void) => {
    const id = nextRafId++;
    rafMap.set(id, cb);
    return id;
  },
  cancelAnimationFrame: (id: number) => {
    rafMap.delete(id);
  },
  get __TAURI_INTERNALS__() {
    return mockTauriEnabled ? tauriInternals : undefined;
  },
};

function emitTauriEvent(name: string, payload: unknown) {
  for (const h of tauriEventHandlers.get(name) ?? []) {
    h(payload);
  }
}

const {
  applyTickToBar,
  computeBarBucketUtcMs,
  reconcileAuthoritativeBar,
  selectBarBasisPrice,
} = await import("../lib/market-bar-engine.ts");
const {
  extractConfirmedTradeSide,
  formatDomSize,
  formatSessionAgeRu,
  parseDepthLevel,
  resolveChangePct,
  resolveQuoteDirection,
} = await import("../lib/dom-ticks-utils.ts");
const { MarketWsMultiplexer, canonicalMarketSymbol } = await import("../framework/open-market-ws.ts");
const { DesktopTransportCoordinator } = await import("../services/desktopTransportCoordinator.ts");
const {
  enqueueMarketQuoteUpdate,
  getMarketQuoteForSource,
  useMarketQuotesStore,
} = await import("../stores/market-quotes-store.ts");

test("test_bid_last_bar_basis: BID and LAST chart modes never mix Mid price into broker bars", () => {
  const tick = {
    symbol: "XAUUSD",
    bid: 2650.10,
    ask: 2650.50,
    last: 2650.35,
    price: 2650.30, // Mid
    ts_ms: 1_700_000_000_000,
    source: "mt5_exness",
  };
  assert.equal(selectBarBasisPrice(tick, "BID"), 2650.10);
  assert.equal(selectBarBasisPrice(tick, "LAST"), 2650.35);

  const quoteOnlyTick = { ...tick, last: null };
  assert.equal(selectBarBasisPrice(quoteOnlyTick, "BID"), 2650.10);
  assert.equal(selectBarBasisPrice(quoteOnlyTick, "LAST"), null);
});

test("test_new_bar_open_first_tick: new bar open uses first valid tick price, never prev.close", () => {
  const t0 = 1_700_000_040_000; // inside minute bucket 1700000040000 (divisible by 60_000)
  const firstBarRes = applyTickToBar(
    null,
    { symbol: "XAUUSD", bid: 2650.0, ask: 2650.2, ts_ms: t0, source: "mt5_exness", seq: 1 },
    60,
    "BID",
  );
  assert.ok(firstBarRes.bar);
  assert.equal(firstBarRes.bar.open, 2650.0);
  assert.equal(firstBarRes.bar.close, 2650.0);

  // Next minute opens with a gap up at 2654.50 — open MUST be 2654.50, NOT prev.close (2650.0)
  const nextMinute = t0 + 60_000;
  const secondBarRes = applyTickToBar(
    firstBarRes.bar,
    { symbol: "XAUUSD", bid: 2654.5, ask: 2654.7, ts_ms: nextMinute, source: "mt5_exness", seq: 2 },
    60,
    "BID",
  );
  assert.equal(secondBarRes.isNewBar, true);
  assert.ok(secondBarRes.bar);
  assert.equal(secondBarRes.bar.open, 2654.5);
  assert.equal(secondBarRes.bar.high, 2654.5);
  assert.equal(secondBarRes.bar.low, 2654.5);
  assert.equal(secondBarRes.bar.close, 2654.5);
});

test("test_intrabar_extreme_with_raf_burst: analytical lane preserves intrabar high/low despite visual rAF coalescing", () => {
  mockTauriEnabled = false;
  const mux = new MarketWsMultiplexer();
  const visualFrames: number[] = [];
  let tracked = null as ReturnType<typeof applyTickToBar>["bar"];

  const unsubVis = mux.subscribeSymbol("XAUUSD", (frame) => {
    visualFrames.push(Number(frame.data.bid));
  });
  const unsubAna = mux.subscribeAnalytical("XAUUSD", (frame) => {
    if (frame.type !== "tick") return;
    const res = applyTickToBar(
      tracked,
      {
        symbol: frame.symbol,
        bid: Number(frame.data.bid),
        ask: Number(frame.data.ask),
        ts_ms: Number(frame.data.ts_ms),
        source: frame.source,
        seq: frame.seq,
      },
      60,
      "BID",
    );
    tracked = res.bar;
  });

  // Burst of 5 ticks inside one rAF frame: spike high 2665.0 and spike low 2638.0, then settle at 2650.0
  const baseTs = 1_700_000_040_000;
  const burst = [2650.0, 2665.0, 2638.0, 2655.0, 2650.0];
  burst.forEach((bid, idx) => {
    mux.ingestRawMessage({
      type: "tick",
      symbol: "XAUUSD",
      source: "mt5_exness",
      seq: idx + 1,
      bid,
      ask: bid + 0.2,
      ts_ms: baseTs + idx * 100,
    });
  });

  // Flush single rAF frame
  flushAllRaf();

  // Visual lane coalesced to 1 frame (latest 2650.0), while analytical bar preserved exact High=2665.0, Low=2638.0!
  assert.equal(visualFrames.length, 1);
  assert.equal(visualFrames[0], 2650.0);
  assert.ok(tracked);
  assert.equal(tracked.open, 2650.0);
  assert.equal(tracked.high, 2665.0);
  assert.equal(tracked.low, 2638.0);
  assert.equal(tracked.close, 2650.0);
  assert.equal(tracked.tick_volume, 5);

  unsubAna();
  unsubVis();
});

test("test_volume_not_bid_size: tick_volume and real_volume stay separate and never add bid_size", () => {
  const baseTs = 1_700_000_040_000;
  const r1 = applyTickToBar(
    null,
    {
      symbol: "XAUUSD",
      bid: 2650.0,
      ask: 2650.2,
      bid_size: 250, // L1/L2 quote size must NEVER be added to bar volume
      volume_real: 1.5,
      ts_ms: baseTs,
      source: "mt5_exness",
      seq: 10,
    },
    60,
    "BID",
  );
  assert.ok(r1.bar);
  assert.equal(r1.bar.tick_volume, 1);
  assert.equal(r1.bar.real_volume, 1.5);
  assert.equal(r1.bar.volume, 1);

  const r2 = applyTickToBar(
    r1.bar,
    {
      symbol: "XAUUSD",
      bid: 2650.5,
      ask: 2650.7,
      bid_size: 999,
      volume_real: 2.25,
      ts_ms: baseTs + 500,
      source: "mt5_exness",
      seq: 11,
    },
    60,
    "BID",
  );
  assert.ok(r2.bar);
  assert.equal(r2.bar.tick_volume, 2);
  assert.equal(r2.bar.real_volume, 3.75);
  assert.notEqual(r2.bar.volume, 1249);
});

test("test_dst_boundary: broker DST bar boundaries are honored without absorbing older ticks into future bars", () => {
  // Simulate NY/Exness DST transition where broker D1 bar opens at 21:00 UTC instead of 22:00 UTC
  const day1Open = Date.UTC(2026, 2, 8, 22, 0, 0); // before DST shift
  const day1Close = Date.UTC(2026, 2, 9, 21, 0, 0); // 23h DST session
  const day2Open = day1Close;
  const day2Close = Date.UTC(2026, 2, 10, 21, 0, 0);
  const boundaries = [
    { open_time_utc_ms: day1Open, close_time_utc_ms: day1Close },
    { open_time_utc_ms: day2Open, close_time_utc_ms: day2Close },
  ];

  assert.equal(computeBarBucketUtcMs(Date.UTC(2026, 2, 9, 20, 59, 59), 86400, boundaries), day1Open);
  assert.equal(computeBarBucketUtcMs(Date.UTC(2026, 2, 9, 21, 0, 0), 86400, boundaries), day2Open);

  // Older tick must NOT be absorbed into a newer bar (eliminates U05 timezone workaround)
  const curBar = applyTickToBar(
    null,
    { symbol: "EURUSD", bid: 1.09, ask: 1.0901, ts_ms: day2Open + 5000, source: "mt5_exness" },
    86400,
    "BID",
    { brokerBoundaries: boundaries },
  ).bar!;
  const lateOldTick = applyTickToBar(
    curBar,
    { symbol: "EURUSD", bid: 1.05, ask: 1.0501, ts_ms: day1Open + 1000, source: "mt5_exness" },
    86400,
    "BID",
    { brokerBoundaries: boundaries },
  );
  assert.equal(lateOldTick.bar, curBar);
  assert.equal(curBar.low, 1.09);
});

test("test_provider_switch_cancels_old_history: switching provider clears replay cursor and pending stale frames", () => {
  mockTauriEnabled = false;
  const mux = new MarketWsMultiplexer();
  const received: Array<{ source: string; bid: number }> = [];

  const unsub = mux.subscribeSymbol(
    "XAUUSD",
    (frame) => {
      received.push({ source: frame.source, bid: Number(frame.data.bid) });
    },
    { provider: "mt5_exness" },
  );

  // Ingest frame from mt5_exness (queues into pendingCoalesced, sets replay cursor)
  mux.ingestRawMessage({
    type: "tick",
    symbol: "XAUUSD",
    source: "mt5_exness",
    seq: 42,
    stream_epoch: "ep-1",
    bid: 2650.0,
    ask: 2650.2,
    ts_ms: 1_700_000_000_000,
  });
  assert.equal(mux.getReplayCursor("XAUUSD", "mt5_exness")?.last_seq, 42);

  // Switch provider to capital_com before rAF flush — old cursor & pending coalesced frame MUST be cleared!
  mux.updateProviderHint("XAUUSD", "capital_com");
  assert.equal(mux.getReplayCursor("XAUUSD", "mt5_exness"), undefined);

  flushAllRaf();
  assert.equal(received.length, 0);

  // Verify AbortController cancellation pattern used by KLineChartPro on provider switch
  const ctrl1 = new AbortController();
  let staleApplied = false;
  const req1 = Promise.resolve("old_mt5_history").then(() => {
    if (!ctrl1.signal.aborted) staleApplied = true;
  });
  ctrl1.abort();
  return req1.then(() => {
    assert.equal(staleApplied, false);
    unsub();
  });
});

test("test_secondary_window_resume: secondary window requests ordered replay from owner ring on visibility restore", async () => {
  mockTauriEnabled = true;
  tauriInvokes.length = 0;
  tauriEventHandlers.clear();

  // 1. Owner records analytical ticks in its bounded replay ring
  mockWindowLabel = "main";
  mockOwnerLabel = "main";
  const owner = new DesktopTransportCoordinator();
  await owner.init();
  owner.setSessionGateState(true, false);

  for (let seq = 1; seq <= 5; seq += 1) {
    owner.relayAnalyticalFrame({
      type: "tick",
      symbol: "XAUUSD",
      source: "mt5_exness",
      seq,
      stream_epoch: "ep-live",
      data: { symbol: "XAUUSD", bid: 2650 + seq, ask: 2650.2 + seq, seq, stream_epoch: "ep-live" },
    });
  }

  // Owner builds exact ordered replay after seq=2 -> returns seq 3, 4, 5 without expiration
  const replay = owner.buildReplayResponse(
    { symbol: "XAUUSD", source: "mt5_exness", after_seq: 2, stream_epoch: "ep-live" },
    "monitor-2",
  );
  assert.equal(replay.expired, false);
  assert.deepEqual(
    replay.frames.map((f) => f.seq),
    [3, 4, 5],
  );

  // 2. Secondary window receives seq 1..2, hides, then restores visibility -> automatically requests replay
  mockWindowLabel = "monitor-2";
  mockOwnerLabel = "main";
  const secondary = new DesktopTransportCoordinator();
  await secondary.init();
  const replayedSeqs: number[] = [];
  secondary.onRelayedAnalyticalFrames((frames) => {
    for (const f of frames) {
      if (typeof f.seq === "number") replayedSeqs.push(f.seq);
    }
  });

  emitTauriEvent("desktop:shared-ws-frame", {
    channel: "market_analytical_batch",
    payload: {
      frames: [
        { type: "tick", symbol: "XAUUSD", source: "mt5_exness", seq: 2, stream_epoch: "ep-live", data: { seq: 2 } },
      ],
    },
  });
  assert.equal(secondary.getSecondaryCursors()[0]?.after_seq, 2);

  // Hide then show secondary window
  tauriInvokes.length = 0;
  emitTauriEvent("desktop:window-visibility-changed", { label: "monitor-2", visible: false });
  emitTauriEvent("desktop:window-visibility-changed", { label: "monitor-2", visible: true });

  const replayReq = tauriInvokes.find(
    (inv) => inv.cmd === "relay_transport_control" && (inv.args?.payload as { action?: string })?.action === "request_replay",
  );
  assert.ok(replayReq, "secondary window must send request_replay on visibility restore");

  // Deliver owner's replay response to secondary
  emitTauriEvent("desktop:shared-ws-frame", { channel: "replay", payload: replay });
  assert.deepEqual(replayedSeqs, [2, 3, 4, 5]);
  mockTauriEnabled = false;
});

test("test_hidden_window_analytics: hidden window pauses visual rAF painting without losing analytical events", () => {
  mockTauriEnabled = false;
  const mux = new MarketWsMultiplexer();
  const analyticalSeqs: number[] = [];
  const visualSeqs: number[] = [];

  (g.document as { hidden: boolean }).hidden = true;
  const unsubAna = mux.subscribeAnalytical("BTCUSD", (f) => {
    if (typeof f.seq === "number") analyticalSeqs.push(f.seq);
  });
  const unsubVis = mux.subscribeSymbol("BTCUSD", (f) => {
    if (typeof f.seq === "number") visualSeqs.push(f.seq);
  });

  // Ingest 3 ordered ticks while hidden (no rAF flushed)
  for (let seq = 1; seq <= 3; seq += 1) {
    mux.ingestRawMessage({
      type: "tick",
      symbol: "BTCUSD",
      source: "binance",
      seq,
      bid: 95000 + seq * 10,
      ask: 95001 + seq * 10,
      ts_ms: 1_700_000_000_000 + seq * 100,
    });
  }

  // Analytical lane received ALL 3 ticks immediately even before any rAF flush!
  assert.deepEqual(analyticalSeqs, [1, 2, 3]);
  assert.equal(visualSeqs.length, 0);

  // Restore visibility & flush rAF -> visual lane renders latest snapshot (seq 3)
  (g.document as { hidden: boolean }).hidden = false;
  flushAllRaf();
  assert.deepEqual(visualSeqs, [3]);

  unsubAna();
  unsubVis();
});

test("test_lock_no_sensitive_relay: locked or unauthenticated owner relays ZERO sensitive frames or replay", async () => {
  mockTauriEnabled = true;
  tauriInvokes.length = 0;
  tauriEventHandlers.clear();
  mockWindowLabel = "main";
  mockOwnerLabel = "main";

  const coord = new DesktopTransportCoordinator();
  await coord.init();

  // Locked session -> must block live, market, analytical, bar_update, and snapshot/replay
  coord.setSessionGateState(true, true);
  assert.equal(coord.canRelaySensitiveData(), false);

  coord.relayLiveEvent({ type: "account_update", balance: 50000 });
  coord.relayMarketFrame({
    type: "tick",
    symbol: "XAUUSD",
    source: "mt5_exness",
    data: { bid: 2650 },
  });
  coord.relayAnalyticalFrame({
    type: "bar_update",
    symbol: "XAUUSD",
    source: "mt5_exness",
    data: { open: 2650, high: 2655, low: 2649, close: 2652 },
  });
  flushAllRaf();

  const sensitiveRelays = tauriInvokes.filter((i) => i.cmd === "relay_ws_event");
  assert.equal(sensitiveRelays.length, 0, "locked session must never invoke relay_ws_event");

  // Unlocking permits relay again
  coord.setSessionGateState(true, false);
  assert.equal(coord.canRelaySensitiveData(), true);
  coord.relayLiveEvent({ type: "account_update", balance: 50000 });
  assert.equal(
    tauriInvokes.filter((i) => i.cmd === "relay_ws_event").length,
    1,
    "unlocked session allows relay_ws_event",
  );
  mockTauriEnabled = false;
});

test("test_unknown_dom_size_render: unknown DOM sizes stay null and render as em dash without fake 0.01/1", () => {
  const lvlNull = parseDepthLevel([2650.15, null]);
  assert.deepEqual(lvlNull, { price: 2650.15, qty: null, bookType: null });
  assert.equal(formatDomSize(lvlNull?.qty), "—");

  const lvlMissing = parseDepthLevel({ price: 2650.25 });
  assert.deepEqual(lvlMissing, { price: 2650.25, qty: null, bookType: null });
  assert.equal(formatDomSize(lvlMissing?.qty), "—");

  const lvlKnown = parseDepthLevel([2650.35, 12.5]);
  assert.equal(formatDomSize(lvlKnown?.qty), "12.50");

  // Quote-only ticks must NOT fabricate confirmed trade aggressor side
  assert.equal(extractConfirmedTradeSide({ bid: 2650.1, ask: 2650.3, flags: 6 }), null);
  assert.equal(resolveQuoteDirection({}, 2650.0, 2650.2), "up");
  // Confirmed MT5 trade flag BUY (32) or SELL (64) IS recognized
  assert.equal(extractConfirmedTradeSide({ flags: 32 }), "buy");
  assert.equal(extractConfirmedTradeSide({ flags: 64 }), "sell");
  // Closed market session age formatting
  assert.equal(formatSessionAgeRu(1_700_000_000_000, 1_700_007_200_000), "2ч 0м назад");
});

test("test_zero_change_not_missing: changePct === 0 is preserved as valid zero, not treated as missing", () => {
  assert.equal(resolveChangePct(0, 3.45), 0);
  assert.equal(resolveChangePct(-0, 3.45), 0);
  assert.equal(resolveChangePct(null, 3.45), 3.45);
  assert.equal(resolveChangePct(undefined, -1.2), -1.2);
  assert.equal(resolveChangePct(Number.NaN, 0), 0);
  assert.equal(resolveChangePct(null, null), null);
});

test("test_e2e_replay_deterministic_bars_and_per_source_isolation: authoritative bar reconciliation & per-source monotonic store", () => {
  // 1. Authoritative bar reconciliation overrides provisional bar and ignores stale lower revision
  const tBucket = 1_700_000_040_000;
  const prov = applyTickToBar(
    null,
    { symbol: "XAUUSD", bid: 2650.0, ask: 2650.2, ts_ms: tBucket, source: "mt5_exness", seq: 1 },
    60,
    "BID",
  ).bar!;

  const auth = reconcileAuthoritativeBar(prov, {
    symbol: "XAUUSD",
    timeframe: "M1",
    open_time_utc_ms: tBucket,
    chart_mode: "BID",
    open: 2649.8,
    high: 2653.4,
    low: 2648.9,
    close: 2652.1,
    tick_volume: 42,
    real_volume: 10.5,
    revision: 5,
    final: true,
    authoritative: true,
    through_seq: 42,
    source: "mt5_exness",
  });
  assert.equal(auth.applied, true);
  assert.equal(auth.bar?.high, 2653.4);
  assert.equal(auth.bar?.tick_volume, 42);
  assert.equal(auth.bar?.real_volume, 10.5);

  // Stale lower revision is rejected
  const stale = reconcileAuthoritativeBar(auth.bar, {
    symbol: "XAUUSD",
    timeframe: "M1",
    open_time_utc_ms: tBucket,
    chart_mode: "BID",
    open: 2649.8,
    high: 2650.0,
    low: 2649.0,
    close: 2649.9,
    tick_volume: 5,
    real_volume: null,
    revision: 2,
    final: false,
    authoritative: true,
    source: "mt5_exness",
  });
  assert.equal(stale.applied, false);
  assert.equal(stale.bar?.revision, 5);

  // 2. Per-source monotonic quote store isolates sources and prevents replay rollback
  enqueueMarketQuoteUpdate("XAUUSD", {
    price: 2652.1,
    bid: 2652.0,
    ask: 2652.2,
    changePct: 0,
    source: "mt5_exness",
    seq: 100,
    streamEpoch: "ep-1",
  });
  enqueueMarketQuoteUpdate("XAUUSD", {
    price: 2655.0,
    bid: 2654.9,
    ask: 2655.1,
    changePct: 0.4,
    source: "capital_com",
    seq: 5,
    streamEpoch: "ep-cap",
  });
  flushAllRaf();

  assert.equal(getMarketQuoteForSource("XAUUSD", "mt5_exness")?.price, 2652.1);
  assert.equal(getMarketQuoteForSource("XAUUSD", "mt5_exness")?.changePct, 0);
  assert.equal(getMarketQuoteForSource("XAUUSD", "capital_com")?.price, 2655.0);

  // Replay frame with older seq=80 must NOT roll back live seq=100
  enqueueMarketQuoteUpdate("XAUUSD", {
    price: 2640.0,
    source: "mt5_exness",
    seq: 80,
    streamEpoch: "ep-1",
    isReplay: true,
  });
  flushAllRaf();
  assert.equal(getMarketQuoteForSource("XAUUSD", "mt5_exness")?.price, 2652.1);
  assert.equal(useMarketQuotesStore.getState().quotes.XAUUSD?.price, 2652.1);
});

test("test_canonical_symbol_usd_usdt_usdc_separation: USD, USDT, and USDC never collide while XBTUSD -> BTCUSD", () => {
  for (const base of ["BTC", "ETH", "SOL", "BNB", "XRP", "ADA", "DOGE", "LTC", "TON", "AVAX", "LINK", "DOT", "SUI"]) {
    assert.equal(canonicalMarketSymbol(`${base}USDm`), `${base}USD`);
    assert.equal(canonicalMarketSymbol(`${base}USDTm`), `${base}USDT`);
    assert.equal(canonicalMarketSymbol(`${base}USDCm`), `${base}USDC`);
    assert.equal(canonicalMarketSymbol(`${base}USDC`), `${base}USDC`);
  }
  assert.equal(canonicalMarketSymbol("XBTUSDm"), "BTCUSD");
  assert.equal(canonicalMarketSymbol("XBTUSD"), "BTCUSD");
  assert.equal(canonicalMarketSymbol("BTCUSDc"), "BTCUSD");
  assert.equal(canonicalMarketSymbol("BTCUSDCc"), "BTCUSDC");
});

test("test_replay_resume_payload_unwrap_pagination_expired_and_live_seam: seamless Replay -> Live without duplicates or loss", () => {
  const mux = new MarketWsMultiplexer();
  const deliveredSeqs: number[] = [];
  const gapReasons: string[] = [];
  let resyncCalls = 0;

  const unsub = mux.subscribeAnalytical(
    "BTCUSDT",
    (frame) => {
      if (frame.type === "tick" && typeof frame.seq === "number") {
        deliveredSeqs.push(frame.seq);
      } else if (frame.type === "gap") {
        gapReasons.push(String(frame.data.reason || ""));
      }
    },
    {
      provider: "mt5_exness",
      onResync: () => {
        resyncCalls += 1;
      },
    },
  );

  try {
    // 1. Live tick seq=1 establishes cursor
    mux.ingestRawMessage({
      type: "tick",
      data: {
        symbol: "BTCUSDT",
        instrument_id: "mt5_exness:default:standard:BTCUSDTm",
        provider_id: "mt5_exness",
        source: "mt5_exness",
        stream_epoch: "ep-1",
        seq: 1,
        bid: 95000,
        ask: 95001,
      },
    });
    assert.deepEqual(deliveredSeqs, [1]);

    // 2. Simulate reconnect resume_response with nested payload + has_more pagination + duplicate live seq
    mux.ingestRawMessage({
      type: "resume_response",
      status: "ok",
      provider_id: "mt5_exness",
      symbol: "BTCUSDT",
      instrument_id: "mt5_exness:default:standard:BTCUSDTm",
      stream_epoch: "ep-1",
      expired: false,
      has_more: true,
      has_gap: false,
      events: [
        {
          seq: 2,
          event_type: "tick",
          stream_epoch: "ep-1",
          provider_id: "mt5_exness",
          payload: { symbol: "BTCUSDT", bid: 95002, ask: 95003, seq: 2, source: "mt5_exness" },
        },
        {
          seq: 3,
          event_type: "tick",
          stream_epoch: "ep-1",
          provider_id: "mt5_exness",
          payload: { symbol: "BTCUSDT", bid: 95004, ask: 95005, seq: 3, source: "mt5_exness" },
        },
      ],
    });

    // Duplicate seq=3 arriving live must be deduplicated
    mux.ingestRawMessage({
      type: "tick",
      data: {
        symbol: "BTCUSDT",
        instrument_id: "mt5_exness:default:standard:BTCUSDTm",
        source: "mt5_exness",
        stream_epoch: "ep-1",
        seq: 3,
        bid: 95004,
        ask: 95005,
      },
    });

    // Page 2 finishes replay (seq=4)
    mux.ingestRawMessage({
      type: "resume_response",
      status: "ok",
      provider_id: "mt5_exness",
      symbol: "BTCUSDT",
      instrument_id: "mt5_exness:default:standard:BTCUSDTm",
      stream_epoch: "ep-1",
      expired: false,
      has_more: false,
      has_gap: false,
      events: [
        {
          seq: 4,
          event_type: "tick",
          stream_epoch: "ep-1",
          provider_id: "mt5_exness",
          payload: { symbol: "BTCUSDT", bid: 95006, ask: 95007, seq: 4, source: "mt5_exness" },
        },
      ],
    });

    // Live seq=5 continues seamlessly
    mux.ingestRawMessage({
      type: "tick",
      data: {
        symbol: "BTCUSDT",
        instrument_id: "mt5_exness:default:standard:BTCUSDTm",
        source: "mt5_exness",
        stream_epoch: "ep-1",
        seq: 5,
        bid: 95008,
        ask: 95009,
      },
    });
    assert.deepEqual(deliveredSeqs, [1, 2, 3, 4, 5]);

    // 3. REPLAY_EXPIRED must emit gap frame, clear stale cursor, and trigger resync snapshot
    mux.ingestRawMessage({
      type: "resume_response",
      status: "expired",
      error_code: "REPLAY_EXPIRED",
      provider_id: "mt5_exness",
      symbol: "BTCUSDT",
      instrument_id: "mt5_exness:default:standard:BTCUSDTm",
      stream_epoch: "ep-1",
      expired: true,
      events: [],
    });
    assert.deepEqual(gapReasons, ["REPLAY_EXPIRED"]);
    assert.equal(resyncCalls, 1);
    assert.equal(mux.getReplayCursor("BTCUSDT", "mt5_exness"), undefined);
  } finally {
    unsub();
  }
});


test("late same-bucket tick keeps the newer close while contributing its low once", () => {
  const tick = { symbol: "EURUSD", bid: 100, ask: 101, source: "mt5", ts_ms: 305000, seq: 1 };
  const first = applyTickToBar(null, tick, 60, "BID").bar!;
  const late = { ...tick, bid: 98, seq: 2, source_time_utc_ms: 303000 };
  const corrected = applyTickToBar(first, late, 60, "BID").bar!;
  assert.deepEqual([corrected.low, corrected.close, corrected.tick_volume], [98, 100, 2]);
  assert.equal(applyTickToBar(corrected, late, 60, "BID").bar, corrected);
});
