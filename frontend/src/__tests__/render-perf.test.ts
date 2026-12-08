import assert from "node:assert/strict";
import test from "node:test";
import { RenderPerfMonitor, extractSourceTsMs } from "../framework/render-perf.ts";

function run(m: RenderPerfMonitor, intervals: number[], t0 = 1000) {
  let t = t0;
  m.recordFrame(t);
  for (const dt of intervals) {
    t += dt;
    m.recordFrame(t);
  }
}

test("60 Hz: FPS ~60, refresh detected, no dropped frames", () => {
  const m = new RenderPerfMonitor();
  run(m, Array(180).fill(1000 / 60));
  const s = m.snapshot();
  assert.ok(s.fps! > 59);
  assert.equal(s.refreshHz, 60);
  assert.equal(s.droppedFrames, 0);
});

test("120 Hz: missed vsyncs counted, hidden gap ignored", () => {
  const m = new RenderPerfMonitor();
  run(m, [...Array(200).fill(1000 / 120), 25, 2000, ...Array(10).fill(1000 / 120)]);
  const s = m.snapshot();
  assert.equal(s.refreshHz, 120);
  assert.equal(s.droppedFrames, 2);
});

test("latency channels are separate; hidden samples dropped", () => {
  const m = new RenderPerfMonitor();
  const now = performance.now();
  m.recordRender({ recvPerfMs: now - 5, isReplay: false, sourceTsMs: Date.now() - 40 });
  m.recordRender({ recvPerfMs: now - 7, isReplay: true, sourceTsMs: Date.now() - 99999 });
  m.recordRender({ recvPerfMs: now - 50000, isReplay: false, sourceTsMs: null, hidden: true });
  const s = m.snapshot();
  assert.equal(s.latency.live.samples, 1);
  assert.equal(s.latency.replay.samples, 1);
  assert.equal(s.latency.sourceAge.samples, 1);
  assert.equal(s.latency.receiveToRender.samples, 2);
  assert.ok(s.latency.receiveToRender.p99! < 1000);
});

test("extractSourceTsMs ignores non-epoch values", () => {
  assert.equal(extractSourceTsMs({ ts_ms: 5 }), null);
  assert.equal(extractSourceTsMs({ time_msc: 1_800_000_000_000 }), 1_800_000_000_000);
});
