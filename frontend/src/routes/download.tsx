import { useEffect, useMemo, useState } from "react";

import { createFileRoute, Link } from "@tanstack/react-router";
import { CheckCircle2, Download, Fingerprint, Laptop, Layers, Monitor, RefreshCw, ShieldCheck } from "lucide-react";

import { AppLogo } from "@/components/app-logo";
import { ChangelogViewer } from "@/components/pro/ChangelogViewer";
import { notify } from "@/components/ui/toast";
import { APP_CONFIG } from "@/config/app-config";
import { checkDesktopUpdate, isTauriDesktop } from "@/services/tauriBridge";

export const Route = createFileRoute("/download")({
  component: DownloadDesktopPage,
});

interface LatestReleaseResponse {
  version: string;
  downloads?: {
    macos_pkg?: string;
    windows_nsis?: string;
    linux_appimage?: string;
    linux_deb?: string;
  };
}

function detectOs(): "macos" | "windows" | "linux" {
  if (typeof navigator === "undefined") return "macos";
  const ua = navigator.userAgent.toLowerCase();
  if (ua.includes("win")) return "windows";
  if (ua.includes("mac")) return "macos";
  return "linux";
}

function DownloadDesktopPage() {
  const inDesktop = isTauriDesktop();
  const userOs = useMemo(() => detectOs(), []);
  const [manifest, setManifest] = useState<LatestReleaseResponse>({ version: APP_CONFIG.version });
  const [checking, setChecking] = useState(false);

  useEffect(() => {
    fetch("/downloads/latest.json", { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : fetch("/api/v1/pro/releases/latest.json").then((r) => (r.ok ? r.json() : null))))
      .then((data) => {
        if (data?.version) setManifest(data as LatestReleaseResponse);
      })
      .catch(() => {
        // fallback to APP_CONFIG.version
      });
  }, []);

  const version = manifest.version || APP_CONFIG.version;
  const dl = manifest.downloads ?? {
    macos_pkg: `/downloads/Huseynovlar.Terminal_${version}_aarch64.pkg`,
    windows_nsis: `/downloads/Huseynovlar.Terminal_${version}_x64-setup.exe`,
    linux_appimage: `/downloads/Huseynovlar.Terminal_${version}_amd64.AppImage`,
    linux_deb: `/downloads/Huseynovlar.Terminal_${version}_amd64.deb`,
  };
  const macosPkgUrl =
    dl.macos_pkg && !dl.macos_pkg.toLowerCase().endsWith(".dmg")
      ? dl.macos_pkg
      : `/downloads/Huseynovlar.Terminal_${version}_aarch64.pkg`;

  const handleCheckUpdate = async () => {
    setChecking(true);
    try {
      const { compareSemver, getInstalledDesktopVersion } = await import("@/services/tauriBridge");
      const localVer = (await getInstalledDesktopVersion()) ?? APP_CONFIG.version.replace(/^v/i, "");
      const info = await checkDesktopUpdate();
      const targetVer = info?.version?.replace(/^v/i, "") ?? version.replace(/^v/i, "");
      if (compareSemver(localVer, targetVer) < 0) {
        notify.info("Доступно обновление", `v${localVer} → v${targetVer}`);
        window.dispatchEvent(new CustomEvent("ht:check-updates"));
      } else {
        notify.success("Обновлений нет", `Установлена актуальная версия v${localVer}`);
      }
    } catch (err) {
      notify.error("Ошибка проверки обновлений", err instanceof Error ? err.message : String(err));
    } finally {
      setChecking(false);
    }
  };

  const platforms = [
    {
      id: "macos" as const,
      title: "macOS (Apple Silicon M1–M4)",
      subtitle: "Фирменный 4-экранный мастер-установщик .pkg: автоустановка в /Applications и автозапуск",
      req: "macOS 12.0+ · ARM64",
      primaryUrl: macosPkgUrl,
      primaryLabel: "Скачать установщик (.pkg)",
    },
    {
      id: "windows" as const,
      title: "Windows 10 / 11 (64-bit)",
      subtitle: "Мастер-установщик NSIS (MUI2, RU / EN / AZ, EULA)",
      req: "Windows 10+ · x64",
      primaryUrl: dl.windows_nsis ?? `/downloads/Huseynovlar.Terminal_${version}_x64-setup.exe`,
      primaryLabel: "Скачать установщик (.exe)",
    },
    {
      id: "linux" as const,
      title: "Linux (Ubuntu / Debian)",
      subtitle: "Пакет .deb и автономный .AppImage",
      req: "Ubuntu 22.04+ · x86_64",
      primaryUrl: dl.linux_deb ?? `/downloads/Huseynovlar.Terminal_${version}_amd64.deb`,
      primaryLabel: "Скачать пакет (.deb)",
      secondaryUrl: dl.linux_appimage ?? `/downloads/Huseynovlar.Terminal_${version}_amd64.AppImage`,
      secondaryLabel: ".AppImage",
    },
  ];

  const capabilities = [
    {
      icon: Fingerprint,
      title: "Touch ID / Windows Hello (Ed25519)",
      desc: "Приватный ключ устройства в системном Keychain, Lock Screen (⌘⇧L) и биометрическое подтверждение 2FA.",
    },
    {
      icon: Layers,
      title: "До 4 мониторов + Единый пул 6 WSS",
      desc: "Независимые окна с цветовой линковкой тикеров, Always-on-Top PiP поверх MT5 и Menu Bar Popover.",
    },
    {
      icon: Monitor,
      title: "Нативный macOS + Instant Cold Boot",
      desc: "Apple Touch Bar, Force Touch Haptics, авто-смена темы ОС и мгновенный старт (~50 мс) без скелетона.",
    },
    {
      icon: ShieldCheck,
      title: "Подпись клиента и Ed25519 обновления",
      desc: "Прямая раздача релизов с собственного сервера (/downloads/) поверх NetBird VPN без GitHub.",
    },
  ];

  return (
    <main className="min-h-dvh bg-[var(--bg-workspace)] px-4 py-6 text-[var(--text-primary)]">
      <div className="mx-auto max-w-5xl space-y-4">
        <header className="flex flex-wrap items-center justify-between gap-3 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 py-3">
          <div className="flex items-center gap-3">
            <AppLogo className="size-8 shrink-0" />
            <div>
              <h1 className="text-[15px] font-semibold text-[var(--text-primary)]">Huseynovlar Terminal Desktop</h1>
              <p className="font-mono text-[11px] text-[var(--text-secondary)]">Tauri v2 · v{version}</p>
            </div>
          </div>
          <div className="flex items-center gap-2">
            {inDesktop ? (
              <span className="inline-flex items-center gap-1.5 rounded-[4px] border border-[var(--color-profit)]/40 bg-[var(--bg-flash-up)] px-2.5 py-1 font-mono text-[11px] font-semibold text-[var(--color-profit)]">
                <CheckCircle2 className="size-3.5" />
                Установлена версия v{APP_CONFIG.version}
              </span>
            ) : null}
            <Link
              to="/dashboard"
              className="ht-pressable inline-flex h-8 items-center rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-toolbar)] px-3 text-[12px] font-medium text-[var(--text-primary)] hover:border-[var(--color-primary)]"
            >
              Открыть терминал
            </Link>
          </div>
        </header>

        {inDesktop ? (
          <section className="flex flex-wrap items-center justify-between gap-3 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
            <div className="space-y-0.5">
              <div className="text-[13px] font-semibold text-[var(--text-primary)]">
                Установлена версия v{APP_CONFIG.version}
              </div>
              <div className="text-[12px] text-[var(--text-secondary)]">
                Автообновления проверяются криптографически (Ed25519) напрямую с сервера терминала.
              </div>
            </div>
            <button
              type="button"
              disabled={checking}
              onClick={() => void handleCheckUpdate()}
              className="ht-pressable inline-flex h-8 items-center gap-1.5 rounded-[4px] border border-[var(--color-primary)] bg-[var(--color-primary)] px-3.5 text-[12px] font-medium text-white disabled:opacity-55"
            >
              <RefreshCw className={`size-3.5 ${checking ? "animate-spin" : ""}`} />
              <span>{checking ? "Проверка…" : "Проверить обновления"}</span>
            </button>
          </section>
        ) : (
          <section className="grid grid-cols-1 gap-3 md:grid-cols-3">
            {platforms.map((p) => {
              const recommended = p.id === userOs;
              return (
                <div
                  key={p.id}
                  className={`flex flex-col justify-between rounded-[4px] border bg-[var(--bg-surface)] p-4 ${
                    recommended ? "border-[var(--color-primary)]" : "border-[var(--border-subtle)]"
                  }`}
                >
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-1.5 text-[13px] font-semibold text-[var(--text-primary)]">
                        <Laptop className="size-4 text-[var(--color-primary)]" />
                        <span>{p.title}</span>
                      </div>
                      {recommended ? (
                        <span className="rounded-[2px] border border-[var(--color-primary)] px-1.5 py-0.5 font-mono text-[9.5px] font-semibold text-[var(--color-primary)]">
                          Ваша ОС
                        </span>
                      ) : null}
                    </div>
                    <p className="text-[11.5px] text-[var(--text-secondary)]">{p.subtitle}</p>
                    <p className="font-mono text-[10.5px] text-[var(--text-secondary)]">{p.req}</p>
                  </div>

                  <div className="mt-4 flex flex-wrap items-center gap-2">
                    <a
                      href={p.primaryUrl}
                      download
                      className={`ht-pressable inline-flex h-8 flex-1 items-center justify-center gap-1.5 rounded-[4px] px-3 text-[11.5px] font-medium ${
                        recommended
                          ? "border border-[var(--color-primary)] bg-[var(--color-primary)] text-white"
                          : "border border-[var(--border-active)] bg-[var(--bg-toolbar)] text-[var(--text-primary)] hover:border-[var(--color-primary)]"
                      }`}
                    >
                      <Download className="size-3.5" />
                      <span>{p.primaryLabel}</span>
                    </a>
                    {p.secondaryUrl ? (
                      <a
                        href={p.secondaryUrl}
                        download
                        className="ht-pressable inline-flex h-8 items-center justify-center rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-workspace)] px-2.5 font-mono text-[11px] text-[var(--text-secondary)] hover:border-[var(--border-active)] hover:text-[var(--text-primary)]"
                      >
                        {p.secondaryLabel}
                      </a>
                    ) : null}
                  </div>
                </div>
              );
            })}
          </section>
        )}

        <section className="grid grid-cols-1 gap-3 md:grid-cols-2">
          {capabilities.map((cap) => {
            const Icon = cap.icon;
            return (
              <div
                key={cap.title}
                className="flex items-start gap-2.5 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3"
              >
                <Icon className="mt-0.5 size-4 shrink-0 text-[var(--color-primary)]" />
                <div className="space-y-0.5">
                  <div className="text-[12px] font-semibold text-[var(--text-primary)]">{cap.title}</div>
                  <div className="text-[11.5px] leading-relaxed text-[var(--text-secondary)]">{cap.desc}</div>
                </div>
              </div>
            );
          })}
        </section>

        <section className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
          <ChangelogViewer />
        </section>
      </div>
    </main>
  );
}
