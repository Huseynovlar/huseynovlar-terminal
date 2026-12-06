import { type ReactNode, useEffect, useRef, useState } from "react";

import { clearAccessToken, getAccessToken, setAccessToken } from "@/framework/api-client";
import { useTerminalStore } from "@/framework/terminal-store";
import {
  focusMainWindow,
  getDesktopSessionState,
  getDesktopWindowLabel,
  isTauriDesktop,
  listenTauriEvent,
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
    let unlisten: (() => void) | undefined;
    let label = "unknown";

    const applyState = (state: DesktopSessionState, initial = false) => {
      if (!active) return;
      if (state.revision < revisionRef.current) return;
      revisionRef.current = state.revision;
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

    void (async () => {
      label = await getDesktopWindowLabel().catch(() => "unknown");
      // Subscribe first, then read; a lock/logout during boot cannot be missed.
      unlisten = await listenTauriEvent<Omit<DesktopSessionState, "token">>(
        "desktop:session-state-changed",
        (payload) => {
          // Immediately reflect lock/logout/privacy before async token fetch finishes
          if (payload && typeof payload.revision === "number" && payload.revision >= revisionRef.current) {
            if (payload.is_locked || !payload.authenticated) {
              applyState({ ...payload, token: null });
              return;
            }
          }
          void getDesktopSessionState().then((full) => applyState(full)).catch(() => {});
        },
      );
      if (active) await getDesktopSessionState().then((state) => applyState(state, true)).catch(() => setReady(true));
      else unlisten?.();
    })();
    return () => {
      active = false;
      unlisten?.();
    };
  }, []);

  if (!ready) return <div className="min-h-dvh bg-[var(--bg-canvas)]" />;
  if (secondaryLocked) {
    return (
      <div className="flex min-h-dvh items-center justify-center bg-[var(--bg-canvas)] p-5 text-center text-[var(--text-primary)]">
        <div className="max-w-sm space-y-3 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-5 text-sm">
          <div>Терминал заблокирован. Пройдите авторизацию в основном окне.</div>
          <button
            type="button"
            onClick={() => void focusMainWindow()}
            className="inline-flex h-8 items-center justify-center rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 text-xs font-medium text-[var(--text-primary)] hover:border-[var(--accent-blue)]"
          >
            Перейти в основное окно
          </button>
        </div>
      </div>
    );
  }
  return <>{children}</>;
}
