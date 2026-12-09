import { useEffect, useRef, useState } from "react";

import { useLocation, useNavigate } from "@tanstack/react-router";
import { Upload } from "lucide-react";

import { notify } from "@/components/ui/toast";
import { apiRequest } from "@/framework/api-client";
import { type SoundConfig, soundEngine } from "@/framework/sound-engine";
import { useTerminalStore } from "@/framework/terminal-store";
import { useLiveSocket } from "@/framework/use-live-socket";
import { installGlobalErrorHandlers, recordSystemBreadcrumb } from "@/lib/error-logger";
import {
  broadcastTickerGroup,
  isTauriDesktop,
  getDesktopWindowLabel,
  listenTauriEvent,
  setCloseToTray,
  setPipWindowVisible,
  syncNativeWindowTheme,
  syncDesktopPrivacy,
  syncTrayState,
  toggleNativeFullscreen,
  triggerHaptic,
  updateTouchBar,
  type TickerSyncGroup,
  type TraySyncState,
} from "@/services/tauriBridge";
import { usePreferencesStore } from "@/stores/preferences/preferences-provider";

const ZOOM_STORAGE_KEY = "ht_ui_zoom_pct_v1";

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || target.isContentEditable;
}

function extractAssetSymbolFromPath(pathname: string): string | null {
  const m = pathname.match(/^\/(?:dashboard\/)?(?:assets?|markets|portfolio|tickers)\/([^/?#]+)/i);
  if (!m?.[1]) return null;
  const sym = decodeURIComponent(m[1]).trim().toUpperCase();
  if (!sym || sym === "INDEX" || sym === "OVERVIEW" || sym === "CATALOG") return null;
  return sym;
}

/**
 * Unified Tauri v2 Desktop Runtime Bridge (fix-chunk-6 Sections 1, 4, 5, 6, 7, 8):
 * - Zero-Reload guard (disables Cmd/Ctrl+R, F5, and default WebView context menu outside inputs)
 * - Bidirectional System Tray & Native macOS Menu synchronization (`tray:state-sync`)
 * - Dynamic 3-mode macOS Touch Bar (Locked / General / Asset View)
 * - Sound preference synchronization with PostgreSQL (`/profile/preferences`)
 * - Wake-from-Sleep 6-WSS reconnect trigger (`open_003.ogg`)
 * - UI Zoom (`⌘+` / `⌘-` / `⌘0`, 85%–125%)
 * - Drag-and-Drop `.csv` / `.set` import overlay
 * - Battery Saver Guard (reduces BMAP/background animation FPS when running on battery)
 * - Global Error Logger installation (`window.onerror`, `unhandledrejection`)
 * - Desktop session state is supplied by the Rust process before this bridge mounts.
 */
export function DesktopRuntimeBridge({
  keepAwake,
  onToggleKeepAwake,
  onOpenCalc,
  onOpenHelp,
  onTickerGroupChange,
}: {
  keepAwake: boolean;
  onToggleKeepAwake: (next: boolean) => void;
  onOpenCalc: () => void;
  onOpenHelp: () => void;
  onTickerGroupChange?: (group: TickerSyncGroup) => void;
}) {
  const navigate = useNavigate();
  const location = useLocation();
  const soundEnabled = useTerminalStore((s) => s.soundEnabled);
  const toggleSound = useTerminalStore((s) => s.toggleSound);
  const privacyMode = useTerminalStore((s) => s.privacyMode);
  const togglePrivacyMode = useTerminalStore((s) => s.togglePrivacyMode);
  const setScreenLocked = useTerminalStore((s) => s.setScreenLocked);
  const screenLocked = useTerminalStore((s) => s.screenLocked);
  const envMode = useTerminalStore((s) => s.envMode);
  const setEnvMode = useTerminalStore((s) => s.setEnvMode);
  const setFocusMode = useTerminalStore((s) => s.setFocusMode);
  const focusMode = useTerminalStore((s) => s.focusMode);
  const dockOpen = useTerminalStore((s) => s.dockOpen);
  const setDockOpen = useTerminalStore((s) => s.setDockOpen);

  const themeMode = usePreferencesStore((s) => s.values.theme_mode);
  const setThemeMode = usePreferencesStore((s) => s.setPreference);
  const { connected: wsConnected } = useLiveSocket();
  const totalEquityUsd = useTerminalStore((s) => s.livePortfolio?.total_equity_usd);

  const [dragOverlay, setDragOverlay] = useState(false);
  const [pipOpen, setPipOpen] = useState(false);
  const [assetCtx, setAssetCtx] = useState<{
    symbol: string;
    price: string;
    changePct: number;
    timeframe: string;
    inWatchlist: boolean;
  } | null>(null);
  const zoomRef = useRef<number>(100);

  useEffect(() => {
    if (isTauriDesktop()) void syncDesktopPrivacy(privacyMode);
  }, [privacyMode]);

  // Sync sound settings from/to PostgreSQL user preferences
  useEffect(() => {
    let active = true;
    soundEngine.setPreferenceSyncHandler((cfg: SoundConfig) => {
      void apiRequest("/profile/preferences", {
        method: "PATCH",
        body: JSON.stringify({ preferences: { sound_config: cfg } }),
      }).catch(() => {});
    });
    void apiRequest<{ preferences?: { sound_config?: Partial<SoundConfig> } }>("/profile/preferences")
      .then((res) => {
        if (active && res?.preferences?.sound_config) {
          soundEngine.hydrateFromPreferences(res.preferences.sound_config);
        }
      })
      .catch(() => {});
    return () => {
      active = false;
      soundEngine.setPreferenceSyncHandler(null);
    };
  }, []);

  // Listen for AssetTerminalView context updates for dynamic Touch Bar
  useEffect(() => {
    const onAssetCtx = (ev: Event) => {
      const detail = (
        ev as CustomEvent<{
          symbol?: string;
          price?: string;
          changePct?: number;
          timeframe?: string;
          inWatchlist?: boolean;
        }>
      ).detail;
      if (!detail?.symbol) {
        setAssetCtx(null);
        return;
      }
      setAssetCtx({
        symbol: detail.symbol.toUpperCase(),
        price: detail.price ?? "—",
        changePct: typeof detail.changePct === "number" && Number.isFinite(detail.changePct) ? detail.changePct : 0,
        timeframe: detail.timeframe ?? "M5",
        inWatchlist: Boolean(detail.inWatchlist),
      });
    };
    window.addEventListener("ht:asset-context", onAssetCtx);
    return () => window.removeEventListener("ht:asset-context", onAssetCtx);
  }, []);

  // 1. Install global JS error handlers + record route breadcrumb + sync close-to-tray (default false)
  useEffect(() => {
    installGlobalErrorHandlers();
    recordSystemBreadcrumb(`Mounted terminal runtime (${isTauriDesktop() ? "Tauri" : "Web"})`);
    if (isTauriDesktop()) {
      try {
        const savedCloseToTray = window.localStorage.getItem("ht_close_to_tray_v1") === "1";
        void setCloseToTray(savedCloseToTray);
      } catch {
        void setCloseToTray(false);
      }
    }
  }, []);

  // 3. Apply persisted UI Zoom (85% - 125%)
  const applyZoom = (nextPct: number) => {
    const clamped = Math.max(85, Math.min(125, nextPct));
    zoomRef.current = clamped;
    if (typeof document !== "undefined") {
      document.documentElement.style.zoom = `${clamped}%`;
    }
    try {
      window.localStorage.setItem(ZOOM_STORAGE_KEY, String(clamped));
    } catch {
      // ignore
    }
  };

  useEffect(() => {
    if (typeof window === "undefined") return;
    const saved = Number(window.localStorage.getItem(ZOOM_STORAGE_KEY));
    if (Number.isFinite(saved) && saved >= 85 && saved <= 125) {
      applyZoom(saved);
    }
  }, []);

  // 4. Zero-Reload Guard + Global ContextMenu bubble suppressor (lets React onContextMenu run first) + UI Zoom hotkeys
  useEffect(() => {
    const onContextMenu = (e: MouseEvent) => {
      if (e.defaultPrevented) return;
      if (!isEditableElement(e.target)) {
        e.preventDefault();
      }
    };

    const onKeyDown = (e: KeyboardEvent) => {
      // Block WebView reload shortcuts in Tauri Desktop (Zero-Reload architecture)
      if (isTauriDesktop()) {
        if (e.key === "F5" || ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "r")) {
          e.preventDefault();
          e.stopPropagation();
          return;
        }
      }

      // UI Zoom: Cmd/Ctrl + '+', '-', '0'
      if ((e.metaKey || e.ctrlKey) && !e.altKey) {
        if (e.key === "=" || e.key === "+") {
          e.preventDefault();
          applyZoom(zoomRef.current + 5);
          void triggerHaptic("level_change");
        } else if (e.key === "-") {
          e.preventDefault();
          applyZoom(zoomRef.current - 5);
          void triggerHaptic("level_change");
        } else if (e.key === "0") {
          e.preventDefault();
          applyZoom(100);
          void triggerHaptic("alignment");
        }
      }
    };

    window.addEventListener("contextmenu", onContextMenu);
    window.addEventListener("keydown", onKeyDown, { capture: true });
    return () => {
      window.removeEventListener("contextmenu", onContextMenu);
      window.removeEventListener("keydown", onKeyDown, { capture: true });
    };
  }, []);

  // 5. Battery Saver Guard (Section 6.8)
  useEffect(() => {
    if (typeof navigator === "undefined") return;
    const nav = navigator as Navigator & {
      getBattery?: () => Promise<{
        charging: boolean;
        level: number;
        addEventListener: (ev: string, cb: () => void) => void;
        removeEventListener: (ev: string, cb: () => void) => void;
      }>;
    };
    if (!nav.getBattery) return;
    let unmounted = false;
    let cleanup: (() => void) | undefined;
    void nav
      .getBattery()
      .then((bat) => {
        if (unmounted) return;
        const update = () => {
          const saver = !bat.charging && bat.level <= 0.4;
          document.documentElement.setAttribute("data-battery-saver", saver ? "true" : "false");
        };
        update();
        bat.addEventListener("chargingchange", update);
        bat.addEventListener("levelchange", update);
        cleanup = () => {
          bat.removeEventListener("chargingchange", update);
          bat.removeEventListener("levelchange", update);
        };
      })
      .catch(() => {});
    return () => {
      unmounted = true;
      cleanup?.();
    };
  }, []);

  // 6. Drag-and-Drop .csv / .set files directly into the terminal window (Section 6.6)
  useEffect(() => {
    let dragCounter = 0;
    const onDragEnter = (e: DragEvent) => {
      if (!e.dataTransfer?.types?.includes("Files")) return;
      dragCounter += 1;
      setDragOverlay(true);
    };
    const onDragOver = (e: DragEvent) => {
      if (!e.dataTransfer?.types?.includes("Files")) return;
      e.preventDefault();
    };
    const onDragLeave = () => {
      dragCounter = Math.max(0, dragCounter - 1);
      if (dragCounter === 0) setDragOverlay(false);
    };
    const onDrop = (e: DragEvent) => {
      e.preventDefault();
      dragCounter = 0;
      setDragOverlay(false);
      const files = Array.from(e.dataTransfer?.files ?? []);
      const valid = files.filter((f) => /\.(csv|set|htm|html)$/i.test(f.name));
      if (valid.length === 0) return;
      const first = valid[0];
      void triggerHaptic("alignment");
      soundEngine.play("snapshotCopy");
      window.dispatchEvent(new CustomEvent("ht:file-dropped", { detail: { file: first } }));
      if (first.name.toLowerCase().endsWith(".set")) {
        notify.info("Обнаружен .set файл MT5", `${first.name} — перейдите в «Торговые роботы» для импорта`);
        void navigate({ to: "/robots" });
      } else {
        notify.info("Обнаружен отчёт CSV/MT5", `${first.name} — готов к импорту в Журнал / Диверсификацию`);
      }
    };

    window.addEventListener("dragenter", onDragEnter);
    window.addEventListener("dragover", onDragOver);
    window.addEventListener("dragleave", onDragLeave);
    window.addEventListener("drop", onDrop);
    return () => {
      window.removeEventListener("dragenter", onDragEnter);
      window.removeEventListener("dragover", onDragOver);
      window.removeEventListener("dragleave", onDragLeave);
      window.removeEventListener("drop", onDrop);
    };
  }, [navigate]);

  // 7. Push UI state -> System Tray & macOS Menu Bar (`tray:state-sync`)
  // Auth/lock gating is enforced authoritatively by Rust AppState.
  useEffect(() => {
    if (!isTauriDesktop()) return;
    void syncTrayState({
      is_authenticated: !screenLocked,
      keep_awake: keepAwake,
      sound_enabled: soundEnabled,
      privacy_mode: privacyMode,
      theme_mode: themeMode === "light" || themeMode === "dark" ? themeMode : "system",
      env_mode: envMode === "demo" || envMode === "all" ? envMode : "real",
      pip_open: pipOpen,
    });
  }, [screenLocked, keepAwake, soundEnabled, privacyMode, themeMode, envMode, pipOpen]);

  useEffect(() => {
    if (!isTauriDesktop()) return;
    void syncNativeWindowTheme(themeMode === "light" || themeMode === "dark" ? themeMode : "system");
  }, [themeMode]);

  // Dynamic 3-mode macOS Touch Bar (Locked / Asset View / General Pages)
  const routeAssetSymbol = extractAssetSymbolFromPath(location.pathname);

  useEffect(() => {
    if (!isTauriDesktop()) return;
    const eqText =
      typeof totalEquityUsd === "number" && Number.isFinite(totalEquityUsd)
        ? `Eq $${Math.round(totalEquityUsd).toLocaleString("en-US")}`
        : "Huseynovlar Terminal";

    if (screenLocked) {
      void updateTouchBar({
        mode: "locked",
        symbol: "",
        price: "",
        change_pct: 0,
        timeframe: "H1",
        in_watchlist: false,
        privacy_mode: privacyMode,
        muted: !soundEnabled,
        locked: true,
        is_authenticated: false,
        equity_text: "",
        wss_connected: wsConnected,
      });
      return;
    }

    const activeAssetSymbol = routeAssetSymbol ? (assetCtx?.symbol || routeAssetSymbol) : assetCtx?.symbol || null;

    if (activeAssetSymbol) {
      void updateTouchBar({
        mode: "asset",
        symbol: activeAssetSymbol,
        price: assetCtx?.price || "—",
        change_pct: assetCtx?.changePct ?? 0,
        timeframe: assetCtx?.timeframe || "M5",
        in_watchlist: assetCtx?.inWatchlist ?? false,
        privacy_mode: privacyMode,
        muted: !soundEnabled,
        locked: false,
        is_authenticated: true,
        equity_text: eqText,
        wss_connected: wsConnected,
      });
      return;
    }

    void updateTouchBar({
      mode: "general",
      symbol: "",
      price: "—",
      change_pct: 0,
      timeframe: "H1",
      in_watchlist: false,
      privacy_mode: privacyMode,
      muted: !soundEnabled,
      locked: false,
      is_authenticated: true,
      equity_text: eqText,
      wss_connected: wsConnected,
    });
  }, [screenLocked, soundEnabled, privacyMode, totalEquityUsd, wsConnected, routeAssetSymbol, assetCtx, location.pathname]);

  // 7b. Color Ticker Linking: broadcast active symbol when opening/switching an asset in a linked window
  const lastLinkedSymbolRef = useRef<string | null>(null);
  useEffect(() => {
    if (!isTauriDesktop() || !routeAssetSymbol || screenLocked) return;
    if (lastLinkedSymbolRef.current === routeAssetSymbol) {
      lastLinkedSymbolRef.current = null;
      return;
    }
    const curGroup = (window.sessionStorage.getItem("ht_window_link_group_v1") || "none") as TickerSyncGroup;
    if (!curGroup || curGroup === "none") return;
    void getDesktopWindowLabel()
      .then((lbl) => broadcastTickerGroup(curGroup, routeAssetSymbol, lbl))
      .catch(() => {});
  }, [routeAssetSymbol, screenLocked]);

  // 8. Subscribe to Tauri Backend Events (Tray sync, Native macOS Menu, Wake-from-Sleep, Deep Links, Touch Bar)
  useEffect(() => {
    if (!isTauriDesktop()) return;
    const unlisteners: Array<() => void> = [];
    let disposed = false;
    let mainWindow = false;

    const setup = async () => {
      mainWindow = (await getDesktopWindowLabel().catch(() => "unknown")) === "main";
      unlisteners.push(
        await listenTauriEvent<TraySyncState>("tray:state-sync", (st) => {
          if (disposed || !st) return;
          if (st.keep_awake !== keepAwake) onToggleKeepAwake(st.keep_awake);
          if (st.sound_enabled !== soundEnabled) toggleSound();
          if (st.privacy_mode !== privacyMode) togglePrivacyMode();
          if (st.theme_mode && st.theme_mode !== themeMode) {
            setThemeMode("theme_mode", st.theme_mode);
          }
          if (st.env_mode) {
            const mappedEnv = st.env_mode === "real" ? "live" : st.env_mode;
            if (mappedEnv !== envMode) setEnvMode(mappedEnv);
          }
          setPipOpen(Boolean(st.pip_open));
        }),
      );

      unlisteners.push(
        await listenTauriEvent<{ route: string }>("desktop:menu-nav", (evt) => {
          if (disposed || !mainWindow) return;
          if (evt?.route) {
            recordSystemBreadcrumb(`Menu nav -> ${evt.route}`);
            void navigate({ to: evt.route as never });
          }
        }),
      );

      unlisteners.push(
        await listenTauriEvent<{ to?: string; route?: string }>("desktop:navigate", (evt) => {
          if (disposed || !mainWindow) return;
          const target = evt?.to || evt?.route;
          if (target) {
            recordSystemBreadcrumb(`Popover nav -> ${target}`);
            void navigate({ to: target as never });
          }
        }),
      );

      unlisteners.push(
        await listenTauriEvent<{ group: TickerSyncGroup }>("desktop:set-sync-group", (evt) => {
          if (disposed) return;
          if (evt?.group) {
            onTickerGroupChange?.(evt.group);
          }
        }),
      );

      unlisteners.push(
        await listenTauriEvent<{
          group?: TickerSyncGroup;
          symbol?: string;
          sourceWindow?: string;
          source?: string;
        }>("desktop:link-symbol-changed", (evt) => {
          if (disposed || !evt?.symbol || !evt?.group || evt.group === "none") return;
          const myLabel = mainWindow ? "main" : window.name || "";
          const src = evt.sourceWindow || evt.source || "";
          if (src && myLabel && src === myLabel) return;
          const myGroup = (window.sessionStorage.getItem("ht_window_link_group_v1") || "none") as TickerSyncGroup;
          if (myGroup !== evt.group) return;
          const nextSym = evt.symbol.trim().toUpperCase();
          if (!nextSym) return;
          lastLinkedSymbolRef.current = nextSym;
          window.dispatchEvent(new CustomEvent("ht:linked-symbol-changed", { detail: { symbol: nextSym, group: evt.group } }));
          const p = window.location.pathname;
          if (/^\/(?:dashboard\/)?(?:assets?|markets|portfolio|tickers)\//i.test(p)) {
            const prefix = p.startsWith("/portfolio/")
              ? "/portfolio/"
              : p.startsWith("/markets/")
                ? "/markets/"
                : "/asset/";
            if (extractAssetSymbolFromPath(p) !== nextSym) {
              void navigate({ to: `${prefix}${encodeURIComponent(nextSym)}` as never });
            }
          }
        }),
      );

      unlisteners.push(
        await listenTauriEvent<{ action: string }>("desktop:menu-action", (evt) => {
          if (disposed || !mainWindow) return;
          const action = evt?.action;
          if (!action) return;
          recordSystemBreadcrumb(`Menu action -> ${action}`);
          switch (action) {
            case "lock_screen":
              setScreenLocked(true);
              break;
            case "check_updates":
              window.dispatchEvent(new CustomEvent("ht:check-updates"));
              break;
            case "open_hotkeys":
              onOpenHelp();
              break;
            case "open_calc":
              onOpenCalc();
              break;
            case "toggle_focus":
              setFocusMode(!focusMode);
              break;
            case "toggle_dock":
              setDockOpen(!dockOpen);
              break;
            case "zoom_in":
              applyZoom(zoomRef.current + 5);
              break;
            case "zoom_out":
              applyZoom(zoomRef.current - 5);
              break;
            case "zoom_reset":
              applyZoom(100);
              break;
            case "toggle_fullscreen":
              void toggleNativeFullscreen();
              break;
            case "nav_back":
              window.history.back();
              break;
            case "nav_forward":
              window.history.forward();
              break;
            case "ai_summary":
            case "ai_history":
              useTerminalStore
                .getState()
                .openAiDrawer({ pageRoute: window.location.pathname, autoRun: action === "ai_summary" }, action === "ai_history" ? "history" : "chat");
              break;
            case "command_bar":
              window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", metaKey: true, bubbles: true }));
              break;
            case "kill_switch":
              void navigate({ to: "/robots" });
              window.dispatchEvent(new CustomEvent("ht:open-kill-switch"));
              break;
            case "export_pdf":
              window.print();
              break;
            case "select_all_rows": {
              const active = document.activeElement as HTMLElement | null;
              const isEditable =
                active instanceof HTMLInputElement ||
                active instanceof HTMLTextAreaElement ||
                Boolean(
                  active &&
                    (active.isContentEditable ||
                      active.getAttribute("contenteditable") === "true" ||
                      active.closest?.('[contenteditable="true"]')),
                );
              if (isEditable && active) {
                if (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) {
                  active.select();
                } else {
                  try {
                    const sel = window.getSelection();
                    const range = document.createRange();
                    range.selectNodeContents(active);
                    sel?.removeAllRanges();
                    sel?.addRange(range);
                  } catch {
                    document.execCommand("selectAll");
                  }
                }
                break;
              }
              window.dispatchEvent(new CustomEvent("ht:desktop-action", { detail: { action } }));
              break;
            }
            default:
              window.dispatchEvent(new CustomEvent("ht:desktop-action", { detail: { action } }));
              break;
          }
        }),
      );

      unlisteners.push(
        await listenTauriEvent<{ slept_secs: number }>("desktop:wake-from-sleep", (evt) => {
          if (disposed || !mainWindow) return;
          recordSystemBreadcrumb(`Wake-from-Sleep (${evt?.slept_secs ?? 0}s) -> reconnecting 6 WSS`);
          soundEngine.play("wsReconnect");
          window.dispatchEvent(new CustomEvent("ht:ws-force-reconnect"));
          notify.info("Пробуждение системы", "Восстанавливаем 6 WSS-каналов и подписки…");
        }),
      );

      unlisteners.push(
        await listenTauriEvent<{ url: string }>("desktop:deep-link", (evt) => {
          if (disposed || !mainWindow) return;
          if (!evt?.url) return;
          recordSystemBreadcrumb(`Deep link -> ${evt.url}`);
          const cleaned = evt.url.replace(/^huseynovlar:\/\//i, "/");
          void navigate({ to: (cleaned.startsWith("/") ? cleaned : `/${cleaned}`) as never });
        }),
      );

      unlisteners.push(
        await listenTauriEvent<{ action: string; value?: string }>("desktop:touchbar-action", (evt) => {
          if (disposed || !mainWindow) return;
          if (!evt?.action) return;
          void triggerHaptic("alignment");
          if (evt.action === "lock" || evt.action === "lock_screen") setScreenLocked(true);
          else if (evt.action === "mute") toggleSound();
          else if (evt.action === "privacy_toggle") togglePrivacyMode();
          else if (evt.action === "asset_back") {
            if (window.history.length > 1) window.history.back();
            else void navigate({ to: "/markets" });
          } else if (evt.action === "calc") onOpenCalc();
          else if (evt.action === "pip") {
            const next = !pipOpen;
            setPipOpen(next);
            void setPipWindowVisible(next);
          } else {
            window.dispatchEvent(new CustomEvent("ht:touchbar-action", { detail: evt }));
          }
        }),
      );
      if (disposed) for (const un of unlisteners) un();
    };

    void setup();
    return () => {
      disposed = true;
      for (const un of unlisteners) un();
    };
  }, [
    keepAwake,
    soundEnabled,
    privacyMode,
    themeMode,
    envMode,
    focusMode,
    dockOpen,
    pipOpen,
    navigate,
    onToggleKeepAwake,
    toggleSound,
    togglePrivacyMode,
    setThemeMode,
    setEnvMode,
    setScreenLocked,
    setFocusMode,
    setDockOpen,
    onOpenCalc,
    onOpenHelp,
    onTickerGroupChange,
  ]);

  if (!dragOverlay) return null;

  return (
    <div className="pointer-events-none fixed inset-0 z-[9995] flex items-center justify-center bg-[var(--bg-workspace)]/90 p-6">
      <div className="flex flex-col items-center gap-2 rounded-[4px] border border-[var(--color-primary)] bg-[var(--bg-surface)] px-8 py-6 text-center">
        <Upload className="size-7 text-[var(--color-primary)]" />
        <div className="text-[14px] font-semibold text-[var(--text-primary)]">
          Отпустите файл для импорта (.csv / .set)
        </div>
        <div className="text-[12px] text-[var(--text-secondary)]">
          Поддерживаются отчёты MetaTrader 5 (.csv) и пресеты торговых роботов (.set)
        </div>
      </div>
    </div>
  );
}
