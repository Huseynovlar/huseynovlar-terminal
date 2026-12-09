/**
 * Scoped Workspace & Layout State Engine — TERMINAL_DESIGN_SYSTEM.md v1.2 (§12, §12.1, §23, §24.3).
 *
 * Guarantees:
 * - Storage scoped by `(userId, pageKey, windowId)` so multi-window layouts stay independent
 *   and users never leak preferences into another user's session.
 * - Versioned schema with strict validation and safe fallback on unknown/corrupt state.
 * - Transient `focusedPanelId` (including non-first panels) NEVER overwrites saved presets;
 *   restoring focus returns the exact previous mode, panel visibility, and panel sizes.
 * - Viewport resize (including ultrawide 2560/3440px) NEVER auto-adds panels or changes `mode`.
 */
import * as React from "react";

import type { ViewMode } from "../tokens/index.ts";

export const WORKSPACE_SCHEMA_VERSION = 1;

export interface WorkspacePanelConfig {
  id: string;
  label: string;
  visible: boolean;
  size: number;
  defaultSize: number;
  minSize: number;
  maxSize?: number;
  symbol?: string;
  timeframe?: string;
}

export interface WorkspacePreset {
  version: number;
  id: string;
  name: string;
  pageKey: string;
  mode: ViewMode;
  panels: WorkspacePanelConfig[];
  builtIn?: boolean;
}

export interface WorkspaceScope {
  userId: string;
  pageKey: string;
  windowId: string;
}

export interface PersistedWorkspaceState {
  version: number;
  activePresetId: string;
  mode: ViewMode;
  panels: WorkspacePanelConfig[];
  presets: WorkspacePreset[];
}

export interface WorkspaceSnapshot extends PersistedWorkspaceState {
  /** Transient focus state — intentionally NOT persisted into presets (MD §12, §24.3). */
  focusedPanelId: string | null;
}

export function buildWorkspaceStorageKey(scope: WorkspaceScope): string {
  const safeUser = (scope.userId || "anon").replace(/[^a-zA-Z0-9_-]/g, "_");
  const safePage = (scope.pageKey || "default").replace(/[^a-zA-Z0-9_.-]/g, "_");
  const safeWin = (scope.windowId || "main").replace(/[^a-zA-Z0-9_-]/g, "_");
  return `ht_ws_v${WORKSPACE_SCHEMA_VERSION}:${safeUser}:${safePage}:${safeWin}`;
}

function isValidMode(v: unknown): v is ViewMode {
  return v === "single" || v === "split" || v === "multi";
}

function clampSize(size: number, minSize: number, maxSize?: number): number {
  if (!Number.isFinite(size)) return minSize;
  const clampedMin = Math.max(minSize, size);
  return maxSize !== undefined ? Math.min(maxSize, clampedMin) : clampedMin;
}

const LEGACY_PANEL_ALIASES: Record<string, readonly string[]> = {
  intelligence: ["watchlist"],
};

function mergePanelsWithDefaults(
  stored: unknown,
  defaults: readonly WorkspacePanelConfig[],
): WorkspacePanelConfig[] {
  if (!Array.isArray(stored)) return defaults.map((p) => ({ ...p }));
  const byId = new Map<string, Partial<WorkspacePanelConfig>>();
  for (const item of stored) {
    if (item && typeof item === "object" && typeof (item as { id?: unknown }).id === "string") {
      byId.set((item as { id: string }).id, item as Partial<WorkspacePanelConfig>);
    }
  }
  return defaults.map((def) => {
    let saved = byId.get(def.id);
    let migratedFromLegacy = false;
    if (!saved) {
      const aliases = LEGACY_PANEL_ALIASES[def.id];
      if (aliases) {
        for (const alias of aliases) {
          const legacy = byId.get(alias);
          if (legacy) {
            saved = legacy;
            migratedFromLegacy = true;
            break;
          }
        }
      }
    }
    if (!saved) return { ...def };
    const size =
      typeof saved.size === "number" ? clampSize(saved.size, def.minSize, def.maxSize) : def.defaultSize;
    return {
      ...def,
      // When migrating from legacy hidden Watchlist to Asset Intelligence, adopt the new default visibility & 240px width
      visible: migratedFromLegacy ? def.visible : typeof saved.visible === "boolean" ? saved.visible : def.visible,
      size: migratedFromLegacy ? def.defaultSize : size,
      symbol: typeof saved.symbol === "string" ? saved.symbol : def.symbol,
      timeframe: typeof saved.timeframe === "string" ? saved.timeframe : def.timeframe,
    };
  });
}

export function createDefaultWorkspaceState(
  pageKey: string,
  defaultPanels: readonly WorkspacePanelConfig[],
  defaultMode: ViewMode = "single",
): PersistedWorkspaceState {
  const panels = defaultPanels.map((p) => ({ ...p }));
  const defaultPreset: WorkspacePreset = {
    version: WORKSPACE_SCHEMA_VERSION,
    id: "default",
    name: "Default",
    pageKey,
    mode: defaultMode,
    panels: panels.map((p) => ({ ...p })),
    builtIn: true,
  };
  return {
    version: WORKSPACE_SCHEMA_VERSION,
    activePresetId: "default",
    mode: defaultMode,
    panels,
    presets: [defaultPreset],
  };
}

