import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { resolveRouteSkeletonKind } from "../components/core/route-skeleton-kind.ts";
import { classifyRuntimeError } from "../lib/error-logger.ts";
import {
  formatRuCount,
  formatSecuritiesCountRu,
  formatTradesCountRu,
  normalizeSignedZero,
  pluralizeRu,
} from "../lib/pluralize.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC_ROOT = path.resolve(__dirname, "..");
const REPO_ROOT = path.resolve(SRC_ROOT, "../..");

function readSrc(relPath: string): string {
  return fs.readFileSync(path.join(SRC_ROOT, relPath), "utf8");
}

describe("Stage 5 — Skeleton System Routing", () => {
  it("maps every major terminal route to its matching skeleton geometry", () => {
    assert.equal(resolveRouteSkeletonKind("/"), "dashboard");
    assert.equal(resolveRouteSkeletonKind("/dashboard/home"), "dashboard");
    assert.equal(resolveRouteSkeletonKind("/markets/XAUUSD"), "asset-terminal");
    assert.equal(resolveRouteSkeletonKind("/markets/BTCUSD"), "asset-terminal");
    assert.equal(resolveRouteSkeletonKind("/multichart"), "multichart");
    assert.equal(resolveRouteSkeletonKind("/bmap"), "map");
    assert.equal(resolveRouteSkeletonKind("/analytics"), "analytics");
    assert.equal(resolveRouteSkeletonKind("/macro"), "analytics");
    assert.equal(resolveRouteSkeletonKind("/heatmap"), "treemap");
    assert.equal(resolveRouteSkeletonKind("/settings"), "form");
    assert.equal(resolveRouteSkeletonKind("/markets"), "fixed-table");
    assert.equal(resolveRouteSkeletonKind("/calendars"), "fixed-table");
    assert.equal(resolveRouteSkeletonKind("/news"), "fixed-table");
    assert.equal(resolveRouteSkeletonKind("/dividends"), "fixed-table");
  });

  it("never shows a generic table skeleton for Asset Terminal or MultiChart", () => {
    assert.notEqual(resolveRouteSkeletonKind("/markets/XAUUSD"), "fixed-table");
    assert.notEqual(resolveRouteSkeletonKind("/markets/NVDA"), "fixed-table");
    assert.notEqual(resolveRouteSkeletonKind("/multichart"), "fixed-table");
  });
});

describe("Stage 5 — Error Classification (BUG-03 / ERR-01)", () => {
  it("classifies network/API/WebSocket/Tauri errors accurately and ignores benign AbortError/ResizeObserver", () => {
    assert.equal(classifyRuntimeError("AbortError: The user aborted a request"), null);
    assert.equal(classifyRuntimeError("ResizeObserver loop completed with undelivered notifications."), null);
    assert.equal(classifyRuntimeError("WebSocket connection to wss://api/ws/market failed"), "WebSocket");
    assert.equal(classifyRuntimeError("HTTP 503 Service Unavailable — /api/v1/pro/treemap"), "API");
    assert.equal(classifyRuntimeError("TypeError: Failed to fetch"), "API");
    assert.equal(classifyRuntimeError("Tauri invoke error: command lock_window failed"), "Tauri Rust");
    assert.equal(classifyRuntimeError("TypeError: Cannot read properties of undefined (reading 'map')"), "UI Crash");
  });
});

describe("Stage 5 — Russian Pluralization & Signed-Zero Normalization (BUG-13 / FIN-08)", () => {
  it("formats Russian plurals accurately across 1, 2-4, 5-20, 21, 42, 111", () => {
    assert.equal(pluralizeRu(1, "сделка", "сделки", "сделок"), "сделка");
    assert.equal(pluralizeRu(2, "сделка", "сделки", "сделок"), "сделки");
    assert.equal(pluralizeRu(5, "сделка", "сделки", "сделок"), "сделок");
    assert.equal(pluralizeRu(11, "сделка", "сделки", "сделок"), "сделок");
    assert.equal(pluralizeRu(21, "сделка", "сделки", "сделок"), "сделка");
    assert.equal(formatTradesCountRu(1), "1 сделка");
    assert.equal(formatTradesCountRu(3), "3 сделки");
    assert.equal(formatTradesCountRu(14), "14 сделок");
    assert.equal(formatSecuritiesCountRu(42), "42 бумаги");
    assert.equal(formatSecuritiesCountRu(1), "1 бумага");
    assert.equal(formatSecuritiesCountRu(12), "12 бумаг");
    assert.equal(formatRuCount(0, "запись", "записи", "записей"), "0 записей");
  });

  it("eliminates negative zero (-0.00R / -0.00)", () => {
    assert.equal(Object.is(normalizeSignedZero(-0), 0), true);
    assert.equal(Object.is(normalizeSignedZero(-0.0001, 0.005), 0), true);
    assert.equal(Object.is(normalizeSignedZero(-0.00001, 0.0005), 0), true);
    assert.equal(normalizeSignedZero(-0.02, 0.005), -0.02);
    assert.equal(normalizeSignedZero(0.05, 0.005), 0.05);
  });
});

