import assert from "node:assert/strict";
import fs from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC_ROOT = path.resolve(__dirname, "..");

// Resolve Vite/TS `@/*` aliases and transpile `.tsx` components for Node's native test runner.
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
    if (url.startsWith("file:") && url.endsWith(".tsx")) {
      const filePath = fileURLToPath(url);
      const raw = fs.readFileSync(filePath, "utf8");
      const patched = raw.replaceAll(
        "import.meta.env",
        "({ VITE_API_BASE_URL: '/api/v1', MODE: 'test', DEV: false })",
      );
      const transpiled = ts.transpileModule(patched, {
        fileName: filePath,
        compilerOptions: {
          module: ts.ModuleKind.ESNext,
          target: ts.ScriptTarget.ES2022,
          jsx: ts.JsxEmit.ReactJSX,
          esModuleInterop: true,
        },
      });
      return {
        format: "module",
        source: transpiled.outputText,
        shortCircuit: true,
      };
    }
    const result = nextLoad(url, context);
    if (url.startsWith("file:") && url.endsWith(".ts") && result.source) {
      const text =
        typeof result.source === "string"
          ? result.source
          : new TextDecoder().decode(result.source as ArrayBuffer | ArrayBufferView);
      if (text.includes("import.meta.env")) {
        return {
          ...result,
          source: text.replaceAll(
            "import.meta.env",
            "({ VITE_API_BASE_URL: '/api/v1', MODE: 'test', DEV: false })",
          ),
        };
      }
    }
    return result;
  },
});

const { DataTable } = await import("../components/core/DataTable.tsx");

interface MockDeal {
  id: string;
  position_id: number;
  open_time_utc: string;
  close_time_utc: string;
  close_time_msc: number;
  account_display: string;
  symbol: string;
  side: "LONG" | "SHORT";
  volume_lots: number;
  entry_price: number;
  exit_price: number;
  commission_usd: number;
  swap_usd: number;
  net_pnl_usd: number;
  currency: string;
  magic_number: number;
  robot_name: string;
}

function makeDeals(count: number): MockDeal[] {
  return Array.from({ length: count }, (_, idx) => {
    const i = idx + 1;
    const isLong = i % 2 === 1;
    return {
      id: `deal-${i}`,
      position_id: 100000 + i,
      open_time_utc: "2026-12-05T10:00:00Z",
      close_time_utc: "2026-12-05T10:15:00Z",
      close_time_msc: 1764929700000 - i * 60_000,
      account_display: "Cent Main (Broker)",
      symbol: i % 2 === 0 ? "USTECc" : "XAUUSDc",
      side: isLong ? "LONG" : "SHORT",
      volume_lots: 0.1,
      entry_price: 21500.5,
      exit_price: 21520.25,
      commission_usd: -0.15,
      swap_usd: 0,
      net_pnl_usd: isLong ? 12.4 : -4.2,
      currency: "USC",
      magic_number: 77701,
      robot_name: "AlphaBot",
    };
  });
}

const DEALS_COLUMNS = [
  { id: "position_id", header: "ID", accessor: (d: MockDeal) => `#${d.position_id}` },
  { id: "time_range", header: "Вход / Выход (UTC)", accessor: (d: MockDeal) => d.close_time_utc },
  { id: "account_display", header: "Счёт", accessor: (d: MockDeal) => d.account_display },
  { id: "side", header: "Направление", accessor: (d: MockDeal) => (d.side === "LONG" ? "BUY" : "SELL") },
  { id: "volume_lots", header: "Объём", numeric: true, accessor: (d: MockDeal) => d.volume_lots.toFixed(2) },
  { id: "entry_price", header: "Цена входа", numeric: true, accessor: (d: MockDeal) => d.entry_price },
  { id: "exit_price", header: "Цена выхода", numeric: true, accessor: (d: MockDeal) => d.exit_price },
  {
    id: "commission_swap_usd",
    header: "Ком. / Своп",
    numeric: true,
    accessor: (d: MockDeal) => d.commission_usd + d.swap_usd,
  },
  { id: "net_pnl_usd", header: "Чистый PnL", numeric: true, accessor: (d: MockDeal) => d.net_pnl_usd },
  { id: "robot_name", header: "Робот / Magic", accessor: (d: MockDeal) => `${d.robot_name} (#${d.magic_number})` },
];

