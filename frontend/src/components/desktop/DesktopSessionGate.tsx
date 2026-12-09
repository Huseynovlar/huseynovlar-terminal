import { type ReactNode, useEffect, useRef, useState } from "react";

import { authApi, clearAccessToken, getAccessToken, setAccessToken } from "@/framework/api-client";
import { useTerminalStore } from "@/framework/terminal-store";
import { desktopTransportCoordinator } from "@/services/desktopTransportCoordinator";
import {
  focusMainWindow,
  getDesktopRefreshToken,
  getDesktopSessionState,
  getDesktopWindowLabel,
  isTauriDesktop,
  listenTauriEvent,
  restoreLockedDesktopSession,
  syncDesktopToken,
  type DesktopSessionState,
} from "@/services/tauriBridge";

/** Hold route mounting until the desktop process has supplied the session to this WebView. */
export function DesktopSessionGate({ children }: { children: ReactNode }) {
  const [ready, setReady] = useState(false);
  const [secondaryLocked, setSecondaryLocked] = useState(false);
  const revisionRef = useRef(-1);

  useEffect(() => {
    if (!isTauriDesktop()) {
      setReady(true);
      return;
    }
    let active = true;
    const unlisteners: Array<() => void> = [];
    let label = "unknown";

    const applyState = (state: DesktopSessionState, initial = false) => {
      if (!active) return;
      if (state.revision < revisionRef.current) return;
      revisionRef.current = state.revision;
      desktopTransportCoordinator.setSessionGateState(state.authenticated, state.is_locked);

      const localToken = getAccessToken();
      if (state.authenticated && state.token) {
        if (localToken !== state.token) setAccessToken(state.token);
      } else if (initial && !state.authenticated && localToken && label === "main") {
        // The shell verifies this retained token with the backend before restoring it in Rust.
      } else if (!state.authenticated) {
        clearAccessToken();
      }

      useTerminalStore.setState({
        screenLocked: state.is_locked,
        privacyMode: state.privacy_mode,
        ...(state.authenticated ? {} : { cachedUser: null, livePortfolio: null }),
      });
      setSecondaryLocked(label !== "main" && (state.is_locked || !state.authenticated));
      setReady(true);
      if (
        !state.authenticated &&
        !(initial && localToken && label === "main") &&
        label === "main" &&
        !window.location.pathname.startsWith("/auth")
      ) {
        window.location.replace("/auth/v2/login");
      }
    };

    const tryColdStartKeychainRestore = async (): Promise<DesktopSessionState | null> => {
      try {
        const persisted = await getDesktopRefreshToken();
        if (!persisted) return null;
        const freshToken = await authApi.refresh();
        if (!freshToken) return null;
        // Cold-start App Lock (BUG-11 7.1): always open directly onto LockScreenOverlay (Touch ID / password)
        // when restoring a persisted Keychain session, unless explicitly disabled.
        const lockDisabled =
          typeof window !== "undefined" && window.localStorage.getItem("ht_lock_on_startup") === "0";
        if (!lockDisabled) {
          const lockedState = await restoreLockedDesktopSession(freshToken).catch(() => null);
          if (lockedState) return lockedState;
        }
        await syncDesktopToken(freshToken);
        return await getDesktopSessionState().catch(() => null);
      } catch {
        return null;
      }
    };

    void (async () => {
      label = await getDesktopWindowLabel().catch(() => "unknown");
      void desktopTransportCoordinator.init();

      // Subscribe first, then read; a lock/logout during boot cannot be missed.
      unlisteners.push(
        await listenTauriEvent<Omit<DesktopSessionState, "token">>(
          "desktop:session-state-changed",
          (payload) => {
            if (payload && typeof payload.revision === "number" && payload.revision >= revisionRef.current) {
              if (payload.is_locked || !payload.authenticated) {
                applyState({ ...payload, token: null });
                return;
              }
            }
            void getDesktopSessionState().then((full) => applyState(full)).catch(() => {});
          },
        ),
      );

      unlisteners.push(
        await listenTauriEvent<{
          locked: boolean;
          authenticated: boolean;
          revision: number;
          privacy_mode?: boolean;
        }>("desktop:lock-state-changed", (payload) => {
          if (!active || !payload) return;
          desktopTransportCoordinator.setSessionGateState(payload.authenticated, payload.locked);
          if (payload.locked || !payload.authenticated) {
            applyState({
              revision: payload.revision,
              authenticated: payload.authenticated,
              is_locked: payload.locked,
              privacy_mode: payload.privacy_mode ?? useTerminalStore.getState().privacyMode,
              token: null,
            });
          } else {
            void getDesktopSessionState().then((full) => applyState(full)).catch(() => {});
          }
        }),
      );

      if (!active) {
        for (const u of unlisteners) u();
        return;
      }

      const initialState = await getDesktopSessionState().catch(() => null);
      if (!active) return;

      if (!initialState) {
        setReady(true);
        return;
      }

      // Cold-start Keychain persistence on main window: restore session before routing to /login
      if (label === "main" && !initialState.authenticated && !getAccessToken()) {
        const restored = await tryColdStartKeychainRestore();
        if (!active) return;
        if (restored && restored.authenticated) {
          applyState(restored, true);
          if (window.location.pathname.startsWith("/auth")) {
            window.location.replace("/dashboard");
          }
          return;
        }
      }

      applyState(initialState, true);
    })();
    return () => {
      active = false;
      for (const u of unlisteners) u();
    };
  }, []);

  if (!ready) return <div className="min-h-dvh bg-[var(--bg-workspace)]" />;
  if (secondaryLocked) {
    return (
      <div className="flex min-h-dvh items-center justify-center bg-[var(--bg-workspace)] p-5 text-center text-[var(--text-primary)]">
        <div className="max-w-sm space-y-3 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 text-sm">
          <div>Терминал заблокирован. Пройдите авторизацию в основном окне.</div>
          <button
            type="button"
            onClick={() => void focusMainWindow()}
            className="inline-flex h-8 items-center justify-center rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-3 text-xs font-medium text-[var(--text-primary)] hover:border-[var(--color-primary)]"
          >
            Перейти в основное окно
          </button>
        </div>
      </div>
    );
  }
  return <>{children}</>;
}
