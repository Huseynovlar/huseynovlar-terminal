import { useCallback, useEffect, useRef, useState } from "react";

import { RefreshCw, X } from "lucide-react";

declare const __APP_BUILD_ID__: string | undefined;

const FOCUS_CHECK_INTERVAL_MS = 5 * 60 * 1000; // <= once every 5 minutes
const CHUNK_RELOAD_GUARD_KEY = "ht_chunk_reload_ts";

function getCurrentBuildId(): string {
  try {
    if (typeof __APP_BUILD_ID__ === "string" && __APP_BUILD_ID__) {
      return __APP_BUILD_ID__;
    }
  } catch {
    // ignore
  }
  return "";
}

function isStaleChunkError(msg: string): boolean {
  return /Importing a module script failed|Failed to fetch dynamically imported module|error loading dynamically imported module|Unable to preload CSS/i.test(
    msg,
  );
}

/**
 * Unobtrusive top banner for automatic web UI updates (Post-Fix 3 §6):
 * - Checks `/version.json` on WS `app.frontend_updated`, window focus/visibility (<= 1/5min),
 *   and Vite stale-chunk errors (`vite:preloadError` / `Importing a module script failed.`).
 * - Strict Anti-AI Pro UI: 1px border, flat panel surface, zero shadows/gradients/modals.
 */
export function FrontendUpdateBanner() {
  const [updateAvailable, setUpdateAvailable] = useState(false);
  const [dismissedBuildId, setDismissedBuildId] = useState<string | null>(null);
  const [remoteBuildId, setRemoteBuildId] = useState<string | null>(null);
  const [applying, setApplying] = useState(false);
  const lastCheckedRef = useRef<number>(0);
  const currentBuildRef = useRef<string>(getCurrentBuildId());

  const checkRemoteVersion = useCallback(async (force = false) => {
    const now = Date.now();
    if (!force && now - lastCheckedRef.current < FOCUS_CHECK_INTERVAL_MS) {
      return;
    }
    lastCheckedRef.current = now;
    try {
      const resp = await fetch(`/version.json?t=${now}`, { cache: "no-store" });
      if (!resp.ok) return;
      const data = (await resp.json()) as { build_id?: string };
      const nextId = typeof data?.build_id === "string" ? data.build_id.trim() : "";
      if (!nextId) return;
      if (!currentBuildRef.current) {
        currentBuildRef.current = nextId;
        return;
      }
      if (nextId !== currentBuildRef.current) {
        setRemoteBuildId(nextId);
        setUpdateAvailable(true);
      }
    } catch {
      // ignore offline / transient errors
    }
  }, []);

  const handleApplyNow = useCallback(async () => {
    setApplying(true);
    try {
      if (typeof caches !== "undefined") {
        const keys = await caches.keys();
        await Promise.all(keys.map((k) => caches.delete(k)));
      }
    } catch {
      // ignore
    }
    window.location.reload();
  }, []);

  useEffect(() => {
    if (typeof window === "undefined") return;

    // Seed initial build_id if not defined at compile time
    if (!currentBuildRef.current) {
      void checkRemoteVersion(true);
    }

    const onVisibilityOrFocus = () => {
      if (document.visibilityState === "hidden") return;
      void checkRemoteVersion(false);
    };

    const onWsFrontendUpdated = () => {
      void checkRemoteVersion(true);
    };

    const onVitePreloadError = (event: Event) => {
      event.preventDefault();
      setUpdateAvailable(true);
    };

    const onUnhandledRejection = (event: PromiseRejectionEvent) => {
      const reason = event.reason;
      const msg = reason instanceof Error ? reason.message : String(reason ?? "");
      if (isStaleChunkError(msg)) {
        event.preventDefault();
        // Auto-reload at most once per 60s, otherwise show the banner cleanly
        try {
          const lastReload = Number(window.sessionStorage.getItem(CHUNK_RELOAD_GUARD_KEY) || "0");
          if (Date.now() - lastReload > 60_000) {
            window.sessionStorage.setItem(CHUNK_RELOAD_GUARD_KEY, String(Date.now()));
            setUpdateAvailable(true);
            return;
          }
        } catch {
          // ignore
        }
        setUpdateAvailable(true);
      }
    };

    window.addEventListener("focus", onVisibilityOrFocus);
    document.addEventListener("visibilitychange", onVisibilityOrFocus);
    window.addEventListener("ht:frontend-updated", onWsFrontendUpdated);
    window.addEventListener("vite:preloadError", onVitePreloadError);
    window.addEventListener("unhandledrejection", onUnhandledRejection);

    return () => {
      window.removeEventListener("focus", onVisibilityOrFocus);
      document.removeEventListener("visibilitychange", onVisibilityOrFocus);
      window.removeEventListener("ht:frontend-updated", onWsFrontendUpdated);
      window.removeEventListener("vite:preloadError", onVitePreloadError);
      window.removeEventListener("unhandledrejection", onUnhandledRejection);
    };
  }, [checkRemoteVersion]);

  if (!updateAvailable) return null;
  if (remoteBuildId && dismissedBuildId === remoteBuildId) return null;

  return (
    <div
      role="status"
      className="fixed top-2 left-1/2 z-[9995] flex -translate-x-1/2 items-center gap-3 rounded-[4px] border border-[var(--color-primary)] bg-[var(--bg-surface)] px-3 py-1.5 text-[12px] text-[var(--text-primary)]"
    >
      <span className="font-medium">Доступно обновление интерфейса</span>
      <button
        type="button"
        disabled={applying}
        onClick={() => void handleApplyNow()}
        className="ht-pressable inline-flex h-6 items-center gap-1 rounded-[4px] bg-[var(--color-primary)] px-2.5 text-[11px] font-semibold text-white hover:opacity-90 disabled:opacity-60"
      >
        <RefreshCw className={`size-3 ${applying ? "animate-spin" : ""}`} />
        <span>Применить сейчас</span>
      </button>
      <button
        type="button"
        aria-label="Скрыть уведомление об обновлении"
        onClick={() => {
          setDismissedBuildId(remoteBuildId ?? "dismissed");
          setUpdateAvailable(false);
        }}
        className="inline-flex size-5 items-center justify-center rounded-[2px] text-[var(--text-secondary)] hover:bg-[var(--bg-toolbar)] hover:text-[var(--text-primary)]"
      >
        <X className="size-3.5" />
      </button>
    </div>
  );
}
