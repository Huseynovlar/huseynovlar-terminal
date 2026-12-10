import * as React from "react";

import { cn } from "cn";
import {
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  Bell,
  Bookmark,
  Check,
  Columns3,
  Copy,
  Download,
  ExternalLink,
  LineChart,
  Pin,
  PinOff,
  RotateCcw,
  Search,
  Star,
  Trash2,
  X,
} from "lucide-react";

import { useTerminalStore } from "@/framework/terminal-store";
import { observeResizeRaf } from "@/lib/motion";

import { type ContextMenuItem, useContextMenu } from "./ContextMenu";
import { TerminalModal } from "./TerminalModal";
import { TableSkeleton } from "./TerminalSkeleton";

export type SortDirection = "asc" | "desc";
export type TableDensity = "compact" | "standard";

export interface DataTableSortState {
  field: string;
  dir: SortDirection;
}

export interface DataTableColumn<T> {
  id: string;
  header: React.ReactNode;
  /** Plain text label used in Column Manager & CSV headers */
  label?: string;
  accessor?: (row: T) => unknown;
  render?: (row: T, index: number) => React.ReactNode;
  align?: "left" | "right" | "center";
  numeric?: boolean;
  sortable?: boolean;
  sortField?: string;
  sortValue?: (row: T) => unknown;
  defaultVisible?: boolean;
  defaultPinned?: boolean;
  defaultWidth?: number;
  minWidth?: number;
  exportValue?: (row: T) => string | number | boolean | null | undefined;
  headerClassName?: string;
  cellClassName?: string;
}

export interface BulkAction<T> {
  id: string;
  label: string;
  icon?: React.ReactNode;
  danger?: boolean;
  disabled?: boolean;
  onAction: (selectedRows: T[], selectedIds: string[]) => void | Promise<void>;
}

export interface DataTablePreferences {
  visibleIds: string[];
  orderIds: string[];
  pinnedIds: string[];
  widths: Record<string, number>;
  density: TableDensity;
}

export interface SavedTableView {
  id: string;
  name: string;
  sort: DataTableSortState | null;
  preferences: DataTablePreferences;
  filters?: Record<string, string>;
}

export interface DataTableProps<T> {
  /** Unique table identifier used to persist column layout, density, and saved views */
  tableId: string;
  data: T[];
  columns: DataTableColumn<T>[];
  getRowId: (row: T, index: number) => string;
  loading?: boolean;
  skeletonRows?: number;
  emptyText?: string;
  /** Sorting: controlled (server-side / URL-synced) or uncontrolled (client-side) */
  sort?: DataTableSortState | null;
  onSortChange?: (next: DataTableSortState) => void;
  serverSort?: boolean;
  /** Built-in search/filter bar across all visible columns */
  searchable?: boolean;
  /** Explicit alias for searchable (takes precedence over searchable) */
  enableSearch?: boolean;
  searchPlaceholder?: string;
  /** Selection & Bulk Action Bar */
  selectable?: boolean;
  /** Explicit alias for selectable (takes precedence over selectable) */
  enableRowSelection?: boolean;
  selectedIds?: string[];
  onSelectionChange?: (ids: string[], rows: T[]) => void;
  bulkActions?: BulkAction<T>[];
  enableExport?: boolean;
  exportFilename?: string;
  /** Column Manager & Saved Views */
  enableColumnManager?: boolean;
  /** Explicit alias for enableColumnManager (takes precedence over enableColumnManager) */
  enableColumnToggle?: boolean;
  enableSavedViews?: boolean;
  currentFilters?: Record<string, string>;
  onApplySavedViewFilters?: (filters: Record<string, string>) => void;
  onPreferencesChange?: (prefs: DataTablePreferences) => void;
  /** Row interaction */
  onRowClick?: (row: T, index: number) => void;
  getRowContextMenu?: (row: T, index: number) => ContextMenuItem[];
  rowClassName?: (row: T, index: number) => string | undefined;
  toolbarLeft?: React.ReactNode;
  toolbarRight?: React.ReactNode;
  maxHeight?: number | string;
  /** Compact client-side pagination (25 / 50 / 100 rows per page) */
  paginate?: boolean;
  defaultPageSize?: 25 | 50 | 100;
  className?: string;
}

function buildDefaultPrefs<T>(columns: DataTableColumn<T>[]): DataTablePreferences {
  const safeCols = Array.isArray(columns) ? columns : [];
  const widths: Record<string, number> = {};
  for (const col of safeCols) {
    if (col.defaultWidth) widths[col.id] = col.defaultWidth;
  }
  return {
    visibleIds: safeCols.filter((c) => c.defaultVisible !== false).map((c) => c.id),
    orderIds: safeCols.map((c) => c.id),
    pinnedIds: safeCols.filter((c) => c.defaultPinned).map((c) => c.id),
    widths,
    density: "standard",
  };
}

function readStoredPrefs<T>(tableId: string, columns: DataTableColumn<T>[]): DataTablePreferences {
  const safeCols = Array.isArray(columns) ? columns : [];
  const defaults = buildDefaultPrefs(safeCols);
  if (typeof window === "undefined") return defaults;
  try {
    const raw = window.localStorage.getItem(`ht_table_prefs_${tableId}`);
    if (!raw) return defaults;
    const parsed = JSON.parse(raw) as Partial<DataTablePreferences>;
    const validIds = new Set(safeCols.map((c) => c.id));
    const parsedOrder = Array.isArray(parsed.orderIds) ? parsed.orderIds : [];
    const orderIds = [
      ...parsedOrder.filter((id) => validIds.has(id)),
      ...safeCols.map((c) => c.id).filter((id) => !parsedOrder.includes(id)),
    ];
    const parsedVisible = Array.isArray(parsed.visibleIds) ? parsed.visibleIds : defaults.visibleIds;
    const visible = new Set(parsedVisible.filter((id) => validIds.has(id)));
    for (const id of defaults.visibleIds) {
      if (!parsedOrder.includes(id)) visible.add(id);
    }
    const visibleIds = [...visible];
    const parsedPinned = Array.isArray(parsed.pinnedIds) ? parsed.pinnedIds : defaults.pinnedIds;
    const pinnedIds = parsedPinned.filter((id) => validIds.has(id));
    return {
      visibleIds: visibleIds.length > 0 ? visibleIds : defaults.visibleIds,
      orderIds,
      pinnedIds,
      widths: { ...defaults.widths, ...(parsed.widths ?? {}) },
      density: parsed.density === "compact" ? "compact" : "standard",
    };
  } catch {
    return defaults;
  }
}

function readSavedViews(tableId: string): SavedTableView[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem(`ht_table_views_${tableId}`);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as SavedTableView[]) : [];
  } catch {
    return [];
  }
}

