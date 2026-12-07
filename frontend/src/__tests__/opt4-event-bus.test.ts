import assert from "node:assert/strict";
import fs from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC_ROOT = path.resolve(__dirname, "..");

// Resolve Vite/TS `@/*` path aliases and extensionless TS imports when running under Node's test runner.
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

// Minimal browser globals for testing liveEventBus & MarketWsMultiplexer deterministically
let rafQueue: Array<() => void> = [];
let nextRafId = 1;
const rafMap = new Map<number, () => void>();

function flushAnimationFrames() {
  const pending = rafQueue;
  rafQueue = [];
  for (const cb of pending) cb();
  rafMap.clear();
}

interface MockSocketRecord {
  url: string;
  sent: Array<Record<string, unknown>>;
  readyState: number;
  onopen: (() => void) | null;
  onmessage: ((ev: { data: string }) => void) | null;
  onclose: ((ev?: { code?: number }) => void) | null;
  onerror: (() => void) | null;
  send: (payload: string) => void;
  close: () => void;
  triggerOpen: () => void;
  triggerMessage: (payload: Record<string, unknown>) => void;
  triggerClose: (code?: number) => void;
}

const mockSockets: MockSocketRecord[] = [];

class MockWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;

  readonly url: string;
  readonly sent: Array<Record<string, unknown>> = [];
  readyState = MockWebSocket.CONNECTING;
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onclose: ((ev?: { code?: number }) => void) | null = null;
  onerror: (() => void) | null = null;

  constructor(url: string) {
    this.url = url;
    mockSockets.push(this);
  }

  send(payload: string) {
    this.sent.push(JSON.parse(payload) as Record<string, unknown>);
  }

  close() {
    if (this.readyState === MockWebSocket.CLOSED) return;
    this.readyState = MockWebSocket.CLOSED;
    this.onclose?.({ code: 1000 });
  }

  triggerOpen() {
    this.readyState = MockWebSocket.OPEN;
    this.onopen?.();
  }

  triggerMessage(payload: Record<string, unknown>) {
    this.onmessage?.({ data: JSON.stringify(payload) });
  }

  triggerClose(code = 1006) {
    this.readyState = MockWebSocket.CLOSED;
    this.onclose?.({ code });
  }
}

const windowEventTarget = new EventTarget();
const storageMap = new Map<string, string>();
const sessionStorageMap = new Map<string, string>();

const pendingTimeouts = new Map<ReturnType<typeof setTimeout>, () => void>();

function flushPendingTimeouts() {
  const entries = Array.from(pendingTimeouts.entries());
  pendingTimeouts.clear();
  for (const [handle, cb] of entries) {
    globalThis.clearTimeout(handle);
    cb();
  }
}

const mockWindow = {
  location: { protocol: "https:", host: "terminal.test", pathname: "/dashboard" },
  localStorage: {
    getItem: (k: string) => storageMap.get(k) ?? null,
    setItem: (k: string, v: string) => storageMap.set(k, v),
    removeItem: (k: string) => storageMap.delete(k),
  },
  sessionStorage: {
    getItem: (k: string) => sessionStorageMap.get(k) ?? null,
    setItem: (k: string, v: string) => sessionStorageMap.set(k, v),
    removeItem: (k: string) => sessionStorageMap.delete(k),
  },
  requestAnimationFrame: (cb: () => void) => {
    const id = nextRafId++;
    rafMap.set(id, cb);
    rafQueue.push(() => {
      if (rafMap.delete(id)) cb();
    });
    return id;
  },
  cancelAnimationFrame: (id: number) => {
    rafMap.delete(id);
  },
  setTimeout: (cb: () => void, ms?: number) => {
    const handle = globalThis.setTimeout(() => {
      pendingTimeouts.delete(handle);
      cb();
    }, ms);
    handle.unref?.();
    pendingTimeouts.set(handle, cb);
    return handle;
  },
  clearTimeout: (handle: ReturnType<typeof setTimeout>) => {
    pendingTimeouts.delete(handle);
    globalThis.clearTimeout(handle);
  },
  setInterval: (cb: () => void, ms?: number) => {
    const handle = globalThis.setInterval(cb, ms);
    handle.unref?.();
    return handle;
  },
  clearInterval: globalThis.clearInterval.bind(globalThis),
  addEventListener: windowEventTarget.addEventListener.bind(windowEventTarget),
  removeEventListener: windowEventTarget.removeEventListener.bind(windowEventTarget),
  dispatchEvent: windowEventTarget.dispatchEvent.bind(windowEventTarget),
};

