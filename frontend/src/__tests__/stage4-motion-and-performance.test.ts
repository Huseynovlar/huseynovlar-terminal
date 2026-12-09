import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { relative, resolve } from "node:path";
import { describe, it } from "node:test";

import {
  getEChartsAnimationOption,
  getMotionDurationMs,
  MOTION_DURATION_MS,
  observeResizeRaf,
  resolveEffectiveMotionMode,
} from "../lib/motion.ts";

const SRC_ROOT = resolve(import.meta.dirname, "..");

function walkFiles(dir: string, exts: readonly string[], out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = resolve(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      walkFiles(full, exts, out);
    } else if (exts.some((ext) => entry.endsWith(ext))) {
      out.push(full);
    }
  }
  return out;
}

describe("Stage 4 — Motion System Tokens, Modes & Governance (MD §31)", () => {
  it("enforces exact normative duration scale and mode scaling (Standard / Fast 0.5x / Reduced / Off)", () => {
    assert.deepEqual(MOTION_DURATION_MS, {
      instant: 0,
      micro: 80,
      fast: 120,
      standard: 160,
      panel: 200,
      workspace: 240,
      priceFlash: 300,
    });

    // Standard
    assert.equal(getMotionDurationMs("instant", "standard"), 0);
    assert.equal(getMotionDurationMs("micro", "standard"), 80);
    assert.equal(getMotionDurationMs("fast", "standard"), 120);
    assert.equal(getMotionDurationMs("standard", "standard"), 160);
    assert.equal(getMotionDurationMs("panel", "standard"), 200);
    assert.equal(getMotionDurationMs("workspace", "standard"), 240);
    assert.equal(getMotionDurationMs("priceFlash", "standard"), 300);

    // Fast (0.5x)
    assert.equal(getMotionDurationMs("micro", "fast"), 40);
    assert.equal(getMotionDurationMs("fast", "fast"), 60);
    assert.equal(getMotionDurationMs("standard", "fast"), 80);
    assert.equal(getMotionDurationMs("panel", "fast"), 100);
    assert.equal(getMotionDurationMs("workspace", "fast"), 120);
    assert.equal(getMotionDurationMs("priceFlash", "fast"), 150);

    // Reduced (capped <= 80ms, workspace & priceFlash = 0ms)
    assert.equal(getMotionDurationMs("micro", "reduced"), 80);
    assert.equal(getMotionDurationMs("panel", "reduced"), 80);
    assert.equal(getMotionDurationMs("workspace", "reduced"), 0);
    assert.equal(getMotionDurationMs("priceFlash", "reduced"), 0);

    // Off (0ms everywhere)
    for (const token of Object.keys(MOTION_DURATION_MS) as Array<keyof typeof MOTION_DURATION_MS>) {
      assert.equal(getMotionDurationMs(token, "off"), 0);
    }
  });

  it("gives OS prefers-reduced-motion precedence over standard/fast while preserving explicit off", () => {
    assert.equal(resolveEffectiveMotionMode("standard", true), "reduced");
    assert.equal(resolveEffectiveMotionMode("fast", true), "reduced");
    assert.equal(resolveEffectiveMotionMode("reduced", true), "reduced");
    assert.equal(resolveEffectiveMotionMode("off", true), "off");
    assert.equal(resolveEffectiveMotionMode("fast", false), "fast");
  });

  it("has zero hardcoded Tailwind durations, transition-all, permanent will-change, or forced offsetWidth reflows in feature code", () => {
    const forbidden = /\b(duration-\[?\d+|transition-all|will-change-[a-z-]+)\b|void\s+\w+\.offsetWidth/;
    const files = walkFiles(SRC_ROOT, [".ts", ".tsx"]);
    const violations: string[] = [];

    for (const fp of files) {
      const rel = relative(SRC_ROOT, fp);
      if (
        rel.startsWith("components/ui/") ||
        rel.startsWith("components/calendar/") ||
        rel.startsWith("__tests__/")
      ) {
        continue;
      }
      const content = readFileSync(fp, "utf8");
      if (forbidden.test(content)) {
        violations.push(rel);
      }
    }
    assert.deepEqual(
      violations,
      [],
      `Found hardcoded duration / transition-all / will-change / forced offsetWidth reflow in: ${violations.join(", ")}`,
    );
  });

  it("enforces zero-reflow twin tick-flash keyframes and [data-quote-flash='off'] override in motion.css", () => {
    const motionCss = readFileSync(resolve(SRC_ROOT, "styles/motion.css"), "utf8");
    assert.match(motionCss, /@keyframes ht-tick-flash-up-alt/);
    assert.match(motionCss, /@keyframes ht-tick-flash-down-alt/);
    assert.match(motionCss, /\.ht-tick-up-alt/);
    assert.match(motionCss, /\.ht-tick-down-alt/);
    assert.match(motionCss, /\[data-quote-flash="off"\]/);
  });

  it("enforces rAF coalescing and unmount cleanup in observeResizeRaf", () => {
    const origRO = globalThis.ResizeObserver;
    const origWin = globalThis.window;
    const holder: { cb: ((entries: ResizeObserverEntry[]) => void) | null } = { cb: null };
    let disconnected = false;
    let rafQueue: Array<{ id: number; cb: () => void }> = [];
    let cancelledIds: number[] = [];
    let nextId = 1;

    (globalThis as unknown as Record<string, unknown>).ResizeObserver = class MockRO {
      constructor(cb: (entries: ResizeObserverEntry[]) => void) {
        holder.cb = cb;
      }
      observe() {}
      disconnect() {
        disconnected = true;
      }
    };
    (globalThis as unknown as Record<string, unknown>).window = {
      requestAnimationFrame: (cb: () => void) => {
        const id = nextId++;
        rafQueue.push({ id, cb });
        return id;
      },
      cancelAnimationFrame: (id: number) => {
        cancelledIds.push(id);
        rafQueue = rafQueue.filter((item) => item.id !== id);
      },
    };

    try {
      let calls = 0;
      const stop = observeResizeRaf({} as Element, () => {
        calls += 1;
      });

      // Burst of 5 resize notifications within a single frame -> coalesced into 1 rAF
      for (let i = 0; i < 5; i++) {
        holder.cb?.([{} as ResizeObserverEntry]);
      }
      assert.equal(rafQueue.length, 1);
      assert.equal(calls, 0);

      // Flush frame -> exactly 1 callback
      const item = rafQueue.shift();
      item?.cb();
      assert.equal(calls, 1);

      // Schedule another frame then unmount before it runs -> must cancel rAF and disconnect RO
      holder.cb?.([{} as ResizeObserverEntry]);
      assert.equal(rafQueue.length, 1);
      stop();
      assert.equal(disconnected, true);
      assert.equal(cancelledIds.length, 1);
      assert.equal(rafQueue.length, 0);
    } finally {
      (globalThis as unknown as Record<string, unknown>).ResizeObserver = origRO;
      (globalThis as unknown as Record<string, unknown>).window = origWin;
    }
  });

  it("keeps ECharts animation defaults aligned with normative motion tokens (240ms / 160ms)", () => {
    const opts = getEChartsAnimationOption();
    assert.equal(opts.animation, true);
    assert.equal(opts.animationDuration, 240);
    assert.equal(opts.animationDurationUpdate, 160);
  });

  it("verifies MicrostructurePanel on-demand rAF, DataTable rAF scroll/resize, and Splitter rAF drag", () => {
    const microSrc = readFileSync(resolve(SRC_ROOT, "components/terminal/MicrostructurePanel.tsx"), "utf8");
    assert.match(microSrc, /scheduleDrawRef/);
    assert.match(microSrc, /visibilitychange/);
    assert.doesNotMatch(microSrc, /will-change-transform/);

    const dtSrc = readFileSync(resolve(SRC_ROOT, "components/core/DataTable.tsx"), "utf8");
    assert.match(dtSrc, /scrollRafRef/);
    assert.match(dtSrc, /observeResizeRaf/);

    const splitterSrc = readFileSync(resolve(SRC_ROOT, "design-system/layout/SplitPane.tsx"), "utf8");
    assert.match(splitterSrc, /dragCleanupRef/);
    assert.match(splitterSrc, /requestAnimationFrame/);
  });
});