test("BUG-12: AssetTerminalView Deals DataTable renders <thead> headers, 25 paginated <tr> rows, and pagination for total=28", () => {
  const deals = makeDeals(28);
  const html = renderToStaticMarkup(
    React.createElement(DataTable<MockDeal>, {
      tableId: "asset-deals-v2",
      data: deals,
      columns: DEALS_COLUMNS,
      getRowId: (d: MockDeal) => d.id,
      loading: false,
      selectable: false,
      enableColumnManager: false,
      enableExport: false,
      searchable: true,
      paginate: true,
      searchPlaceholder: "Поиск по сделкам…",
    }),
  );

  // Verify <thead> and all 10 column headers are rendered
  assert.match(html, /<thead[\s>]/);
  const thCount = (html.match(/<th[\s>]/g) ?? []).length;
  assert.equal(thCount, DEALS_COLUMNS.length, `expected ${DEALS_COLUMNS.length} <th> headers, got ${thCount}`);
  assert.match(html, /Вход \/ Выход \(UTC\)/);
  assert.match(html, /Чистый PnL/);
  assert.match(html, /Робот \/ Magic/);

  // Verify <tbody> renders 25 paginated rows (page 1 of 28) with real cells
  const tbodyMatch = html.match(/<tbody[^>]*>([\s\S]*?)<\/tbody>/);
  assert.ok(tbodyMatch, "<tbody> must be present");
  const trCount = (tbodyMatch[1].match(/<tr[\s>]/g) ?? []).length;
  assert.equal(trCount, 25, `expected 25 rows on page 1 of 28 deals, got ${trCount}`);
  assert.match(tbodyMatch[1], /#100001/);
  assert.match(tbodyMatch[1], /#100025/);
  assert.match(tbodyMatch[1], /AlphaBot \(#77701\)/);

  // Verify pagination summary reflects total=28
  assert.match(html, /Показано 1–25 из 28/);
});

test("BUG-12: DataTable recovers from stale/mismatched stored column prefs and still renders <thead> and rows", () => {
  const deals = makeDeals(28);
  const prevWindow = (globalThis as Record<string, unknown>).window;
  const storage = new Map<string, string>();
  // Simulate stale prefs from asset-robots-v1 accidentally saved under asset-deals-v2
  storage.set(
    "ht_table_prefs_asset-deals-v2",
    JSON.stringify({
      visibleIds: ["name", "regime", "wait_reason"],
      orderIds: ["name", "regime", "wait_reason"],
      pinnedIds: [],
      widths: {},
      density: "standard",
    }),
  );
  (globalThis as Record<string, unknown>).window = {
    localStorage: {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => storage.set(k, v),
    },
  };

  try {
    const html = renderToStaticMarkup(
      React.createElement(DataTable<MockDeal>, {
        tableId: "asset-deals-v2",
        data: deals,
        columns: DEALS_COLUMNS,
        getRowId: (d: MockDeal) => d.id,
        loading: false,
        selectable: false,
        paginate: true,
      }),
    );
    const thCount = (html.match(/<th[\s>]/g) ?? []).length;
    assert.equal(thCount, DEALS_COLUMNS.length, "must fall back to default visible columns when stored prefs match 0 columns");
    const tbodyMatch = html.match(/<tbody[^>]*>([\s\S]*?)<\/tbody>/);
    assert.ok(tbodyMatch);
    assert.equal((tbodyMatch[1].match(/<tr[\s>]/g) ?? []).length, 25);
  } finally {
    if (prevWindow === undefined) {
      delete (globalThis as Record<string, unknown>).window;
    } else {
      (globalThis as Record<string, unknown>).window = prevWindow;
    }
  }
});

test("BUG-12: DataTable loading state renders TableSkeleton with header + row shimmer cells (same as /accounts)", () => {
  const html = renderToStaticMarkup(
    React.createElement(DataTable<MockDeal>, {
      tableId: "asset-deals-v2",
      data: [],
      columns: DEALS_COLUMNS,
      getRowId: (d: MockDeal) => d.id,
      loading: true,
      skeletonRows: 5,
      selectable: false,
      paginate: true,
    }),
  );

  // TableSkeleton uses gridTemplateColumns + ht-shimmer-bar cells for header + 5 rows
  assert.match(html, /grid-template-columns:repeat\(8, minmax\(0, 1fr\)\)/);
  const shimmerBars = (html.match(/ht-shimmer-bar/g) ?? []).length;
  // 8 header cells + (5 rows * 8 cells) = 48 shimmer cells
  assert.equal(shimmerBars, 48, `expected 48 shimmer cells (header + 5x8 rows), got ${shimmerBars}`);
});

test("BUG-12: AssetTerminalView keys every dock DataTable and uses TableSkeleton across all dock tables", () => {
  const assetViewSrc = fs.readFileSync(
    path.join(SRC_ROOT, "components/terminal/AssetTerminalView.tsx"),
    "utf8",
  );
  for (const id of [
    "asset-robots-v1",
    "asset-positions-v1",
    "asset-deals-v2",
    "asset-news-v2",
    "asset-calendar-v2",
  ]) {
    assert.ok(
      assetViewSrc.includes(`key="${id}"`),
      `AssetTerminalView must set key="${id}" on its dock DataTable to prevent React reusing column prefs across tabs`,
    );
  }

  const optionsSrc = fs.readFileSync(
    path.join(SRC_ROOT, "components/terminal/AssetOptionsPanel.tsx"),
    "utf8",
  );
  assert.ok(optionsSrc.includes("<TableSkeleton"), "AssetOptionsPanel must use unified <TableSkeleton />");
  assert.ok(!optionsSrc.includes("ht-skeleton"), "AssetOptionsPanel must not use undefined ht-skeleton class");

  const routeSkelSrc = fs.readFileSync(
    path.join(SRC_ROOT, "components/core/RouteSkeleton.tsx"),
    "utf8",
  );
  assert.ok(
    routeSkelSrc.includes("<FixedTableSkeleton") || routeSkelSrc.includes("<TableSkeleton"),
    "RouteSkeleton must use unified <FixedTableSkeleton /> / <TableSkeleton />",
  );
});