Object.defineProperty(globalThis, "window", { value: mockWindow, configurable: true, writable: true });
Object.defineProperty(globalThis, "WebSocket", { value: MockWebSocket, configurable: true, writable: true });

// Dynamic imports after hooks & globals are installed
const { liveEventBus } = await import("../framework/use-live-socket.ts");
const { marketWsHub } = await import("../framework/open-market-ws.ts");
const { enqueueMarketQuoteUpdate, useMarketQuotesStore } = await import("../stores/market-quotes-store.ts");

test("1. Event isolation: quote frame notifies ONLY matching symbol/type subscribers with zero unrelated updates", () => {
  liveEventBus.resetPending();

  let btcSelectorHits = 0;
  let xauSelectorHits = 0;
  let tradeListenerHits = 0;
  let tickListenerHits = 0;

  const unsubBtc = liveEventBus.subscribeSelector("tick", "BTCUSD", () => {
    btcSelectorHits += 1;
  });
  const unsubXau = liveEventBus.subscribeSelector("tick", "XAUUSD", () => {
    xauSelectorHits += 1;
  });
  const unsubTrade = liveEventBus.subscribeTypes(["trade_event", "kill_switch.ack"], () => {
    tradeListenerHits += 1;
  });
  const unsubTick = liveEventBus.subscribeTypes(["tick"], () => {
    tickListenerHits += 1;
  });

  liveEventBus.publish({ type: "tick", data: { symbol: "XBTUSD", price: 98500.5 } });
  liveEventBus.publish({ type: "tick", data: { symbol: "BTCUSDT", price: 98505.0 } });
  flushAnimationFrames();

  assert.equal(btcSelectorHits, 1, "BTCUSD selector must fire once for XBTUSD and NOT collide with BTCUSDT");
  assert.equal(tickListenerHits, 2, "tick listener must fire for both XBTUSD and BTCUSDT");
  assert.equal(xauSelectorHits, 0, "XAUUSD selector must NOT fire on BTCUSD/BTCUSDT tick");
  assert.equal(tradeListenerHits, 0, "trade/kill_switch listener must NOT fire on tick");

  // Zustand per-symbol quote store preserves referential identity of untouched symbols
  enqueueMarketQuoteUpdate("XAUUSD", { price: 2650.0, changePct: 0.5 });
  flushAnimationFrames();
  const xauRefBefore = useMarketQuotesStore.getState().quotes.XAUUSD;

  enqueueMarketQuoteUpdate("BTCUSD", { price: 98600.0, changePct: 1.2 });
  flushAnimationFrames();
  const xauRefAfter = useMarketQuotesStore.getState().quotes.XAUUSD;
  const btcSnap = useMarketQuotesStore.getState().quotes.BTCUSD;

  assert.equal(xauRefBefore, xauRefAfter, "Unrelated symbol snapshot reference must stay identical (zero re-render)");
  assert.equal(btcSnap?.price, 98600.0);

  unsubBtc();
  unsubXau();
  unsubTrade();
  unsubTick();
});

