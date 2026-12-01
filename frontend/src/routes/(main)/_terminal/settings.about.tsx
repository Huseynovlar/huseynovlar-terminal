import { useState } from "react";

import { createFileRoute } from "@tanstack/react-router";
import { CheckCircle2, Monitor, RefreshCw } from "lucide-react";

import { AppLogo } from "@/components/app-logo";
import { PageHeader } from "@/components/core";
import { ChangelogViewer } from "@/components/pro/ChangelogViewer";
import { notify } from "@/components/ui/toast";
import { APP_CONFIG } from "@/config/app-config";
import { checkDesktopUpdate, isTauriDesktop } from "@/services/tauriBridge";

export const Route = createFileRoute("/(main)/_terminal/settings/about")({
  component: AboutAppPage,
});

function AboutAppPage() {
  const isDesktop = isTauriDesktop();
  const [checking, setChecking] = useState(false);
  const [updateStatus, setUpdateStatus] = useState<string | null>(null);

  const handleCheckUpdate = async () => {
    setChecking(true);
    setUpdateStatus(null);
    try {
      const info = await checkDesktopUpdate();
      if (info && info.version.replace(/^v/, "") !== APP_CONFIG.version.replace(/^v/, "")) {
        setUpdateStatus(`Доступна версия v${info.version}`);
        window.dispatchEvent(new CustomEvent("ht:check-updates"));
      } else {
        setUpdateStatus(`Установлена актуальная версия v${APP_CONFIG.version}`);
        notify.success("Обновлений нет", `Версия v${APP_CONFIG.version} актуальна`);
      }
    } catch (err) {
      setUpdateStatus("Не удалось проверить обновления");
      notify.error("Ошибка проверки", err instanceof Error ? err.message : String(err));
    } finally {
      setChecking(false);
    }
  };

  return (
    <div className="space-y-3">
      <PageHeader showBack backTo="/settings" title="О приложении" badge={`v${APP_CONFIG.version}`} />

      <div className="grid grid-cols-1 gap-3 lg:grid-cols-12">
        <div className="space-y-3 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-4 lg:col-span-5">
          <div className="flex items-center gap-3">
            <div className="flex size-12 items-center justify-center rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)]">
              <AppLogo className="size-7" />
            </div>
            <div>
              <h2 className="text-[16px] font-semibold text-[var(--text-primary)]">{APP_CONFIG.name}</h2>
              <p className="text-[12px] text-[var(--text-muted)]">© 2026 Haji Huseynov</p>
            </div>
          </div>

          <div className="divide-y divide-[var(--border-subtle)] rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[12px]">
            <div className="flex items-center justify-between px-3 py-2">
              <span className="text-[var(--text-muted)]">Версия</span>
              <span className="font-mono font-semibold text-[var(--text-primary)]">v{APP_CONFIG.version}</span>
            </div>
            <div className="flex items-center justify-between px-3 py-2">
              <span className="text-[var(--text-muted)]">Тип клиента</span>
              <span className="inline-flex items-center gap-1.5 font-mono font-semibold text-[var(--text-primary)]">
                <Monitor className="size-3.5 text-[var(--accent-blue)]" />
                {isDesktop ? "Desktop App (Tauri v2)" : "Web"}
              </span>
            </div>
            <div className="flex items-center justify-between px-3 py-2">
              <span className="text-[var(--text-muted)]">Домен</span>
              <span className="font-mono text-[var(--text-secondary)]">{APP_CONFIG.domain}</span>
            </div>
          </div>

          {isDesktop ? (
            <div className="space-y-2 pt-1">
              <button
                type="button"
                disabled={checking}
                onClick={() => void handleCheckUpdate()}
                className="ht-pressable inline-flex h-8 w-full items-center justify-center gap-2 rounded-[4px] border border-[var(--accent-blue)] bg-[var(--accent-blue)] px-3 text-[12px] font-medium text-white disabled:opacity-50"
              >
                <RefreshCw className={`size-3.5 ${checking ? "animate-spin" : ""}`} />
                <span>{checking ? "Проверка обновлений…" : "Проверить обновления"}</span>
              </button>
              {updateStatus ? (
                <div className="flex items-center gap-1.5 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 py-1.5 text-[11px] text-[var(--text-secondary)]">
                  <CheckCircle2 className="size-3.5 text-[var(--bull)]" />
                  <span>{updateStatus}</span>
                </div>
              ) : null}
            </div>
          ) : null}
        </div>

        <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-panel)] p-4 lg:col-span-7">
          <ChangelogViewer />
        </div>
      </div>
    </div>
  );
}
