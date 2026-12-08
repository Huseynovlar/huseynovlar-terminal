/**
 * Client render performance telemetry.
 *
 * Design notes (root causes of the wrong 0dceb43 numbers):
 * - FPS / frame time / droppedFrames were derived from rAF callbacks that were only scheduled when a
 *   market frame arrived. The interval between two such callbacks is the TICK cadence, not the display
 *   frame cadence, so idle markets looked like "30 FPS" and every quiet gap > 34 ms was a "dropped frame".
 *   Here a dedicated sampler rAF loop runs ONLY while the page is visible and measures real frames.
 * - Render latency was timed from the first enqueue of a coalescing key and never cleared when the key
 *   was dropped (provider reset) or while the window was hidden, so values of 46 s were stale timestamps.
 *   Here the receive time is stored per frame (latest wins), dropped on reset, and hidden-time is excluded.
 * - All local intervals use monotonic performance.now(). Only `sourceAge` mixes the server's wall clock
 *   (Date.now() vs source timestamp) and is therefore reported separately and never mixed with the rest.
 * - PerformanceObserver "longtask" is unsupported in WebKit/WKWebView; we report support explicitly and
 *   fall back to rAF-gap based long-frame counting (`longFrames`) so `longTasks: 0` is not misread.
 */

export type LatencyChannel = "live" | "replay" | "sourceAge" | "receiveToRender";

export interface LatencyStats {
  p50: number | null;
  p95: number | null;
  p99: number | null;
  samples: number;
}

export interface RenderPerfSnapshot {
  fps: number | null;
  refreshHz: number | null;
  frameTimeP50Ms: number | null;
  frameTimeP95Ms: number | null;
  frameTimeP99Ms: number | null;
  droppedFrames: number;
  totalFrames: number;
  longFrames: number;
  longTasks: number;
  longTaskSupported: boolean;
  coalescedFrames: number;
  latency: Record<LatencyChannel, LatencyStats>;
}

const RING = 480;
const MAX_VALID_FRAME_MS = 500; // larger gaps = tab hidden / suspended / debugger, not a dropped frame
const COMMON_HZ = [30, 48, 50, 60, 72, 75, 90, 100, 120, 144, 165, 240];

export function percentile(samples: readonly number[], pct: number): number | null {
  if (samples.length === 0) return null;
  const sorted = [...samples].sort((a, b) => a - b);
  const idx = Math.max(0, Math.min(sorted.length - 1, Math.ceil((pct / 100) * sorted.length) - 1));
  return Math.round(sorted[idx]! * 100) / 100;
}

class Ring {
  private buf: number[] = [];
  push(v: number) {
    this.buf.push(v);
    if (this.buf.length > RING) this.buf.shift();
  }
  values(): readonly number[] {
    return this.buf;
  }
  clear() {
    this.buf = [];
  }
}

/** Extracts a source epoch-ms timestamp from a frame payload, if present and plausible. */
export function extractSourceTsMs(data: Record<string, unknown> | undefined): number | null {
  if (!data) return null;
  for (const k of ["source_time_ms", "time_msc", "ts_ms", "ts"]) {
    const v = data[k];
    if (typeof v === "number" && Number.isFinite(v) && v > 1e12) return v;
  }
  return null;
}

export class RenderPerfMonitor {
  private frames = new Ring();
  private lat: Record<LatencyChannel, Ring> = {
    live: new Ring(),
    replay: new Ring(),
    sourceAge: new Ring(),
    receiveToRender: new Ring(),
  };
  private dropped = 0;
  private totalFrames = 0;
  private longFrames = 0;
  private longTasks = 0;
  private longTaskSupported = false;
  private coalesced = 0;
  private lastTs = 0;
  private rafId: number | null = null;
  private running = false;
  private refreshMs = 1000 / 60;
  private winStart = 0;
  private winFrames = 0;
  private fps: number | null = null;
  private onVis = () => {
    if (typeof document !== "undefined" && document.hidden) this.stopLoop();
    else if (this.running) this.startLoop();
  };

  /** Idempotent. Safe to call from every subscriber; installs exactly one loop/observer. */
  start() {
    if (this.running || typeof window === "undefined") return;
    this.running = true;
    try {
      document.addEventListener("visibilitychange", this.onVis);
    } catch {
      // ignore
    }
    try {
      if (typeof PerformanceObserver !== "undefined") {
        const types = (PerformanceObserver as unknown as { supportedEntryTypes?: string[] }).supportedEntryTypes;
        if (Array.isArray(types) && types.includes("longtask")) {
          const obs = new PerformanceObserver((list) => {
            this.longTasks += list.getEntries().length;
          });
          obs.observe({ entryTypes: ["longtask"] });
          this.longTaskSupported = true;
        }
      }
    } catch {
      this.longTaskSupported = false;
    }
    if (typeof document === "undefined" || !document.hidden) this.startLoop();
  }

