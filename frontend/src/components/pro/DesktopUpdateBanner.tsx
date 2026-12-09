import { useEffect, useState } from "react";

import { ArrowUpCircle, Download, RefreshCw } from "lucide-react";

import { TerminalModal } from "@/components/core";
import { ChangelogViewer } from "@/components/pro/ChangelogViewer";
import { notify } from "@/components/ui/toast";
import { APP_CONFIG } from "@/config/app-config";
import {
  checkDesktopUpdate,
  compareSemver,
  getInstalledDesktopVersion,
  isTauriDesktop,
  type DesktopUpdateInfo,
} from "@/services/tauriBridge";

/**
 * Compact Header update badge (`↑ Обновление vX.Y.Z`) rendered ONLY when a newer desktop
 * version is available in Tauri v2 (`isTauriDesktop()`). Clicking opens an opaque `<TerminalModal />`
 * with the 3-language Changelog, progress bar, and native Tauri updater installation.
 */
export function DesktopUpdateBanner() {
  const [update, setUpdate] = useState<DesktopUpdateInfo | null>(null);
  const [modalOpen, setModalOpen] = useState(false);
  const [installing, setInstalling] = useState(false);
  const [progress, setProgress] = useState(0);

  useEffect(() => {
    if (!isTauriDesktop()) return;
    let cancelled = false;

    const runCheck = async (notifyIfUpToDate = false) => {
      const [localVer, info] = await Promise.all([getInstalledDesktopVersion(), checkDesktopUpdate()]);
      if (cancelled) return;
      const installed = localVer ?? APP_CONFIG.version.replace(/^v/i, "");
      if (info && compareSemver(installed, info.version) < 0) {
        setUpdate(info);
        if (notifyIfUpToDate) setModalOpen(true);
      } else if (notifyIfUpToDate) {
        notify.success("Обновлений нет", `Установлена актуальная версия v${installed}`);
      }
    };

    void runCheck(false);
    const id = window.setInterval(() => void runCheck(false), 4 * 60 * 60 * 1000);
    const onManualCheck = () => void runCheck(true);
    window.addEventListener("ht:check-updates", onManualCheck);

    return () => {
      cancelled = true;
      window.clearInterval(id);
      window.removeEventListener("ht:check-updates", onManualCheck);
    };
  }, []);

  if (!update) return null;

  const handleInstall = async () => {
    if (installing) return;
    setInstalling(true);
    setProgress(12);
    try {
      const invoke = (
        window as unknown as {
          __TAURI_INTERNALS__?: { invoke?: <T>(cmd: string, args?: Record<string, unknown>) => Promise<T> };
        }
      ).__TAURI_INTERNALS__?.invoke;

      const ticker = window.setInterval(() => {
        setProgress((p) => Math.min(92, p + 14));
      }, 400);

      try {
        if (invoke) {
          await invoke("plugin:updater|download_and_install");
        }
        setProgress(100);
      } finally {
        window.clearInterval(ticker);
      }
    } catch (err) {
      setInstalling(false);
      setProgress(0);
      notify.error("Ошибка обновления", err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <>
      <button
        type="button"
        onClick={() => setModalOpen(true)}
        className="ht-pressable inline-flex h-[var(--control-sm)] items-center gap-1.5 rounded-[4px] border border-[var(--color-primary)] bg-[var(--bg-toolbar)] px-2 font-mono text-[10.5px] font-semibold text-[var(--color-primary)] hover:bg-[var(--color-primary)] hover:text-white"
        title={`Доступно обновление v${update.version}`}
      >
        <ArrowUpCircle className="size-3.5" />
        <span>↑ Обновление v{update.version}</span>
      </button>

      <TerminalModal
        open={modalOpen}
        onClose={installing ? () => undefined : () => setModalOpen(false)}
        size="lg"
        title={`Доступно обновление v${update.version}`}
        icon={<Download className="size-4 text-[var(--color-primary)]" />}
        closeOnOverlayClick={!installing}
        closeOnEscape={!installing}
        footer={
          <>
            <button
              type="button"
              disabled={installing}
              onClick={() => setModalOpen(false)}
              className="ht-pressable h-8 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 text-[12px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] disabled:opacity-50"
            >
              Позже
            </button>
            <button
              type="button"
              disabled={installing}
              onClick={() => void handleInstall()}
              className="ht-pressable inline-flex h-8 items-center gap-1.5 rounded-[4px] border border-[var(--color-primary)] bg-[var(--color-primary)] px-3 text-[12px] font-medium text-white hover:opacity-90 disabled:opacity-55"
            >
              <RefreshCw className={`size-3.5 ${installing ? "animate-spin" : ""}`} />
              <span>{installing ? `Загрузка ${progress}%…` : "Обновить и перезапустить"}</span>
            </button>
          </>
        }
      >
        <div className="space-y-3">
          {installing ? (
            <div className="space-y-1.5 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-3">
              <div className="flex items-center justify-between font-mono text-[11px] text-[var(--text-secondary)]">
                <span>Загрузка и проверка подписи Ed25519…</span>
                <span className="tabular-nums">{progress}%</span>
              </div>
              <div className="h-1.5 w-full overflow-hidden rounded-[2px] bg-[var(--bg-toolbar)]">
                <div
                  className="ht-bar-fill h-full bg-[var(--color-primary)] transition-[width] duration-[var(--motion-fast)]"
                  style={{ width: `${progress}%` }}
                />
              </div>
            </div>
          ) : null}
          <ChangelogViewer compact />
        </div>
      </TerminalModal>
    </>
  );
}