function triggerDownload(content: string, filename: string, mime: string) {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

function escapeCsvCell(value: unknown): string {
  const str = value == null ? "" : String(value);
  if (/[",\n\r]/.test(str)) {
    return `"${str.replaceAll('"', '""')}"`;
  }
  return str;
}

interface DataTableRowProps<T> {
  row: T;
  rowIdx: number;
  isSelected: boolean;
  isFocused: boolean;
  selectable: boolean;
  rowHeightClass: string;
  extraClassName?: string;
  clickable: boolean;
  orderedVisibleColumns: DataTableColumn<T>[];
  pinnedOffsets: Map<string, number>;
  onRowActivate: (row: T, rowIdx: number, e: React.MouseEvent) => void;
  onRowContext: (row: T, rowIdx: number, e: React.MouseEvent) => void;
  onRowSelect: (rowIdx: number, e: React.MouseEvent) => void;
}

const DataTableRow = React.memo(function DataTableRowInner<T>({
  row,
  rowIdx,
  isSelected,
  isFocused,
  selectable,
  rowHeightClass,
  extraClassName,
  clickable,
  orderedVisibleColumns,
  pinnedOffsets,
  onRowActivate,
  onRowContext,
  onRowSelect,
}: DataTableRowProps<T>) {
  return (
    <tr
      onClick={(e) => onRowActivate(row, rowIdx, e)}
      onContextMenu={(e) => onRowContext(row, rowIdx, e)}
      className={cn(
        rowHeightClass,
        "transition-colors duration-[var(--motion-micro)] ease-[var(--ease-standard)] hover:bg-[var(--bg-toolbar)]",
        isSelected && "bg-[var(--bg-toolbar)]",
        isFocused && "ring-1 ring-inset ring-[var(--color-primary)]",
        clickable && "cursor-pointer",
        extraClassName,
      )}
    >
      {selectable ? (
        <td
          style={{ left: 0 }}
          onClick={(e) => onRowSelect(rowIdx, e)}
          className="sticky z-10 border-r border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 text-center"
        >
          <input
            type="checkbox"
            aria-label={`Выбрать строку ${rowIdx + 1}`}
            checked={isSelected}
            onChange={() => undefined}
            className="size-3.5 cursor-pointer accent-[var(--color-primary)]"
          />
        </td>
      ) : null}

      {orderedVisibleColumns.map((col) => {
        const align = col.align ?? (col.numeric ? "right" : "left");
        const isPinned = pinnedOffsets.has(col.id);
        const pinnedLeft = pinnedOffsets.get(col.id);
        const content = col.render
          ? col.render(row, rowIdx)
          : String((col.accessor ? col.accessor(row) : (row as Record<string, unknown>)[col.id]) ?? "—");

        return (
          <td
            key={col.id}
            style={{ left: isPinned ? pinnedLeft : undefined }}
            className={cn(
              "whitespace-nowrap px-2.5",
              align === "right" && "text-right",
              align === "center" && "text-center",
              align === "left" && "text-left",
              col.numeric && "font-mono tabular-nums",
              isPinned && "sticky z-10 border-r border-[var(--border-subtle)] bg-[var(--bg-surface)]",
              col.cellClassName,
            )}
          >
            {content}
          </td>
        );
      })}
    </tr>
  );
}) as <T>(props: DataTableRowProps<T>) => React.ReactElement;

/**
 * Unified institutional DataTable for Huseynovlar Terminal (`src/components/core/DataTable.tsx`).
 * Includes Bulk Operations + Bulk Action Bar (`Cmd+A`, `Shift+Click`, `Esc`), Column Manager (`⚙ Столбцы`),
 * Pin Left, mouse column resize, Density (`28px` / `36px`), Saved Table Views, CSV/JSON export,
 * server/client sorting, `<TableSkeleton />`, and right-click `<ContextMenu />`.
 */
function DataTableInner<T>({
  tableId,
  data,
  columns,
  getRowId,
  loading = false,
  skeletonRows = 8,
  emptyText = "Нет данных",
  sort: controlledSort,
  onSortChange,
  serverSort = false,
  searchable,
  enableSearch,
  searchPlaceholder = "Фильтр по таблице…",
  selectable,
  enableRowSelection,
  selectedIds: controlledSelectedIds,
  onSelectionChange,
  bulkActions = [],
  enableExport = true,
  exportFilename,
  enableColumnManager,
  enableColumnToggle,
  enableSavedViews = false,
  currentFilters,
  onApplySavedViewFilters,
  onPreferencesChange,
  onRowClick,
  getRowContextMenu,
  rowClassName,
  toolbarLeft,
  toolbarRight,
  maxHeight,
  paginate = false,
  defaultPageSize = 25,
  className,
}: DataTableProps<T>) {
  const safeData = React.useMemo(() => (Array.isArray(data) ? data : []), [data]);
  const safeColumns = React.useMemo(() => (Array.isArray(columns) ? columns : []), [columns]);

  const hasBulkFeatures =
    bulkActions.length > 0 || onSelectionChange !== undefined || controlledSelectedIds !== undefined;
  const isEmpty = safeData.length === 0;
  const isShortReference =
    safeData.length > 0 && safeData.length < 10 && !hasBulkFeatures && !paginate && !serverSort;

  const effectiveSearchable =
    enableSearch !== undefined ? enableSearch : searchable !== undefined ? searchable : false;
  const effectiveSelectable = isEmpty
    ? false
    : enableRowSelection !== undefined
      ? enableRowSelection
      : selectable !== undefined
        ? selectable
        : !isShortReference;
  const effectiveColumnManager =
    isEmpty && enableColumnToggle !== true
      ? false
      : enableColumnToggle !== undefined
        ? enableColumnToggle
        : enableColumnManager !== undefined
          ? enableColumnManager
          : !isShortReference;

  const scrollContainerRef = React.useRef<HTMLDivElement | null>(null);
  const scrollRafRef = React.useRef<number | null>(null);
  const pendingScrollTopRef = React.useRef<number>(0);
  const [virtualScrollTop, setVirtualScrollTop] = React.useState(0);
  const [virtualViewportH, setVirtualViewportH] = React.useState(640);

  React.useEffect(() => {
    const el = scrollContainerRef.current;
    if (!el) return;
    const syncHeight = () => {
      const h = el.clientHeight;
      if (h > 0) setVirtualViewportH((prev) => (prev === h ? prev : h));
    };
    syncHeight();
    const stopObserve = observeResizeRaf(el, syncHeight);
    return () => {
      stopObserve();
      if (scrollRafRef.current !== null && typeof window !== "undefined") {
        window.cancelAnimationFrame(scrollRafRef.current);
        scrollRafRef.current = null;
      }
    };
  }, []);

  const [internalSort, setInternalSort] = React.useState<DataTableSortState | null>(null);
  const [searchQuery, setSearchQuery] = React.useState("");
  const activeSort = controlledSort !== undefined ? controlledSort : internalSort;

  const [internalSelected, setInternalSelected] = React.useState<string[]>([]);
  const activeSelectedIds = controlledSelectedIds ?? internalSelected;
  const selectedSet = React.useMemo(() => new Set(activeSelectedIds), [activeSelectedIds]);
  const lastClickedIndexRef = React.useRef<number | null>(null);

  const [prefs, setPrefs] = React.useState<DataTablePreferences>(() => readStoredPrefs(tableId, safeColumns));
  const [columnModalOpen, setColumnModalOpen] = React.useState(false);

  const [savedViews, setSavedViews] = React.useState<SavedTableView[]>(() => readSavedViews(tableId));
  const [viewModalOpen, setViewModalOpen] = React.useState(false);
  const [newViewName, setNewViewName] = React.useState("");
  const [focusedRowIdx, setFocusedRowIdx] = React.useState<number>(-1);
  const [quickLookRow, setQuickLookRow] = React.useState<T | null>(null);

  const containerRef = React.useRef<HTMLDivElement>(null);
  const { openMenu, contextMenuNode } = useContextMenu();

  const updatePrefs = React.useCallback(
    (updater: (prev: DataTablePreferences) => DataTablePreferences) => {
      setPrefs((prev) => {
        const next = updater(prev);
        try {
          window.localStorage.setItem(`ht_table_prefs_${tableId}`, JSON.stringify(next));
        } catch {
          // ignore storage quota
        }
        onPreferencesChange?.(next);
        return next;
      });
    },
    [tableId, onPreferencesChange],
  );

  const prevTableIdRef = React.useRef(tableId);
  React.useEffect(() => {
    if (prevTableIdRef.current !== tableId) {
      prevTableIdRef.current = tableId;
      setPrefs(readStoredPrefs(tableId, safeColumns));
      setSavedViews(readSavedViews(tableId));
      setSearchQuery("");
      setPageIdx(0);
      setInternalSort(null);
      setInternalSelected([]);
      setFocusedRowIdx(-1);
      setVirtualScrollTop(0);
    }
  }, [tableId, safeColumns]);

  const colMap = React.useMemo(() => new Map(safeColumns.map((c) => [c.id, c])), [safeColumns]);

  const orderedVisibleColumns = React.useMemo(() => {
    const visibleSet = new Set(Array.isArray(prefs.visibleIds) ? prefs.visibleIds : []);
    const pinnedSet = new Set(Array.isArray(prefs.pinnedIds) ? prefs.pinnedIds : []);
    const orderIds = Array.isArray(prefs.orderIds) ? prefs.orderIds : [];
    const ordered = orderIds
      .filter((id) => visibleSet.has(id))
      .map((id) => colMap.get(id))
      .filter((c): c is DataTableColumn<T> => Boolean(c));
    if (ordered.length === 0 && safeColumns.length > 0) {
      const defaults = safeColumns.filter((c) => c.defaultVisible !== false);
      return defaults.length > 0 ? defaults : safeColumns;
    }
    const pinned = ordered.filter((c) => pinnedSet.has(c.id));
    const unpinned = ordered.filter((c) => !pinnedSet.has(c.id));
    return [...pinned, ...unpinned];
  }, [prefs.orderIds, prefs.visibleIds, prefs.pinnedIds, colMap, safeColumns]);

  const filteredData = React.useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!effectiveSearchable || !q) return safeData;
    return safeData.filter((row) => {
      for (const col of safeColumns) {
        const val = col.exportValue
          ? col.exportValue(row)
          : col.accessor
            ? col.accessor(row)
            : (row as Record<string, unknown>)[col.id];
        if (val != null && String(val).toLowerCase().includes(q)) return true;
      }
      return false;
    });
  }, [safeData, safeColumns, effectiveSearchable, searchQuery]);

  const sortedRows = React.useMemo(() => {
    const rows = Array.isArray(filteredData) ? filteredData : [];
    if (serverSort || !activeSort) return rows;
    const col = safeColumns.find((c) => (c.sortField ?? c.id) === activeSort.field);
    if (!col) return rows;
    const mult = activeSort.dir === "asc" ? 1 : -1;
    return [...rows].sort((a, b) => {
      const av = col.sortValue ? col.sortValue(a) : col.accessor ? col.accessor(a) : (a as Record<string, unknown>)[col.id];
      const bv = col.sortValue ? col.sortValue(b) : col.accessor ? col.accessor(b) : (b as Record<string, unknown>)[col.id];
      if (av == null && bv == null) return 0;
      if (av == null) return 1;
      if (bv == null) return -1;
      if (typeof av === "number" && typeof bv === "number") return (av - bv) * mult;
      return String(av).localeCompare(String(bv), "ru", { numeric: true }) * mult;
    });
  }, [filteredData, safeColumns, activeSort, serverSort]);

  const [pageSize, setPageSize] = React.useState<25 | 50 | 100>(defaultPageSize);
  const [pageIdx, setPageIdx] = React.useState(0);
  const totalCount = sortedRows.length;
  const totalPages = Math.max(1, Math.ceil(totalCount / pageSize));
  const safePageIdx = Math.min(pageIdx, totalPages - 1);
  React.useEffect(() => {
    if (pageIdx !== safePageIdx) setPageIdx(safePageIdx);
  }, [pageIdx, safePageIdx]);

  const displayedRows = React.useMemo(() => {
    if (!paginate) return sortedRows;
    const start = safePageIdx * pageSize;
    return sortedRows.slice(start, start + pageSize);
  }, [paginate, sortedRows, safePageIdx, pageSize]);

  const rowIds = React.useMemo(
    () => (Array.isArray(displayedRows) ? displayedRows : []).map((row, idx) => getRowId(row, idx)),
    [displayedRows, getRowId],
  );

  const commitSelection = React.useCallback(
    (nextIds: string[]) => {
      const unique = Array.from(new Set(nextIds));
      if (controlledSelectedIds === undefined) {
        setInternalSelected(unique);
      }
      if (onSelectionChange) {
        const idSet = new Set(unique);
        const rows = sortedRows.filter((row, idx) => idSet.has(getRowId(row, idx)));
        onSelectionChange(unique, rows);
      }
    },
    [controlledSelectedIds, onSelectionChange, sortedRows, getRowId],
  );

  // Keyboard shortcuts scoped to focused table: Cmd/Ctrl+A, ↑/↓, Enter, Space (Quick Look), Cmd/Ctrl+C, Esc
  const handleContainerKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const targetEl = e.target as HTMLElement | null;
    const tag = targetEl?.tagName;
    if (
      tag === "INPUT" ||
      tag === "TEXTAREA" ||
      targetEl?.isContentEditable ||
      Boolean(targetEl?.closest?.('[contenteditable="true"]'))
    ) {
      return;
    }

    if (effectiveSelectable && (e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "a") {
      e.preventDefault();
      commitSelection(rowIds);
      return;
    }
    if (e.key === "Escape") {
      if (quickLookRow) {
        e.preventDefault();
        setQuickLookRow(null);
        return;
      }
      if (effectiveSelectable && activeSelectedIds.length > 0) {
        e.preventDefault();
        commitSelection([]);
      }
      return;
    }
    if (e.key === "ArrowDown" && sortedRows.length > 0) {
      e.preventDefault();
      setFocusedRowIdx((prev) => (prev < sortedRows.length - 1 ? prev + 1 : 0));
      return;
    }
    if (e.key === "ArrowUp" && sortedRows.length > 0) {
      e.preventDefault();
      setFocusedRowIdx((prev) => (prev > 0 ? prev - 1 : sortedRows.length - 1));
      return;
    }
    if (e.key === "Enter" && focusedRowIdx >= 0 && sortedRows[focusedRowIdx]) {
      e.preventDefault();
      onRowClick?.(sortedRows[focusedRowIdx], focusedRowIdx);
      return;
    }
    if (e.key === " " && focusedRowIdx >= 0 && sortedRows[focusedRowIdx]) {
      e.preventDefault();
      setQuickLookRow((cur) => (cur ? null : sortedRows[focusedRowIdx]));
      return;
    }
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "c" && focusedRowIdx >= 0 && sortedRows[focusedRowIdx]) {
      const selText = window.getSelection?.()?.toString();
      if (selText) return;
      e.preventDefault();
      const row = sortedRows[focusedRowIdx];
      const line = orderedVisibleColumns
        .map((col) => {
          const val = col.exportValue
            ? col.exportValue(row)
            : col.accessor
              ? col.accessor(row)
              : (row as Record<string, unknown>)[col.id];
          return `${col.label ?? col.id}: ${val ?? "—"}`;
        })
        .join(" | ");
      void navigator.clipboard?.writeText(line);
      return;
    }
  };

  const handleSortClick = (col: DataTableColumn<T>) => {
    if (col.sortable === false) return;
    const field = col.sortField ?? col.id;
    const nextDir: SortDirection = activeSort?.field === field && activeSort.dir === "desc" ? "asc" : "desc";
    const next = { field, dir: nextDir };
    if (controlledSort === undefined) {
      setInternalSort(next);
    }
    onSortChange?.(next);
  };

  const handleRowSelectToggle = (index: number, event: React.MouseEvent) => {
    event.stopPropagation();
    const id = rowIds[index];
    if (!id) return;

    if (event.shiftKey && lastClickedIndexRef.current !== null) {
      const start = Math.min(lastClickedIndexRef.current, index);
      const end = Math.max(lastClickedIndexRef.current, index);
      const rangeIds = rowIds.slice(start, end + 1);
      commitSelection([...activeSelectedIds, ...rangeIds]);
      return;
    }

    lastClickedIndexRef.current = index;
    if (selectedSet.has(id)) {
      commitSelection(activeSelectedIds.filter((item) => item !== id));
    } else {
      commitSelection([...activeSelectedIds, id]);
    }
  };

  const allSelected = rowIds.length > 0 && rowIds.every((id) => selectedSet.has(id));
  const someSelected = rowIds.some((id) => selectedSet.has(id)) && !allSelected;

  const selectedRows = React.useMemo(
    () => sortedRows.filter((row, idx) => selectedSet.has(getRowId(row, idx))),
    [sortedRows, selectedSet, getRowId],
  );

  const exportSelected = (format: "csv" | "json") => {
    const targetRows = selectedRows.length > 0 ? selectedRows : sortedRows;
    const baseName = exportFilename ?? `${tableId}-${new Date().toISOString().slice(0, 10)}`;

    if (format === "json") {
      const payload = targetRows.map((row) => {
        const obj: Record<string, unknown> = {};
        for (const col of orderedVisibleColumns) {
          const val = col.exportValue
            ? col.exportValue(row)
            : col.accessor
              ? col.accessor(row)
              : (row as Record<string, unknown>)[col.id];
          obj[col.id] = val ?? null;
        }
        return obj;
      });
      triggerDownload(JSON.stringify(payload, null, 2), `${baseName}.json`, "application/json;charset=utf-8");
      return;
    }

    const headers = orderedVisibleColumns.map((col) => escapeCsvCell(col.label ?? (typeof col.header === "string" ? col.header : col.id)));
    const lines = targetRows.map((row) =>
      orderedVisibleColumns
        .map((col) => {
          const val = col.exportValue
            ? col.exportValue(row)
            : col.accessor
              ? col.accessor(row)
              : (row as Record<string, unknown>)[col.id];
          return escapeCsvCell(val);
        })
        .join(","),
    );
    triggerDownload(`\uFEFF${[headers.join(","), ...lines].join("\n")}`, `${baseName}.csv`, "text/csv;charset=utf-8");
  };

  const resizeCleanupRef = React.useRef<(() => void) | null>(null);
  React.useEffect(() => {
    return () => {
      resizeCleanupRef.current?.();
      resizeCleanupRef.current = null;
    };
  }, []);

  // Column drag-resize handler (rAF-coalesced, defers localStorage write to mouseup)
  const startResize = (colId: string, minWidth: number, e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    resizeCleanupRef.current?.();
    const th = (e.currentTarget as HTMLElement).parentElement;
    const startX = e.clientX;
    const startWidth = th?.getBoundingClientRect().width ?? prefs.widths[colId] ?? 120;
    let latestWidth = startWidth;
    let rafId: number | null = null;

    const flushWidth = () => {
      rafId = null;
      const w = latestWidth;
      setPrefs((prev) => (prev.widths[colId] === w ? prev : { ...prev, widths: { ...prev.widths, [colId]: w } }));
    };

    const onMove = (moveEvent: MouseEvent) => {
      const nextWidth = Math.max(minWidth, Math.round(startWidth + (moveEvent.clientX - startX)));
      if (nextWidth === latestWidth) return;
      latestWidth = nextWidth;
      if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
        if (rafId === null) {
          rafId = window.requestAnimationFrame(flushWidth);
        }
      } else {
        flushWidth();
      }
    };

    const finish = (commit: boolean) => {
      if (rafId !== null && typeof window !== "undefined" && typeof window.cancelAnimationFrame === "function") {
        window.cancelAnimationFrame(rafId);
        rafId = null;
      }
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      if (resizeCleanupRef.current === unmountCleanup) {
        resizeCleanupRef.current = null;
      }
      if (commit) {
        const finalWidth = latestWidth;
        updatePrefs((prev) => ({
          ...prev,
          widths: { ...prev.widths, [colId]: finalWidth },
        }));
      }
    };

    const onUp = () => finish(true);
    const unmountCleanup = () => finish(false);

    resizeCleanupRef.current = unmountCleanup;
    window.addEventListener("mousemove", onMove, { passive: true });
    window.addEventListener("mouseup", onUp);
  };

  const resetColumnWidth = (colId: string) => {
    updatePrefs((prev) => {
      const nextWidths = { ...prev.widths };
      delete nextWidths[colId];
      return { ...prev, widths: nextWidths };
    });
  };

  const saveCurrentView = () => {
    const trimmed = newViewName.trim();
    if (!trimmed) return;
    const view: SavedTableView = {
      id: `view_${Date.now()}`,
      name: trimmed,
      sort: activeSort,
      preferences: prefs,
      filters: currentFilters,
    };
    const next = [...savedViews, view];
    setSavedViews(next);
    try {
      window.localStorage.setItem(`ht_table_views_${tableId}`, JSON.stringify(next));
    } catch {
      // ignore
    }
    setNewViewName("");
    setViewModalOpen(false);
  };

  const applySavedView = (view: SavedTableView) => {
    updatePrefs(() => view.preferences);
    if (view.sort) {
      if (controlledSort === undefined) setInternalSort(view.sort);
      onSortChange?.(view.sort);
    }
    if (view.filters && onApplySavedViewFilters) {
      onApplySavedViewFilters(view.filters);
    }
  };

  const deleteSavedView = (viewId: string) => {
    const next = savedViews.filter((v) => v.id !== viewId);
    setSavedViews(next);
    try {
      window.localStorage.setItem(`ht_table_views_${tableId}`, JSON.stringify(next));
    } catch {
      // ignore
    }
  };

  const rowHeightClass = prefs.density === "compact" ? "h-[var(--table-row-compact)]" : "h-[var(--active-table-row-height)]";

  const rowHandlersRef = React.useRef({
    selectable: effectiveSelectable,
    handleRowSelectToggle,
    onRowClick,
    getRowContextMenu,
    orderedVisibleColumns,
    openMenu,
  });
  rowHandlersRef.current = {
    selectable: effectiveSelectable,
    handleRowSelectToggle,
    onRowClick,
    getRowContextMenu,
    orderedVisibleColumns,
    openMenu,
  };

  const handleRowActivateStable = React.useCallback((row: T, rowIdx: number, e: React.MouseEvent) => {
    setFocusedRowIdx(rowIdx);
    const cur = rowHandlersRef.current;
    if ((e.metaKey || e.ctrlKey) && cur.selectable) {
      cur.handleRowSelectToggle(rowIdx, e);
      return;
    }
    cur.onRowClick?.(row, rowIdx);
  }, []);

  const handleRowSelectStable = React.useCallback((rowIdx: number, e: React.MouseEvent) => {
    rowHandlersRef.current.handleRowSelectToggle(rowIdx, e);
  }, []);

  const handleRowContextStable = React.useCallback((row: T, rowIdx: number, e: React.MouseEvent) => {
    setFocusedRowIdx(rowIdx);
    const cur = rowHandlersRef.current;
    if (cur.getRowContextMenu) {
      const items = cur.getRowContextMenu(row, rowIdx);
      if (items.length > 0) {
        cur.openMenu(e, items);
        return;
      }
    }
    const rec = row as unknown as Record<string, unknown>;
    const rawSym =
      rec?.symbol ??
      rec?.ticker ??
      rec?.code ??
      rec?.asset_code ??
      rec?.canonical_symbol ??
      rec?.asset;
    const sym =
      typeof rawSym === "string" && /^[A-Za-z0-9._/-]{2,16}$/.test(rawSym.trim())
        ? rawSym.trim().toUpperCase()
        : "";
    const tsvLine = cur.orderedVisibleColumns
      .map((col) => {
        if (col.exportValue) return String(col.exportValue(row) ?? "");
        const v = rec?.[col.id];
        return v == null ? "" : String(v);
      })
      .join("\t");
    const items: ContextMenuItem[] = [];
    if (sym) {
      items.push(
        {
          id: "dt-open-chart",
          label: `Открыть график ${sym}`,
          icon: <LineChart className="size-3.5" />,
          onSelect: () => {
            window.location.assign(`/portfolio/${encodeURIComponent(sym)}`);
          },
        },
        {
          id: "dt-open-new-window",
          label: "Открыть в новом окне",
          icon: <ExternalLink className="size-3.5" />,
          onSelect: () => {
            const targetUrl = `/portfolio/${encodeURIComponent(sym)}`;
            const invoke = (
              window as unknown as {
                __TAURI_INTERNALS__?: {
                  invoke?: <R>(c: string, a?: Record<string, unknown>) => Promise<R>;
                };
              }
            ).__TAURI_INTERNALS__?.invoke;
            if (invoke) {
              void invoke("open_detached_window", {
                route: targetUrl,
                title: `${sym} — Huseynovlar Terminal`,
              }).catch(() => window.open(targetUrl, "_blank", "noopener"));
            } else {
              window.open(targetUrl, "_blank", "noopener");
            }
          },
        },
        {
          id: "dt-bookmark",
          label: "В избранное / закладки",
          icon: <Star className="size-3.5" />,
          shortcut: "⌥B",
          onSelect: () => {
            useTerminalStore.getState().togglePinnedAsset(sym);
          },
        },
        {
          id: "dt-alert",
          label: `Создать алерт по ${sym}`,
          icon: <Bell className="size-3.5" />,
          shortcut: "⌥A",
          onSelect: () => {
            window.dispatchEvent(new CustomEvent("ht:open-alert", { detail: { symbol: sym } }));
          },
        },
        {
          id: "dt-copy-sym",
          label: `Копировать тикер ${sym}`,
          icon: <Copy className="size-3.5" />,
          separatorBefore: true,
          onSelect: () => {
            void navigator.clipboard?.writeText(sym);
          },
        },
      );
    }
    items.push({
      id: "dt-copy-row",
      label: "Копировать строку",
      icon: <Copy className="size-3.5" />,
      onSelect: () => {
        void navigator.clipboard?.writeText(tsvLine);
      },
    });
    cur.openMenu(e, items);
  }, []);
  const pinnedOffsets = React.useMemo(() => {
    const map = new Map<string, number>();
    let runningLeft = effectiveSelectable ? 34 : 0;
    for (const col of orderedVisibleColumns) {
      if (prefs.pinnedIds.includes(col.id)) {
        map.set(col.id, runningLeft);
        runningLeft += prefs.widths[col.id] ?? col.defaultWidth ?? 140;
      }
    }
    return map;
  }, [effectiveSelectable, orderedVisibleColumns, prefs.pinnedIds, prefs.widths]);

  if (loading) {
    return (
      <TableSkeleton
        rows={Math.max(5, skeletonRows)}
        columns={Math.max(4, Math.min(orderedVisibleColumns.length, 8))}
        showFilterBar={false}
        showAvatar={false}
        borderless
        className={className}
      />
    );
  }

  return (
    <div
      ref={containerRef}
      tabIndex={-1}
      onKeyDown={handleContainerKeyDown}
      className={cn(
        "ht-table-reveal flex max-h-full min-h-0 w-full flex-initial flex-col overflow-hidden rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] outline-none",
        className,
      )}
    >
      {/* Top Toolbar */}
      {(effectiveSearchable || toolbarLeft || toolbarRight || effectiveColumnManager || enableSavedViews) && (
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2.5 py-1.5">
          <div className="flex flex-wrap items-center gap-1.5">
            {effectiveSearchable ? (
              <div className="relative">
                <Search className="pointer-events-none absolute top-1/2 left-2 size-3 -translate-y-1/2 text-[var(--text-secondary)]" />
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder={searchPlaceholder}
                  className="h-[var(--control-sm)] w-48 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] pr-6 pl-6.5 text-[11px] text-[var(--text-primary)] outline-none focus:border-[var(--color-primary)] sm:w-56"
                />
                {searchQuery ? (
                  <button
                    type="button"
                    onClick={() => setSearchQuery("")}
                    aria-label="Очистить поиск"
                    className="ht-copy-morph absolute top-1/2 right-1.5 -translate-y-1/2 text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                  >
                    <X className="size-3" />
                  </button>
                ) : null}
              </div>
            ) : null}
            {toolbarLeft}
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            {toolbarRight}

            {enableSavedViews ? (
              <div className="flex items-center gap-1">
                {savedViews.map((v) => (
                  <span
                    key={v.id}
                    className="inline-flex h-[var(--control-sm)] items-center rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[11px]"
                  >
                    <button
                      type="button"
                      onClick={() => applySavedView(v)}
                      className="px-2 text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                    >
                      {v.name}
                    </button>
                    <button
                      type="button"
                      onClick={() => deleteSavedView(v.id)}
                      aria-label={`Удалить вид ${v.name}`}
                      className="border-l border-[var(--border-subtle)] px-1 text-[var(--text-secondary)] hover:text-[var(--color-loss)]"
                    >
                      <X className="size-3" />
                    </button>
                  </span>
                ))}
                <button
                  type="button"
                  onClick={() => setViewModalOpen(true)}
                  className="ht-pressable inline-flex h-[var(--control-sm)] items-center gap-1 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 text-[11px] font-medium text-[var(--text-secondary)] hover:border-[var(--border-active)] hover:text-[var(--text-primary)]"
                >
                  <Bookmark className="size-3" />
                  <span>Сохранить вид</span>
                </button>
              </div>
            ) : null}

            {effectiveColumnManager ? (
              <button
                type="button"
                onClick={() => setColumnModalOpen(true)}
                className="ht-pressable inline-flex h-[var(--control-sm)] items-center gap-1 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 text-[11px] font-medium text-[var(--text-secondary)] hover:border-[var(--border-active)] hover:text-[var(--text-primary)]"
              >
                <Columns3 className="size-3.5" />
                <span>Столбцы</span>
              </button>
            ) : null}
          </div>
        </div>
      )}

      {/* Bulk Action Bar (100% opaque, 4px radius, 1px border, zero backdrop-blur) */}
      {effectiveSelectable && activeSelectedIds.length > 0 ? (
        <div className="ht-feed-enter flex flex-wrap items-center justify-between gap-2 border-b border-[var(--color-primary)] bg-[var(--bg-toolbar)] px-3 py-1.5">
          <div className="flex items-center gap-2">
            <span className="rounded-[2px] bg-[var(--color-primary)] px-1.5 py-0.5 font-mono text-[11px] font-semibold text-white tabular-nums">
              Выбрано: {activeSelectedIds.length}
            </span>
            <button
              type="button"
              onClick={() => commitSelection([])}
              className="text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
            >
              Снять выделение (Esc)
            </button>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            {bulkActions.map((action) => (
              <button
                key={action.id}
                type="button"
                disabled={action.disabled}
                onClick={() => void action.onAction(selectedRows, activeSelectedIds)}
                className={cn(
                  "ht-pressable inline-flex h-[var(--control-sm)] items-center gap-1.5 rounded-[4px] border px-2.5 text-[11px] font-medium disabled:opacity-45",
                  action.danger
                    ? "border-[var(--color-loss)] bg-[var(--bg-flash-down)] text-[var(--color-loss)] hover:bg-[var(--color-loss)] hover:text-white"
                    : "border-[var(--border-active)] bg-[var(--bg-surface)] text-[var(--text-primary)] hover:border-[var(--color-primary)]",
                )}
              >
                {action.icon}
                <span>{action.label}</span>
              </button>
            ))}

            {enableExport ? (
              <>
                <button
                  type="button"
                  onClick={() => exportSelected("csv")}
                  className="ht-pressable inline-flex h-[var(--control-sm)] items-center gap-1 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 text-[11px] text-[var(--text-secondary)] hover:border-[var(--border-active)] hover:text-[var(--text-primary)]"
                >
                  <Download className="size-3" />
                  <span>CSV</span>
                </button>
                <button
                  type="button"
                  onClick={() => exportSelected("json")}
                  className="ht-pressable inline-flex h-[var(--control-sm)] items-center gap-1 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 text-[11px] text-[var(--text-secondary)] hover:border-[var(--border-active)] hover:text-[var(--text-primary)]"
                >
                  <Download className="size-3" />
                  <span>JSON</span>
                </button>
              </>
            ) : null}
          </div>
        </div>
      ) : null}

      {/* Scrollable Table Body (auto-virtualized only when unpaginated and > 100 rows) */}
      <div
        ref={scrollContainerRef}
        onScroll={(e) => {
          if (paginate || displayedRows.length <= 100) return;
          pendingScrollTopRef.current = e.currentTarget.scrollTop;
          if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
            if (scrollRafRef.current === null) {
              scrollRafRef.current = window.requestAnimationFrame(() => {
                scrollRafRef.current = null;
                setVirtualScrollTop(pendingScrollTopRef.current);
              });
            }
          } else {
            setVirtualScrollTop(pendingScrollTopRef.current);
          }
        }}
        className="pro-scroll relative min-h-0 w-full flex-initial overflow-auto"
        style={maxHeight ? { maxHeight } : !paginate && displayedRows.length > 100 ? { maxHeight: "72vh" } : undefined}
      >
        <table className="w-full border-collapse text-[12px]">
          <thead className="sticky top-0 z-20 bg-[var(--bg-toolbar)]">
            <tr className="border-b border-[var(--border-subtle)]">
              {effectiveSelectable ? (
                <th
                  style={{ width: 34, minWidth: 34, left: 0 }}
                  className="sticky z-30 border-r border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2 py-2 text-center"
                >
                  <input
                    type="checkbox"
                    aria-label="Выбрать все строки"
                    checked={allSelected}
                    ref={(el) => {
                      if (el) el.indeterminate = someSelected;
                    }}
                    onChange={() => commitSelection(allSelected ? [] : rowIds)}
                    className="size-3.5 cursor-pointer accent-[var(--color-primary)]"
                  />
                </th>
              ) : null}

              {orderedVisibleColumns.map((col) => {
                const field = col.sortField ?? col.id;
                const isSorted = activeSort?.field === field;
                const align = col.align ?? (col.numeric ? "right" : "left");
                const isPinned = pinnedOffsets.has(col.id);
                const pinnedLeft = pinnedOffsets.get(col.id);
                const width = prefs.widths[col.id] ?? col.defaultWidth;

                return (
                  <th
                    key={col.id}
                    style={{
                      width,
                      minWidth: col.minWidth ?? 72,
                      left: isPinned ? pinnedLeft : undefined,
                    }}
                    className={cn(
                      "group relative select-none whitespace-nowrap border-b border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2.5 py-2 text-[10px] font-semibold uppercase tracking-[0.05em] text-[var(--text-secondary)]",
                      align === "right" && "text-right",
                      align === "center" && "text-center",
                      align === "left" && "text-left",
                      isPinned && "sticky z-20 border-r border-[var(--border-subtle)]",
                      col.sortable !== false && "cursor-pointer hover:text-[var(--text-primary)]",
                      col.headerClassName,
                    )}
                    onClick={() => handleSortClick(col)}
                  >
                    <span
                      className={cn(
                        "inline-flex items-center gap-1",
                        align === "right" && "flex-row-reverse",
                      )}
                    >
                      <span>{col.header}</span>
                      {col.sortable !== false ? (
                        isSorted ? (
                          <ArrowUp
                            className={cn(
                              "size-3 text-[var(--color-primary)] transition-transform duration-[var(--motion-fast)] ease-[var(--ease-standard)]",
                              activeSort.dir === "desc" && "rotate-180",
                            )}
                          />
                        ) : (
                          <ArrowUpDown className="size-3 opacity-35 transition-opacity duration-[var(--motion-micro)] group-hover:opacity-80" />
                        )
                      ) : null}
                    </span>

                    <span
                      role="separator"
                      aria-orientation="vertical"
                      title="Перетащите для изменения ширины (двойной клик — авто)"
                      onMouseDown={(e) => startResize(col.id, col.minWidth ?? 64, e)}
                      onDoubleClick={(e) => {
                        e.stopPropagation();
                        resetColumnWidth(col.id);
                      }}
                      className="absolute top-0 right-0 h-full w-1.5 cursor-col-resize hover:bg-[var(--color-primary)]"
                    />
                  </th>
                );
              })}
            </tr>
          </thead>

          <tbody className="divide-y divide-[var(--border-subtle)]">
            {sortedRows.length === 0 ? (
              <tr>
                <td
                  colSpan={orderedVisibleColumns.length + (effectiveSelectable ? 1 : 0)}
                  className="px-4 py-8 text-center text-[12px] text-[var(--text-secondary)]"
                >
                  {emptyText}
                </td>
              </tr>
            ) : (() => {
              const virtualize = !paginate && displayedRows.length > 100;
              const estRowH = prefs.density === "compact" ? 24 : 30;
              const overscan = 12;
              const effectiveViewportH = Math.max(240, virtualViewportH);
              const startIdx = virtualize ? Math.max(0, Math.floor(virtualScrollTop / estRowH) - overscan) : 0;
              const visibleCount = virtualize ? Math.ceil(effectiveViewportH / estRowH) + overscan * 2 : displayedRows.length;
              const endIdx = virtualize ? Math.min(displayedRows.length, startIdx + visibleCount) : displayedRows.length;
              const topPad = virtualize ? startIdx * estRowH : 0;
              const bottomPad = virtualize ? Math.max(0, (displayedRows.length - endIdx) * estRowH) : 0;
              const visibleSlice = virtualize ? displayedRows.slice(startIdx, endIdx) : displayedRows;

              return (
                <>
                  {topPad > 0 ? (
                    <tr aria-hidden="true" style={{ height: topPad }}>
                      <td colSpan={orderedVisibleColumns.length + (effectiveSelectable ? 1 : 0)} className="p-0" />
                    </tr>
                  ) : null}
                  {visibleSlice.map((row, sliceIdx) => {
                    const rowIdx = startIdx + sliceIdx;
                    const id = rowIds[rowIdx];
                    const isSelected = selectedSet.has(id);
                    return (
                      <DataTableRow
                        key={id}
                        row={row}
                        rowIdx={rowIdx}
                        isSelected={isSelected}
                        isFocused={focusedRowIdx === rowIdx}
                        selectable={effectiveSelectable}
                        rowHeightClass={rowHeightClass}
                        extraClassName={rowClassName?.(row, rowIdx)}
                        clickable={Boolean(onRowClick)}
                        orderedVisibleColumns={orderedVisibleColumns}
                        pinnedOffsets={pinnedOffsets}
                        onRowActivate={handleRowActivateStable}
                        onRowContext={handleRowContextStable}
                        onRowSelect={handleRowSelectStable}
                      />
                    );
                  })}
                  {bottomPad > 0 ? (
                    <tr aria-hidden="true" style={{ height: bottomPad }}>
                      <td colSpan={orderedVisibleColumns.length + (effectiveSelectable ? 1 : 0)} className="p-0" />
                    </tr>
                  ) : null}
                </>
              );
            })()}
          </tbody>
        </table>
      </div>

      {paginate ? (
        <div
          data-ds-pagination="true"
          className="flex min-h-[var(--table-footer-height)] shrink-0 flex-wrap items-center justify-between gap-2 border-t border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11px] text-[var(--text-secondary)]"
        >
          <span className="financial-number tabular-nums">
            {totalCount === 0
              ? "0 записей"
              : `Показано ${safePageIdx * pageSize + 1}–${Math.min(totalCount, (safePageIdx + 1) * pageSize)} из ${totalCount}`}
          </span>
          <div className="flex items-center gap-2">
            <div className="inline-flex h-[var(--control-xs)] items-center gap-0.5 rounded-[var(--radius-control)] border border-[var(--border-default)] bg-[var(--bg-toolbar)] p-[2px] text-[11px]">
              {([25, 50, 100] as const).map((sz) => (
                <button
                  key={sz}
                  type="button"
                  data-no-press="true"
                  onClick={() => {
                    setPageSize(sz);
                    setPageIdx(0);
                  }}
                  className={`inline-flex h-full items-center rounded-[2px] px-1.5 font-medium tabular-nums transition-colors duration-[var(--motion-micro)] ${
                    pageSize === sz
                      ? "bg-[var(--color-primary)] font-semibold text-[var(--text-on-primary)]"
                      : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  {sz}
                </button>
              ))}
            </div>
            <div className="inline-flex items-center gap-1 tabular-nums">
              <button
                type="button"
                data-no-press="true"
                aria-label="Предыдущая страница"
                disabled={totalCount === 0 || safePageIdx <= 0}
                onClick={() => setPageIdx((p) => Math.max(0, p - 1))}
                className="inline-flex h-[var(--control-xs)] min-w-[var(--control-xs)] items-center justify-center rounded-[var(--radius-control)] border border-[var(--border-default)] bg-[var(--bg-surface)] px-1.5 text-[11px] text-[var(--text-primary)] transition-colors duration-[var(--motion-micro)] hover:border-[var(--border-active)] hover:bg-[var(--bg-hover)] disabled:cursor-not-allowed disabled:opacity-40"
              >
                ←
              </button>
              <span className="financial-number px-1.5 text-[11px] font-medium text-[var(--text-primary)]">
                {safePageIdx + 1} / {totalPages}
              </span>
              <button
                type="button"
                data-no-press="true"
                aria-label="Следующая страница"
                disabled={totalCount === 0 || safePageIdx >= totalPages - 1}
                onClick={() => setPageIdx((p) => Math.min(totalPages - 1, p + 1))}
                className="inline-flex h-[var(--control-xs)] min-w-[var(--control-xs)] items-center justify-center rounded-[var(--radius-control)] border border-[var(--border-default)] bg-[var(--bg-surface)] px-1.5 text-[11px] text-[var(--text-primary)] transition-colors duration-[var(--motion-micro)] hover:border-[var(--border-active)] hover:bg-[var(--bg-hover)] disabled:cursor-not-allowed disabled:opacity-40"
              >
                →
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {/* Column Manager Modal (100% opaque <TerminalModal>) */}
      <TerminalModal
        open={columnModalOpen}
        onClose={() => setColumnModalOpen(false)}
        size="md"
        title="Настройка столбцов и плотности"
        icon={<Columns3 className="size-4" />}
        footer={
          <>
            <button
              type="button"
              onClick={() => updatePrefs(() => buildDefaultPrefs(columns))}
              className="ht-pressable inline-flex h-8 items-center gap-1.5 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 text-[12px] text-[var(--text-secondary)] hover:border-[var(--border-active)] hover:text-[var(--text-primary)]"
            >
              <RotateCcw className="size-3.5" />
              <span>Сбросить по умолчанию</span>
            </button>
            <button
              type="button"
              onClick={() => setColumnModalOpen(false)}
              className="ht-pressable h-8 rounded-[4px] border border-[var(--color-primary)] bg-[var(--color-primary)] px-3 text-[12px] font-medium text-white"
            >
              Готово
            </button>
          </>
        }
      >
        <div className="space-y-4">
          <div className="flex items-center justify-between rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-3 py-2">
            <span className="text-[12px] font-medium text-[var(--text-primary)]">Плотность строк</span>
            <div className="inline-flex overflow-hidden rounded-[4px] border border-[var(--border-active)]">
              <button
                type="button"
                onClick={() => updatePrefs((p) => ({ ...p, density: "compact" }))}
                className={cn(
                  "px-2.5 py-1 text-[11px] font-medium",
                  prefs.density === "compact"
                    ? "bg-[var(--color-primary)] text-white"
                    : "bg-[var(--bg-surface)] text-[var(--text-secondary)]",
                )}
              >
                Компактная (24px)
              </button>
              <button
                type="button"
                onClick={() => updatePrefs((p) => ({ ...p, density: "standard" }))}
                className={cn(
                  "border-l border-[var(--border-active)] px-2.5 py-1 text-[11px] font-medium",
                  prefs.density === "standard"
                    ? "bg-[var(--color-primary)] text-white"
                    : "bg-[var(--bg-surface)] text-[var(--text-secondary)]",
                )}
              >
                Стандартная (30px)
              </button>
            </div>
          </div>

          <div className="divide-y divide-[var(--border-subtle)] rounded-[4px] border border-[var(--border-subtle)]">
            {prefs.orderIds.map((id, idx) => {
              const col = colMap.get(id);
              if (!col) return null;
              const isVisible = prefs.visibleIds.includes(id);
              const isPinned = prefs.pinnedIds.includes(id);
              const title = col.label ?? (typeof col.header === "string" ? col.header : col.id);

              return (
                <div key={id} className="flex items-center justify-between gap-2 px-3 py-1.5 text-[12px]">
                  <label className="flex cursor-pointer items-center gap-2">
                    <input
                      type="checkbox"
                      checked={isVisible}
                      onChange={() => {
                        updatePrefs((prev) => {
                          const exists = prev.visibleIds.includes(id);
                          const nextVisible = exists
                            ? prev.visibleIds.filter((v) => v !== id)
                            : [...prev.visibleIds, id];
                          if (nextVisible.length === 0) return prev;
                          return { ...prev, visibleIds: nextVisible };
                        });
                      }}
                      className="size-3.5 accent-[var(--color-primary)]"
                    />
                    <span className="text-[var(--text-primary)]">{title}</span>
                  </label>

                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      title={isPinned ? "Открепить слева" : "Закрепить слева"}
                      onClick={() =>
                        updatePrefs((prev) => ({
                          ...prev,
                          pinnedIds: isPinned ? prev.pinnedIds.filter((p) => p !== id) : [...prev.pinnedIds, id],
                        }))
                      }
                      className={cn(
                        "inline-flex size-6 items-center justify-center rounded-[4px] border",
                        isPinned
                          ? "border-[var(--color-primary)] bg-[var(--color-primary)] text-white"
                          : "border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]",
                      )}
                    >
                      {isPinned ? <PinOff className="size-3" /> : <Pin className="size-3" />}
                    </button>
                    <button
                      type="button"
                      disabled={idx === 0}
                      title="Переместить выше"
                      onClick={() =>
                        updatePrefs((prev) => {
                          const next = [...prev.orderIds];
                          [next[idx - 1], next[idx]] = [next[idx], next[idx - 1]];
                          return { ...prev, orderIds: next };
                        })
                      }
                      className="inline-flex size-6 items-center justify-center rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] disabled:opacity-30"
                    >
                      <ArrowUp className="size-3" />
                    </button>
                    <button
                      type="button"
                      disabled={idx === prefs.orderIds.length - 1}
                      title="Переместить ниже"
                      onClick={() =>
                        updatePrefs((prev) => {
                          const next = [...prev.orderIds];
                          [next[idx], next[idx + 1]] = [next[idx + 1], next[idx]];
                          return { ...prev, orderIds: next };
                        })
                      }
                      className="inline-flex size-6 items-center justify-center rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] disabled:opacity-30"
                    >
                      <ArrowDown className="size-3" />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      </TerminalModal>

      {/* Save Table View Modal */}
      <TerminalModal
        open={viewModalOpen}
        onClose={() => setViewModalOpen(false)}
        size="sm"
        title="Сохранить вид таблицы"
        icon={<Bookmark className="size-4" />}
        footer={
          <>
            <button
              type="button"
              onClick={() => setViewModalOpen(false)}
              className="ht-pressable h-8 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 text-[12px] text-[var(--text-secondary)]"
            >
              Отмена
            </button>
            <button
              type="button"
              disabled={!newViewName.trim()}
              onClick={saveCurrentView}
              className="ht-pressable inline-flex h-8 items-center gap-1 rounded-[4px] border border-[var(--color-primary)] bg-[var(--color-primary)] px-3 text-[12px] font-medium text-white disabled:opacity-45"
            >
              <Check className="size-3.5" />
              <span>Сохранить</span>
            </button>
          </>
        }
      >
        <div className="space-y-3">
          <p className="text-[12px] text-[var(--text-secondary)]">
            Сохранит текущие столбцы, порядок, плотность строк, сортировку и активные фильтры.
          </p>
          <input
            type="text"
            value={newViewName}
            onChange={(e) => setNewViewName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") saveCurrentView();
            }}
            placeholder="Например: Убыточные XAUUSD"
            className="h-8 w-full rounded-[4px] border border-[var(--border-active)] bg-[var(--bg-surface)] px-2.5 text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--color-primary)]"
          />
          {savedViews.length > 0 ? (
            <div className="space-y-1">
              <div className="text-[10px] font-semibold uppercase tracking-wider text-[var(--text-secondary)]">
                Сохранённые виды
              </div>
              <div className="divide-y divide-[var(--border-subtle)] rounded-[4px] border border-[var(--border-subtle)]">
                {savedViews.map((v) => (
                  <div key={v.id} className="flex items-center justify-between px-2.5 py-1.5 text-[12px]">
                    <span className="truncate text-[var(--text-primary)]">{v.name}</span>
                    <button
                      type="button"
                      onClick={() => deleteSavedView(v.id)}
                      className="text-[var(--text-secondary)] hover:text-[var(--color-loss)]"
                    >
                      <Trash2 className="size-3.5" />
                    </button>
                  </div>
                ))}
              </div>
            </div>
          ) : null}
        </div>
      </TerminalModal>

      <TerminalModal
        open={Boolean(quickLookRow)}
        onClose={() => setQuickLookRow(null)}
        size="md"
        title="Быстрый просмотр"
        badge="Space"
      >
        {quickLookRow ? (
          <div className="divide-y divide-[var(--border-subtle)] rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)]">
            {orderedVisibleColumns.map((col) => {
              const raw = col.exportValue
                ? col.exportValue(quickLookRow)
                : col.accessor
                  ? col.accessor(quickLookRow)
                  : (quickLookRow as Record<string, unknown>)[col.id];
              return (
                <div key={col.id} className="flex items-center justify-between gap-3 px-3 py-1.5 text-[12px]">
                  <span className="text-[11px] text-[var(--text-secondary)]">
                    {col.label ?? (typeof col.header === "string" ? col.header : col.id)}
                  </span>
                  <span className="font-mono text-[12px] font-medium text-[var(--text-primary)] tabular-nums">
                    {String(raw ?? "—")}
                  </span>
                </div>
              );
            })}
          </div>
        ) : null}
      </TerminalModal>

      {contextMenuNode}
    </div>
  );
}

export const DataTable = React.memo(DataTableInner) as typeof DataTableInner;