  private startLoop() {
    if (this.rafId !== null || typeof window.requestAnimationFrame !== "function") return;
    this.lastTs = 0;
    this.winStart = 0;
    this.winFrames = 0;
    this.rafId = window.requestAnimationFrame(this.tick);
  }

  private stopLoop() {
    if (this.rafId !== null && typeof window.cancelAnimationFrame === "function") {
      window.cancelAnimationFrame(this.rafId);
    }
    this.rafId = null;
    this.lastTs = 0;
  }

  private tick = (ts: number) => {
    this.rafId = null;
    this.recordFrame(ts);
    if (this.running && !(typeof document !== "undefined" && document.hidden)) {
      this.rafId = window.requestAnimationFrame(this.tick);
    }
  };

  /** Core frame accounting; exposed for deterministic tests. `ts` = rAF timestamp (monotonic ms). */
  recordFrame(ts: number) {
    if (this.lastTs > 0 && ts > this.lastTs) {
      const dt = ts - this.lastTs;
      if (dt < MAX_VALID_FRAME_MS) {
        this.frames.push(dt);
        this.totalFrames += 1;
        this.updateRefresh();
        // Missed vsyncs between this and the previous presented frame.
        const missed = Math.round(dt / this.refreshMs) - 1;
        if (dt > this.refreshMs * 1.5 && missed > 0) this.dropped += missed;
        if (dt > 50) this.longFrames += 1;
      }
    }
    this.lastTs = ts;
    if (this.winStart === 0) this.winStart = ts;
    this.winFrames += 1;
    const el = ts - this.winStart;
    if (el >= 1000) {
      this.fps = Math.round(((this.winFrames - 1) / el) * 1000 * 10) / 10;
      this.winStart = ts;
      this.winFrames = 1;
    }
  }

  /** Refresh interval = lower-quartile frame time snapped to a common display rate. */
  private updateRefresh() {
    const v = this.frames.values();
    if (v.length < 30) return;
    const q = percentile(v, 25);
    if (!q || q <= 0) return;
    const hz = 1000 / q;
    let best = COMMON_HZ[0]!;
    for (const c of COMMON_HZ) if (Math.abs(c - hz) < Math.abs(best - hz)) best = c;
    this.refreshMs = 1000 / best;
  }

  /** Called when a frame is rendered. recvPerfMs = performance.now() at receive. */
  recordRender(opts: { recvPerfMs: number; isReplay: boolean; sourceTsMs: number | null; hidden?: boolean }) {
    if (opts.hidden) return; // hidden time is not render latency
    const now = performance.now();
    const rtr = Math.max(0, now - opts.recvPerfMs);
    this.lat.receiveToRender.push(rtr);
    (opts.isReplay ? this.lat.replay : this.lat.live).push(rtr);
    if (!opts.isReplay && opts.sourceTsMs !== null) {
      // Wall clock vs source clock: cross-host, may include skew. Clamp, keep separate.
      this.lat.sourceAge.push(Math.max(0, Date.now() - opts.sourceTsMs));
    }
  }

  recordCoalesced(n = 1) {
    this.coalesced += n;
  }

  snapshot(): RenderPerfSnapshot {
    const f = this.frames.values();
    const stat = (r: Ring): LatencyStats => ({
      p50: percentile(r.values(), 50),
      p95: percentile(r.values(), 95),
      p99: percentile(r.values(), 99),
      samples: r.values().length,
    });
    return {
      fps: this.fps,
      refreshHz: this.totalFrames >= 30 ? Math.round(1000 / this.refreshMs) : null,
      frameTimeP50Ms: percentile(f, 50),
      frameTimeP95Ms: percentile(f, 95),
      frameTimeP99Ms: percentile(f, 99),
      droppedFrames: this.dropped,
      totalFrames: this.totalFrames,
      longFrames: this.longFrames,
      longTasks: this.longTasks,
      longTaskSupported: this.longTaskSupported,
      coalescedFrames: this.coalesced,
      latency: {
        live: stat(this.lat.live),
        replay: stat(this.lat.replay),
        sourceAge: stat(this.lat.sourceAge),
        receiveToRender: stat(this.lat.receiveToRender),
      },
    };
  }

  reset() {
    this.frames.clear();
    for (const r of Object.values(this.lat)) r.clear();
    this.dropped = this.totalFrames = this.longFrames = this.coalesced = 0;
  }
}
