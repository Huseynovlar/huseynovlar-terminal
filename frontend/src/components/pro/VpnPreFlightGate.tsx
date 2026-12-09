import { useCallback, useEffect, useState } from "react";

import { RefreshCw } from "lucide-react";

import { AppLogo } from "@/components/app-logo";
import { soundEngine } from "@/framework/sound-engine";
import { checkVpnStatus, isTauriDesktop, type VpnStatusResult } from "@/services/tauriBridge";

const SERVER_URL_KEY = "ht_desktop_server_url_v1";
const DEFAULT_SERVER_URL = "https://terminal.huseynovlar.org";

interface VpnPreFlightGateProps {
  onStatusChange?: (status: VpnStatusResult) => void;
}

/**
 * Redesigned strict 360px offline / VPN screen (fix-chunk-6 §7.5):
 * - System theme via CSS variables, IBM Plex Sans + Mono
 * - Heading: «Нет подключения к серверу»
 * - Raw Rust/HTTP error tucked under <details>Подробности</details>
 * - Server URL input tucked under «Изменить сервер» link
 * - Plays error_001.ogg on failure and confirmation_001.ogg on recovery
 */
export function VpnPreFlightGate({ onStatusChange }: VpnPreFlightGateProps) {
  const [status, setStatus] = useState<VpnStatusResult | null>(null);
  const [checking, setChecking] = useState(false);
  const [secondsLeft, setSecondsLeft] = useState(5);
  const [showServerInput, setShowServerInput] = useState(false);
  const [serverUrl, setServerUrl] = useState<string>(() => {
    if (typeof window === "undefined") return DEFAULT_SERVER_URL;
    return window.localStorage.getItem(SERVER_URL_KEY) || DEFAULT_SERVER_URL;
  });

  const runCheck = useCallback(async () => {
    setChecking(true);
    setSecondsLeft(5);
    try {
      const base = (serverUrl || DEFAULT_SERVER_URL).trim().replace(/\/+$/, "");
      const res = await checkVpnStatus(`${base}/healthz`);
      setStatus((prev) => {
        if (!res.connected && (!prev || prev.connected)) {
          soundEngine.play("vpnDisconnect");
        } else if (res.connected && prev && !prev.connected) {
          soundEngine.play("vpnReconnect");
        }
        return res;
      });
      onStatusChange?.(res);
    } finally {
      setChecking(false);
    }
  }, [onStatusChange, serverUrl]);

  useEffect(() => {
    if (!isTauriDesktop()) return;
    void runCheck();
  }, [runCheck]);

  useEffect(() => {
    if (!isTauriDesktop() || !status || status.connected) return;
    const id = window.setInterval(() => {
      setSecondsLeft((prev) => {
        if (prev <= 1) {
          void runCheck();
          return 5;
        }
        return prev - 1;
      });
    }, 1000);
    return () => window.clearInterval(id);
  }, [status, runCheck]);

  if (!isTauriDesktop() || !status || status.connected) {
    return null;
  }

  return (
    <div className="fixed inset-0 z-[9999] flex items-center justify-center bg-[var(--bg-workspace)] p-4 text-[var(--text-primary)]">
      <div className="ht-auth-card-enter w-[360px] max-w-full space-y-3 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5">
        <div className="flex items-center gap-2.5 border-b border-[var(--border-subtle)] pb-3">
          <AppLogo className="size-7 shrink-0" />
          <span className="text-[13px] font-semibold tracking-wide text-[var(--text-primary)]">
            Huseynovlar Terminal
          </span>
        </div>

        <div className="space-y-1">
          <h1 className="text-[15px] font-semibold text-[var(--text-primary)]">Нет подключения к серверу</h1>
          <p className="text-[12px] leading-relaxed text-[var(--text-secondary)]">
            Проверьте подключение NetBird VPN и доступность сервера терминала.
          </p>
        </div>

        <div className="flex items-center justify-between rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2.5 py-2 font-mono text-[11px] text-[var(--text-secondary)] tabular-nums">
          <span>Автоповтор</span>
          <span>{checking ? "Проверка…" : `${secondsLeft} сек`}</span>
        </div>

        <button
          type="button"
          onClick={() => void runCheck()}
          disabled={checking}
          className="ht-pressable inline-flex h-8 w-full items-center justify-center gap-1.5 rounded-[4px] border border-[var(--color-primary)] bg-[var(--color-primary)] px-3 text-[12px] font-medium text-white hover:opacity-90 disabled:opacity-55"
        >
          <RefreshCw className={`size-3.5 ${checking ? "animate-spin" : ""}`} />
          <span>Повторить сейчас</span>
        </button>

        <div className="flex items-center justify-between pt-1 text-[11px]">
          <button
            type="button"
            onClick={() => setShowServerInput((v) => !v)}
            className="text-[var(--text-secondary)] underline underline-offset-2 hover:text-[var(--text-primary)]"
          >
            Изменить сервер
          </button>
          <span className="font-mono text-[10.5px] text-[var(--text-secondary)]">
            {(() => {
              try {
                return new URL(serverUrl).host;
              } catch {
                return serverUrl;
              }
            })()}
          </span>
        </div>

        <details className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2.5 py-2 text-[11px]">
          <summary className="cursor-pointer font-medium text-[var(--text-secondary)]">Подробности</summary>
          <div className="mt-1.5 break-words font-mono text-[10.5px] text-[var(--text-secondary)] select-text">
            {status.message}
          </div>
        </details>

        <div className="ht-accordion" data-open={showServerInput ? "true" : "false"}>
          <div className="ht-accordion-inner">
            <div className="space-y-1.5 border-t border-[var(--border-subtle)] pt-3">
              <label htmlFor="vpn-server-url" className="block text-[11px] text-[var(--text-secondary)]">
                Адрес сервера терминала
              </label>
              <input
                id="vpn-server-url"
                type="url"
                value={serverUrl}
                onChange={(e) => {
                  setServerUrl(e.target.value);
                  try {
                    window.localStorage.setItem(SERVER_URL_KEY, e.target.value);
                  } catch {
                    // ignore
                  }
                }}
                className="h-8 w-full rounded-[4px] border border-[var(--border-active)] bg-[var(--bg-surface)] px-2.5 font-mono text-[11px] text-[var(--text-primary)] outline-none focus:border-[var(--color-primary)]"
              />
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