function normalizePersistedMode(mode: unknown, pageKey: string, defaultMode: ViewMode): ViewMode {
  if (!isValidMode(mode)) return defaultMode;
  if (mode === "multi" && pageKey.startsWith("asset-terminal")) return defaultMode;
  return mode;
}

export function loadWorkspaceState(
  scope: WorkspaceScope,
  defaultPanels: readonly WorkspacePanelConfig[],
  defaultMode: ViewMode = "single",
  storage: Pick<Storage, "getItem"> | null = typeof window !== "undefined" ? window.localStorage : null,
): PersistedWorkspaceState {
  const fallback = createDefaultWorkspaceState(scope.pageKey, defaultPanels, defaultMode);
  if (!storage) return fallback;
  try {
    const raw = storage.getItem(buildWorkspaceStorageKey(scope));
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as Partial<PersistedWorkspaceState>;
    if (!parsed || parsed.version !== WORKSPACE_SCHEMA_VERSION) return fallback;

    const panels = mergePanelsWithDefaults(parsed.panels, defaultPanels);
    const mode: ViewMode = normalizePersistedMode(parsed.mode, scope.pageKey, defaultMode);

    const validPresets: WorkspacePreset[] = [fallback.presets[0]];
    if (Array.isArray(parsed.presets)) {
      for (const preset of parsed.presets) {
        if (
          !preset ||
          typeof preset !== "object" ||
          typeof preset.id !== "string" ||
          preset.id === "default" ||
          typeof preset.name !== "string" ||
          !preset.name.trim()
        ) {
          continue;
        }
        validPresets.push({
          version: WORKSPACE_SCHEMA_VERSION,
          id: preset.id,
          name: preset.name.trim().slice(0, 48),
          pageKey: scope.pageKey,
          mode: normalizePersistedMode(preset.mode, scope.pageKey, defaultMode),
          panels: mergePanelsWithDefaults(preset.panels, defaultPanels),
          builtIn: false,
        });
      }
    }

    const activePresetId =
      typeof parsed.activePresetId === "string" && validPresets.some((p) => p.id === parsed.activePresetId)
        ? parsed.activePresetId
        : "default";

    return {
      version: WORKSPACE_SCHEMA_VERSION,
      activePresetId,
      mode,
      panels,
      presets: validPresets,
    };
  } catch {
    return fallback;
  }
}

export function saveWorkspaceState(
  scope: WorkspaceScope,
  state: PersistedWorkspaceState,
  storage: Pick<Storage, "setItem"> | null = typeof window !== "undefined" ? window.localStorage : null,
): void {
  if (!storage) return;
  try {
    // Explicitly strip any transient properties before persisting
    const clean: PersistedWorkspaceState = {
      version: WORKSPACE_SCHEMA_VERSION,
      activePresetId: state.activePresetId,
      mode: state.mode,
      panels: state.panels,
      presets: state.presets,
    };
    storage.setItem(buildWorkspaceStorageKey(scope), JSON.stringify(clean));
  } catch {
    // ignore storage quota errors
  }
}

/**
 * Pure state transitions for unit testing & React hook reuse.
 */
export function isWorkspacePresetModified(state: PersistedWorkspaceState): boolean {
  const preset = state.presets.find((item) => item.id === state.activePresetId);
  return !preset || preset.mode !== state.mode || preset.panels.length !== state.panels.length ||
    state.panels.some((panel, index) => {
      const saved = preset.panels[index];
      return !saved || panel.id !== saved.id || panel.size !== saved.size || panel.visible !== saved.visible;
    });
}

export function setWorkspaceMode(state: WorkspaceSnapshot, mode: ViewMode): WorkspaceSnapshot {
  return { ...state, mode };
}

export function toggleWorkspacePanel(state: WorkspaceSnapshot, panelId: string, visible?: boolean): WorkspaceSnapshot {
  return {
    ...state,
    panels: state.panels.map((p) =>
      p.id === panelId ? { ...p, visible: visible ?? !p.visible } : p,
    ),
  };
}

export function resizeWorkspacePanel(state: WorkspaceSnapshot, panelId: string, nextSize: number): WorkspaceSnapshot {
  return {
    ...state,
    panels: state.panels.map((p) =>
      p.id === panelId ? { ...p, size: clampSize(nextSize, p.minSize, p.maxSize) } : p,
    ),
  };
}

export function resetWorkspacePanelSize(state: WorkspaceSnapshot, panelId: string): WorkspaceSnapshot {
  return {
    ...state,
    panels: state.panels.map((p) => (p.id === panelId ? { ...p, size: p.defaultSize } : p)),
  };
}

export function setFocusedPanel(state: WorkspaceSnapshot, panelId: string | null): WorkspaceSnapshot {
  if (panelId === null) return { ...state, focusedPanelId: null };
  // Toggle off if already focused on this exact panel
  if (state.focusedPanelId === panelId) return { ...state, focusedPanelId: null };
  return { ...state, focusedPanelId: panelId };
}

