import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { relative, resolve } from "node:path";
import { describe, it } from "node:test";

import {
  DEFAULT_LIVE_FRESHNESS_MS,
  isLiveDataFresh,
  resolveLiveFreshnessState,
} from "../design-system/primitives/freshness.ts";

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

describe("Stage 3 — LIVE Data Freshness Semantics (MD §16 & Financial Stability)", () => {
  it("requires BOTH active transport AND fresh timestamp within maxAgeMs for LIVE", () => {
    const now = 1_700_000_000_000;
    assert.equal(isLiveDataFresh({ connected: true, lastUpdatedAt: now - 5_000, nowMs: now }), true);
    assert.equal(
      isLiveDataFresh({ connected: true, lastUpdatedAt: now - DEFAULT_LIVE_FRESHNESS_MS, nowMs: now }),
      true,
    );
    // Stale even though WebSocket is still open!
    assert.equal(
      isLiveDataFresh({ connected: true, lastUpdatedAt: now - DEFAULT_LIVE_FRESHNESS_MS - 1, nowMs: now }),
      false,
    );
    // Disconnected even though timestamp was recent
    assert.equal(isLiveDataFresh({ connected: false, lastUpdatedAt: now - 1_000, nowMs: now }), false);
    // Missing timestamp
    assert.equal(isLiveDataFresh({ connected: true, lastUpdatedAt: null, nowMs: now }), false);
  });

  it("resolves LIVE / STALE / SNAPSHOT / NO_DATA / UNAVAILABLE honestly without fake LIVE", () => {
    const now = 1_700_000_000_000;
    assert.equal(
      resolveLiveFreshnessState({ connected: true, hasValue: true, lastUpdatedAt: now - 2_000, nowMs: now }),
      "LIVE",
    );
    assert.equal(
      resolveLiveFreshnessState({ connected: true, hasValue: true, lastUpdatedAt: now - 60_000, nowMs: now }),
      "STALE",
    );
    assert.equal(
      resolveLiveFreshnessState({ connected: false, hasValue: true, lastUpdatedAt: now - 2_000, nowMs: now }),
      "STALE",
    );
    assert.equal(
      resolveLiveFreshnessState({ connected: true, hasValue: true, lastUpdatedAt: null, nowMs: now }),
      "SNAPSHOT",
    );
    assert.equal(
      resolveLiveFreshnessState({ connected: true, hasValue: false, lastUpdatedAt: null, nowMs: now }),
      "NO_DATA",
    );
    assert.equal(
      resolveLiveFreshnessState({ connected: false, hasValue: false, lastUpdatedAt: null, nowMs: now }),
      "UNAVAILABLE",
    );
  });
});

describe("Stage 3 — Design Governance, Control Scale v1.3, Legacy CSS & Motion Compliance", () => {
  it("has zero remaining legacy CSS variable consumers outside untouched components/ui and components/calendar", () => {
    const legacyPattern =
      /--(bg-canvas|bg-panel|bg-elevated|bg-input|border-strong|text-muted|bull-bg|bull|bear-bg|bear|accent-amber|accent-blue|dur-press|dur-fast|dur-normal|dur-drawer|dur-exit|dur-flash|ease-pro)(?![a-zA-Z0-9_-])/;
    const files = walkFiles(SRC_ROOT, [".ts", ".tsx", ".css"]);
    const violations: string[] = [];

    for (const fp of files) {
      const rel = relative(SRC_ROOT, fp);
      if (
        rel === "styles/tokens.css" ||
        rel.startsWith("components/ui/") ||
        rel.startsWith("components/calendar/") ||
        rel.startsWith("__tests__/")
      ) {
        continue;
      }
      const content = readFileSync(fp, "utf8");
      if (legacyPattern.test(content)) {
        violations.push(rel);
      }
    }
    assert.deepEqual(violations, [], `Found legacy CSS variable references in: ${violations.join(", ")}`);
  });

  it("has zero unjustified h-7 (28px) interactive controls outside components/ui, components/calendar, and allowed layout/skeleton bars", () => {
    const allowedFiles = new Set([
      "components/core/RouteSkeleton.tsx",
      "components/core/TerminalSkeleton.tsx",
      "framework/TerminalShellLayout.tsx",
      "framework/components/TerminalFooter.tsx",
      "framework/components/TerminalTickerTape.tsx",
      "routes/(main)/dashboard/home/index.tsx",
    ]);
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
      if (/\bh-7\b/.test(content) && !allowedFiles.has(rel)) {
        violations.push(rel);
      }
    }
    assert.deepEqual(violations, [], `Found unjustified h-7 controls in: ${violations.join(", ")}`);
  });

  it("enforces MD §7 30px standard / 24px compact row heights on DataTable", () => {
    const dtSrc = readFileSync(resolve(SRC_ROOT, "components/core/DataTable.tsx"), "utf8");
    assert.match(dtSrc, /--table-row-compact/);
    assert.match(dtSrc, /--active-table-row-height/);
    assert.match(dtSrc, /estRowH\s*=\s*prefs\.density === "compact" \? 24 : 30/);
    assert.doesNotMatch(dtSrc, /Компактная \(28px\)/);
    assert.doesNotMatch(dtSrc, /Стандартная \(36px\)/);
  });

  it("enforces MD §31 motion compliance in motion.css (zero hover/active button scaling, zero dead lock exit, zero legacy dur tokens)", () => {
    const motionSrc = readFileSync(resolve(SRC_ROOT, "styles/motion.css"), "utf8");
    assert.doesNotMatch(motionSrc, /--dur-|var\(--ease-pro\)/);
    assert.doesNotMatch(motionSrc, /scale\(1\.04\)|scale\(0\.94\)/);
    assert.doesNotMatch(motionSrc, /\.ht-lock-exit/);
    assert.doesNotMatch(motionSrc, /\.ht-stagger/);
    assert.match(motionSrc, /\[data-motion-mode="reduced"\]/);
    assert.match(motionSrc, /\[data-motion-mode="off"\]/);
  });

  it("provides all 8 compilable reference templates in design-system/examples/ReferenceTemplates.tsx", () => {
    const refSrc = readFileSync(resolve(SRC_ROOT, "design-system/examples/ReferenceTemplates.tsx"), "utf8");
    for (const name of [
      "FixedReferenceTemplate",
      "AnalyticsReferenceTemplate",
      "MultiPaneReferenceTemplate",
      "DashboardReferenceTemplate",
      "CrudReferenceTemplate",
      "ChartReferenceTemplate",
      "SettingsReferenceTemplate",
      "MonitoringReferenceTemplate",
    ]) {
      assert.match(refSrc, new RegExp(`export function ${name}\\b`), `Missing reference template: ${name}`);
    }
  });
});