test("2. Lossless vs coalesced QoS: burst ticks coalesce to latest-per-symbol while trade_event/kill_switch.ack/ea_telemetry_update stay 100% lossless in order", () => {
  liveEventBus.resetPending();

  const receivedTicks: Array<{ sym: string; price: number }> = [];
  const receivedCritical: Array<{ type: string; seq: number }> = [];

  const unsubTicks = liveEventBus.subscribeTypes(["tick"], (evt) => {
    receivedTicks.push({
      sym: String(evt.data?.symbol ?? ""),
      price: Number(evt.data?.price ?? 0),
    });
  });
  const unsubCritical = liveEventBus.subscribeTypes(
    ["trade_event", "kill_switch.ack", "ea_telemetry_update"],
    (evt) => {
      receivedCritical.push({
        type: evt.type,
        seq: Number(evt.data?.seq ?? 0),
      });
    },
  );

  // Burst 40 ticks for BTCUSD and 25 ticks for XAUUSD in a single animation frame
  for (let i = 1; i <= 40; i++) {
    liveEventBus.publish({ type: "tick", data: { symbol: "BTCUSD", price: 90000 + i } });
  }
  for (let i = 1; i <= 25; i++) {
    liveEventBus.publish({ type: "tick", data: { symbol: "XAUUSDc", price: 2600 + i } });
  }

  // Burst lossless critical & MT5 events interleaved
  liveEventBus.publish({ type: "trade_event", data: { seq: 1, ticket: 1001 } });
  liveEventBus.publish({ type: "ea_telemetry_update", data: { seq: 2, robot_id: "r1" } });
  liveEventBus.publish({ type: "trade_event", data: { seq: 3, ticket: 1002 } });
  liveEventBus.publish({ type: "kill_switch.ack", data: { seq: 4, armed: true } });
  liveEventBus.publish({ type: "ea_telemetry_update", data: { seq: 5, robot_id: "r1" } });

  // Critical events are delivered immediately and 100% lossless before rAF flush
  assert.deepEqual(receivedCritical, [
    { type: "trade_event", seq: 1 },
    { type: "ea_telemetry_update", seq: 2 },
    { type: "trade_event", seq: 3 },
    { type: "kill_switch.ack", seq: 4 },
    { type: "ea_telemetry_update", seq: 5 },
  ]);
  assert.equal(receivedTicks.length, 0, "Coalescible ticks wait for next animation frame");

  // Flushing rAF delivers exactly 1 latest tick per symbol
  flushAnimationFrames();
  assert.equal(receivedTicks.length, 2, "65 burst ticks must coalesce to 1 latest per symbol");
  const bySym = Object.fromEntries(receivedTicks.map((t) => [t.sym, t.price]));
  assert.equal(bySym.BTCUSD, 90040);
  assert.equal(bySym.XAUUSDc, 2625);

  unsubTicks();
  unsubCritical();
});

test("3. Cleanup on unmount & reconnect resync: zero dangling listeners, ref-counted unsubscribe, and subscription restoration", async () => {
  mockSockets.length = 0;

  let btcFrames = 0;
  let xauFrames = 0;
  let resyncCalls = 0;

  const unsubBtc = marketWsHub.subscribeSymbol(
    "BTCUSD",
    () => {
      btcFrames += 1;
    },
    {
      onResync: () => {
        resyncCalls += 1;
      },
    },
  );
  const unsubXau = marketWsHub.subscribeSymbol("XAUUSDc", () => {
    xauFrames += 1;
  });

  assert.equal(mockSockets.length, 1, "Single shared WS connection opened for multiple symbols");
  const sock1 = mockSockets[0]!;
  sock1.triggerOpen();

  const initialSubs = sock1.sent.filter((m) => m.type === "subscribe").map((m) => m.symbol);
  assert.deepEqual(new Set(initialSubs), new Set(["BTCUSD", "XAUUSD"]));

  // Verify symbol isolation on MarketWsMultiplexer
  sock1.triggerMessage({ type: "tick", data: { symbol: "BTCUSD", price: 99000, source: "binance" } });
  flushAnimationFrames();
  assert.equal(btcFrames, 1);
  assert.equal(xauFrames, 0);

  // Unmount XAUUSD subscriber -> sends unsubscribe & leaves zero dangling listeners
  unsubXau();
  const unsubMsgs = sock1.sent.filter((m) => m.type === "unsubscribe");
  assert.equal(unsubMsgs.length, 1);
  assert.equal(unsubMsgs[0]?.symbol, "XAUUSD");

  sock1.triggerMessage({ type: "tick", data: { symbol: "XAUUSD", price: 2700, source: "capital" } });
  flushAnimationFrames();
  assert.equal(xauFrames, 0, "Unmounted XAUUSD listener must receive 0 frames");

  // Simulate disconnect + natural reconnect backoff -> restores ONLY active BTCUSD subscription & triggers onResync
  sock1.triggerClose(1006);
  flushPendingTimeouts();

  assert.equal(mockSockets.length, 2, "Reconnect opens a fresh WebSocket");
  const sock2 = mockSockets[1]!;
  sock2.triggerOpen();

  const restoredSubs = sock2.sent.filter((m) => m.type === "subscribe").map((m) => m.symbol);
  assert.deepEqual(restoredSubs, ["BTCUSD"], "Reconnect restores only active subscriptions");
  assert.equal(resyncCalls, 1, "Reconnect triggers snapshot resync callback");

  // Cleanly unmount remaining subscriber -> zero dangling listeners
  unsubBtc();
  sock2.triggerMessage({ type: "tick", data: { symbol: "BTCUSD", price: 99100, source: "binance" } });
  flushAnimationFrames();
  assert.equal(btcFrames, 1, "Unmounted BTCUSD listener must receive 0 frames");

  // Flush idle-close timer so socket and interval timers are cleanly torn down
  flushPendingTimeouts();
});