export function saveNamedPreset(state: WorkspaceSnapshot, name: string, presetId?: string): WorkspaceSnapshot {
  const trimmed = name.trim().slice(0, 48);
  if (!trimmed || state.presets.some((p) => p.builtIn && p.id === presetId)) return state;
  const id = presetId ?? `preset-${Date.now().toString(36)}`;
  const nextPreset: WorkspacePreset = {
    version: WORKSPACE_SCHEMA_VERSION,
    id,
    name: trimmed,
    pageKey: state.presets[0]?.pageKey ?? "default",
    mode: state.mode,
    panels: state.panels.map((p) => ({ ...p })),
    builtIn: false,
  };
  const exists = state.presets.some((p) => p.id === id);
  const presets = exists
    ? state.presets.map((p) => (p.id === id ? nextPreset : p))
    : [...state.presets, nextPreset];
  return {
    ...state,
    activePresetId: id,
    presets,
  };
}

export function selectWorkspacePreset(state: WorkspaceSnapshot, presetId: string): WorkspaceSnapshot {
  const target = state.presets.find((p) => p.id === presetId);
  if (!target) return state;
  return {
    ...state,
    activePresetId: target.id,
    mode: target.mode,
    panels: target.panels.map((p) => ({ ...p })),
    focusedPanelId: null,
  };
}

export function deleteWorkspacePreset(state: WorkspaceSnapshot, presetId: string): WorkspaceSnapshot {
  const target = state.presets.find((p) => p.id === presetId);
  if (!target || target.builtIn) return state;
  const presets = state.presets.filter((p) => p.id !== presetId);
  const activePresetId = state.activePresetId === presetId ? "default" : state.activePresetId;
  return { ...state, presets, activePresetId };
}

export function resetWorkspaceToDefault(
  state: WorkspaceSnapshot,
  defaultPanels: readonly WorkspacePanelConfig[],
  defaultMode: ViewMode = "single",
): WorkspaceSnapshot {
  return {
    ...state,
    activePresetId: "default",
    mode: defaultMode,
    panels: defaultPanels.map((p) => ({ ...p })),
    focusedPanelId: null,
  };
}

export function useWorkspaceLayout(
  scope: WorkspaceScope,
  defaultPanels: readonly WorkspacePanelConfig[],
  defaultMode: ViewMode = "single",
) {
  const [state, setState] = React.useState<WorkspaceSnapshot>(() => ({
    ...loadWorkspaceState(scope, defaultPanels, defaultMode),
    focusedPanelId: null,
  }));

  const persist = React.useCallback(
    (next: WorkspaceSnapshot) => {
      saveWorkspaceState(scope, next);
    },
    [scope.userId, scope.pageKey, scope.windowId],
  );

  const setMode = React.useCallback(
    (mode: ViewMode) => {
      setState((prev) => {
        const next = setWorkspaceMode(prev, mode);
        persist(next);
        return next;
      });
    },
    [persist],
  );

  const togglePanel = React.useCallback(
    (panelId: string, visible?: boolean) => {
      setState((prev) => {
        const next = toggleWorkspacePanel(prev, panelId, visible);
        persist(next);
        return next;
      });
    },
    [persist],
  );

  const commitPanelSize = React.useCallback(
    (panelId: string, size: number) => {
      setState((prev) => {
        const next = resizeWorkspacePanel(prev, panelId, size);
        persist(next);
        return next;
      });
    },
    [persist],
  );

  const resetPanelSize = React.useCallback(
    (panelId: string) => {
      setState((prev) => {
        const next = resetWorkspacePanelSize(prev, panelId);
        persist(next);
        return next;
      });
    },
    [persist],
  );

  const focusPanel = React.useCallback((panelId: string | null) => {
    // Transient — does NOT persist or overwrite saved presets
    setState((prev) => setFocusedPanel(prev, panelId));
  }, []);

  const savePreset = React.useCallback(
    (name: string) => {
      setState((prev) => {
        const next = saveNamedPreset(prev, name);
        persist(next);
        return next;
      });
    },
    [persist],
  );

  const selectPreset = React.useCallback(
    (presetId: string) => {
      setState((prev) => {
        const next = selectWorkspacePreset(prev, presetId);
        persist(next);
        return next;
      });
    },
    [persist],
  );

  const deletePreset = React.useCallback(
    (presetId: string) => {
      setState((prev) => {
        const next = deleteWorkspacePreset(prev, presetId);
        persist(next);
        return next;
      });
    },
    [persist],
  );

  const resetLayout = React.useCallback(() => {
    setState((prev) => {
      const next = resetWorkspaceToDefault(prev, defaultPanels, defaultMode);
      persist(next);
      return next;
    });
  }, [defaultPanels, defaultMode, persist]);

  return {
    state,
    presetModified: isWorkspacePresetModified(state),
    setMode,
    togglePanel,
    commitPanelSize,
    resetPanelSize,
    focusPanel,
    savePreset,
    selectPreset,
    deletePreset,
    resetLayout,
  };
}
