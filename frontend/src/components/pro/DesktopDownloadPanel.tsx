import { useEffect, useMemo, useState } from "react";

import { useNavigate } from "@tanstack/react-router";
import { CheckCircle2, ChevronRight, Download, Laptop, Monitor, RefreshCw, ShieldCheck } from "lucide-react";

import { notify } from "@/components/ui/toast";
import { APP_CONFIG } from "@/config/app-config";
import {
  checkDesktopUpdate,
  compareSemver,
  getCloseToTray,
  getInstalledDesktopVersion,
  isTauriDesktop,
  listenTauriEvent,
  setCloseToTray,
  setNativeKeepAwake,
  type TraySyncState,
} from "@/services/tauriBridge";

interface ReleaseManifest {
  version: string;
  downloads?: {
    macos_pkg?: string;
    windows_nsis?: string;
    linux_deb?: string;
  };
}

function detectUserOs(): "macos" | "windows" | "linux" {
  if (typeof navigator === "undefined") return "macos";
  const ua = navigator.userAgent.toLowerCase();
  if (ua.includes("win")) return "windows";
  if (ua.includes("mac")) return "macos";
  return "linux";
}

export function DesktopDownloadPanel() {
  const navigate = useNavigate();
  const [manifest, setManifest] = useState<ReleaseManifest>({ version: APP_CONFIG.version });
  const [installedVersion, setInstalledVersion] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const [closeToTray, setCloseToTrayState] = useState(false);
  const [keepAwake, setKeepAwakeState] = useState(false);
  const userOs = useMemo(() => detectUserOs(), []);
  const inDesktop = isTauriDesktop();

  useEffect(() => {
    if (!inDesktop) return;
    let active = true;
    void getInstalledDesktopVersion().then((ver) => {
      if (active) setInstalledVersion(ver ?? APP_CONFIG.version.replace(/^v/i, ""));
    });
    void getCloseToTray().then(setCloseToTrayState);
    let unlisten: (() => void) | undefined;
    void listenTauriEvent<TraySyncState>("tray:state-sync", (st) => {
      if (st && typeof st.keep_awake === "boolean") {
        setKeepAwakeState(st.keep_awake);
      }
    }).then((fn) => {
      unlisten = fn;
    });
    return () => {
      active = false;
      unlisten?.();
    };
  }, [inDesktop]);

  useEffect(() => {
    fetch("/downloads/latest.json", { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : fetch("/api/v1/pro/releases/latest.json").then((r) => (r.ok ? r.json() : null))))
      .then((res) => {
        if (res?.version) setManifest(res as ReleaseManifest);
      })
      .catch(() => {
        // fallback to APP_CONFIG.version
      });
  }, []);

  const version = (manifest.version || APP_CONFIG.version).replace(/^v/i, "");
  const hasUpdate = Boolean(inDesktop && installedVersion && compareSemver(installedVersion, version) < 0);
  const dl = manifest.downloads ?? {
    macos_pkg: `/downloads/Huseynovlar.Terminal_${version}_aarch64.pkg`,
    windows_nsis: `/downloads/Huseynovlar.Terminal_${version}_x64-setup.exe`,
    linux_deb: `/downloads/Huseynovlar.Terminal_${version}_amd64.deb`,
  };
  const macosPkgUrl =
    dl.macos_pkg && !dl.macos_pkg.toLowerCase().endsWith(".dmg")
      ? dl.macos_pkg
      : `/downloads/Huseynovlar.Terminal_${version}_aarch64.pkg`;

  const handleCheckUpdate = async () => {
    setChecking(true);
    try {
      const localVer = (await getInstalledDesktopVersion()) ?? installedVersion ?? APP_CONFIG.version.replace(/^v/i, "");
      setInstalledVersion(localVer);
      const info = await checkDesktopUpdate();
      const targetVer = info?.version?.replace(/^v/i, "") ?? version;
      if (compareSemver(localVer, targetVer) < 0) {
        window.dispatchEvent(new CustomEvent("ht:check-updates"));
      } else {
        notify.success("Обновлений нет", `Установлена актуальная версия v${localVer}`);
      }
    } catch (err) {
      notify.error("Ошибка проверки", err instanceof Error ? err.message : String(err));
    } finally {
      setChecking(false);
    }
  };

  const platforms = [
    {
      id: "macos" as const,
      title: "macOS (Apple Silicon M1–M4)",
      files: "Установщик .pkg (автоустановка в «Программы» и автозапуск)",
      badge: "macOS 12+",
      url: macosPkgUrl,
      recommended: userOs === "macos",
    },
    {
      id: "windows" as const,
      title: "Windows 10 / 11 (64-bit)",
      files: "Мастер-установщик для Windows (.exe, RU/EN/AZ)",
      badge: "x64",
      url: dl.windows_nsis ?? `/downloads/Huseynovlar.Terminal_${version}_x64-setup.exe`,
      recommended: userOs === "windows",
    },
    {
      id: "linux" as const,
      title: "Linux (Ubuntu / Debian)",
      files: "Пакет .deb и .AppImage",
      badge: "x86_64",
      url: dl.linux_deb ?? `/downloads/Huseynovlar.Terminal_${version}_amd64.deb`,
      recommended: userOs === "linux",
    },
  ];

  return (
    <div className="space-y-4 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] pb-2.5">
        <div className="flex items-center gap-2">
          <Monitor className="size-4 text-[var(--color-primary)]" />
          <div>
            <div className="text-[12px] font-semibold uppercase tracking-[0.06em] text-[var(--text-primary)]">
              Приложение для компьютера — Huseynovlar Terminal
            </div>
            <div className="text-[11px] text-[var(--text-secondary)]">
              Touch ID / Windows Hello, поддержка 4 мониторов, мини-окно и автоматические обновления
            </div>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <span className="rounded-[2px] border border-[var(--color-primary)]/40 bg-[var(--bg-toolbar)] px-2 py-0.5 font-mono text-[11px] font-bold text-[var(--color-primary)]">
            Доступна v{version}
          </span>
          {inDesktop ? (
            <span
              className={`inline-flex items-center gap-1 rounded-[2px] border px-2 py-0.5 font-mono text-[10px] font-semibold ${
                hasUpdate
                  ? "border-[var(--color-warning)]/40 bg-[var(--bg-toolbar)] text-[var(--color-warning)]"
                  : "border-[var(--color-profit)]/40 bg-[var(--bg-flash-up)] text-[var(--color-profit)]"
              }`}
            >
              <CheckCircle2 className="size-3" /> Установлена v{installedVersion ?? "…"}
            </span>
          ) : null}
        </div>
      </div>

      {inDesktop ? (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] p-3">
            <div className="text-[12px] text-[var(--text-secondary)]">
              {hasUpdate
                ? `Установлена v${installedVersion} · доступна v${version}`
                : `Вы используете нативный клиент Huseynovlar Terminal v${installedVersion ?? "…"}.`}
            </div>
            <button
              type="button"
              disabled={checking}
              onClick={() => void handleCheckUpdate()}
              className="ht-pressable inline-flex h-8 items-center gap-1.5 rounded-[4px] border border-[var(--color-primary)] bg-[var(--color-primary)] px-3 text-[11.5px] font-medium text-white disabled:opacity-55"
            >
              <RefreshCw className={`size-3.5 ${checking ? "animate-spin" : ""}`} />
              <span>
                {checking ? "Проверка…" : hasUpdate ? `Обновить до v${version}` : "Проверить обновления"}
              </span>
            </button>
          </div>

          <div className="grid grid-cols-1 gap-2 md:grid-cols-2">
            <label className="flex cursor-pointer items-center justify-between gap-3 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-3 py-2.5 text-[12px]">
              <div>
                <div className="font-medium text-[var(--text-primary)]">Сворачивать в трей при закрытии окна</div>
                <div className="text-[11px] text-[var(--text-secondary)]">
                  Если выключено (по умолчанию) — закрытие последнего окна по «×» полностью завершает приложение.
                </div>
              </div>
              <input
                type="checkbox"
                checked={closeToTray}
                onChange={(e) => {
                  const next = e.target.checked;
                  setCloseToTrayState(next);
                  try {
                    window.localStorage.setItem("ht_close_to_tray_v1", next ? "1" : "0");
                  } catch {
                    // ignore
                  }
                  void setCloseToTray(next);
                }}
                className="size-4 accent-[var(--color-primary)]"
              />
            </label>

            <label className="flex cursor-pointer items-center justify-between gap-3 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-3 py-2.5 text-[12px]">
              <div>
                <div className="font-medium text-[var(--text-primary)]">Не гасить экран (Keep Awake)</div>
                <div className="text-[11px] text-[var(--text-secondary)]">
                  Синхронизировано с системным треем и верхним меню macOS (Alt+L).
                </div>
              </div>
              <input
                type="checkbox"
                checked={keepAwake}
                onChange={(e) => {
                  const next = e.target.checked;
                  setKeepAwakeState(next);
                  void setNativeKeepAwake(next);
                }}
                className="size-4 accent-[var(--color-primary)]"
              />
            </label>
          </div>
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
          {platforms.map((p) => (
            <div
              key={p.id}
              className={`flex flex-col justify-between rounded-[4px] border p-3.5 ${
                p.recommended
                  ? "border-[var(--color-primary)] bg-[var(--bg-toolbar)]"
                  : "border-[var(--border-subtle)] bg-[var(--bg-workspace)]"
              }`}
            >
              <div>
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 text-[12px] font-semibold text-[var(--text-primary)]">
                    <Laptop className="size-3.5 text-[var(--color-primary)]" />
                    {p.title}
                  </div>
                  <span className="rounded-[2px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-0.5 font-mono text-[9.5px] text-[var(--text-secondary)]">
                    {p.badge}
                  </span>
                </div>
                <p className="mt-1.5 text-[11px] text-[var(--text-secondary)]">{p.files}</p>
              </div>

              <a
                href={p.url}
                download
                className={`ht-pressable mt-3 inline-flex h-8 items-center justify-center gap-1.5 rounded-[4px] px-3 text-[11.5px] font-semibold ${
                  p.recommended
                    ? "bg-[var(--color-primary)] text-white hover:opacity-90"
                    : "border border-[var(--border-active)] bg-[var(--bg-surface)] text-[var(--text-primary)] hover:border-[var(--color-primary)]"
                }`}
              >
                <Download className="size-3.5" />
                <span>{p.recommended ? "Скачать для вашей ОС" : "Скачать установщик"}</span>
              </a>
            </div>
          ))}
        </div>
      )}

      <div className="flex flex-wrap items-center justify-between gap-2 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-3 py-2 text-[11px] text-[var(--text-secondary)]">
        <div className="flex items-center gap-2">
          <ShieldCheck className="size-4 shrink-0 text-[var(--color-profit)]" />
          <span>Прямая раздача релизов с сервера терминала с цифровой подписью.</span>
        </div>
        <button
          type="button"
          onClick={() => void navigate({ to: "/settings/about" as never })}
          className="ht-pressable inline-flex items-center gap-1 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-primary)] hover:border-[var(--color-primary)] hover:text-[var(--color-primary)]"
        >
          <span>История версий и «О приложении»</span>
          <ChevronRight className="size-3.5" />
        </button>
      </div>
    </div>
  );
}
