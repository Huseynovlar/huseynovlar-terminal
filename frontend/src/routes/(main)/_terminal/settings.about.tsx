import { useEffect, useState } from "react";

import { createFileRoute } from "@tanstack/react-router";
import { ArrowUpCircle, CheckCircle2, Monitor, RefreshCw } from "lucide-react";

import { AppLogo } from "@/components/app-logo";
import { PageHeader } from "@/components/core";
import { ChangelogViewer } from "@/components/pro/ChangelogViewer";
import { notify } from "@/components/ui/toast";
import { APP_CONFIG } from "@/config/app-config";
import {
  checkDesktopUpdate,
  compareSemver,
  getInstalledDesktopVersion,
  isTauriDesktop,
} from "@/services/tauriBridge";

export const Route = createFileRoute("/(main)/_terminal/settings/about")({
  component: AboutAppPage,
});

function AboutAppPage() {
  const isDesktop = isTauriDesktop();
  const [installedVersion, setInstalledVersion] = useState<string | null>(
    isDesktop ? null : APP_CONFIG.version.replace(/^v/i, ""),
  );
  const [latestVersion, setLatestVersion] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const [updateStatus, setUpdateStatus] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    if (isDesktop) {
      void getInstalledDesktopVersion().then((ver) => {
        if (active) setInstalledVersion(ver ?? APP_CONFIG.version.replace(/^v/i, ""));
      });
    }
    fetch("/downloads/latest.json", { cache: "no-store" })
      .then((res) =>
        res.ok
          ? res.json()
          : fetch("/api/v1/pro/releases/latest.json", { cache: "no-store" }).then((r) => (r.ok ? r.json() : null)),
      )
      .then((data) => {
        if (active && data?.version) {
          setLatestVersion(String(data.version).replace(/^v/i, ""));
        }
      })
      .catch(() => {
        // Ignore network errors on passive manifest check
      });
    return () => {
      active = false;
    };
  }, [isDesktop]);

  const currentVer = installedVersion ?? (isDesktop ? "…" : APP_CONFIG.version.replace(/^v/i, ""));
  const hasUpdate = Boolean(
    isDesktop && installedVersion && latestVersion && compareSemver(installedVersion, latestVersion) < 0,
  );

  const handleCheckUpdate = async () => {
    setChecking(true);
    setUpdateStatus(null);
    try {
      const localVer = (await getInstalledDesktopVersion()) ?? installedVersion ?? APP_CONFIG.version.replace(/^v/i, "");
      setInstalledVersion(localVer);
      const info = await checkDesktopUpdate();
      const remoteVer = info?.version?.replace(/^v/i, "") ?? latestVersion;
      if (remoteVer) setLatestVersion(remoteVer);
      if (remoteVer && compareSemver(localVer, remoteVer) < 0) {
        setUpdateStatus(`Доступна версия v${remoteVer} (установлена v${localVer})`);
        window.dispatchEvent(new CustomEvent("ht:check-updates"));
      } else {
        setUpdateStatus(`Установлена актуальная версия v${localVer}`);
        notify.success("Обновлений нет", `Версия v${localVer} актуальна`);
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
      <PageHeader showBack backTo="/settings" title="О приложении" badge={`v${currentVer}`} />

      <div className="grid grid-cols-1 gap-3 lg:grid-cols-12">
        <div className="space-y-3 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 lg:col-span-5">
          <div className="flex items-center gap-3">
            <AppLogo className="size-9 shrink-0 text-[var(--text-primary)]" />
            <div>
              <h2 className="text-[16px] font-semibold text-[var(--text-primary)]">{APP_CONFIG.name}</h2>
              <p className="text-[12px] text-[var(--text-secondary)]">© 2026 Haji Huseynov</p>
            </div>
          </div>

          <div className="divide-y divide-[var(--border-subtle)] rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] text-[12px]">
            <div className="flex items-center justify-between px-3 py-2">
              <span className="text-[var(--text-secondary)]">Текущая установленная версия</span>
              <span className="font-mono font-semibold tabular-nums text-[var(--text-primary)]">v{currentVer}</span>
            </div>
            {latestVersion ? (
              <div className="flex items-center justify-between px-3 py-2">
                <span className="text-[var(--text-secondary)]">Доступная версия</span>
                <span
                  className={`font-mono font-semibold tabular-nums ${
                    hasUpdate ? "text-[var(--color-primary)]" : "text-[var(--color-profit)]"
                  }`}
                >
                  v{latestVersion}
                </span>
              </div>
            ) : null}
            <div className="flex items-center justify-between px-3 py-2">
              <span className="text-[var(--text-secondary)]">Тип клиента</span>
              <span className="inline-flex items-center gap-1.5 font-medium text-[var(--text-primary)]">
                <Monitor className="size-3.5 text-[var(--color-primary)]" />
                {isDesktop ? "Приложение для компьютера" : "Веб-версия"}
              </span>
            </div>
            <div className="flex items-center justify-between px-3 py-2">
              <span className="text-[var(--text-secondary)]">Домен</span>
              <span className="font-mono text-[var(--text-secondary)]">{APP_CONFIG.domain}</span>
            </div>
          </div>

          {isDesktop ? (
            <div className="space-y-2 pt-1">
              {hasUpdate && latestVersion ? (
                <div className="space-y-2 rounded-[4px] border border-[var(--color-primary)]/50 bg-[var(--bg-toolbar)] p-2.5">
                  <div className="flex items-center justify-between text-[11px]">
                    <span className="font-medium text-[var(--text-primary)]">Доступно обновление</span>
                    <span className="font-mono tabular-nums text-[var(--color-primary)]">
                      v{installedVersion} → v{latestVersion}
                    </span>
                  </div>
                  <button
                    type="button"
                    disabled={checking}
                    onClick={() => void handleCheckUpdate()}
                    className="ht-pressable inline-flex h-8 w-full items-center justify-center gap-2 rounded-[4px] border border-[var(--color-primary)] bg-[var(--color-primary)] px-3 text-[12px] font-medium text-white disabled:opacity-50"
                  >
                    <ArrowUpCircle className="size-3.5" />
                    <span>Обновить до v{latestVersion}</span>
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  disabled={checking}
                  onClick={() => void handleCheckUpdate()}
                  className="ht-pressable inline-flex h-8 w-full items-center justify-center gap-2 rounded-[4px] border border-[var(--color-primary)] bg-[var(--color-primary)] px-3 text-[12px] font-medium text-white disabled:opacity-50"
                >
                  <RefreshCw className={`size-3.5 ${checking ? "animate-spin" : ""}`} />
                  <span>{checking ? "Проверка обновлений…" : "Проверить обновления"}</span>
                </button>
              )}
              {updateStatus ? (
                <div className="flex items-center gap-1.5 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-2.5 py-1.5 text-[11px] text-[var(--text-secondary)]">
                  <CheckCircle2 className="size-3.5 text-[var(--color-profit)]" />
                  <span>{updateStatus}</span>
                </div>
              ) : null}
            </div>
          ) : null}
        </div>

        <div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 lg:col-span-7">
          <ChangelogViewer />
        </div>
      </div>
    </div>
  );
}