describe("Stage 5 — Sidebar Overlap & Smooth Motion Governance (BUG-01 / §8)", () => {
  it("does not define cyclic --sidebar-width in TerminalShellLayout", () => {
    const shell = readSrc("framework/TerminalShellLayout.tsx");
    assert.equal(shell.includes('"--sidebar-width": "var(--sidebar-width'), false);
    assert.equal(shell.includes('"--sidebar-width": "216px"'), true);
    assert.equal(shell.includes("<RouteSkeleton"), true);
  });

  it("overrides sidebar-gap and sidebar-container transitions with normative motion tokens", () => {
    const css = readSrc("styles/motion.css");
    assert.match(css, /\[data-slot="sidebar-gap"\][\s\S]*?var\(--motion-panel\)\s+var\(--ease-layout\)/);
    assert.match(css, /\[data-slot="sidebar-container"\][\s\S]*?var\(--motion-panel\)\s+var\(--ease-layout\)/);
  });

  it("uses compositor-friendly ::after opacity for LivePriceCell tick flashes", () => {
    const css = readSrc("styles/motion.css");
    assert.match(css, /\.ht-tick-up::after[\s\S]*?animation:\s*ht-tick-flash-up/);
    assert.match(css, /contain:\s*layout paint style;/);
  });
});

describe("Stage 5 — Single Global AI Summary & Loading Race Guards (AI-01 / BUG-03)", () => {
  it("disables duplicate PageHeader AI button by default and wires global Topbar context", () => {
    const pageHeader = readSrc("components/core/PageHeader.tsx");
    const pageShell = readSrc("framework/templates/TerminalPageShell.tsx");
    const shell = readSrc("framework/TerminalShellLayout.tsx");
    assert.equal(pageHeader.includes("showAiButton = false"), true);
    assert.equal(pageShell.includes("showAiButton = false"), true);
    assert.equal(shell.includes("getActiveAiPageContext"), true);
  });

  it("does not gate setLoading(false) behind && !silent in audited pages", () => {
    const files = [
      "routes/(main)/dashboard/analytics/route.tsx",
      "routes/(main)/dashboard/treasury/index.tsx",
      "routes/(main)/dashboard/treemap/route.tsx",
      "routes/(main)/dashboard/journal/index.tsx",
      "routes/(main)/dashboard/news/index.tsx",
    ];
    for (const f of files) {
      const src = readSrc(f);
      assert.equal(
        /if\s*\([^)]*&&\s*!silent\)\s*setLoading\(false\)/.test(src),
        false,
        `${f} still has && !silent guard on setLoading(false)`,
      );
    }
  });
});

describe("Stage 5 — Dashboard Default Preset & Financial Data Integrity (DASH-01 / FIN-01..07)", () => {
  it("keeps Dashboard default preset focused with no duplicate macro widgets", () => {
    const builder = readSrc("components/dashboard/DashboardWidgetBuilder.tsx");
    const defaultMatch = builder.match(/export const FALLBACK_DEFAULT_WIDGETS[\s\S]*?^\];/m);
    assert.ok(defaultMatch, "FALLBACK_DEFAULT_WIDGETS not found");
    const defaultBlock = defaultMatch[0];
    assert.equal(defaultBlock.includes('"macro_events"'), true);
    assert.equal(defaultBlock.includes('"high_impact_timer"'), false);
    assert.equal(defaultBlock.includes('"kpi_strip"'), true);
    assert.equal(defaultBlock.includes('"mt5_health"'), true);
  });

  it("forbids fake +0.00%, fake Fear & Greed 50 Neutral, fake CPU/RAM 0.0%, and fake treemap fallback", () => {
    const stream = readSrc("framework/use-market-list-stream.ts");
    assert.equal(stream.includes("changePct: number | null"), true);

    const rich = readSrc("components/dashboard/DashboardRichWidgets.tsx");
    assert.equal(rich.includes('classification: "Neutral"'), false);
    assert.equal(rich.includes("cpuPct: number | null"), true);
    assert.equal(rich.includes("ramPct: number | null"), true);

    const treemap = readSrc("routes/(main)/dashboard/treemap/route.tsx");
    assert.equal(treemap.includes("change_pct: 0, live: true"), false);
    assert.equal(treemap.includes("<ErrorState"), true);
  });

  it("preserves backend treemap config resolution and empty-portfolio TWR guard", () => {
    const configPy = fs.readFileSync(path.join(REPO_ROOT, "backend/app/core/config.py"), "utf8");
    assert.equal(configPy.includes('Path(__file__).resolve().parents[3] / "config"'), true);

    const portPy = fs.readFileSync(
      path.join(REPO_ROOT, "backend/app/modules/analytics/execution_and_portfolios.py"),
      "utf8",
    );
    assert.equal(portPy.includes("has_activity = bool(positions) or bool(cashflows)"), true);
  });
});
